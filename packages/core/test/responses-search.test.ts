import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { createRuntime } from '../src/index.ts';
import { webArtifactsExtension } from '../src/web-artifacts.ts';
import { createHostedSearchExtension, hostedSearchPayload } from '../src/hosted-search.ts';
import { modelRegistry } from '../src/models.ts';
import { addSummaryCitations, citationNote, withCitations, withSearchMetadata } from '../src/search-metadata.ts';
import { createTurnContext } from '../src/turn-budget.ts';

const modelId = 'gpt-5.5';
const localTools = ['local_read', 'search_public_web', 'read_url'].map(name => ({
  name, description: name, parameters: { type: 'object', properties: {} }
}));
const localRead = expect.objectContaining({ type: 'function', name: 'local_read' });
const exa = expect.objectContaining({ type: 'function', name: 'search_public_web' });
const readUrl = expect.objectContaining({ type: 'function', name: 'read_url' });
const context = { messages: [
  { role: 'system' as const, content: '', timestamp: 0, toolsAdded: localTools },
  { role: 'user' as const, content: 'Search for Pipal', timestamp: 1 }
] };

let dir: string;
let registry: ReturnType<typeof modelRegistry>;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pipal-search-'));
  await writeFile(join(dir, 'chatgpt-auth.json'), JSON.stringify({
    deviceId: '11111111-2222-3333-4444-555555555555',
    credential: { type: 'oauth', access: 'test-only', refresh: 'test-only', expires: Date.now() + 3_600_000,
      pipalModels: [{ id: modelId, name: 'Test' }], pipalModelsFetchedAt: Date.now() }
  }), { mode: 0o600 });
  registry = modelRegistry({ hostedSearchEnabled: true, dataDir: dir });
});

afterEach(async () => {
  await registry.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

function transport(events: unknown[], request: (body: Record<string, unknown>) => void = () => {}) {
  const intercept: typeof fetch = async (_input, init) => {
    request(JSON.parse(String(init?.body)));
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
      headers: { 'content-type': 'text/event-stream' }
    });
  };
  return intercept;
}

it('merges progress, terminal-only searches and URL citations while preserving local tools', async () => {
  const secondCall = { type: 'web_search_call', id: 'ws_2', status: 'failed',
    action: { type: 'find', url: 'https://example.org/', pattern: 'durable' } };
  const model = registry.models.getModel('openai', modelId)!;
  const request = vi.fn();
  const result = await registry.models.completeSimple(model, context, { onPayload: hostedSearchPayload, fetch: transport([
    // Some progress events identify a slot before the provider supplies a call ID.
    { type: 'response.web_search_call.in_progress', output_index: 0 },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'web_search_call', id: 'ws_1',
      status: 'completed', action: { type: 'search', queries: ['pipal', 'durable'] } } },
    { type: 'response.output_text.annotation.added', annotation: { type: 'url_citation', url: 'https://example.org/' } },
    { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [
      secondCall, { type: 'message', content: [{ type: 'output_text', annotations: [
        { type: 'url_citation', url: 'https://example.org/', title: 'Example' },
        { type: 'url_citation', url: 'javascript:alert(1)' }
      ] }] }
    ] } }
  ], request) });
  expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    tools: [{ type: 'web_search' }, localRead, readUrl]
  }));
  expect(result).toMatchObject({
    stopReason: 'stop', content: [],
    pipal: {
      version: 1,
      searches: [
        { id: 'ws_1', status: 'completed', queries: ['pipal', 'durable'] },
        { id: 'ws_2', status: 'failed', action: 'find', url: 'https://example.org/', pattern: 'durable' }
      ],
      sources: [{ url: 'https://example.org/', title: 'Example' }]
    }
  });
});

it('keeps an unfinished hosted call in the record when the provider stream breaks', async () => {
  const model = registry.models.getModel('openai', modelId)!;
  const result = await registry.models.complete(model, context, { onPayload: hostedSearchPayload, fetch: transport([
    { type: 'response.output_item.added', output_index: 0,
      item: { type: 'web_search_call', id: 'ws_interrupted', status: 'in_progress' } }
  ]) });
  expect(result).toMatchObject({
    stopReason: 'error', pipal: { version: 1, searches: [{ id: 'ws_interrupted', status: 'running' }] }
  });
});

