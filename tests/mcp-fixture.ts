import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const remoteTool = 'lookup-page';
export const modelTool = 'mcp__docs__lookup_page_0a944487';

export async function writeMcpConfig(root: string, mcpServers: Record<string, unknown>, enabled = ['mcp.docs']) {
  const profiles = join(root, 'profiles');
  const config = join(root, 'pipal.toml');
  await mkdir(profiles);
  await Promise.all([
    writeFile(config, `[mcp]
config = "mcp.json"

[extensions]
enabled = ${JSON.stringify(enabled)}

[profiles]
dir = "profiles"
`),
    writeFile(join(root, 'mcp.json'), JSON.stringify({ mcpServers })),
    ...['probe', 'plain'].map(id => writeFile(join(profiles, id + '.md'), `---
id: ${id}
name: MCP test
provider: faux
model: faux-1
optional_extensions: ${id === 'probe' ? '[mcp.docs, mcp.offline]' : '[]'}
---
Run the MCP test.
`))
  ]);
  return config;
}

interface ToolCall {
  name: string;
  arguments: { topic: string };
}
interface Request {
  jsonrpc: string;
  id?: number | string;
  method: string;
  params?: Partial<ToolCall> & {
    _meta?: Record<string, unknown>;
    cursor?: string;
    requestId?: number | string;
  };
}

export async function serveMcp({ authorization, holdFirstCall = false, stateless, responseDelay }: {
  authorization?: string;
  holdFirstCall?: boolean;
  stateless?: 'fallback' | 'explicit-only';
  responseDelay?: (method: string) => number;
} = {}) {
  const requests: { id?: Request['id']; path?: string; method: string; authorization?: string; language?: string | string[] }[] = [];
  const calls: ToolCall[] = [];
  const cancelledRequestIds: Request['id'][] = [];
  const closedCallIds: Request['id'][] = [];
  const deletedSessions: string[] = [];
  let nextSession = 1;
  const server = createServer(async (req, res) => {
    const session = req.headers['mcp-session-id'];
    if (req.method === 'DELETE' && !stateless && typeof session === 'string') {
      deletedSessions.push(session);
      return res.writeHead(204).end();
    }
    if (req.method !== 'POST') return res.writeHead(405).end();
    let body: Request;
    try {
      req.setEncoding('utf8');
      let text = '';
      for await (const chunk of req) text += chunk;
      body = JSON.parse(text);
      if (body.jsonrpc !== '2.0') throw new Error('Expected JSON-RPC 2.0');
    } catch {
      return res.writeHead(400).end();
    }
    requests.push({
      id: body.id, path: req.url, method: body.method,
      authorization: req.headers.authorization, language: req.headers['x-language']
    });
    if (req.url === '/offline') return res.writeHead(503).end();
    if (authorization && req.headers.authorization !== authorization) return res.writeHead(401).end();
    const reply = (payload: object, { sse = false, status = 200, sessionId }: {
      sse?: boolean; status?: number; sessionId?: string;
    } = {}) => {
      const json = JSON.stringify({ jsonrpc: '2.0', id: body.id, ...payload });
      res.writeHead(status, {
        'content-type': sse ? 'text/event-stream' : 'application/json',
        ...(sessionId && { 'mcp-session-id': sessionId })
      });
      res.end(sse ? `event: message\ndata: ${json}\n\n` : json);
    };
    const latency = responseDelay?.(body.method);
    if (latency) await delay(latency, undefined, { ref: false });
    const revision = '2026-07-28';
    const call = body.method === 'tools/call' ? body.params : undefined;
    if (stateless && body.method !== 'initialize') {
      const meta = body.params?._meta;
      const topic = call?.arguments?.topic;
      const param = topic && /[^ -~]/.test(topic) ? `=?base64?${Buffer.from(topic).toString('base64')}?=` : topic;
      if (req.headers['mcp-protocol-version'] !== revision || req.headers['mcp-method'] !== body.method
          || req.headers['mcp-name'] !== call?.name || req.headers['mcp-param-topic'] !== param || session !== undefined
          || meta?.['io.modelcontextprotocol/protocolVersion'] !== revision
          || (meta['io.modelcontextprotocol/clientInfo'] as { name?: string } | undefined)?.name !== 'pipal') {
        return reply({ error: { code: -32600, message: 'Incorrect stateless request headers or metadata' } }, { status: 400 });
      }
    }
    switch (body.method) {
      case 'initialize':
        if (stateless === 'explicit-only') return res.writeHead(403).end();
        if (stateless) return reply({ error: { code: -32022, message: 'Unsupported protocol version' } }, { status: 400 });
        return reply({ result: {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'test-docs', version: '1' }
        } }, { sessionId: `fixture-${nextSession++}` });
      case 'server/discover':
        return stateless ? reply({ result: { supportedVersions: [revision], capabilities: { tools: {} } } })
          : reply({ error: { code: -32601, message: 'Method not found' } });
      case 'notifications/initialized':
        return res.writeHead(202).end();
      case 'notifications/cancelled':
        cancelledRequestIds.push(body.params?.requestId);
        return res.writeHead(202).end();
      case 'tools/list': {
        const cursor = body.params?.cursor;
        if (cursor === undefined) return reply({ result: { tools: [], nextCursor: 'second-page' } });
        if (cursor !== 'second-page') return reply({ error: { code: -32602, message: 'Unknown cursor' } });
        return reply({ result: { tools: [{
          name: remoteTool,
          description: 'Look up a documentation page.',
          inputSchema: {
            type: 'object',
            properties: { topic: { type: 'string', ...(stateless && { 'x-mcp-header': 'Topic' }) } },
            required: ['topic']
          }
        }] } });
      }
      case 'tools/call': {
        if (typeof call?.name !== 'string' || typeof call.arguments?.topic !== 'string') return res.writeHead(400).end();
        calls.push({ name: call.name, arguments: call.arguments });
        // Keep the accepted request in flight until the client stops or crashes.
        if (holdFirstCall && calls.length === 1) {
          res.on('close', () => closedCallIds.push(body.id));
          res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
          return;
        }
        const isError = call.name !== remoteTool || call.arguments.topic === 'missing';
        const message = isError ? 'No matching documentation page.' : 'Documentation: ' + call.arguments.topic;
        return reply({ result: { isError, content: [{ type: 'text', text: message }] } }, { sse: true });
      }
      default:
        return reply({ error: { code: -32601, message: 'Method not found' } });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests, calls, cancelledRequestIds, closedCallIds, deletedSessions,
    close: () => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    })
  };
}
