import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime } from '@pipal/core';
import { loadAgent } from '@pipal/core/agent';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../packages/server/src/config.ts';
import { loadMcpExtensions } from '../packages/server/src/mcp.ts';
import { modelTool, remoteTool, serveMcp, writeMcpConfig } from './mcp-fixture.ts';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('loads an explicitly configured mcp.* extension module without an MCP config', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pipal-mcp-'));
  const path = join(root.path, 'pipal.toml');
  await writeFile(path, '[extensions]\nenabled = ["mcp.custom"]\n[extensions.modules]\n"mcp.custom" = "./custom.ts"\n');
  await expect(loadConfig(path)).resolves.toMatchObject({
    enabledExtensions: ['mcp.custom'],
    extensionModules: [{ name: 'mcp.custom', file: join(root.path, 'custom.ts') }],
    mcpServers: []
  });
});

it('rejects a selected stdio server in a Pi MCP config', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pipal-mcp-'));
  const path = await writeMcpConfig(root.path, { stdio: { command: 'unused-test-mcp-command' } }, ['mcp.stdio']);
  await expect(loadConfig(path)).rejects.toThrow(/mcp\.stdio.*Streamable HTTP URL/);
});

it.each(['2025-11-25', null])('rejects unsupported protocol %s', async protocol => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pipal-mcp-'));
  const path = await writeMcpConfig(root.path, { docs: { url: 'https://docs.example.com/mcp', protocol } });
  await expect(loadConfig(path)).rejects.toThrow(/mcp\.docs.*protocol must be "auto" or "2026-07-28"/);
});

it.each(['MCP-mEtHoD', 'mCp-NaMe', 'McP-PaRaM-Topic', 'mCP-sEsSiOn-iD', 'Mcp-Protocol-Version', 'Content-Length'])(
  'rejects configured %s headers', async header => {
    await using root = await mkdtempDisposable(join(tmpdir(), 'pipal-mcp-'));
    const path = await writeMcpConfig(root.path, {
      docs: { url: 'https://docs.example.com/mcp', headers: { [header]: 'override' } }
    });
    await expect(loadConfig(path)).rejects.toThrow(/mcp\.docs.*protocol headers are managed by Pipal/);
  }
);

