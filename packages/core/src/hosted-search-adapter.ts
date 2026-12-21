import { isDeepStrictEqual } from 'node:util';
import { isCitationUrl, type HostedSearchMetadata, type WebSearchActivity, type WebSource } from './contracts.ts';

export function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function searchAction(value: unknown) {
  const action = record(value);
  const call: Omit<WebSearchActivity, 'id' | 'status'> = {};
  const actionName = text(action.type);
  if (actionName) call.action = actionName;
  for (const field of ['query', 'url', 'pattern'] as const) {
    const detail = text(action[field]);
    if (detail) call[field] = detail;
  }
  if (Array.isArray(action.queries)) {
    const queries = action.queries.map(text).filter((query): query is string => !!query);
    if (queries.length) call.queries = queries;
  }
  return call;
}

export abstract class HostedSearchAdapter {
  /** Preserve any existing search settings. Return undefined when this request cannot use hosted search. */
  abstract toolsWithSearch(body: Record<string, unknown>, tools: readonly unknown[]): readonly unknown[] | undefined;
  protected abstract onEvent(event: unknown): void;

  readonly metadata: HostedSearchMetadata = {};
  private citations?: Map<string, WebSource>;
  private sourcesChanged = false;

  // Publish at most one list per event, even for a snapshot with hundreds of links.
  observe(event: unknown) {
    const previous = this.metadata.searches;
    this.onEvent(event);
    if (!this.sourcesChanged) return previous !== this.metadata.searches;
    this.sourcesChanged = false;
    this.metadata.sources = [...this.citations!.values()];
    return true;
  }

  protected setCall(index: number, call: WebSearchActivity) {
    const calls = this.metadata.searches ?? [];
    // Providers often repeat a completed call in their terminal snapshot. Keep
    // the array identity stable so only actual changes wake the live transcript.
    if (isDeepStrictEqual(calls[index], call)) return;
    const updated = calls.slice();
    updated[index < 0 ? updated.length : index] = call;
    this.metadata.searches = updated;
  }

  protected cite(value: unknown, label?: unknown, publish = true): WebSource | undefined {
    const url = text(value);
    if (!url) return;
    const previous = this.citations?.get(url);
    const title = text(label);
    if (previous && previous.title === title) return previous;
    if (!previous && !isCitationUrl(url)) return;
    const source = { url, ...(title && { title }) };
    if (publish && (!previous || title)) {
      (this.citations ??= new Map()).set(url, source);
      this.sourcesChanged = true;
    }
    return source;
  }

  protected replaceCitations(sources: WebSource[]) {
    this.citations = new Map(sources.map(source => [source.url, source]));
    this.sourcesChanged = !isDeepStrictEqual(this.metadata.sources ?? [], sources);
  }
}
