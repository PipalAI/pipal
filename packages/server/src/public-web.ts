import { isIP } from 'node:net';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { arr, compile, obj, str } from '@earendil-works/pi-schema';
import { publicWebExtensionName } from './extension-names.ts';

const maxQueryLength = 400;
const maxUrlLength = 4096;
const maxResponseBytes = 1024 * 1024;
const maxResults = 5;
const maxPageChars = 24_000;
const searchResponse = compile(obj({
  results: arr(obj({ url: str(), title: str(), content: str() }, { open: true }))
}, { open: true }));
const extractResponse = compile(obj({
  results: arr(obj({ url: str(), raw_content: str() }, { open: true }))
}, { open: true }));

// The host only connects to Tavily. Page URLs are data sent to its reader.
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

async function tavilyRequest(endpoint: 'search' | 'extract', apiKey: string, body: object, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(30_000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  requestSignal.throwIfAborted();
  const response = await fetch('https://api.tavily.com/' + endpoint, {
    method: 'POST', headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    credentials: 'omit', redirect: 'error', body: JSON.stringify(body), signal: requestSignal
  }).catch(() => {
    requestSignal.throwIfAborted();
    throw new Error('Could not reach the Tavily API.');
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Tavily returned HTTP ${response.status}.`);
  }
  if (!response.body) throw new Error('Tavily returned an empty response.');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxResponseBytes) throw new Error('Tavily response exceeded the 1 MiB limit.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown;
  } catch {
    throw new Error('Tavily returned an invalid JSON response.');
  }
}

export function createPublicWebExtension(apiKey: string | undefined) {
  const key = apiKey?.trim();
  if (!key) throw new Error('Set TAVILY_API_KEY to enable ' + publicWebExtensionName + '.');
  return defineExtension({
    name: publicWebExtensionName,
    tools: [
      defineTool({
        name: 'search_public_web',
        description: 'Search the public web with Tavily when provider-hosted search is unavailable. Returns source URLs, titles and excerpts. Send only public search terms.',
        parameters: obj({ query: str({ minLength: 1, maxLength: maxQueryLength }) }),
        replay: 'unsafe', // A repeated external request can incur a second charge.
        async execute({ query }, _api, ctx) {
          const trimmed = query.trim();
          if (!trimmed || query.length > maxQueryLength) throw new Error('Supply a search query of 1–400 characters.');
          const data = await tavilyRequest('search', key, {
            query: trimmed, search_depth: 'basic', max_results: maxResults, include_answer: false, include_raw_content: false
          }, ctx.abortSignal);
          if (!searchResponse.check(data)) throw new Error('Tavily returned an invalid search result.');
          const results = data.results.slice(0, maxResults).flatMap(item => {
            const url = publicUrl(item.url);
            return url ? [{ title: item.title.slice(0, 256), url, excerpt: item.content.slice(0, 1500) }] : [];
          });
          return { output: [{ type: 'text', text: JSON.stringify({ results }) }] };
        }
      }),
      defineTool({
        name: 'read_url',
        description: 'Read one public HTTPS page through Tavily and return its URL and extracted Markdown. Send only public URLs.',
        parameters: obj({ url: str({ minLength: 1, maxLength: maxUrlLength }) }),
        replay: 'unsafe',
        async execute({ url }, _api, ctx) {
          const source = publicUrl(url);
          if (!source) throw new Error('Supply a public HTTPS URL with a DNS name and no embedded credentials.');
          const data = await tavilyRequest('extract', key, {
            urls: [source], extract_depth: 'basic', format: 'markdown'
          }, ctx.abortSignal);
          if (!extractResponse.check(data)) throw new Error('Tavily returned an invalid page result.');
          const page = data.results[0];
          const pageUrl = page && publicUrl(page.url);
          if (!pageUrl || !page.raw_content.trim()) throw new Error('Tavily could not extract this public page.');
          const result = { url: pageUrl, content: page.raw_content.slice(0, maxPageChars), truncated: page.raw_content.length > maxPageChars };
          return { output: [{ type: 'text', text: JSON.stringify(result) }] };
        }
      })
    ]
  });
}
