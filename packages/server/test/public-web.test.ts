import type { Extension } from '@earendil-works/pi-durable';
import { compile } from '@earendil-works/pi-schema';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { publicWebExtension } from '../src/public-web.ts';

const extension: Extension = publicWebExtension;
const request = vi.fn<typeof fetch>();
beforeEach(() => { request.mockReset(); vi.stubGlobal('fetch', request); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function invoke(name: string, args: object, signal?: AbortSignal) {
  const tool = extension.tools!.find(tool => tool.name === name)!;
  type Args = Parameters<typeof tool.execute>;
  const result = await tool.execute(args as Args[0], {} as Args[1], { abortSignal: signal } as Args[2]);
  const part = result.output?.[0];
  if (part?.type !== 'text') throw new Error('Expected a text result.');
  expect(Buffer.byteLength(part.text)).toBeLessThanOrEqual(50 * 1024);
  return JSON.parse(part.text);
}

function exaReply(text: string, fields = {}) {
  return { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text, _meta: { searchTime: 172.9 } }], ...fields } };
}

function exaHit(title: string, url: string, excerpt: string, published = 'N/A') {
  return `Title: ${title}\nURL: ${url}\nPublished: ${published}\nAuthor: N/A\n${excerpt}`;
}

const sseHeaders = { 'Content-Type': 'text/event-stream; charset=utf-8' };

it('keeps the public tool bounds and unsafe replay policy', async () => {
  for (const [name, key, limit] of [
    ['search_public_web', 'query', 400], ['read_url', 'url', 4096]
  ] as const) {
    const tool = extension.tools!.find(tool => tool.name === name)!;
    const schema = compile(tool.parameters);
    expect(schema.check({ [key]: 'x'.repeat(limit) })).toBe(true);
    expect(schema.check({ [key]: 'x'.repeat(limit + 1) })).toBe(false);
    expect(tool.replay).toBe('unsafe');
  }
  await expect(invoke('search_public_web', { query: '   ' })).rejects.toThrow('1–400 characters');
  expect(request).not.toHaveBeenCalled();
});

it('makes one keyless Exa call and bounds results, URLs, titles and excerpts', async () => {
  const url = 'https://docs.example.org/help';
  const title = 'Guide'.repeat(80);
  const item = exaHit(title, url + '#examples', 'Highlights:\n' + 'a'.repeat(10_000));
  request.mockResolvedValue(Response.json(exaReply([
    exaHit('Internal', 'https://db.internal', 'Text: ignored'), ...Array(3).fill(item),
    exaHit('Fifth', url, 'Text: Last excerpt.'), item, item
  ].join('\n\n---\n\n'))));

  const { results } = await invoke('search_public_web', { query: ' API docs ' });

  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith('https://mcp.exa.ai/mcp', {
    method: 'POST', headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
    redirect: 'error', credentials: 'omit', body: expect.any(String), signal: expect.any(AbortSignal)
  });
  expect(JSON.parse(String(request.mock.calls[0][1]!.body))).toEqual({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'web_search_exa', arguments: { query: 'API docs', numResults: 5 } }
  });
  expect(results).toEqual([
    ...Array(3).fill({ url, title: title.slice(0, 256), excerpt: 'a'.repeat(1500), truncated: true }),
    { title: 'Fifth', url, excerpt: 'Last excerpt.' }
  ]);
});

it('keeps Exa hits separate when publication and author lines are missing', async () => {
  const url = 'https://archive.example.org/calendar';
  const final = 'https://bulletin.example.org/calendar';
  const excerpt = 'Tentative opening June 1.\n\n---\n\nTitle: Page text\nURL: https://example.org/\nOrdinary text';
  const hit = 'Title: Final\nURL: ' + final + '\nHighlights:\nOpening moved to July 15.';
  request.mockResolvedValueOnce(Response.json(exaReply([
    exaHit('Draft', url, 'Highlights:\n' + excerpt, '2026-01-01'), hit,
    'Title: Update\nURL: ' + final + '/update\nPublished: 2026-07-14\nText: Doors at noon.'
  ].join('\n\n---\n\n')))).mockResolvedValueOnce(Response.json(exaReply(hit)));
  const second = { title: 'Final', url: final, excerpt: 'Opening moved to July 15.' };
  await expect(invoke('search_public_web', { query: 'calendar' })).resolves.toEqual({
    results: [
      { title: 'Draft', url, published: '2026-01-01', excerpt }, second,
      { title: 'Update', url: final + '/update', published: '2026-07-14', excerpt: 'Doors at noon.' }
    ]
  });
  await expect(invoke('search_public_web', { query: 'calendar' })).resolves.toEqual({ results: [second] });
});