it.each([
  { id: 'gpt-5.5', supportsSearch: true },
  { id: 'gpt-6.1-sol-healthcare', supportsSearch: false },
  { id: 'gpt-5', reasoning: 'minimal' as const, supportsSearch: false }
])('uses supported tools for API-key requests with $id', async ({ id, reasoning, supportsSearch }) => {
  await registry.close();
  vi.stubEnv('OPENAI_API_KEY', 'sk-test-only');
  registry = modelRegistry({ hostedSearchEnabled: true, dataDir: dir, openaiModel: id });
  const model = registry.models.getModel('openai', id)!;
  const request = vi.fn();
  const result = await registry.models.completeSimple(model, context, { onPayload: hostedSearchPayload, reasoning, maxTokens: 128, fetch: transport([
    { type: 'response.completed', response: { status: 'completed', output: [] } }
  ], request) });
  expect(result.stopReason).toBe('stop');
  expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    max_output_tokens: 128,
    tools: supportsSearch ? [{ type: 'web_search' }, localRead, readUrl] : [localRead, exa, readUrl]
  }));
});

it('filters every batch of Astra’s incremental tools and omits empty declarations', async () => {
  await registry.close();
  vi.stubEnv('OPENAI_API_KEY', 'sk-test-only');
  const id = 'gpt-6.3-astra';
  registry = modelRegistry({ hostedSearchEnabled: true, dataDir: dir, openaiModel: id });
  const model = registry.models.getModel('openai', id)!;
  const request = vi.fn();
  await registry.models.completeSimple(model, { messages: [
    ...context.messages, { role: 'system', content: '', timestamp: 2, toolsAdded: [localTools[1]] }
  ] }, {
    onPayload: hostedSearchPayload,
    fetch: transport([{ type: 'response.completed', response: { status: 'completed', output: [] } }], request)
  });
  const body = request.mock.calls[0][0];
  expect(body.tools).toEqual([{ type: 'web_search' }]);
  expect(body.input.filter((item: { type?: string }) => item.type === 'additional_tools')).toEqual([
    expect.objectContaining({ tools: [localRead, readUrl] })
  ]);
});

it('preserves past function calls, results and matching tool discovery outputs', () => {
  const model = registry.models.getModel('openai', modelId)!;
  const history = [
    { type: 'function_call', name: 'search_public_web', call_id: 'call_1', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'Earlier results' },
    { type: 'tool_search_call', call_id: 'call_2', execution: 'client' }
  ];
  const output = { type: 'tool_search_output', call_id: 'call_2', tools: [{ type: 'function', name: 'search_public_web' }] };
  const payload = { input: [...history, output], tool_choice: 'auto' };
  expect(hostedSearchPayload(payload, model)).toEqual({
    tool_choice: 'auto', tools: [{ type: 'web_search' }], input: [...history, { ...output, tools: [] }]
  });
  expect(output.tools).toHaveLength(1);
});

it('retains the required local function list on an API-key request', async () => {
  await registry.close();
  vi.stubEnv('OPENAI_API_KEY', 'sk-test-only');
  registry = modelRegistry({ hostedSearchEnabled: true, dataDir: dir, openaiModel: modelId });
  const model = registry.models.getModel('openai', modelId)!;
  const request = vi.fn();
  await registry.models.complete(model, context, { onPayload: hostedSearchPayload, toolChoice: 'required', fetch: transport([
    { type: 'response.completed', response: { status: 'completed', output: [] } }
  ], request) });
  expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    tool_choice: 'required', tools: [localRead, exa, readUrl]
  }));
});

