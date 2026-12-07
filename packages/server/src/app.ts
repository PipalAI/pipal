import { isDeepStrictEqual } from 'node:util';
import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { streamSSE } from 'hono/streaming';
import { serveStatic } from '@hono/node-server/serve-static';
import { nextOccurrence, type PipalRuntime, type ConversationSnapshot, RuntimeError } from '@pipal/core';
import { attachmentCount, conversationHeartbeatMs, messageLimit, thinkingLevels, uploadLimit, workspaceLocations, type RoutineSchedule } from '@pipal/core/contracts';
import { arr, bool, int, lit, nullable, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import { createUploads } from './uploads.ts';
import { providerLogin } from './provider-login.ts';
import { cookieName, sessions, sessionSeconds } from './auth.ts';
import type { PasskeyStore } from './passkey-store.ts';
import { isPublicPasskeyPost, mountPasskeys } from './passkeys.ts';
import type { ExtensionFetch } from './extensions.ts';
import { body, boundedText, compileRequest } from './request.ts';

const loginToken = compileRequest(obj({ token: boundedText(0, 256) }));
const emptyBody = compileRequest(obj({}));
const resumeRun = compileRequest(obj({ runId: str({ pattern: '^[1-9][0-9]{0,15}$' }) }));
// The sandbox gives the preview an opaque origin without storage, cookies, popups or top-level navigation.
// default-src 'none' blocks fetches and external subresources. No directive stops WebRTC.
const artifactPreviewPolicy = "sandbox allow-scripts allow-forms allow-modals; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; worker-src blob:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

// RFC 5987 permits fewer literal characters than encodeURIComponent.
function encodedFilename(name: string) {
  return encodeURIComponent(name).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16));
}

