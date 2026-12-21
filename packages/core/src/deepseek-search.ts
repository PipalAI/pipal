import type { WebSearchActivity } from './contracts.ts';
import { HostedSearchAdapter, record, searchAction, text } from './hosted-search-adapter.ts';

// DeepSeek attaches progress to the streaming choice and a complete record
// to the final delta. Local function calls use a separate field on the delta.
export class DeepSeekSearch extends HostedSearchAdapter {
  readonly toolType = 'deepseek_web_search';

  toolsWithSearch(body: Record<string, unknown>, tools: readonly unknown[]) {
    const format = record(body.response_format).type;
    if ((format && format !== 'text') || body.web_search_options != null
      || body.logprobs != null || body.top_logprobs != null) return;
    if (tools.some(tool => record(tool).type === this.toolType)) return tools;
    for (const tool of tools) {
      const type = record(tool).type;
      if (type !== 'function' && type !== 'deepseek_read_url') return;
    }
    return [{ type: this.toolType }, ...tools];
  }

  private call(value: unknown, running: boolean) {
    const call = record(value);
    const id = text(call.id);
    if (call.type !== this.toolType || !id) return;
    const status = call.status === 'failed' ? 'failed' : running ? 'running' : 'completed';
    const calls = this.metadata.searches ?? [];
    const index = calls.findIndex(search => search.id === id);
    const search: WebSearchActivity = { ...calls[index], id, status, ...searchAction(call.action) };
    this.setCall(index, search);
  }

  protected onEvent(chunk: unknown): void {
    const { choices } = record(chunk);
    if (!Array.isArray(choices)) return;
    const choice = record(choices[0]);
    const event = record(choice.server_tool_event);
    if (event.type === 'call_started' || event.type === 'call_completed') {
      this.call(event.call, event.type === 'call_started');
    }
    const delta = record(choice.delta);
    if (Array.isArray(delta.server_tool_calls)) {
      for (const step of delta.server_tool_calls) {
        const { calls } = record(step);
        if (Array.isArray(calls)) for (const call of calls) this.call(call, false);
      }
    }
    if (Array.isArray(delta.annotations)) {
      for (const value of delta.annotations) {
        const annotation = record(value);
        if (annotation.type !== 'url_citation') continue;
        const citation = record(annotation.url_citation);
        this.cite(citation.url, citation.title);
      }
    }
  }
}