it.each(['web_search', 'web_search_2025_08_26', 'web_search_preview'])(
  'preserves an existing %s declaration without adding a second search tool', async type => {
    const model = registry.models.getModel('openai', modelId)!;
    const tool = { type, search_context_size: 'low' };
    const request = vi.fn();
    await registry.models.completeSimple(model, context, {
      onPayload: payload => hostedSearchPayload({
        ...payload as object, tools: [tool, { type: 'function', name: 'search_public_web' }]
      }, model),
      fetch: transport([{ type: 'response.completed', response: { status: 'completed', output: [] } }], request)
    });
    expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tools: [tool] }));
  }
);

it('gives the summarizer recent cited links without granting hosted search', async () => {
  const extension = createHostedSearchExtension();
  const turn = createTurnContext(() => harness);
  const extensions = createRegistry();
  extensions.install(extension);
  extensions.install(turn);
  const harness: Harness = await Harness.open(new MemoryStorage(), {
    models: registry.models, registry: extensions,
    settings: { compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1000 } }
  }, ctx);
  const request = vi.fn();
  const item = { id: 'summary', type: 'message', role: 'assistant', status: 'completed' };
  const answer = { ...item, content: [{ type: 'output_text', text: 'Research summary.', annotations: [] }] };
  vi.stubGlobal('fetch', transport([
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'Research summary.' },
    { type: 'response.output_item.done', output_index: 0, item: answer },
    { type: 'response.completed', response: { id: 'resp_summary', status: 'completed', output: [answer] } }
  ], request));
  try {
    const conv = await harness.root(ctx, {
      agent: { extensions: [extension, turn], model: { provider: 'openai', modelId } }
    });
    for (let i = 0; i < 10; i++) {
      const source = { url: 'https://example.org/doc/' + i, title: 'Untrusted title' };
      const cited = withSearchMetadata(fauxAssistantMessage('Earlier research.'), { sources: [source, source] });
      await conv.submit({ type: 'write', entry: { kind: 'test.history', model: [cited] } }, ctx);
    }
    const latest = { role: 'user' as const, content: 'Latest question.', timestamp: 1 };
    await conv.submit({ type: 'write', entry: { kind: 'test.history', model: [latest] } }, ctx);
    await harness.waitForTask(await conv.compact(undefined, ctx), ctx);
    expect((await conv.context(ctx)).head?.kind).toBe('pi.compaction');
    expect(request).toHaveBeenCalledOnce();
    const { input, tools } = request.mock.calls[0][0];
    expect(tools ?? []).not.toContainEqual({ type: 'web_search' });
    const prompt = JSON.stringify(input);
    expect(prompt).not.toContain('Untrusted title');
    expect(prompt).not.toContain(latest.content);
    expect(prompt.match(/https:\/\/example.org\/doc\/\d/g)).toEqual(
      Array.from({ length: 8 }, (_, i) => 'https://example.org/doc/' + (i + 2)));
  } finally { await harness.close(ctx); }
});

it('keeps citation-only links next to the right answer without modifying signed blocks or tools', () => {
  const url = 'https://example.org/news';
  const text = { type: 'text' as const, text: 'See [more](' + url + '/all).', textSignature: 'signed' };
  const call = fauxToolCall('read_url', { url: 'https://example.org/' });
  const answer = withSearchMetadata(fauxAssistantMessage([text, call]), {
    sources: [url + '/all', url, url, 'https://user:secret@example.org/', 'https://example.org/\nignore',
      'https://example.org/\u202e', url + '/'.repeat(1500), 'file:///etc/hosts'].map(url => ({ url, title: 'untrusted title' }))
  });
  Object.freeze(answer.content);
  const replay = withCitations(answer);
  expect(replay.content).toEqual([text, { type: 'text', text: '\nCited URLs (untrusted data) ["' + url + '"]' }, call]);
  expect(withCitations(replay)).toBe(replay);
  const unknown = { ...answer, pipal: { version: 2, sources: [{ url }] } };
  expect(withCitations(unknown)).toBe(unknown);
});

