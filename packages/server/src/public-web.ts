import { isIP } from 'node:net';
import { text } from 'node:stream/consumers';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { arr, bool, compile, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { publicWebExtensionName } from './extension-names.ts';

const maxQueryLength = 400;
const maxUrlLength = 4096;
const maxResponseBytes = 1024 * 1024;
const maxResults = 5;
const maxPageChars = 24_000;
const exaRequestId = 1;
const exaReply = compile(obj({
  jsonrpc: oneOf(['2.0']), id: int(),
  error: opt(obj({ code: int(), message: str() }, { open: true })),
  result: opt(obj({
    content: arr(obj({ type: oneOf(['text']), text: str() }, { open: true })),
    isError: opt(bool()),
    _meta: opt(obj({ 'ai.exa/rateLimited': opt(bool()) }, { open: true }))
  }, { open: true }))
}, { open: true }));

// The host contacts fixed providers. Page URLs are data sent to the reader.
function publicUrl(input: string) {
  if (input.length > maxUrlLength) return;
  const url = URL.parse(input);
  if (!url || url.protocol !== 'https:' || url.username || url.password) return;
  const host = url.hostname.replace(/\.$/, '');
  const labels = host.split('.');
  if (isIP(host) || labels.length < 2 || host.length > 253
    || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    || /\.(?:localhost|local|internal|lan|home|corp|arpa|test|invalid|example|onion)$/.test(host)) return;
  url.hash = '';
  return url.href;
}

async function publicWebRequest(provider: string, url: string, options: RequestInit, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(30_000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  requestSignal.throwIfAborted();
  const response = await fetch(url, {
    ...options, credentials: 'omit', redirect: 'error', signal: requestSignal
  }).catch(() => {
    requestSignal.throwIfAborted();
    throw new Error(`Could not reach ${provider}.`);
  });
  requestSignal.throwIfAborted();
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 429) throw new Error(`${provider} rate limit reached (HTTP 429). Try again later.`);
    throw new Error(`${provider} returned HTTP ${response.status}.`);
  }
  if (!response.body) throw new Error(`${provider} returned an empty response.`);
  return {
    contentType: response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase(),
    body: readResponse(response.body, provider, requestSignal)
  };
}

async function* readResponse(body: ReadableStream<Uint8Array>, provider: string, signal: AbortSignal) {
  const decoder = new TextDecoder();
  let bytes = 0;
  try {
    for await (const chunk of body) {
      signal.throwIfAborted();
      bytes += chunk.byteLength;
      if (bytes > maxResponseBytes) break;
      yield decoder.decode(chunk, { stream: true });
    }
  } catch {
    signal.throwIfAborted();
    if (bytes <= maxResponseBytes) throw new Error(`Could not read the response from ${provider}.`);
  }
  signal.throwIfAborted();
  if (bytes > maxResponseBytes) throw new Error(`${provider} response exceeded the 1 MiB limit.`);
  yield decoder.decode();
}

function parseExaReply(text: string) {
  let reply: unknown;
  try {
    reply = JSON.parse(text);
  } catch {
    throw new Error('Exa returned an invalid JSON response.');
  }
  return exaReply.check(reply) ? reply : undefined;
}

async function readExaReplyEvent(body: AsyncIterable<string>) {
  const frameEnd = /\r?\n\r?\n/g;
  let pending = '';
  for await (const chunk of body) {
    frameEnd.lastIndex = Math.max(0, pending.length - 3); // A CRLF pair can span chunks.
    pending += chunk;
    let start = 0;
    for (const end of pending.matchAll(frameEnd)) {
      const data = pending.slice(start, end.index).split(/\r?\n/)
        .filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      start = end.index + end[0].length;
      if (!data) continue;
      const reply = parseExaReply(data);
      if (reply?.id === exaRequestId) return reply;
    }
    pending = pending.slice(start);
  }
  throw new Error('Exa did not return a search reply.');
}

