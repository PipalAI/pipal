import type { Extension } from '@earendil-works/pi-durable';
import { compile } from '@earendil-works/pi-schema';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPublicWebExtension } from '../src/public-web.ts';

const extension: Extension = createPublicWebExtension('test-key');
const request = vi.fn<typeof fetch>();
beforeEach(() => { request.mockReset(); vi.stubGlobal('fetch', request); });
afterEach(() => vi.unstubAllGlobals());

async function invoke(name: string, args: object, signal?: AbortSignal) {
  const tool = extension.tools!.find(tool => tool.name === name)!;
  type Args = Parameters<typeof tool.execute>;
  const result = await tool.execute(args as Args[0], {} as Args[1], { abortSignal: signal } as Args[2]);
  const part = result.output?.[0];
  if (part?.type !== 'text') throw new Error('Expected a text result.');
  return JSON.parse(part.text);
}

it('requires an API key and bounds the public tool parameters', () => {
  expect(() => createPublicWebExtension('  ')).toThrow('TAVILY_API_KEY');
  for (const tool of extension.tools!) {
    const key = tool.name === 'read_url' ? 'url' : 'query';
    expect(compile(tool.parameters).check({ [key]: 'x'.repeat(5000) })).toBe(false);
  }
});

it('searches the fixed Tavily endpoint and returns bounded excerpts and public links', async () => {
  const item = { url: 'https://docs.example.org/help', title: 'Guide', content: 'a'.repeat(10_000), extra: 'private' };
  request.mockResolvedValue(Response.json({ results: [{ ...item, url: 'https://db.internal' }, ...Array(6).fill(item)] }));
  const { results } = await invoke('search_public_web', { query: ' API docs ' });
  expect(request).toHaveBeenCalledWith('https://api.tavily.com/search', expect.objectContaining({
    method: 'POST', headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' },
    redirect: 'error', credentials: 'omit', body: expect.any(String)
  }));
  expect(JSON.parse(String(request.mock.calls[0][1]!.body))).toMatchObject({ query: 'API docs', max_results: 5 });
  expect(results).toEqual(Array(4).fill({ url: item.url, title: 'Guide', excerpt: 'a'.repeat(1500) }));
});

it('passes a fragment-free page URL to the extractor and signals truncated output', async () => {
  const url = 'https://docs.example.org/start';
  request.mockResolvedValue(Response.json({ results: [{ url, raw_content: 'p'.repeat(26_000) }] }));
  await expect(invoke('read_url', { url: url + '#getting-started' })).resolves.toEqual({
    url, content: 'p'.repeat(24_000), truncated: true
  });
  expect(request).toHaveBeenCalledTimes(1);
  const [endpoint, options] = request.mock.calls[0];
  expect(endpoint).toBe('https://api.tavily.com/extract');
  expect(options?.redirect).toBe('error');
  expect(JSON.parse(String(options?.body))).toMatchObject({ urls: [url], format: 'markdown' });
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

it('cancels oversized chunked responses and reports upstream failures without echoing their bodies', async () => {
  const cancel = vi.fn();
  request.mockResolvedValueOnce(new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(640 * 1024)); }, cancel
  }))).mockResolvedValueOnce(new Response('sensitive API error', { status: 429 }))
    .mockResolvedValueOnce(Response.json({ results: [], failed_results: [{ error: 'private details' }] }));
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow('1 MiB');
  expect(cancel).toHaveBeenCalled();
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow(/^Tavily returned HTTP 429\.$/);
  await expect(invoke('read_url', { url: 'https://docs.example.org' })).rejects.toThrow(/^Tavily could not extract this public page\.$/);
});