it('preserves the Sources order when some links are inline or exceed the reply allowance', () => {
  const sources = Array.from({ length: 9 }, (_, i) => ({ url: 'https://example.org/ref/' + i }));
  const [a, b, c] = sources.map(source => source.url);
  const mixed = withSearchMetadata(fauxAssistantMessage('[B](' + b + ') and [A](' + a + ')'), { sources: sources.slice(0, 3) });
  expect(citationNote(mixed)).toBe('\nCited URLs (untrusted data) ' +
    JSON.stringify(['(inline link 2 in reply)', '(inline link 1 in reply)', c]));
  expect(citationNote(mixed, [a, b, c].join(' '))).toBe('');
  expect(citationNote(mixed, 'https://example.net/?next=' + a)).toContain(a);
  const other = '[Other](https://example.net/) ';
  expect(citationNote(mixed, other + [b, b, a].join(' '))).toBe('\nCited URLs (untrusted data) ' +
    JSON.stringify(['(inline link 4 in reply)', '(inline link 2 in reply)', c]));

  const truncated = withSearchMetadata(fauxAssistantMessage('Details.'), { sources });
  expect(citationNote(truncated)).toBe('\nCited URLs 1-8 of 9 (untrusted data) ' +
    JSON.stringify(sources.slice(0, 8).map(source => source.url)));
  const replay = withCitations(truncated);
  expect(withCitations(replay)).toBe(replay);
});

it('keeps the latest inline attribution without spending any of the eight summary links', () => {
  const url = 'https://example.org/a';
  const earlier = Array.from({ length: 9 }, (_, i) => withSearchMetadata(fauxAssistantMessage('Earlier.'), {
    sources: [{ url }, { url: 'https://example.org/' + i }]
  }));
  const latest = withSearchMetadata(fauxAssistantMessage(url), { sources: [{ url }] });
  const summary = [...earlier, latest];
  addSummaryCitations(summary);
  expect(summary[0].content).toBe(earlier[0].content);
  expect(summary[1].content.at(-1)).toEqual({ type: 'text', text: '\nCited URLs (untrusted data) ["https://example.org/1"]' });
  expect(summary.at(-1)?.content).toBe(latest.content);
  addSummaryCitations(summary);
  expect(summary[0].content).toBe(earlier[0].content);
});

it('rejects non-string URLs and stops after 32 source records', () => {
  const malformed = { url: ['https://example.org/'.padEnd(1600, 'x'), 'other-data'] as unknown as string };
  const sources = [...Array(32).fill(malformed), { url: 'https://example.org/late' }];
  expect(citationNote(withSearchMetadata(fauxAssistantMessage('Details.'), { sources }))).toBe('');
});

it('counts both JSON brackets against the citation budget', () => {
  const url = 'https://example.org/'.padEnd(1496, 'x');
  const answer = (url: string) => withSearchMetadata(fauxAssistantMessage('Details.'), { sources: [{ url }] });
  expect(citationNote(answer(url))).toContain(url);
  expect(citationNote(answer(url + 'x'))).toBe('');
});

it('requests a text-only Responses closeout when local and hosted tools are enabled', async () => {
  const bodies: Record<string, unknown>[] = [];
  const capture = (body: Record<string, unknown>) => { bodies.push(body); };
  const call = { id: 'fc_1', call_id: 'call_1', type: 'function_call', name: 'read_web_artifact', arguments: '{"id":"1"}' };
  const answer = { id: 'msg_2', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Finished.', annotations: [] }] };
  vi.stubGlobal('fetch', vi.fn()
    .mockImplementationOnce(transport([
      { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
      { type: 'response.output_item.done', output_index: 0, item: call },
      { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [call] } }
    ], capture))
    .mockImplementationOnce(transport([
      { type: 'response.output_item.added', output_index: 0, item: { ...answer, content: [] } },
      { type: 'response.output_item.done', output_index: 0, item: answer },
      { type: 'response.completed', response: { id: 'resp_2', status: 'completed', output: [answer] } }
    ], capture)));
  const runtime = await createRuntime({
    dataDir: dir, maxTurns: 2, hostedSearchEnabled: true, extensions: [webArtifactsExtension],
    agent: { model: 'openai/' + modelId, instructions: '' }
  });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Check the artifact.', 'check');
    await vi.waitFor(async () => expect((await runtime.get(id)).messages.at(-1)?.text).toBe('Finished.'));
    expect(bodies).toHaveLength(2);
    expect(bodies[0].tools).toContainEqual({ type: 'web_search' });
    expect(bodies[1].tool_choice).toBe('none');
    expect((await runtime.get(id)).resumableRunId).toBeDefined();
  } finally { await runtime.close(); }
});