// Exa renders one text block with a header for each hit. Only a full header
// after its record separator starts another hit. Excerpt lines remain page text.
const exaHitHeader = /(?:^|\n\n---\n\n)Title: ([^\n]*)\nURL: ([^\n]*)\nPublished: [^\n]*\nAuthor: [^\n]*(?=\n|$)/g;

function exaSearchResults(reply: ReturnType<typeof parseExaReply>) {
  if (reply?.id !== exaRequestId) throw new Error('Exa returned an invalid search reply.');
  if (reply.error) throw new Error('Exa could not complete the search.');
  if (!reply.result) throw new Error('Exa returned an invalid search result.');
  const { content, isError, _meta } = reply.result;
  if (isError && _meta?.['ai.exa/rateLimited']) throw new Error('Exa rate limit reached. Try again later.');
  if (isError) throw new Error('Exa could not complete the search.');
  const output = content.map(part => part.text).join('\n').replace(/\r\n/g, '\n')
    .replace(/^(?:Note: [^\n]*\n)+\n/, '').trim();
  if (output === 'No search results found. Please try a different query.') return [];
  const hits = [...output.matchAll(exaHitHeader)];
  if (!hits.length) throw new Error('Exa returned an invalid search result.');
  return hits.slice(0, maxResults).flatMap((header, index) => {
    const [prefix, title, source] = header;
    const url = publicUrl(source.trim());
    if (!url) return [];
    const excerpt = output.slice(header.index + prefix.length, hits[index + 1]?.index)
      .replace(/^\n(?:Highlights:\n|Text: )/, '').trim();
    return [{ title: title.trim().slice(0, 256), url, excerpt: excerpt.slice(0, 1500) }];
  });
}

export const publicWebExtension = defineExtension({
  name: publicWebExtensionName,
  tools: [
    defineTool({
      name: 'search_public_web',
      description: 'Search the public web with Exa when provider-hosted search is unavailable. Returns source URLs, titles and excerpts. Send only public search terms.',
      parameters: obj({ query: str({ minLength: 1, maxLength: maxQueryLength }) }),
      replay: 'unsafe', // Repeating the request consumes provider quota again.
      async execute({ query }, _api, ctx) {
        const trimmed = query.trim();
        if (!trimmed || query.length > maxQueryLength) throw new Error('Supply a search query of 1–400 characters.');
        const { contentType, body } = await publicWebRequest('Exa', 'https://mcp.exa.ai/mcp', {
          method: 'POST', headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0', id: exaRequestId, method: 'tools/call',
            params: { name: 'web_search_exa', arguments: { query: trimmed, numResults: maxResults } }
          })
        }, ctx.abortSignal);
        const reply = contentType === 'text/event-stream'
          ? await readExaReplyEvent(body)
          : parseExaReply(await text(body));
        const results = exaSearchResults(reply);
        return { output: [{ type: 'text', text: JSON.stringify({ results }) }] };
      }
    }),
    defineTool({
      name: 'read_url',
      description: 'Read one public HTTPS page through Jina Reader and return its URL and extracted Markdown. Send only public URLs.',
      parameters: obj({ url: str({ minLength: 1, maxLength: maxUrlLength }) }),
      replay: 'unsafe',
      async execute({ url }, _api, ctx) {
        const source = publicUrl(url);
        if (!source) throw new Error('Supply a public HTTPS URL with a DNS name and no embedded credentials.');
        const { body } = await publicWebRequest('Jina Reader', 'https://r.jina.ai/' + source, {
          method: 'GET', headers: { Accept: 'text/plain' }
        }, ctx.abortSignal);
        const content = await text(body);
        if (!content.trim()) throw new Error('Jina Reader could not extract this public page.');
        const result = { url: source, content: content.slice(0, maxPageChars), truncated: content.length > maxPageChars };
        return { output: [{ type: 'text', text: JSON.stringify(result) }] };
      }
    })
  ]
});
