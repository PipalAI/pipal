import { isDeepStrictEqual } from 'node:util';
import type { HostedSearchMetadata, WebSearchActivity, WebSource } from './contracts.ts';
import { isCitationUrl } from './search-metadata.ts';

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
  abstract observe(event: unknown): void;

  readonly metadata: HostedSearchMetadata = {};
  private citations = new Map<string, WebSource>();

  protected setCall(index: number, call: WebSearchActivity) {
    const calls = this.metadata.searches ?? [];
    // Providers often repeat a completed call in their terminal snapshot. Keep
    // the array identity stable so only actual changes wake the live transcript.
    if (isDeepStrictEqual(calls[index], call)) return;
    const updated = calls.slice();
    updated[index < 0 ? updated.length : index] = call;
    this.metadata.searches = updated;
  }

  protected cite(value: unknown, label?: unknown) {
    const url = text(value);
    if (!url || !isCitationUrl(url)) return;
    const previous = this.citations.get(url);
    const title = text(label) ?? previous?.title;
    if (previous && title === previous.title) return;
    this.citations.set(url, { url, ...(title && { title }) });
    this.metadata.sources = [...this.citations.values()];
  }
}