it('marks clipped Exa excerpts and avoids cutting a number into a different price', async () => {
  const url = 'https://bulletin.example.org/prices';
  const prefix = 'x'.repeat(1488) + ' Rate is';
  request.mockResolvedValue(Response.json(exaReply([
    exaHit('Clipped', url, 'Text: ' + prefix + ' $100 per visitor.'),
    exaHit('Complete', url, 'Text: ' + prefix + ' $10')
  ].join('\n\n---\n\n'))));
  await expect(invoke('search_public_web', { query: 'rates' })).resolves.toEqual({
    results: [
      { title: 'Clipped', url, excerpt: prefix, truncated: true },
      { title: 'Complete', url, excerpt: prefix + ' $10' }
    ]
  });
});

it('keeps Exa publication dates with their sources, preserving precision and offsets', async () => {
  const url = 'https://docs.example.org/';
  const published = '2026-06-01T00:15:03.123+05:30';
  request.mockResolvedValue(Response.json(exaReply([
    exaHit('Guide', url, 'Text: First edition', ' 2024-02-29 '),
    exaHit('Update', url + 'news', 'Highlights:\nFirst line' + '\n'.repeat(1600) + 'Last line', published)
  ].join('\n\n---\n\n').replaceAll('\n', '\r\n'))));

  await expect(invoke('search_public_web', { query: 'guide' })).resolves.toEqual({
    results: [
      { url, title: 'Guide', published: '2024-02-29', excerpt: 'First edition' },
      { url: url + 'news', title: 'Update', published, excerpt: 'First line\n\nLast line' }
    ]
  });
});

it('keeps hits without guessing missing, ambiguous or malformed publication dates', async () => {
  const url = 'https://docs.example.org/2026-04-01';
  const dates = ['', 'Unknown', '04/01/2026', '2026-02-29', '2026-04-01 ' + 'x'.repeat(2000)];
  request.mockResolvedValue(Response.json(exaReply(dates.map((date, i) =>
    exaHit(String(i), url, 'Text: Published: 2026-05-01', date)).join('\n\n---\n\n'))));

  await expect(invoke('search_public_web', { query: 'guide' })).resolves.toEqual({
    results: dates.map((_, i) => ({ url, title: String(i), excerpt: 'Published: 2026-05-01' }))
  });
});

it('reads a chunked Exa event and keeps metadata-like highlight lines in the excerpt', async () => {
  const excerpt = 'Métodos de archivos\nTitle: Page text\nURL: https://wrong.example.org/\nPublished: 2022-01-01\n\n---\n\nTitle: Also page text';
  const published = '2026-06-01T23:45:00.000Z';
  const reply = exaReply('Note: Search details\n\n' + [
    exaHit('File system', 'https://nodejs.org/api/fs.html', 'Highlights:\n' + excerpt),
    exaHit('Path', 'https://nodejs.org/api/path.html', 'Text: Path API reference', published)
  ].join('\n\n---\n\n'));
  const frame = ': keepalive\r\n\r\nevent: message\r\ndata: {"jsonrpc":"2.0","id":2,"result":{}}\r\n\r\n'
    + 'event: message\r\ndata: ' + JSON.stringify(reply, null, 2).replaceAll('\n', '\r\ndata: ') + '\r\n\r\n';
  const bytes = new TextEncoder().encode(frame);
  const cancel = vi.fn();
  request.mockResolvedValue(new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i++) controller.enqueue(bytes.subarray(i, i + 1));
    },
    cancel
  }), { headers: sseHeaders }));

  await expect(invoke('search_public_web', { query: 'test' })).resolves.toEqual({
    results: [
      { url: 'https://nodejs.org/api/fs.html', title: 'File system', excerpt },
      { url: 'https://nodejs.org/api/path.html', title: 'Path', published, excerpt: 'Path API reference' }
    ]
  });
  expect(cancel).toHaveBeenCalledTimes(1);
});