it.each([
  ['legacy', undefined, undefined],
  ['stateless (default auto)', undefined, 'fallback'],
  ['stateless (configured auto)', 'auto', 'fallback'],
  ['stateless (explicit only)', '2026-07-28', 'explicit-only']
] as const)('routes enabled %s HTTP MCP tools when another server is unavailable', async (_label, protocol, stateless) => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pipal-mcp-'));
  vi.stubEnv('PIPAL_TEST_MCP_TOKEN', 'fixture-token');
  const server = await serveMcp({ authorization: 'Bearer fixture-token', stateless });
  try {
    const path = await writeMcpConfig(root.path, {
      docs: { url: server.url + '/mcp?v=1', protocol, headers: { Authorization: 'Bearer ${PIPAL_TEST_MCP_TOKEN}', 'X-Language': 'en' } },
      offline: { url: server.url + '/offline' },
      unselected: { url: server.url + '/unselected' },
      stdio: { command: 'unused-test-mcp-command' }
    }, ['mcp.docs', 'mcp.offline']);
    const config = await loadConfig(path);
    expect(config.mcpServers.map(server => server.name)).toEqual(['docs', 'offline']);
    const runtime = await createRuntime({
      ...config,
      mockResponse: ctx => {
        const tools = getCurrentTools(ctx.messages);
        expect(tools.some(tool => tool.name === 'tool_search')).toBe(false);
        const offered = tools.filter(tool => tool.name.startsWith('mcp__'));
        expect(offered.map(tool => tool.name)).toEqual([modelTool]);
        expect(offered[0].description).toBe('Look up a documentation page.');
        const results = ctx.messages.filter(message => message.role === 'toolResult');
        const topic = ['référence 1', 'missing'][results.length];
        return topic ? fauxAssistantMessage(fauxToolCall(modelTool, { topic }), { stopReason: 'toolUse' })
          : fauxAssistantMessage('Finished.');
      }
    }, async () => ({
      agent: { ...await loadAgent(config.agentInstructions), model: 'faux/faux-1' },
      extensions: await loadMcpExtensions(config.mcpServers)
    }));
    try {
      async function run(prompt: string) {
        const { id } = await runtime.create({});
        await runtime.submit(id, prompt, 'mcp-test');
        for await (const view of runtime.watch(id, AbortSignal.timeout(5000))) {
          if (view.status === 'running') continue;
          expect(view.status, view.error).toBe('idle');
          expect(view.messages.at(-1)).toMatchObject({ role: 'assistant', text: 'Finished.' });
          return view.messages.filter(message => message.role === 'tool');
        }
        throw new Error('MCP chat did not finish.');
      }

      const results = await run('Look up two pages.');
      expect(results.map(({ name, text, failed }) => ({ name, text, failed }))).toEqual([
        { name: modelTool, text: 'Documentation: référence 1', failed: false },
        { name: modelTool, text: 'No matching documentation page.', failed: true }
      ]);
      expect(server.calls).toEqual([
        { name: remoteTool, arguments: { topic: 'référence 1' } },
        { name: remoteTool, arguments: { topic: 'missing' } }
      ]);
      expect(server.requests).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: '/mcp?v=1', method: 'tools/call', authorization: 'Bearer fixture-token', language: 'en' }),
        expect.objectContaining({ path: '/offline', method: 'initialize' })
      ]));
      expect(server.requests.some(request => request.path === '/unselected')).toBe(false);
      const connect = stateless === 'fallback' ? ['initialize', 'server/discover']
        : stateless ? ['server/discover'] : ['initialize', 'notifications/initialized'];
      const list = ['tools/list', 'tools/list'];
      const call = [...connect, ...(stateless ? list : []), 'tools/call'];
      expect(server.requests.filter(request => request.path === '/mcp?v=1').map(request => request.method))
        .toEqual([...connect, ...list, ...call, ...call]);
      expect(server.deletedSessions).toEqual(stateless ? [] : ['fixture-1', 'fixture-2', 'fixture-3']);
    } finally {
      await runtime.close();
    }
  } finally {
    await server.close();
  }
}, 15_000);

it('discovers a large catalog once per chat and honors explicit direct exposure', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pipal-mcp-'));
  const server = await serveMcp({ description: 'Look up a documentation page.\n' + '界'.repeat(8300) });
  try {
    const url = server.url + '/mcp';
    const config = await loadConfig(await writeMcpConfig(root.path, {
      docs: { url }, wiki: { url }, pinned: { url, exposure: 'direct' }
    }, ['mcp.docs', 'mcp.wiki', 'mcp.pinned']));
    const extensions = await loadMcpExtensions(config.mcpServers);
    const customSearch = { name: 'custom', tools: [{ ...extensions[0].tools![0], name: 'tool_search' }] };
    const [direct, helper] = await loadMcpExtensions([config.mcpServers[0]], [customSearch]);
    expect(direct.tools?.[0].deferred).toBeUndefined();
    expect(helper).toBeUndefined();
    const pinned = extensions.find(ext => ext.name === 'mcp.pinned')!.tools![0].name;
    const runtime = await createRuntime({ ...config, extensions, mockResponse: ctx => {
      const names = getCurrentTools(ctx.messages).map(tool => tool.name);
      expect(names).toContain(pinned);
      expect(names.filter(name => name === 'tool_search')).toHaveLength(1);
      expect(getCurrentSystemPrompt(ctx.messages)).toContain('Connected MCP servers: mcp.docs, mcp.wiki.');
      const last = ctx.messages.at(-1);
      if (last?.role === 'toolResult' && last.toolName === modelTool) return fauxAssistantMessage('Finished.');
      return fauxAssistantMessage(names.includes(modelTool) ? fauxToolCall(modelTool, { topic: 'guide' })
        : fauxToolCall('tool_search', { query: 'documentation page' }), { stopReason: 'toolUse' });
    } });
    try {
      const { id } = await runtime.create({});
      for (const prompt of ['Look up the guide.', 'Look it up again.']) {
        await runtime.submit(id, prompt, prompt);
        for await (const view of runtime.watch(id, AbortSignal.timeout(5000))) {
          if (view.status === 'running') continue;
          expect(view.status, view.error).toBe('idle');
          expect(view.messages.at(-1)?.text).toBe('Finished.');
          break;
        }
      }
      const results = (await runtime.get(id)).messages.filter(msg => msg.role === 'tool');
      expect(results.map(msg => msg.name)).toEqual(['tool_search', modelTool, modelTool]);
      expect(results.slice(1).map(msg => msg.text)).toEqual(['Documentation: guide', 'Documentation: guide']);
    } finally { await runtime.close(); }
  } finally { await server.close(); }
});

