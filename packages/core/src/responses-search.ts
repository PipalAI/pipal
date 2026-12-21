import type { WebSearchActivity } from './contracts.ts';
import { HostedSearchAdapter, record, searchAction, text } from './hosted-search-adapter.ts';

export class ResponsesSearch extends HostedSearchAdapter {
  private responseId?: unknown;
  private slots = new Map<number, number>();

  toolsWithSearch(body: Record<string, unknown>, tools: readonly unknown[]) {
    if (record(body.reasoning).effort === 'minimal') return;
    // A dated or preview tool may already carry domain or network restrictions.
    const existing = tools.some(tool => {
      const type = text(record(tool).type);
      return type === 'web_search' || type?.startsWith('web_search_');
    });
    return existing ? tools : [{ type: 'web_search' }, ...tools];
  }

  private annotation(value: unknown) {
    const annotation = record(value);
    if (annotation.type === 'url_citation') this.cite(annotation.url, annotation.title);
  }

  private item(value: unknown, index: unknown, done: boolean) {
    const item = record(value);
    if (item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) this.contentPart(part);
    }
    if (item.type !== 'web_search_call') return;
    const slot = typeof index === 'number' ? index : undefined;
    const wireId = text(item.id);
    const calls = this.metadata.searches ?? [];
    let position = wireId ? calls.findIndex(call => call.id === wireId) : -1;
    const slotPosition = slot === undefined ? undefined : this.slots.get(slot);
    const fallback = slot === undefined ? undefined : `search-${slot}`;
    // A real ID supersedes a provisional slot ID. Terminal responses may omit
    // earlier items, so two different real IDs at one slot are independent calls.
    if (position < 0 && slotPosition !== undefined && (!wireId || calls[slotPosition].id === fallback)) {
      position = slotPosition;
    }
    const previous = calls[position];
    const id = wireId ?? previous?.id ?? fallback;
    if (!id) return;

    let status: WebSearchActivity['status'] = previous?.status ?? 'running';
    if (item.status === 'completed') status = 'completed';
    else if (item.status === 'failed') status = 'failed';
    else if (item.status === 'incomplete' || (done && status === 'running')) status = 'interrupted';

    const call: WebSearchActivity = { ...previous, ...searchAction(item.action), id, status };
    if (position < 0) position = calls.length;
    this.setCall(position, call);
    if (slot !== undefined) this.slots.set(slot, position);
  }

  private contentPart(value: unknown) {
    const part = record(value);
    if (Array.isArray(part.annotations)) for (const annotation of part.annotations) this.annotation(annotation);
  }

  // Read provider events before Pi normalizes them to text, reasoning and local tool calls.
  // Some deployments include action details or citations only in the terminal response.
  protected onEvent(value: unknown): void {
    const event = record(value);
    switch (event.type) {
      case 'response.created':
        this.responseId = record(event.response).id;
        return;
      case 'response.output_item.added':
      case 'response.output_item.done':
        return this.item(event.item, event.output_index, event.type === 'response.output_item.done');
      case 'response.web_search_call.in_progress':
      case 'response.web_search_call.searching':
      case 'response.web_search_call.completed':
        return this.item({
          type: 'web_search_call', id: event.item_id,
          status: event.type === 'response.web_search_call.completed' ? 'completed' : 'in_progress'
        }, event.output_index, false);
      case 'response.output_text.annotation.added':
        this.annotation(event.annotation);
        break;
      case 'response.content_part.done':
        this.contentPart(event.part);
        break;
      case 'response.completed':
      case 'response.done':
      case 'response.incomplete':
      case 'response.failed': {
        const { id, output } = record(event.response);
        if (this.responseId && id && id !== this.responseId) return;
        if (Array.isArray(output)) output.forEach((item, index) => this.item(item, index, true));
        break;
      }
    }
  }
}
