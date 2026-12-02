import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime } from '@pipal/core';
import { loadProfiles } from '@pipal/core/profiles';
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

it('routes selected HTTP MCP tools by profile grant when another server is unavailable', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pipal-mcp-'));
  vi.stubEnv('PIPAL_TEST_MCP_TOKEN', 'fixture-token');
  const server = await serveMcp({ authorization: 'Bearer fixture-token' });
  try {
    const path = await writeMcpConfig(root.path, {
      docs: { url: server.url + '/mcp?v=1', headers: { Authorization: 'Bearer ${PIPAL_TEST_MCP_TOKEN}', 'X-Language': 'en' } },
      offline: { url: server.url + '/offline' },
      unselected: { url: server.url + '/unselected' },
      stdio: { command: 'unused-test-mcp-command' }
    }, ['mcp.docs', 'mcp.offline']);
    const config = await loadConfig(path);
    expect(config.mcpServers.map(server => server.name)).toEqual(['docs', 'offline']);
    const runtime = await createRuntime({
      ...config,
      mockResponse: ctx => {
        const prompt = ctx.messages.findLast(message => message.role === 'user');
        const granted = contentText(prompt?.content ?? '') === 'Look up two pages.';
        const offered = getCurrentTools(ctx.messages).filter(tool => tool.name.startsWith('mcp__'));
        expect(offered.map(tool => tool.name)).toEqual(granted ? [modelTool] : []);
        if (granted) expect(offered[0].description).toBe('Look up a documentation page.');
        const results = ctx.messages.filter(message => message.role === 'toolResult');
        const topic = (granted ? ['reference 1', 'missing'] : ['forbidden'])[results.length];
        return topic ? fauxAssistantMessage(fauxToolCall(modelTool, { topic }), { stopReason: 'toolUse' })
          : fauxAssistantMessage('Finished.');
      }
    }, async () => ({
      profiles: await loadProfiles(config.profilesDir, config.enabledExtensions),
      extensions: await loadMcpExtensions(config.mcpServers)
    }));
    try {
      async function run(profile: string, prompt: string) {
        const { id } = await runtime.create({ profile });
        await runtime.submit(id, prompt, 'mcp-test');
        for await (const view of runtime.watch(id, AbortSignal.timeout(5000))) {
          if (view.status === 'running') continue;
          expect(view.status, view.error).toBe('idle');
          expect(view.messages.at(-1)).toMatchObject({ role: 'assistant', text: 'Finished.' });
          return view.messages.filter(message => message.role === 'tool');
        }
        throw new Error('MCP chat did not finish.');
      }

      const results = await run('probe', 'Look up two pages.');
      expect(results.map(({ name, text, failed }) => ({ name, text, failed }))).toEqual([
        { name: modelTool, text: 'Documentation: reference 1', failed: false },
        { name: modelTool, text: 'No matching documentation page.', failed: true }
      ]);
      // Force a call even though the faux model was offered no MCP tools.
      expect(await run('plain', 'Attempt the same tool without a grant.')).toEqual([
        expect.objectContaining({ name: modelTool, failed: true })
      ]);
      expect(server.calls).toEqual([
        { name: remoteTool, arguments: { topic: 'reference 1' } },
        { name: remoteTool, arguments: { topic: 'missing' } }
      ]);
      expect(server.requests).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: '/mcp?v=1', method: 'tools/call', authorization: 'Bearer fixture-token', language: 'en' }),
        expect.objectContaining({ path: '/offline', method: 'initialize' })
      ]));
      expect(server.requests.some(request => request.path === '/unselected')).toBe(false);
    } finally {
      await runtime.close();
    }
  } finally {
    await server.close();
  }
}, 15_000);

it('notifies the MCP server when Pipal stops an in-flight tool call', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pipal-mcp-'));
  const server = await serveMcp({ holdFirstCall: true });
  try {
    const path = await writeMcpConfig(root.path, { docs: { url: server.url + '/mcp' } });
    const config = await loadConfig(path);
    const runtime = await createRuntime({
      ...config,
      mockResponse: () => fauxAssistantMessage(fauxToolCall(modelTool, { topic: 'hold' }), { stopReason: 'toolUse' })
    }, async () => ({
      profiles: await loadProfiles(config.profilesDir, config.enabledExtensions),
      extensions: await loadMcpExtensions(config.mcpServers)
    }));
    try {
      const { id } = await runtime.create({ profile: 'probe' });
      await runtime.submit(id, 'Look up a page.', 'stop-mcp');
      const calls = () => server.requests.filter(request => request.method === 'tools/call');
      await expect.poll(calls, { timeout: 5000 }).toHaveLength(1);
      const requestId = calls()[0].id;
      expect(requestId).toBeDefined();

      await runtime.stop(id);
      await vi.waitFor(async () => {
        expect((await runtime.get(id)).status).toBe('stopped');
        expect(server.cancelledRequestIds).toEqual([requestId]);
      }, { timeout: 5000 });
      expect(calls()).toHaveLength(1);
    } finally {
      await runtime.close();
    }
  } finally {
    await server.close();
  }
}, 15_000);