it.each([['legacy', undefined], ['stateless', 'explicit-only']] as const)('cancels an in-flight %s MCP tool call', async (_label, stateless) => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pipal-mcp-'));
  const server = await serveMcp({ holdFirstCall: true, stateless });
  try {
    const path = await writeMcpConfig(root.path, {
      docs: { url: server.url + '/mcp', protocol: stateless ? '2026-07-28' : undefined }
    });
    const config = await loadConfig(path);
    const runtime = await createRuntime({
      ...config,
      mockResponse: () => fauxAssistantMessage(fauxToolCall(modelTool, { topic: 'hold' }), { stopReason: 'toolUse' })
    }, async () => ({
      agent: { ...await loadAgent(config.agentInstructions), model: 'faux/faux-1' },
      extensions: await loadMcpExtensions(config.mcpServers)
    }));
    try {
      const { id } = await runtime.create({});
      await runtime.submit(id, 'Look up a page.', 'stop-mcp');
      const calls = () => server.requests.filter(request => request.method === 'tools/call');
      await expect.poll(calls, { timeout: 5000 }).toHaveLength(1);
      const requestId = calls()[0].id;
      expect(requestId).toBeDefined();

      await runtime.stop(id);
      await vi.waitFor(async () => {
        expect((await runtime.get(id)).status).toBe('stopped');
        expect(server.closedCallIds).toEqual([requestId]);
        expect(server.cancelledRequestIds).toEqual(stateless ? [] : [requestId]);
        expect(server.deletedSessions).toEqual(stateless ? [] : ['fixture-1', 'fixture-2']);
      }, { timeout: 5000 });
      expect(calls()).toHaveLength(1);
    } finally {
      await runtime.close();
    }
  } finally {
    await server.close();
  }
}, 15_000);

it('shares the stateless timeout across connection setup and tool execution', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pipal-mcp-'));
  let slow = false;
  const server = await serveMcp({
    stateless: 'explicit-only',
    responseDelay: method => slow && (method === 'server/discover' || method === 'tools/call') ? 650 : 0
  });
  try {
    const path = await writeMcpConfig(root.path, {
      docs: { url: server.url + '/mcp', protocol: '2026-07-28', timeout: 1 }
    });
    const config = await loadConfig(path);
    const extensions = await loadMcpExtensions(config.mcpServers);
    slow = true;
    const runtime = await createRuntime({
      ...config,
      mockResponse: ctx => ctx.messages.some(message => message.role === 'toolResult')
        ? fauxAssistantMessage('Finished.')
        : fauxAssistantMessage(fauxToolCall(modelTool, { topic: 'slow' }), { stopReason: 'toolUse' })
    }, async () => ({ agent: { ...await loadAgent(config.agentInstructions), model: 'faux/faux-1' }, extensions }));
    try {
      const { id } = await runtime.create({});
      await runtime.submit(id, 'Look up a page.', 'mcp-deadline');
      await expect.poll(async () => (await runtime.get(id)).messages.find(message => message.role === 'tool'), { timeout: 5000 })
        .toMatchObject({ name: modelTool, failed: true, text: expect.stringContaining('request timed out') });
      expect(server.requests.filter(request => request.method === 'tools/call')).toHaveLength(1);
    } finally {
      await runtime.close();
    }
  } finally {
    await server.close();
  }
}, 10_000);
