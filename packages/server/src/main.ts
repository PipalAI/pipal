import { once } from 'node:events';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { flushCompileCache } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { getRequestListener } from '@hono/node-server';
import { createRuntime } from '@pipal/core';
import { loadAgent } from '@pipal/core/agent';
import { contains, createWorkspaceExtension } from '@pipal/core/workspace';
import { webArtifactsExtension } from '@pipal/core/web-artifacts';
import pipal from '../../../package.json' with { type: 'json' };
import { createApp } from './app.ts';
import { loadAccessToken } from './auth.ts';
import { loadConfig } from './config.ts';
import { clockExtension } from './clock.ts';
import { codemodeExtensionName, mcpToolPrefix, projectReadExtensionName } from './extension-names.ts';
import { publicWebExtension } from './public-web.ts';
import { loadExtensionModules, type ExtensionFetch } from './extensions.ts';
import { loadWorkspaceLocations } from './workspace-locations.ts';
import { openPasskeyStore, type PasskeyStore } from './passkey-store.ts';
import { checkRoutineService, supportsServiceChecks, systemDiagnosticsExtension } from './system-diagnostics.ts';
import { telegramDirectMessages, telegramRoutineNotifier } from './telegram.ts';

async function start() {
  process.umask(0o077);
  const { mcpServers, routineChannel, dmUserId, ...config } = await loadConfig();
  const routineNotifier = telegramRoutineNotifier(routineChannel);
  const dms = telegramDirectMessages(dmUserId);
  // Only the Telegram client needs the token. Local workspace commands inherit the server environment.
  delete process.env.PIPAL_TELEGRAM_BOT_TOKEN;
  const recovery = process.env.PIPAL_PASSKEY_RECOVERY === '1';
  if (recovery && config.authMode !== 'passkey') throw new Error('Passkey recovery requires server.auth = "passkey".');
  const webRoot = fileURLToPath(new URL('../../web/build/', import.meta.url));
  const web = await realpath(webRoot).catch(() => { throw new Error('Run pnpm build before starting the server.'); });
  const baseFile = await readFile(join(web, 'pipal-base-path.txt'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') throw new Error('Rebuild the web client with pnpm build before starting the server.');
    throw error;
  });
  const base = baseFile.trim();
  if (!/^\/(?:[\w-]+\/)*$/.test(base)) throw new Error('Invalid web build base path. Rebuild with pnpm build.');
  const basePath = base.slice(0, -1);
  await mkdir(config.dataDir, { mode: 0o700, recursive: true });
  const data = await realpath(config.dataDir);
  if (contains(web, data)) throw new Error('Set storage.data_dir outside the web build.');
  const extensionRoutes = new Map<string, ExtensionFetch>();
  let sandbox: CodemodeSandbox | undefined;
  const shutdown = new AbortController();
  let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  let passkeys: PasskeyStore | undefined;
  let dmPolling: Promise<void> | undefined;
  const diagnosticsEnabled = config.enabledExtensions.includes(systemDiagnosticsExtension.name);
  try {
    runtime = await createRuntime({ ...config, dataDir: data, routineNotifier, directMessenger: dms?.sender,
      routineServiceCheck: diagnosticsEnabled && supportsServiceChecks() ? checkRoutineService : undefined }, async () => {
      const agent = await loadAgent(config.agentInstructions);
      const modules = await loadExtensionModules(config.extensionModules, data);
      for (const mod of modules) if (mod.fetch) extensionRoutes.set(mod.name, mod.fetch);
      const extensions = modules.filter(mod => mod.tools?.length || mod.sections?.length).map(({ fetch, ...extension }) => extension);
      if (diagnosticsEnabled) extensions.push(systemDiagnosticsExtension);
      if (config.enabledExtensions.includes(webArtifactsExtension.name)) extensions.push(webArtifactsExtension);
      if (config.enabledExtensions.includes(clockExtension.name)) extensions.push(clockExtension);
      if (config.enabledExtensions.includes(publicWebExtension.name)) extensions.push(publicWebExtension);
      if (config.codingRoot && config.enabledExtensions.includes(projectReadExtensionName)) {
        const { createProjectReadExtension } = await import('./coding.ts');
        extensions.push(await createProjectReadExtension(config.codingRoot, data));
      }
      const project = await loadWorkspaceLocations({ ...config, dataDir: data });
      extensions.push(...project.extensions);
      if (config.workspaceRoot) extensions.push(await createWorkspaceExtension(config.workspaceRoot, data));
      if (config.enabledExtensions.includes(codemodeExtensionName)) {
        const [{ CodemodeSandbox }, { createCodemodeExtension }] = await Promise.all([
          import('@earendil-works/pi-codemode'),
          import('@earendil-works/pi-durable/codemode')
        ]);
        sandbox = new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 });
        extensions.push(createCodemodeExtension({ sandbox, models: false }));
      }
      if (mcpServers.length) {
        if (extensions.some(extension => extension.tools?.some(tool => tool.name.startsWith(mcpToolPrefix)))) {
          throw new Error('Non-MCP extensions cannot use the reserved mcp__ tool prefix when MCP is enabled.');
        }
        const { loadMcpExtensions } = await import('./mcp.ts');
        extensions.push(...await loadMcpExtensions(mcpServers, extensions));
      }
      return { agent, extensions, workspaceApproval: project.workspaceApproval };
    });
    const options = { ...config, extensionRoutes, shutdown: shutdown.signal, runtime, dataDir: data, webRoot: web, basePath };
    if (config.authMode === 'passkey') {
      passkeys = await openPasskeyStore(data, config.origin, recovery);
      app = createApp({ ...options, passkeys });
    } else app = createApp({ ...options, token: await loadAccessToken(data) });
    const server = createServer(getRequestListener(app.fetch));
    const listening = once(server, 'listening');
    server.listen(config.port, config.host);
    await listening;
    dmPolling = dms?.poll(runtime.receiveDirectMessage, shutdown.signal);
    if (config.openaiModel || runtime.chatgpt.status().connected) {
      void import('@earendil-works/pi-ai/api/openai-responses').catch(() => {});
    }
    if (config.deepseekModel) void import('@earendil-works/pi-ai/api/openai-completions').catch(() => {});
    console.info(JSON.stringify({
      event: 'ready', version: pipal.version, origin: config.origin, url: config.origin + base,
      ...(passkeys ? { passkeyCodeFile: passkeys.grant?.path } : { accessTokenFile: join(data, 'access-token') })
    }));
    const closed = once(server, 'close');
    const stop = () => {
      if (shutdown.signal.aborted) return;
      shutdown.abort();
      server.close();
      setTimeout(() => server.closeAllConnections(), 5000).unref();
    };
    void runtime.closed.then(end => {
      if (end.kind === 'failed') {
        console.error(JSON.stringify({ event: 'storage_failed' }));
        process.exitCode = 1;
        stop();
      }
    });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    flushCompileCache();
    try { await closed; }
    finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  } finally {
    shutdown.abort();
    try {
      await dmPolling;
      await app?.closeProviderLogin();
      passkeys?.close();
      await runtime?.close();
    } finally {
      await sandbox?.close();
    }
  }
}

start().catch(error => {
  console.error(error instanceof Error ? error.message : 'Failed to start Pipal.');
  process.exitCode = 1;
});
