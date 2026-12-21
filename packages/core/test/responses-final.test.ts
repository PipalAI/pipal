import { expect, it } from 'vitest';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { hostedSearchPayload, withHostedSearch } from '../src/hosted-search.ts';
import { readSearchMetadata } from '../src/search-metadata.ts';

const provider = withHostedSearch(openaiProvider());
const model = provider.getModels().find(m => m.id === 'gpt-6.3-astra')!;
const source = { url: 'https://example.org/limits', title: 'Limits' };
const answer = { type: 'message', id: 'msg_1', role: 'assistant', phase: 'final_answer', status: 'completed',
  content: [{ type: 'output_text', text: 'The limit is 32.', annotations: [{ type: 'url_citation', ...source }] }] };
const added = { type: 'response.output_item.added', output_index: 1, item: { ...answer, status: 'in_progress', content: [] } };
const delta = { type: 'response.output_text.delta', output_index: 1, delta: 'The limit is 3' };
const done = { type: 'response.output_item.done', output_index: 1, item: answer };

function reply(events: unknown[], output: unknown[], keepOpen = false, late: unknown[] = []) {
  const terminal = { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output } };
  const body = [...events, terminal, ...late].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
  const wire = keepOpen ? new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(body)); }
  }) : body;
  const context = normalizeContext({ messages: [{ role: 'user', content: 'Check the limit.', timestamp: 1 }] });
  return provider.streamSimple(model, context, {
    apiKey: 'offline-test', onPayload: hostedSearchPayload,
    fetch: async () => new Response(wire, { headers: { 'content-type': 'text/event-stream' } })
  }).result();
}

it.each([
  { name: 'only the terminal snapshot', events: [] },
  { name: 'a streamed prefix', events: [added, delta] },
  { name: 'an empty done event', events: [added, delta, { ...done, item: { ...answer, content: [] } }] },
  { name: 'a truncated done event', events: [{ ...done, item: { ...answer, content: [{ type: 'output_text', text: delta.delta }] } }] },
  { name: 'an already completed message', events: [added, delta, done] }
])('keeps one full cited answer after $name', async ({ events }) => {
  const search = { type: 'web_search_call', id: 'ws_1', status: 'completed' };
  const result = await reply(events, [search, answer]);
  expect(result.stopReason).toBe('stop');
  expect(result.content).toEqual([{
    type: 'text', text: 'The limit is 32.', textSignature: JSON.stringify({ v: 1, id: answer.id, phase: answer.phase })
  }]);
  expect(readSearchMetadata(result).sources).toEqual([source]);
});

it.each(['', 'The limit', 'A different answer.'])('keeps the stream when the snapshot is %j', async text => {
  const result = await reply([added, delta], [{ ...answer, content: [{ type: 'output_text', text }] }]);
  expect(result.content).toMatchObject([{ type: 'text', text: delta.delta }]);
});

it('recovers an unphased last message by ID without inventing a phase', async () => {
  const item = { ...answer, phase: null };
  const result = await reply([{ ...added, item: { ...added.item, phase: null } }, delta], [item]);
  expect(result.content).toEqual([{
    type: 'text', text: answer.content[0].text, textSignature: JSON.stringify({ v: 1, id: item.id })
  }]);
});

it('ignores a snapshot from a different response', async () => {
  const search = { type: 'web_search_call', id: 'ws_other', status: 'completed' };
  const result = await reply([{ type: 'response.created', response: { id: 'resp_other' } }], [search, answer]);
  expect(result.content).toEqual([]);
  expect(readSearchMetadata(result)).toEqual({});
});

const workerSource = { url: 'https://example.org/draft' };
const worker = { ...answer, id: 'msg_child', agent: '/worker', content: [{ type: 'output_text', text: 'Draft.',
  annotations: [{ type: 'url_citation', ...workerSource }] }] };
const opened = { ...added, output_index: 0, item: { ...worker, status: 'in_progress', content: [] } };

it('keeps citations for streamed worker text that Pi displays', async () => {
  const result = await reply([opened, { ...done, output_index: 0, item: worker }], [worker, answer]);
  expect(result.content).toMatchObject([{ text: 'Draft.' }, { text: answer.content[0].text }]);
  expect(readSearchMetadata(result).sources).toEqual([workerSource, source]);
});

it('drops provisional citations when an empty worker item replaces the streamed text', async () => {
  const marked = { type: 'response.content_part.done', output_index: 0, part: worker.content[0] };
  const empty = { ...done, output_index: 0, item: { ...worker, content: [] } };
  const result = await reply([opened, { ...delta, output_index: 0 }, marked, empty], [worker, answer]);
  expect(result.content).toMatchObject([{ text: '' }, { text: answer.content[0].text }]);
  expect(readSearchMetadata(result).sources).toEqual([source]);
});

