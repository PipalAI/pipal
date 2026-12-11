import { setTimeout as delay } from 'node:timers/promises';
import { section, type Extension, type ToolRegistration } from '@earendil-works/pi-durable';
import { createToolSearchExtension, TOOL_SEARCH_TOOL_NAME } from '@earendil-works/pi-durable/tool-search';
import {
  createMcpToolName, isJsonRpcNotification, limitMcpContent, McpAbortError, McpClient, McpError, McpHttpError, McpTimeoutError,
  normalizeMcpInputSchema, STATELESS_PROTOCOL_VERSION, StreamableHttpTransport, toMcpModelContent,
  type JsonRpcMessage, type McpTransportSendOptions
} from '@earendil-works/pi-mcp';
import { compile, obj } from '@earendil-works/pi-schema';
import { mcpExtensionPrefix, mcpToolPrefix } from './extension-names.ts';
import type { McpServer } from './mcp-config.ts';

const discoveryTimeout = 5_000;
const defaultTimeout = 30_000;
const maxTools = 128;
const deferredCatalogBytes = 24 * 1024;
const maxMessageBytes = 2 * 1024 * 1024;
const objectSchema = compile(obj({}, { open: true }));

class CatalogError extends Error {}

class McpHttpTransport extends StreamableHttpTransport {
  private cancellation?: Promise<void>;

  override send(message: JsonRpcMessage, options?: McpTransportSendOptions): Promise<void> {
    const sent = super.send(message, options);
    if (isJsonRpcNotification(message) && message.method === 'notifications/cancelled') {
      this.cancellation = sent.catch(() => {});
    }
    return sent;
  }

  async finishCancellation() {
    if (this.cancellation) await Promise.race([this.cancellation, delay(250, undefined, { ref: false })]);
  }
}

function failure(error: unknown) {
  if (error instanceof McpTimeoutError) return 'request timed out';
  if (error instanceof McpHttpError) return `HTTP ${error.status}`;
  if (error instanceof McpError) return `protocol error ${error.code}`;
  if (error instanceof CatalogError) return error.message;
  return 'connection or response failed';
}

async function withClient<T>(server: McpServer, timeout: number, abort: AbortSignal | undefined,
  use: (client: McpClient, signal: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = AbortSignal.timeout(timeout);
  const signal = abort ? AbortSignal.any([abort, deadline]) : deadline;
  const client = new McpClient({ name: 'pipal', version: '1', protocol: server.protocol, requestTimeoutMs: timeout });
  let connected = false;
  let transport: McpHttpTransport | undefined;
  try {
    signal.throwIfAborted();
    transport = new McpHttpTransport({
      url: server.url, headers: server.headers, maxMessageBytes, openGetStream: false, reconnect: { maxRetries: 0 },
      // Pi's connect has no signal, so bound the handshake fetches here. Afterward Pi cancels
      // requests via their own signal and the transport stays open briefly to deliver that notice.
      fetch: (input, init) => fetch(input, {
        ...init, redirect: 'error',
        signal: connected || init?.method === 'DELETE' ? init?.signal
          : init?.signal ? AbortSignal.any([signal, init.signal]) : signal
      })
    });
    await client.connect(transport);
    connected = true;
    signal.throwIfAborted();
    const result = await use(client, signal);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (abort?.aborted) throw new McpAbortError();
    throw new Error(`MCP ${mcpExtensionPrefix}${server.name}: ${deadline.aborted ? 'request timed out' : failure(error)}.`);
  } finally {
    await transport?.finishCancellation();
    await client.close().catch(() => {});
  }
}

async function listCatalog(client: McpClient, signal: AbortSignal) {
  const catalog = await client.listTools({ signal });
  if (catalog.length > maxTools) throw new CatalogError(`tool catalog exceeds ${maxTools} tools`);
  return catalog;
}

async function discover(server: McpServer, allowSearch: boolean): Promise<Extension> {
  const name = mcpExtensionPrefix + server.name;
  const timeout = server.timeout === undefined ? defaultTimeout : Math.ceil(server.timeout * 1000);
  try {
    const extension: Extension = await withClient(server, Math.min(timeout, discoveryTimeout), undefined, async (client, signal) => {
      if (!client.serverCapabilities?.tools) return { name };
      const catalog = await listCatalog(client, signal);
      const remoteNames = new Set<string>();
      const tools = catalog.map(({ name: remoteName, description, inputSchema }): ToolRegistration => {
        const input = normalizeMcpInputSchema(inputSchema);
        if (!remoteName || remoteNames.has(remoteName) || input.type !== 'object' || !objectSchema.check(input.properties)) {
          throw new CatalogError('invalid or duplicate tool definition');
        }
        remoteNames.add(remoteName);
        const raw = `${mcpToolPrefix}${server.name}__${remoteName}`;
        // Hash lossy names and ambiguous separators regardless of present peers. A restart may
        // change the catalog, so assigning the plain name to the first tool seen is unsafe.
        const toolName = createMcpToolName(server.name, remoteName, candidate =>
          candidate !== raw || server.name.includes('__') || server.name.endsWith('_') || /_[a-f0-9]{8}$/.test(raw)
        );
        return {
          name: toolName, description: typeof description === 'string' && description.trim() ? description : 'Call this MCP tool.',
          parameters: input, callers: ['model'], replay: 'unsafe',
          async execute(args, _api, ctx) {
            return withClient(server, timeout, ctx.abortSignal, async (connection, signal) => {
              if (connection.protocolVersion === STATELESS_PROTOCOL_VERSION) {
                // Pi learns x-mcp-header bindings from tools/list on this client.
                const current = await listCatalog(connection, signal);
                if (current.filter(tool => tool.name === remoteName).length !== 1) {
                  throw new CatalogError('tool is unavailable in the current catalog');
                }
              }
              const result = await connection.callTool(remoteName, args as Record<string, unknown>, { signal });
              const bounded = await limitMcpContent(await toMcpModelContent(server.name, result));
              return { isError: result.isError === true, output: bounded.content };
            });
          }
        };
      });
      if (allowSearch && server.exposure !== 'direct') {
        const definitions = tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
        if (Buffer.byteLength(JSON.stringify(definitions)) >= deferredCatalogBytes) {
          return { name, tools: tools.map(tool => ({ ...tool, deferred: true })) };
        }
      }
      return { name, tools };
    });
    console.info(`MCP ${name}: discovered ${extension.tools?.length ?? 0} tools.`);
    return extension;
  } catch (error) {
    console.warn(error instanceof Error ? error.message : `MCP ${name}: discovery failed.`);
    return { name };
  }
}

export async function loadMcpExtensions(servers: readonly McpServer[], installed: readonly Extension[] = []): Promise<Extension[]> {
  const allowSearch = !installed.some(ext => ext.name === 'tool-search' || ext.tools?.some(tool => tool.name === TOOL_SEARCH_TOOL_NAME));
  const extensions = await Promise.all(servers.map(server => discover(server, allowSearch)));
  const names = new Set<string>();
  for (const extension of extensions) {
    for (const tool of extension.tools ?? []) {
      if (names.has(tool.name)) throw new Error(`MCP provider tool name collision in ${extension.name}.`);
      names.add(tool.name);
    }
  }
  const deferred = extensions.filter(ext => ext.tools?.some(tool => tool.deferred)).map(ext => ext.name);
  if (deferred.length) {
    extensions.push({ ...createToolSearchExtension(), sections: [section('mcp_discovery',
      () => `Connected MCP servers: ${deferred.join(', ')}. Use tool_search to find their tools when needed.`, { tag: false })] });
  }
  return extensions;
}
