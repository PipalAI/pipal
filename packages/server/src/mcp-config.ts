import { readFile } from 'node:fs/promises';
import { validateMcpServerConfig, type McpHttpServerConfig } from '@earendil-works/pi-mcp';

export type McpServer = Pick<McpHttpServerConfig, 'url' | 'headers' | 'timeout' | 'protocol'> & {
  name: string;
  exposure?: 'direct';
};

const fields = new Set(['url', 'type', 'headers', 'timeout', 'protocol', 'enabled', 'description', 'exposure']);
const reservedHeaders = new Set([
  'host', 'connection', 'transfer-encoding', 'content-length', 'content-type', 'accept',
  'mcp-session-id', 'mcp-protocol-version', 'mcp-method', 'mcp-name'
]);

function validMcpName(name: string) {
  return name.length > 0 && !/[^A-Za-z0-9_-]/.test(name);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function loadMcpConfig(path: string, names: readonly string[]): Promise<McpServer[]> {
  if (names.some(name => !validMcpName(name))) throw new Error('Invalid MCP extension name. Use mcp.<server> in extensions.add or extensions.enabled with letters, digits, underscores or hyphens.');
  let source: string;
  try { source = await readFile(path, 'utf8'); }
  catch { throw new Error('Could not read the file set in mcp.config.'); }
  let json: unknown;
  try { json = JSON.parse(source); }
  catch { throw new Error('The file set in mcp.config must contain valid JSON.'); }
  if (!record(json) || !record(json.mcpServers)) throw new Error('mcp.config must contain an mcpServers object.');
  const entries = json.mcpServers;
  return names.flatMap(name => {
    const invalid = (reason: string) => new Error(`Invalid MCP configuration for mcp.${name}: ${reason}`);
    if (!Object.hasOwn(entries, name)) throw invalid('Add the server to mcpServers.');
    const entry = entries[name];
    if (!record(entry)) throw invalid('The server entry must be an object.');
    if (entry.enabled === false) return [];
    if ('exposure' in json || 'toolExposure' in json
        || (entry.exposure !== undefined && entry.exposure !== 'direct') || 'toolExposure' in entry) {
      throw invalid('Omit exposure for automatic tool loading or set it to "direct" on the server entry.');
    }
    if ('oauth' in entry || 'command' in entry || (entry.type !== undefined && entry.type !== 'http' && entry.type !== 'streamable-http')) {
      throw invalid('Use a Streamable HTTP URL with optional static headers.');
    }
    if (Object.keys(entry).some(key => !fields.has(key))) throw invalid('The server entry contains an unsupported field.');
    const validated = validateMcpServerConfig(name, entry);
    if (validated.kind !== 'http') throw invalid(validated.kind === 'invalid' ? validated.error : 'Use a Streamable HTTP URL.');
    const { url, headers, timeout, protocol } = validated.config;
    const endpoint = new URL(url);
    if (endpoint.username || endpoint.password || url.includes('#') || url.includes('${')) {
      throw invalid('Use a URL without embedded credentials, fragments or variable references.');
    }
    if (timeout !== undefined && timeout > 2_147_483.647) throw invalid('timeout exceeds the supported range in seconds.');
    const resolved = new Headers();
    const expandedHeaders = Object.entries(headers ?? {}).map(([key, value]) => {
      if (value.trimStart().startsWith('!')) throw invalid('Command-valued headers (!command) are unsupported. Use a static value or an environment variable.');
      const expanded = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, variable: string) => {
        const secret = process.env[variable];
        if (!secret) throw invalid(`Set ${variable} in the host environment.`);
        return secret;
      });
      try {
        const lower = key.toLowerCase();
        if (reservedHeaders.has(lower) || lower.startsWith('mcp-param-') || resolved.has(key)) throw new Error();
        resolved.set(key, expanded);
      } catch {
        throw invalid('Headers must use valid, distinct names and values. HTTP and MCP protocol headers are managed by Pipal.');
      }
      return [key, expanded] as const;
    });
    return [{
      name, url, ...(entry.exposure && { exposure: entry.exposure }), ...(headers && { headers: Object.fromEntries(expandedHeaders) }),
      ...(timeout !== undefined && { timeout }), ...(protocol !== undefined && { protocol })
    }];
  });
}