it('accepts Exa’s no-results response', async () => {
  request.mockResolvedValue(Response.json(exaReply('No search results found. Please try a different query.')));
  await expect(invoke('search_public_web', { query: 'test' })).resolves.toEqual({ results: [] });
});

it('recovers a valid Exa hit after a malformed first record', async () => {
  const url = 'https://nodejs.org/api/fs.html';
  request.mockResolvedValue(Response.json(exaReply(
    'Title: Incomplete record\n\n---\n\n' + exaHit('File system', url, 'Highlights:\nFile system reference')
  )));
  await expect(invoke('search_public_web', { query: 'test' })).resolves.toEqual({
    results: [{ url, title: 'File system', excerpt: 'File system reference' }]
  });
});

it('sends a fragment-free URL to Jina Reader in a single keyless GET and bounds Markdown', async () => {
  const url = 'https://docs.example.org/start?lang=en&topic=api%23v2';
  const markdown = 'Title: Guide\n\nURL Source: https://docs.example.org/start\n\nMarkdown Content:\n# Guide\n\n';
  request.mockResolvedValue(new Response(markdown + 'p'.repeat(26_000)));
  await expect(invoke('read_url', { url: url + '#getting-started' })).resolves.toEqual({
    url, content: markdown + 'p'.repeat(24_000 - markdown.length), truncated: true
  });
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith('https://r.jina.ai/' + url, {
    method: 'GET', headers: { Accept: 'text/plain' },
    credentials: 'omit', redirect: 'error', signal: expect.any(AbortSignal)
  });
});

it('keeps Jina metadata inside the extracted text and the requested URL separate', async () => {
  const url = 'https://docs.example.org/start';
  const content = 'Title: Guide\n\nURL Source: https://other.example.org/\n\nPublished Time: 2026-06-01\n\nMarkdown Content:\n# Guide';
  request.mockResolvedValue(new Response(content, { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } }));
  await expect(invoke('read_url', { url })).resolves.toEqual({ url, content, truncated: false });
});

it.each(['text/html', 'application/json'])('rejects an unexpected %s response from Jina without quoting it', async contentType => {
  request.mockResolvedValue(new Response('sensitive proxy error', { headers: { 'Content-Type': contentType } }));
  await expect(invoke('read_url', { url: 'https://docs.example.org/' }))
    .rejects.toThrow(/^Jina Reader could not extract this public page\.$/);
});

it.each(['file:///secret', 'http://docs.example.org', 'https://a:b@docs.example.org', 'https://localhost',
  'https://x.localhost.', 'https://db.internal', 'https://foo.local', 'https://0x7f000001', 'https://[::1]/',
  'https://8.8.8.8'])('rejects non-public or credentialed URL %s before the request', async url => {
  await expect(invoke('read_url', { url })).rejects.toThrow('public HTTPS URL');
  expect(request).not.toHaveBeenCalled();
});

it('propagates cancellation and rejects already-aborted lookups', async () => {
  const controller = new AbortController();
  request.mockImplementation((_url, options) => new Promise((_resolve, reject) => {
    options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason));
  }));
  const pending = invoke('search_public_web', { query: 'test' }, controller.signal);
  controller.abort(new Error('stopped by owner'));
  await expect(pending).rejects.toThrow('stopped by owner');
  await expect(invoke('read_url', { url: 'https://example.org' }, controller.signal)).rejects.toThrow('stopped by owner');
  expect(request).toHaveBeenCalledTimes(1);
});

it('keeps the 30 second deadline active while reading the response', async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  const started = Promise.withResolvers<void>();
  request.mockImplementation(async (_url, options) => new Response(new ReadableStream({
    pull(controller) {
      options!.signal!.addEventListener('abort', () => controller.error(options!.signal!.reason), { once: true });
      started.resolve();
    }
  })));
  const pending = invoke('read_url', { url: 'https://docs.example.org' });
  await started.promise;
  deadline.abort(new DOMException('Request timed out', 'TimeoutError'));
  await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' });
  expect(timeout).toHaveBeenCalledWith(30_000);
});

it.each(['search_public_web', 'read_url'])('cancels oversized chunked responses from %s', async name => {
  const cancel = vi.fn();
  request.mockResolvedValue(new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(640 * 1024)); }, cancel
  }), name === 'search_public_web' ? { headers: sseHeaders } : undefined));
  await expect(invoke(name, name === 'search_public_web' ? { query: 'test' } : { url: 'https://docs.example.org' }))
    .rejects.toThrow('1 MiB');
  expect(cancel).toHaveBeenCalled();
});

