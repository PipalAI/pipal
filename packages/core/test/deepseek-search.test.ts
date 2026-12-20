import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hostedSearchPayload } from '../src/hosted-search.ts';
import { modelRegistry } from '../src/models.ts';
import { readSearchMetadata } from '../src/search-metadata.ts';

const modelId = 'deepseek-flash';
const context = { messages: [
  { role: 'system' as const, content: '', timestamp: 0, toolsAdded: ['search_public_web', 'read_url'].map(name => ({
    name, description: name, parameters: { type: 'object', properties: {} }
  })) },
  { role: 'user' as const, content: 'Search for Pipal.', timestamp: 1 }
] };
const search = { index: 0, id: 'search_1', type: 'deepseek_web_search', kind: 'search',
  action: { type: 'search', queries: ['pipal', 'pi durable'] } };

let dir: string;
let registry: ReturnType<typeof modelRegistry>;
beforeEach(async () => {
  vi.stubEnv('DEEPSEEK_API_KEY', 'test-only');
  dir = await mkdtemp(join(tmpdir(), 'pipal-deepseek-search-'));
  registry = modelRegistry({ hostedSearchEnabled: true, dataDir: dir, deepseekModel: modelId });
});

afterEach(async () => {
  await registry.close();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

function transport(choices: unknown[], request: (body: Record<string, unknown>) => void = () => {}) {
  const intercept: typeof fetch = async (_input, init) => {
    request(JSON.parse(String(init?.body)));
    const events = choices.map(choice => 'data: ' + JSON.stringify({ id: 'completion_1', choices: [choice] }) + '\n\n');
    return new Response(events.join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  };
  return intercept;
}

it('shows streamed DeepSeek searches and persists final calls and cited URLs', async () => {
  const model = registry.models.getModel('deepseek', modelId)!;
  const request = vi.fn();
  const completed = { ...search, status: 'completed', sources: [{ url: 'https://uncited.example/' }] };
  const failed = { index: 0, id: 'search_2', type: 'deepseek_web_search', status: 'failed',
    action: { type: 'find_in_page', pattern: 'Pi', url: 'https://example.org/' } };
  const citation = { type: 'url_citation', url_citation: { url: 'https://example.org/', title: 'Example' } };
  const stream = registry.models.streamSimple(model, context, { onPayload: hostedSearchPayload, fetch: transport([
    { delta: {}, server_tool_event: { type: 'call_started', step: 0, call: search } },
    { delta: {}, server_tool_event: { type: 'call_completed', step: 0, call: completed } },
    { delta: { content: 'I found Pipal.' } },
    { finish_reason: 'stop', delta: {
      server_tool_calls: [{ index: 0, calls: [completed] }, { index: 1, calls: [failed] }],
      annotations: [citation, citation, { type: 'url_citation', url_citation: { url: 'javascript:x' } }]
    } }
  ], request) });
  const liveStatuses = new Set<string>();
  let citedText;
  for await (const event of stream) {
    if (!('partial' in event)) continue;
    const { searches, sources } = readSearchMetadata(event.partial);
    for (const call of searches ?? []) liveStatuses.add(call.status);
    if (sources?.length) citedText = event.partial.content;
  }
  expect(liveStatuses).toContain('running');
  expect(citedText).toMatchObject([{ type: 'text', text: 'I found Pipal.' }]);
  expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    tools: [{ type: 'deepseek_web_search' }, expect.objectContaining({
      type: 'function', function: expect.objectContaining({ name: 'read_url' })
    })]
  }));
  const message = await stream.result();
  expect(message).toMatchObject({ content: [{ type: 'text', text: 'I found Pipal.' }], stopReason: 'stop' });
  expect(readSearchMetadata(message)).toEqual({
    version: 1, searches: [
      { id: 'search_1', status: 'completed', action: 'search', queries: ['pipal', 'pi durable'] },
      { id: 'search_2', status: 'failed', action: 'find_in_page', url: 'https://example.org/', pattern: 'Pi' }
    ], sources: [{ url: 'https://example.org/', title: 'Example' }]
  });
});

it('keeps an unfinished DeepSeek search in the record when the stream ends without a result', async () => {
  const model = registry.models.getModel('deepseek', modelId)!;
  const result = await registry.models.complete(model, context, { onPayload: hostedSearchPayload, fetch: transport([
    { delta: {}, server_tool_event: { type: 'call_started', step: 0, call: search } }
  ]) });
  expect(result).toMatchObject({
    stopReason: 'error', pipal: { version: 1, searches: [{ id: 'search_1', status: 'running' }] }
  });
});

it.each([
  { response_format: { type: 'json_object' } },
  { web_search_options: {} },
  { logprobs: true },
  { top_logprobs: 2 },
  { tool_choice: 'required' }
])('preserves explicit DeepSeek request options %j', async overrides => {
  const model = registry.models.getModel('deepseek', modelId)!;
  const request = vi.fn();
  await registry.models.completeSimple(model, context, {
    onPayload: payload => hostedSearchPayload({ ...payload as object, ...overrides }, model),
    fetch: transport([{ finish_reason: 'stop', delta: { content: '{}' } }], request)
  });
  expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    ...overrides,
    tools: ['search_public_web', 'read_url'].map(name => expect.objectContaining({
      type: 'function', function: expect.objectContaining({ name })
    }))
  }));
});

it('keeps existing DeepSeek tools and removes only the external search function', () => {
  const model = registry.models.getModel('deepseek', modelId)!;
  const native = { type: 'deepseek_web_search' };
  const reader = { type: 'deepseek_read_url' };
  const fallback = { type: 'function', function: { name: 'search_public_web' } };
  expect(hostedSearchPayload({ tools: [native, fallback, reader] }, model)).toEqual({ tools: [native, reader] });
});