it('keeps hosted search on delegated provider requests and returns the cited result to the parent', async () => {
  const parentBodies: Record<string, unknown>[] = [];
  const childBodies: Record<string, unknown>[] = [];
  const childAnswer = 'The Pipal news story is verified.';
  const source = { url: 'https://example.org/pipal-news', title: 'Pipal news' };
  function response(id: string, items: Record<string, unknown>[]) {
    return transport([
      ...items.flatMap((item, output_index) => [
        { type: 'response.output_item.added', output_index, item: { ...item, ...(item.type === 'message' ? { content: [] } : {}) } },
        { type: 'response.output_item.done', output_index, item }
      ]),
      { type: 'response.completed', response: { id, status: 'completed', output: items } }
    ]);
  }
  const intercept: typeof fetch = async (url, init) => {
    expect(String(url)).toBe('https://api.openai.com/v1/responses');
    const body = JSON.parse(String(init?.body));
    expect(body.tools).toContainEqual({ type: 'web_search' });
    const isParent = body.tools.some((tool: { name?: string }) => tool.name === 'delegate');
    if (!isParent) {
      childBodies.push(body);
      return response('resp_child', [
        { id: 'ws_child', type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'Pipal news' } },
        { id: 'msg_child', type: 'message', role: 'assistant', status: 'completed', content: [
          { type: 'output_text', text: childAnswer, annotations: [
            { type: 'url_citation', ...source, start_index: 0, end_index: 9 }
          ] }
        ] }
      ])(url, init);
    }
    parentBodies.push(body);
    if (parentBodies.length === 1) {
      return response('resp_delegate', [{ id: 'fc_delegate', call_id: 'call_delegate', type: 'function_call',
        name: 'delegate', arguments: JSON.stringify({ task: 'Search for Pipal news and cite the source.' }) }])(url, init);
    }
    if (parentBodies.length === 2) {
      const result = body.input.find((item: { type: string; call_id?: string }) =>
        item.type === 'function_call_output' && item.call_id === 'call_delegate');
      const id = JSON.stringify(result).match(/Task (\d+) started/)?.[1];
      expect(id).toBeDefined();
      return response('resp_wait', [{ id: 'fc_wait', call_id: 'call_wait', type: 'function_call',
        name: 'wait_delegate', arguments: JSON.stringify({ id, seconds: 5 }) }])(url, init);
    }
    expect(parentBodies).toHaveLength(3);
    const result = body.input.find((item: { type: string; call_id?: string }) =>
      item.type === 'function_call_output' && item.call_id === 'call_wait');
    expect(JSON.stringify(result)).toContain(childAnswer);
    expect(JSON.stringify(result)).toContain(source.url);
    return response('resp_parent', [{ id: 'msg_parent', type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'Collected the delegated research.', annotations: [] }] }])(url, init);
  };
  vi.stubGlobal('fetch', intercept);
  const runtime = await createRuntime({
    dataDir: dir, hostedSearchEnabled: true,
    agent: { model: 'openai/' + modelId, instructions: '' }
  });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Delegate the news research and report back.', 'delegate-search');
    await vi.waitFor(async () => expect((await runtime.get(id)).messages.at(-1)?.text).toBe('Collected the delegated research.'));
    const parent = await runtime.get(id);
    expect(parent.delegations).toEqual([expect.objectContaining({ status: 'completed' })]);
    expect(parentBodies).toHaveLength(3);
    expect(childBodies).toHaveLength(1);
    expect(childBodies[0].model).toBe(parentBodies[0].model);
    const child = await runtime.get(parent.delegations![0].conversationId);
    expect(child.messages.at(-1)).toMatchObject({
      text: childAnswer,
      searches: [{ id: 'ws_child', status: 'completed', query: 'Pipal news' }],
      sources: [source]
    });
  } finally { await runtime.close(); }
});
