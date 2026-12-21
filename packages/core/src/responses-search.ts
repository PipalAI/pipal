import type { WebSearchActivity, WebSource } from './contracts.ts';
import { HostedSearchAdapter, record, searchAction, text } from './hosted-search-adapter.ts';

type Origin = { id?: string; internal?: boolean; streamed?: boolean; links?: Map<string, Reference> };
type Reference = { origin: Origin; source: WebSource; updated: number };

function hidden(origin: Origin) {
  return origin.internal === true && !origin.streamed;
}

export class ResponsesSearch extends HostedSearchAdapter {
  private slots = new Map<number, number>();
  private responseId: unknown;
  private messages = new Map<string | number, Origin>();
  private unscoped: Origin = {};
  private references?: Reference[];
  private streaming?: number;
  private sequence = 0;

  toolsWithSearch(body: Record<string, unknown>, tools: readonly unknown[]) {
    if (record(body.reasoning).effort === 'minimal') return;
    // A dated or preview tool may already carry domain or network restrictions.
    const existing = tools.some(tool => {
      const type = text(record(tool).type);
      return type === 'web_search' || type?.startsWith('web_search_');
    });
    return existing ? tools : [{ type: 'web_search' }, ...tools];
  }

  private origin(id: unknown, index?: unknown) {
    const open = typeof index === 'number' ? this.messages.get(index) : undefined;
    if (typeof id !== 'string' || !id) return open;
    const known = this.messages.get(id);
    if (known) return known;
    // Some streams assign the message ID after opening the slot.
    const origin: Origin = open?.id ? {} : open ?? {};
    origin.id = id;
    this.messages.set(id, origin);
    return origin;
  }

  // A worker tag can arrive after its links. Only rebuild when the set of
  // visible origins changes, preserving first position and latest title.
  private refresh(origin: Origin, wasHidden: boolean) {
    if (!this.references || !origin.links || wasHidden === hidden(origin)) return;
    const active = new Map<string, Reference>();
    for (const ref of this.references) {
      if (hidden(ref.origin)) continue;
      const previous = active.get(ref.source.url);
      if (!previous || previous.updated < ref.updated) active.set(ref.source.url, ref);
    }
    this.replaceCitations(Array.from(active.values(), ref => ref.source));
  }

  private annotation(value: unknown, origin = this.unscoped) {
    const annotation = record(value);
    if (annotation.type !== 'url_citation') return;
    const source = this.cite(annotation.url, annotation.title, !hidden(origin));
    if (!source) return;
    const links = origin.links ??= new Map<string, Reference>();
    let ref = links.get(source.url);
    if (!ref) {
      ref = { origin, source, updated: 0 };
      links.set(source.url, ref);
      (this.references ??= []).push(ref);
    }
    if (source.title) {
      ref.source = source;
      ref.updated = ++this.sequence;
    }
  }

  private item(value: unknown, index: unknown, stage: 'open' | 'done' | 'snapshot') {
    const item = record(value);
    const slot = typeof index === 'number' ? index : undefined;
    if (item.type === 'message') {
      // Pi streams worker and commentary text but won't recover it from
      // snapshots. Snapshot indices can shift, so match those only by ID.
      this.streaming = undefined;
      const origin: Origin = this.origin(item.id, stage === 'done' ? slot : undefined) ?? {};
      if (slot !== undefined && stage === 'open') this.messages.set(slot, origin);
      if (slot !== undefined && stage === 'done') this.messages.delete(slot);
      const before = hidden(origin);
      origin.internal ||= (!!item.agent && item.agent !== '/root') || item.phase === 'commentary';
      const parts = Array.isArray(item.content) ? item.content : [];
      if (stage === 'done') origin.streamed = parts.some(part => record(part).text || record(part).refusal);
      this.refresh(origin, before);
      for (const part of parts) this.contentPart(part, origin);
      return;
    }
    if (item.type === 'web_search_call') this.call(item, slot, stage !== 'open');
  }

  private call(item: Record<string, unknown>, slot: number | undefined, done: boolean) {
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

  private contentPart(value: unknown, origin?: Origin) {
    const part = record(value);
    if (Array.isArray(part.annotations)) for (const annotation of part.annotations) this.annotation(annotation, origin);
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
        return this.item(event.item, event.output_index, event.type === 'response.output_item.done' ? 'done' : 'open');
      case 'response.web_search_call.in_progress':
      case 'response.web_search_call.searching':
      case 'response.web_search_call.completed':
        return this.item({
          type: 'web_search_call', id: event.item_id,
          status: event.type === 'response.web_search_call.completed' ? 'completed' : 'in_progress'
        }, event.output_index, 'open');
      case 'response.output_text.delta':
      case 'response.refusal.delta': {
        const index = event.output_index;
        if (typeof index !== 'number' || this.streaming === index || !event.delta) return;
        this.streaming = index;
        const origin = this.messages.get(index);
        if (origin) {
          const before = hidden(origin);
          origin.streamed = true;
          this.refresh(origin, before);
        }
        return;
      }
      case 'response.output_text.annotation.added':
      case 'response.content_part.done': {
        const origin = this.origin(event.item_id, event.output_index);
        if (event.type === 'response.content_part.done') return this.contentPart(event.part, origin);
        return this.annotation(event.annotation, origin);
      }
      case 'response.completed':
      case 'response.done':
      case 'response.incomplete':
      case 'response.failed': {
        const { id, output } = record(event.response);
        if (this.responseId && id && id !== this.responseId) return;
        if (Array.isArray(output)) output.forEach((item, index) => this.item(item, index, 'snapshot'));
        break;
      }
    }
  }
}