function attachmentDisposition(name: string, fallback = name.replace(/[^a-zA-Z0-9._-]/g, '_')) {
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodedFilename(name)}`;
}

// filename* (RFC 5987) keeps the title's letters and digits in any script, joined by hyphens.
// The plain filename is an ASCII fallback. Neither can carry quotes, separators, or controls.
function webArtifactDisposition(title: string) {
  const slug = (text: string, separators: RegExp) =>
    Array.from(text.replace(separators, '-')).slice(0, 60).join('').replace(/^-+|-+$/g, '') || 'web-artifact';
  const ascii = slug(title.normalize('NFKD'), /[^a-z0-9]+/gi);
  const unicode = slug(title.normalize('NFC'), /[^\p{L}\p{M}\p{N}]+/gu);
  return attachmentDisposition(unicode + '.html', ascii + '.html');
}
const loginCallback = compileRequest(obj({ callback: boundedText(1, 8192) }));
const name = boundedText(1, 160, true);
const timezone = boundedText(1, 128, true);
// The shared UUID format checks the shape. Keep the RFC variants and special values accepted by the API.
const uuid = str({
  format: 'uuid',
  pattern: '^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$'
});
const scheduleFields = union([
  obj({ kind: lit('once'), localTime: boundedText(0, 32), timezone }),
  obj({ kind: lit('cron'), expression: boundedText(0, 128, true), timezone })
]);
const schedule = compileRequest(scheduleFields);
const routine = { name, prompt: boundedText(1, messageLimit), schedule: scheduleFields };
const createRoutine = compileRequest(obj({ ...routine, id: opt(uuid) }));
// The revision the editor loaded. Core refuses the change with 409 when the routine has changed since.
const replaceRoutine = compileRequest(obj({ ...routine, revision: opt(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })) }));
const pause = compileRequest(obj({ paused: bool() }));
// The park of the request the user decided. Core refuses the decision with 409 unless the task sleeps on it.
const workspaceDecision = compileRequest(obj({ allow: bool(), park: int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }) }));
const workspacePreferences = compileRequest(obj({
  revision: int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  enabled: arr(oneOf(workspaceLocations), { uniqueItems: true }),
  defaultLocation: nullable(oneOf(workspaceLocations)),
  defaultYolo: opt(bool())
}));
const conversationFields = {
  title: opt(name), project: opt(name), location: opt(oneOf([...workspaceLocations, 'none'] as const)),
  model: opt(name), thinkingLevel: opt(nullable(oneOf(thinkingLevels))), yolo: opt(bool())
};
const conversation = compileRequest(obj({ ...conversationFields, requestId: opt(uuid) }));
const patch = compileRequest({ ...obj({ ...conversationFields, archived: opt(bool()) }), minProperties: 1 });
const message = compileRequest(obj({
  text: str(),
  textFiles: opt(arr(obj({ name: str({ minLength: 1 }), text: str() }))),
  attachmentIds: opt(arr(uuid, { maxItems: attachmentCount, uniqueItems: true })),
  timezone: opt(timezone),
  requestId: str({ pattern: '^[a-zA-Z0-9_-]{1,128}$' })
}));

function trimConversation<T extends { title?: string; model?: string }>(input: T) {
  if (input.title !== undefined) input.title = input.title.trim();
  if (input.model !== undefined) input.model = input.model.trim();
  return input;
}

function trimSchedule(input: RoutineSchedule): RoutineSchedule {
  const timezone = input.timezone.trim();
  return input.kind === 'cron' ? { ...input, timezone, expression: input.expression.trim() } : { ...input, timezone };
}

export function createApp(options: {
  enabledExtensions?: readonly string[];
  extensionRoutes?: ReadonlyMap<string, ExtensionFetch>;
  runtime: PipalRuntime; dataDir: string; origin: string; localOrigin?: string; webRoot?: string; basePath?: string; shutdown?: AbortSignal;
} & ({ token: string; passkeys?: never } | { passkeys: PasskeyStore; token?: never })) {
  const { runtime, origin, shutdown, passkeys, basePath = '' } = options;
  const app = new Hono();
  const routes = app.basePath(basePath || '/');
  const uploads = createUploads(options.dataDir);
  const auth = sessions(passkeys ? undefined : options.token);
  const login = providerLogin(runtime.chatgpt, shutdown);
  function session(c: Context) {
    const owner = auth.signal(getCookie(c, cookieName));
    if (!owner) throw new HTTPException(401, { message: 'Sign in to Pipal.' });
    return owner;
  }
  const allowedHosts = new Set([new URL(origin).host, new URL(options.localOrigin ?? origin).host]);
  const cookieOptions = { httpOnly: true, secure: origin.startsWith('https://'), sameSite: 'Strict' as const, path: basePath + '/api/v1' };

  app.use('*', async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    if (!allowedHosts.has(new URL(c.req.url).host)) return c.json({ error: 'Unrecognized host.' }, 403);
    await next();
  });
  routes.get('/healthz', c => c.json({ ok: true }));
  const limitJson = bodyLimit({ maxSize: 128 * 1024, onError: c => c.json({ error: 'Request body exceeds 128 KiB.' }, 413) });
  const limitExtension = bodyLimit({ maxSize: 8 * 1024 * 1024, onError: c => c.json({ error: 'Extension request exceeds 8 MiB.' }, 413) });
  const limitUpload = bodyLimit({ maxSize: uploadLimit, onError: c => c.json({ error: 'Attachments must be 10 MiB or smaller.' }, 413) });
  routes.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (!['GET', 'HEAD'].includes(c.req.method) && c.req.header('Origin') !== origin) {
      return c.json({ error: 'A matching Origin is required.' }, 403);
    }
    const path = c.req.path.slice(basePath.length);
    const publicAccess = ['GET', 'HEAD'].includes(c.req.method) && path === '/api/v1/access';
    const publicLogin = c.req.method === 'POST'
      && (passkeys ? isPublicPasskeyPost(path) : path === '/api/v1/session');
    if (!publicAccess && !publicLogin) session(c);
    if (path.startsWith('/api/v1/extensions/')) return limitExtension(c, next);
    return c.req.method === 'POST' && path === '/api/v1/uploads' ? limitUpload(c, next) : limitJson(c, next);
  });
  const api = routes.basePath('/api/v1');
  if (passkeys) mountPasskeys(api, passkeys, auth, session, cookieOptions);
  else {
    api.get('/access', c => c.json({ mode: 'token' }));
    api.post('/session', async c => {
      const { token } = await body(c, loginToken);
      const id = auth.login(token);
      if (!id) return c.json({ error: 'Invalid access token.' }, 401);
      setCookie(c, cookieName, id, { ...cookieOptions, maxAge: sessionSeconds });
      return c.json({ ok: true });
    });
  }
  api.delete('/session', c => {
    auth.end(getCookie(c, cookieName));
    deleteCookie(c, cookieName, cookieOptions);
    return c.json({ ok: true });
  });
  const provider = api.basePath('/providers/openai');
  provider.get('/status', c => c.json(login.status(session(c))));
  provider.post('/login', async c => {
    await body(c, emptyBody);
    return c.json(login.start(session(c)), 202);
  });
  provider.post('/login/:id/callback', async c => {
    const { callback } = await body(c, loginCallback);
    return c.json(login.callback(session(c), c.req.param('id'), callback), 202);
  });
  provider.delete('/login/:id', async c => {
    await login.cancel(session(c), c.req.param('id'));
    return c.json({ ok: true });
  });
  provider.delete('/connection', async c => c.json(await login.unlink(session(c))));
  api.post('/uploads', async c => {
    const info = await uploads.save(c.req.header('X-Filename'), c.req.header('Content-Type'), Buffer.from(await c.req.arrayBuffer()));
    return c.json(info, 201);
  });
  api.get('/uploads/:id', async c => {
    const info = await uploads.metadata(c.req.param('id'));
    c.header('Content-Type', info.mimeType);
    c.header('Content-Length', String(info.size));
    c.header('Content-Security-Policy', "sandbox; default-src 'none'");
    c.header('Content-Disposition', "inline; filename*=UTF-8''" + encodedFilename(info.name));
    if (c.req.method === 'HEAD') return c.body(null);
    return c.body((await uploads.original(info)).stream());
  });
  const enabledExtensions = options.enabledExtensions ?? Array.from(options.extensionRoutes?.keys() ?? []);
  api.get('/extensions', c => {
    const unavailable = runtime.unavailableWorkspaceExtensions;
    return c.json(enabledExtensions.filter(name => !unavailable?.includes(name)));
  });
  api.all('/extensions/:name/*', async c => {
    const handler = options.extensionRoutes?.get(c.req.param('name'));
    if (!handler) return c.json({ error: 'Extension is disabled.' }, 404);
    const path = c.req.path.slice(basePath.length).replace(/^\/api\/v1\/extensions\/[^/]+/, '');
    const request = new Request(c.req.raw);
    request.headers.delete('Cookie');
    request.headers.delete('Authorization');
    const response = await handler(request, path);
    if (!response.headers.has('Content-Security-Policy')) c.header('Content-Security-Policy', "sandbox; default-src 'none'");
    return c.newResponse(response.body, response);
  });
  api.get('/models', c => c.json(runtime.models));
  api.get('/agent', c => c.json(runtime.agent));
  api.get('/settings/workspace', c => {
    const settings = runtime.workspaceSettings;
    if (!settings) throw new RuntimeError(404, 'Project workspace settings are unavailable.');
    return c.json(settings);
  });
  api.put('/settings/workspace', async c => c.json(await runtime.setWorkspaceSettings(await body(c, workspacePreferences))));
  api.get('/conversations', async c => c.json(await runtime.list()));
  api.get('/conversations/awaiting-approval', async c => c.json(await runtime.waitingForApproval()));
  api.post('/conversations', async c => {
    const { requestId, ...input } = await body(c, conversation);
    return c.json(await runtime.create(trimConversation(input), requestId), 201);
  });
  api.get('/conversations/search', async c => {
    const query = c.req.query('q') ?? '';
    const archived = c.req.query('archived') ?? 'false';
    if (archived !== 'true' && archived !== 'false') return c.json({ error: 'Invalid archive filter.' }, 400);
    return c.json({ results: await runtime.search(query, archived === 'true') });
  });
  api.get('/conversations/:id', async c => c.json(await runtime.get(c.req.param('id'))));
  api.get('/routines', async c => c.json(await runtime.routines.listAll()));
  api.post('/routines/preview', async c => c.json({ nextRunAt: nextOccurrence(trimSchedule(await body(c, schedule)), Date.now()) }));
  const routines = api.basePath('/conversations/:id/routines');
  routines.get('/', async c => c.json(await runtime.routines.list(c.req.param('id'))));
  routines.post('/', async c => {
    const { id, name, prompt, schedule } = await body(c, createRoutine);
    return c.json(await runtime.routines.create(c.req.param('id'), { name: name.trim(), prompt, schedule: trimSchedule(schedule) }, id), 201);
  });
  routines.put('/:routine', async c => {
    const { revision, name, prompt, schedule } = await body(c, replaceRoutine);
    return c.json(await runtime.routines.edit(c.req.param('id'), c.req.param('routine'), { name: name.trim(), prompt, schedule: trimSchedule(schedule) }, revision));
  });
  routines.patch('/:routine', async c => {
    const { paused } = await body(c, pause);
    return c.json(await runtime.routines.setPaused(c.req.param('id'), c.req.param('routine'), paused));
  });
  routines.delete('/:routine', async c => {
    await runtime.routines.remove(c.req.param('id'), c.req.param('routine'));
    return c.json({ ok: true });
  });
  api.get('/conversations/:id/session-info', async c => c.json(await runtime.sessionInfo(c.req.param('id'))));
  api.patch('/conversations/:id', async c => c.json(await runtime.configure(c.req.param('id'), trimConversation(await body(c, patch)))));
  api.get('/conversations/:id/history', async c => c.json(await runtime.history(c.req.param('id'), Number(c.req.query('before')))));
  api.get('/conversations/:id/artifacts/:artifactId/preview', async c => {
    if (c.req.header('Sec-Fetch-Dest') !== 'iframe' || c.req.header('Sec-Fetch-Site') !== 'same-origin') {
      throw new HTTPException(403, { message: 'Open this preview from its Pipal conversation.' });
    }
    const { html } = await runtime.webArtifact(c.req.param('id'), c.req.param('artifactId'));
    c.header('Content-Security-Policy', artifactPreviewPolicy);
    c.header('X-Frame-Options', 'SAMEORIGIN');
    c.header('X-DNS-Prefetch-Control', 'off');
    return c.html(html);
  });
  api.get('/conversations/:id/artifacts/:artifactId/download', async c => {
    const artifact = await runtime.downloadArtifact(c.req.param('id'), c.req.param('artifactId'));
    if ('base64' in artifact) {
      c.header('Content-Disposition', attachmentDisposition(artifact.title));
      c.header('Content-Type', 'application/octet-stream');
      return c.body(Buffer.from(artifact.base64, 'base64'));
    }
    c.header('Content-Disposition', webArtifactDisposition(artifact.title));
    return c.text(artifact.html);
  });
  api.post('/conversations/:id/messages', async c => {
    const { text, requestId, attachmentIds, textFiles, timezone } = await body(c, message);
    const files = attachmentIds?.length ? { ids: attachmentIds, prepare: (vision: boolean) => uploads.prepare(attachmentIds, vision) } : undefined;
    return c.json(await runtime.submit(c.req.param('id'), text, requestId, files, textFiles, timezone?.trim()), 202);
  });
  api.post('/conversations/:id/workspace-approvals/:task', async c => {
    const { allow, park } = await body(c, workspaceDecision);
    await runtime.approveWorkspace(c.req.param('id'), c.req.param('task'), allow, park);
    return c.json({ ok: true });
  });
  api.post('/conversations/:id/delegations/:child/cancel', async c => {
    await runtime.cancelDelegation(c.req.param('id'), c.req.param('child'));
    return c.json({ ok: true });
  });
  api.post('/conversations/:id/stop', async c => {
    await runtime.stop(c.req.param('id'), c.req.query('runId'));
    return c.json({ ok: true }, 202);
  });
  api.post('/conversations/:id/resume', async c => {
    const { runId } = await body(c, resumeRun);
    return c.json(await runtime.resume(c.req.param('id'), runId), 202);
  });
  api.get('/conversations/:id/events', async c => {
    const id = c.req.param('id');
    // Hono dispatches HEAD to GET and discards the body. Avoid leaving a watch without a reader.
    if (c.req.method === 'HEAD') {
      await runtime.get(id);
      return c.body(null, 200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
    }
    const owner = session(c);
    const disconnect = new AbortController();
    const signals = [disconnect.signal, c.req.raw.signal, owner];
    if (shutdown) signals.push(shutdown);
    const signal = AbortSignal.any(signals);
    const snapshots = runtime.watch(id, signal);
    // Open the watch before sending headers so a missing conversation still returns 404.
    const delta = c.req.query('delta') === '1';
    const compact = c.req.query('compact') === '1';
    let update = await snapshots.next();

    type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
    type Path = (string | number)[];
    type Edit = ['set', Path, Json] | ['delete', Path] | ['slice', Path, number, number, string | Json[]];
    function diff(before: Json, after: Json, edits: Edit[], path: Path = []) {
      if (before === after) return;
      if (typeof before === 'string' && typeof after === 'string' && before.length >= 32) {
        // Try one suffix for a rolling output tail. Compare the entire overlap before reusing it.
        const start = after.startsWith(before) ? 0
          : before.indexOf(after.slice(0, 32), Math.max(0, before.length - after.length));
        if (start >= 0 && before.length - start >= 32 && after.startsWith(before.slice(start))) {
          edits.push(['slice', path, start, before.length, after.slice(before.length - start)]);
          return;
        }
      }
      if (Array.isArray(before) && Array.isArray(after)) {
        if (!before.length && !after.length) return;
        if (path.length === 1 && path[0] === 'messages') {
          // Committed windows generally append entries, or drop a prefix and append.
          const start = after.length ? before.findIndex(message => isDeepStrictEqual(message, after[0])) : -1;
          if (start >= 0) {
            let kept = 1;
            while (start + kept < before.length && kept < after.length &&
              isDeepStrictEqual(before[start + kept], after[kept])) kept++;
            if (start !== 0 || kept !== before.length || kept !== after.length) {
              edits.push(['slice', path, start, start + kept, after.slice(kept)]);
            }
            return;
          }
        } else if (before.length === after.length) {
          before.forEach((value, index) => diff(value, after[index], edits, [...path, index]));
          return;
        }
      } else if (before && after && typeof before === 'object' && typeof after === 'object' &&
        !Array.isArray(before) && !Array.isArray(after)) {
        for (const key of Object.keys(before)) {
          if (!Object.hasOwn(after, key)) edits.push(['delete', [...path, key]]);
        }
        for (const [key, value] of Object.entries(after)) {
          if (Object.hasOwn(before, key)) diff(before[key], value, edits, [...path, key]);
          else edits.push(['set', [...path, key], value]);
        }
        return;
      }
      edits.push(['set', path, after]);
    }

    c.header('X-Accel-Buffering', 'no');
    const response = streamSSE(c, async stream => {
      stream.onAbort(() => disconnect.abort());
      const abortStream = () => stream.abort();
      // Release any blocked writes immediately on logout, session expiry or host shutdown.
      signal.addEventListener('abort', abortStream, { once: true });
      const heartbeat = setTimeout(async () => {
        await stream.write(delta ? 'event: ping\ndata: {}\n\n' : ': heartbeat\n\n');
        if (!signal.aborted) heartbeat.refresh();
      }, conversationHeartbeatMs);
      try {
        if (signal.aborted) return abortStream();
        let previousMessages: ConversationSnapshot['messages'] | undefined;
        let previous: { [key: string]: Json } | undefined;
        let revision = 0;
        while (!update.done && !signal.aborted) {
          const reused = previousMessages === update.value.messages;
          let event = 'snapshot';
          let data: string | undefined;
          if (delta) {
            // The watch yields the public projection, including approvals and artifact redaction.
            // Diff its JSON representation. A reused committed window is already serialized.
            const snapshot: NonNullable<typeof previous> = JSON.parse(JSON.stringify(
              reused ? { ...update.value, messages: undefined } : update.value));
            if (previous && reused) snapshot.messages = previous.messages;
            if (previous) {
              const edits: Edit[] = [];
              diff(previous, snapshot, edits);
              if (edits.length) {
                event = 'delta';
                data = JSON.stringify({ version: 1, revision: ++revision, edits });
              }
            } else data = JSON.stringify({ version: 1, snapshot });
            previous = snapshot;
          } else {
            if (compact && reused) event = 'update';
            const snapshot = event === 'update' ? { ...update.value, messages: undefined } : update.value;
            data = JSON.stringify({ version: 1, snapshot });
          }
          // JSON escapes CR and LF, so the frame fits on one SSE data line.
          if (data !== undefined) await stream.write('event: ' + event + '\ndata: ' + data + '\n\n');
          previousMessages = update.value.messages;
          update = await snapshots.next();
        }
      } catch {
        if (!signal.aborted) await stream.writeSSE({ event: 'resync', data: '{"version":1}' });
      } finally {
        clearTimeout(heartbeat);
        signal.removeEventListener('abort', abortStream);
        disconnect.abort();
        await snapshots.return(undefined);
      }
    });
    response.headers.set('Cache-Control', 'no-store');
    return response;
  });
  routes.all('/api/*', c => c.json({ error: 'Unknown endpoint.' }, 404));
  if (options.webRoot) {
    if (basePath) app.get(basePath, c => c.redirect(basePath + '/' + new URL(c.req.url).search, 308));
    routes.use('/*', async (c, next) => {
      await next();
      if (c.res.ok) {
        // Hono adds Vary only when it chooses a compressed file.
        if (!c.res.headers.has('Vary')) c.header('Vary', 'Accept-Encoding');
        // Vite writes its content-hashed bundles under /assets/.
        c.header('Cache-Control', c.req.path.startsWith(basePath + '/assets/')
          ? 'public, max-age=31536000, immutable' : 'no-cache');
      }
    });
    routes.get('/chats/:id', serveStatic({ root: options.webRoot, precompressed: true, path: 'index.html' }));
    routes.use('/*', serveStatic({ root: options.webRoot, precompressed: true, rewriteRequestPath: path => path.slice(basePath.length) }));
  }
  app.notFound(c => c.json({ error: 'Not found.' }, 404));
  app.onError((error, c) => {
    if (error instanceof RuntimeError) return c.json({ error: error.message, code: error.code }, error.status);
    if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
    console.error(JSON.stringify({ event: 'request_failed', method: c.req.method }));
    return c.json({ error: 'Internal server error.' }, 500);
  });
  return Object.assign(app, { closeProviderLogin: login.close });
}