it.each([worker.id, undefined])('tracks hidden citations by ID or slot when a worker opens with ID %s', async id => {
  const result = await reply([{ ...opened, item: { ...opened.item, id } },
    { type: 'response.output_text.annotation.added', output_index: 0, item_id: worker.id, annotation: worker.content[0].annotations[0] },
    { type: 'response.content_part.done', output_index: 0, part: worker.content[0] },
    added, delta
  ], [answer, { ...worker, agent: undefined }]);
  expect(result.content).toMatchObject([{ text: '' }, { text: answer.content[0].text }]);
  expect(readSearchMetadata(result).sources).toEqual([source]);
});

it.each([true, false])('joins separate slot and ID citations when only done identifies a worker (opened %s)', async open => {
  const indexed = { type: 'response.content_part.done', output_index: 0, part: worker.content[0] };
  const named = { type: 'response.output_text.annotation.added', item_id: worker.id,
    annotation: { type: 'url_citation', url: 'https://example.org/named' } };
  const empty = { ...done, output_index: 0, item: { ...worker, content: [] } };
  const events = open ? [{ ...opened, item: { ...opened.item, id: undefined, agent: undefined } }] : [];
  const result = await reply([...events, indexed, named, empty], [worker, answer]);
  expect(result.content).toMatchObject([{ text: '' }, { text: answer.content[0].text }]);
  expect(readSearchMetadata(result).sources).toEqual([source]);
});

it('recognizes citations that arrive before their message opens', async () => {
  const early = { type: 'response.content_part.done', output_index: 0, part: worker.content[0] };
  const result = await reply([early, opened], [worker, answer]);
  expect(readSearchMetadata(result).sources).toEqual([source]);
});

it('keeps ID-only citations when an unnamed worker starts streaming after the ID arrives', async () => {
  const named = { type: 'response.output_text.annotation.added', item_id: worker.id, annotation: worker.content[0].annotations[0] };
  const result = await reply([
    { ...opened, item: { ...opened.item, id: undefined } }, named, { ...named, output_index: 0 }, { ...delta, output_index: 0 }
  ], [{ ...worker, content: [] }, answer]);
  expect(result.content).toMatchObject([{ text: delta.delta }, { text: answer.content[0].text }]);
  expect(readSearchMetadata(result).sources).toEqual([workerSource, source]);
});

it('retracts only hidden references when the snapshot first identifies the worker', async () => {
  const cite = (item_id: string, link: { url: string; title?: string }) => ({
    type: 'response.output_text.annotation.added', item_id, annotation: { type: 'url_citation', ...link }
  });
  const other = { url: 'https://example.org/other' };
  const result = await reply([
    cite(worker.id, source), cite(answer.id, other), cite(answer.id, source), cite(worker.id, { ...source, title: 'Draft' })
  ], [worker, { ...answer, content: [{ type: 'output_text', text: answer.content[0].text }] }]);
  expect(readSearchMetadata(result).sources).toEqual([other, source]);
});

it('ignores terminal-only workers and commentary while keeping root citations', async () => {
  const result = await reply([], [worker, { ...worker, id: 'msg_3', agent: '/root', phase: 'commentary' }, answer]);
  expect(readSearchMetadata(result).sources).toEqual([source]);
});

it('ignores terminal-only commentary, child messages, incomplete replies and tool calls', async () => {
  const result = await reply([], [
    { ...answer, phase: 'commentary' }, { ...answer, agent: '/worker' }, { ...answer, status: 'incomplete' },
    { type: 'function_call', name: 'unexpected', id: 'fc_1', call_id: 'call_1', arguments: '{}' }
  ]);
  expect(result.stopReason).toBe('stop');
  expect(result.content).toEqual([]);
});

it('keeps an earlier missing answer before a later streamed answer', async () => {
  const later = { ...answer, id: 'msg_2', content: [{ type: 'output_text', text: 'That is all.' }] };
  const result = await reply([{ ...done, item: later }], [answer, later]);
  expect(result.content).toMatchObject([{ text: answer.content[0].text }, { text: 'That is all.' }]);
});

it('finishes a settled answer while the server still holds the response open', async () => {
  const result = await reply([added, delta, done], [answer], true);
  expect(result.stopReason).toBe('stop');
  expect(result.content).toMatchObject([{ text: answer.content[0].text }]);
});

it('waits for late output items and finishes as soon as the last one closes', async () => {
  const item = { type: 'reasoning', id: 'rs_1', summary: [] };
  const opened = { type: 'response.output_item.added', output_index: 0, item };
  const closed = { type: 'response.output_item.done', output_index: 0, item };
  // Only the late message supplies the suffix and citation. The connection stays open.
  const result = await reply([opened, added, delta], [], true, [closed, done]);
  expect(result.stopReason).toBe('stop');
  expect(result.content).toMatchObject([{ type: 'thinking' }, { type: 'text', text: answer.content[0].text }]);
  expect(readSearchMetadata(result).sources).toEqual([source]);
});

it('rejects an unfinished tool call even when a final answer follows', async () => {
  const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '' };
  const result = await reply([{ type: 'response.output_item.added', output_index: 0, item: call }], [call, answer]);
  expect(result.stopReason).toBe('error');
});
