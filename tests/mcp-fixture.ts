import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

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
  params?: unknown;
}

export async function serveMcp({ authorization, holdFirstCall = false }: { authorization?: string; holdFirstCall?: boolean } = {}) {
  const requests: { id?: Request['id']; path?: string; method: string; authorization?: string; language?: string | string[] }[] = [];
  const calls: ToolCall[] = [];
  const cancelledRequestIds: Request['id'][] = [];
  const server = createServer(async (req, res) => {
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
    const reply = (payload: object, sse = false) => {
      const json = JSON.stringify({ jsonrpc: '2.0', id: body.id, ...payload });
      res.writeHead(200, { 'content-type': sse ? 'text/event-stream' : 'application/json' });
      res.end(sse ? `event: message\ndata: ${json}\n\n` : json);
    };
    switch (body.method) {
      case 'initialize':
        return reply({ result: {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'test-docs', version: '1' }
        } });
      case 'notifications/initialized':
        return res.writeHead(202).end();
      case 'notifications/cancelled':
        cancelledRequestIds.push((body.params as { requestId?: Request['id'] } | undefined)?.requestId);
        return res.writeHead(202).end();
      case 'tools/list': {
        const cursor = (body.params as { cursor?: string } | undefined)?.cursor;
        if (cursor === undefined) return reply({ result: { tools: [], nextCursor: 'second-page' } });
        if (cursor !== 'second-page') return reply({ error: { code: -32602, message: 'Unknown cursor' } });
        return reply({ result: { tools: [{
          name: remoteTool,
          description: 'Look up a documentation page.',
          inputSchema: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'] }
        }] } });
      }
      case 'tools/call': {
        const call = body.params as ToolCall;
        calls.push(call);
        // Keep the accepted request in flight until the client stops or crashes.
        if (holdFirstCall && calls.length === 1) return;
        const isError = call.name !== remoteTool || call.arguments?.topic === 'missing';
        const message = isError ? 'No matching documentation page.' : 'Documentation: ' + call.arguments?.topic;
        return reply({ result: { isError, content: [{ type: 'text', text: message }] } }, true);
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
    requests, calls, cancelledRequestIds,
    close: () => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    })
  };
}