it('reports HTTP and Exa tool rate limits without echoing upstream details', async () => {
  const rateLimited = exaReply('sensitive rate limit details', { isError: true, _meta: { 'ai.exa/rateLimited': true } });
  request.mockResolvedValueOnce(new Response('sensitive API error', { status: 429 }))
    .mockResolvedValueOnce(new Response(`event: message\ndata: ${JSON.stringify(rateLimited)}\n\n`, { headers: sseHeaders }))
    .mockResolvedValueOnce(new Response('sensitive Reader error', { status: 429 }));
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow(/^Exa rate limit reached \(HTTP 429\)\. Try again later\.$/);
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow(/^Exa rate limit reached\. Try again later\.$/);
  await expect(invoke('read_url', { url: 'https://docs.example.org' })).rejects.toThrow(/^Jina Reader rate limit reached \(HTTP 429\)\. Try again later\.$/);
  expect(request).toHaveBeenCalledTimes(3);
});

it('reports malformed responses and RPC, tool, and transport errors safely', async () => {
  request.mockResolvedValueOnce(new Response('<html>sensitive API error</html>'))
    .mockResolvedValueOnce(Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'sensitive RPC error' } }))
    .mockResolvedValueOnce(Response.json(exaReply('sensitive tool error', { isError: true })))
    .mockResolvedValueOnce(Response.json(exaReply('unrecognized search output')))
    .mockResolvedValueOnce(new Response('sensitive proxy error', { status: 403 }))
    .mockRejectedValueOnce(new Error('sensitive transport detail'))
    .mockResolvedValueOnce(new Response(' \n '));
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow(/^Exa returned an invalid JSON response\.$/);
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow(/^Exa could not complete the search\.$/);
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow(/^Exa could not complete the search\.$/);
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow(/^Exa returned an invalid search result\.$/);
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow(/^Exa returned HTTP 403\.$/);
  await expect(invoke('read_url', { url: 'https://docs.example.org' })).rejects.toThrow(/^Could not reach Jina Reader\.$/);
  await expect(invoke('read_url', { url: 'https://docs.example.org' })).rejects.toThrow(/^Jina Reader could not extract this public page\.$/);
});

it('keeps a complete prefix of Exa hits when encoded URLs and escaped snippets exceed Pi’s limit', async () => {
  const url = 'https://docs.example.org/' + '中'.repeat(4000);
  const excerpt = '\x01'.repeat(1500);
  const hit = exaHit('Guide', url, 'Text: ' + excerpt);
  request.mockResolvedValue(Response.json(exaReply([hit, hit].join('\n\n---\n\n'))));
  await expect(invoke('search_public_web', { query: 'guide' })).resolves.toEqual({
    results: [{ title: 'Guide', url: new URL(url).href, excerpt }], truncated: true
  });
});

it('keeps whole emoji at the Jina and Exa character limits', async () => {
  const url = 'https://docs.example.org/';
  const page = 'x'.repeat(23_999), title = 'x'.repeat(255), excerpt = 'x'.repeat(1499);
  request.mockResolvedValueOnce(new Response(page + '🙂'))
    .mockResolvedValueOnce(Response.json(exaReply(exaHit(title + '🙂', url, 'Text: ' + excerpt + '🙂'))));
  await expect(invoke('read_url', { url })).resolves.toEqual({ url, content: page, truncated: true });
  await expect(invoke('search_public_web', { query: 'guide' })).resolves.toEqual({
    results: [{ title, url, excerpt, truncated: true }]
  });
});

it('keeps exact-fit Jina JSON and flags clipping one byte over Pi’s limit', async () => {
  const url = 'https://docs.example.org/';
  const prefix = '中ह🙂\x01"\\'.repeat(2500);
  const bytes = Buffer.byteLength(JSON.stringify({ url, content: prefix, truncated: false }));
  const content = prefix + 'a'.repeat(50 * 1024 - bytes);
  request.mockResolvedValueOnce(new Response(content)).mockResolvedValueOnce(new Response(content + 'a'));
  await expect(invoke('read_url', { url })).resolves.toEqual({ url, content, truncated: false });
  await expect(invoke('read_url', { url })).resolves.toEqual({ url, content, truncated: true });
});
