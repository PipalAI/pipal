import { Hono, type Context } from 'hono';
import { compress } from 'hono/compress';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { serveStatic } from '@hono/node-server/serve-static';
import { type PipalRuntime, RuntimeError } from '@pipal/core';
import { questionAnswerLimit, thinkingLevels, workspaceLocations } from '@pipal/core/contracts';
import { arr, bool, int, nullable, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import { createUploads } from './uploads.ts';
import { providerLogin } from './provider-login.ts';
import { cookieName, sessions, sessionSeconds } from './auth.ts';
import type { PasskeyStore } from './passkey-store.ts';
import { mountPasskeys } from './passkeys.ts';
import type { ExtensionFetch } from './extensions.ts';
import { body, boundedText, compileRequest, expectedModel, uuid, workspaceRevision } from './request.ts';
import { mountRoutines } from './routine-routes.ts';
import { hostGuard, apiGuard } from './request-guards.ts';
import { conversationEvents } from './conversation-events.ts';

// Hono needs a byte length to skip compression below its 1 KiB threshold.
function jsonBody(c: Context, value: object) {
  const body = Buffer.from(JSON.stringify(value));
  return c.body(body, 200, { 'Content-Type': 'application/json', 'Content-Length': String(body.length) });
}

const loginToken = compileRequest(obj({ token: boundedText(0, 256) }));
const taskId = str({ pattern: '^[1-9][0-9]{0,15}$' });
const cancelAssignment = compileRequest(obj({ assignmentId: taskId }));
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
const startLogin = compileRequest(obj({ profile: opt(nullable(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }))) }));
const loginCallback = compileRequest(obj({ callback: boundedText(1, 8192) }));
const name = boundedText(1, 160, true);
const resumeRun = compileRequest(obj({ runId: taskId, expectedModel }));
const timezone = boundedText(1, 128, true);
const answer = compileRequest(obj({
  questionId: str({ pattern: '^[1-9][0-9]{0,15}\\.0$' }),
  answers: arr(union([int({ minimum: 1, maximum: 4 }), boundedText(1, questionAnswerLimit)]), { minItems: 1, maxItems: 3 }),
  expectedModel, workspaceRevision, timezone: opt(timezone)
}));
// The park of the request the user decided. Core refuses the decision with 409 unless the task sleeps on it.
const workspaceDecision = compileRequest(obj({ allow: bool(), park: int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) }));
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
const conversation = compileRequest(obj({
  ...conversationFields, autoTitle: opt(bool()), requestId: opt(uuid),
  firstMessage: opt(obj({ text: str(), timezone: opt(timezone), allowQuestions: opt(bool()) }))
}));
const patch = compileRequest({ ...obj({ ...conversationFields, workspaceRevision, expectedModel, archived: opt(bool()), pinned: opt(bool()) }), minProperties: 1 });
const message = compileRequest(obj({
  workspaceRevision, expectedModel, steerId: opt(taskId), allowQuestions: opt(bool()),
  text: str(),
  attachments: opt(arr(union([uuid, obj({ name: str({ minLength: 1 }), text: str() })]))),
  timezone: opt(timezone),
  requestId: str({ pattern: '^[a-zA-Z0-9_-]{1,128}$' })
}));

function trimConversation<T extends { title?: string; model?: string }>(input: T) {
  if (input.title !== undefined) input.title = input.title.trim();
  if (input.model !== undefined) input.model = input.model.trim();
  return input;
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
  const cookieOptions = { httpOnly: true, secure: origin.startsWith('https://'), sameSite: 'Strict' as const, path: basePath + '/api/v1' };

  app.use('*', hostGuard(origin, options.localOrigin));
  routes.get('/healthz', c => c.json({ ok: true }));
  routes.use('/api/*', apiGuard({ origin, basePath, passkeyAuth: !!passkeys, session }));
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
  api.get('/providers/opencode-go/usage', async c => c.json(await runtime.goUsage()));
  const provider = api.basePath('/providers/openai');
  provider.get('/status', c => c.json(login.status(session(c))));
  provider.post('/login', async c => {
    const { profile } = await body(c, startLogin);
    return c.json(login.start(session(c), profile), 202);
  });
  provider.post('/login/:id/callback', async c => {
    const { callback } = await body(c, loginCallback);
    return c.json(login.callback(session(c), c.req.param('id'), callback), 202);
  });
  provider.delete('/login/:id', async c => {
    await login.cancel(session(c), c.req.param('id'));
    return c.json({ ok: true });
  });
  provider.delete('/profiles/:id', async c => c.json(await login.unlink(session(c), Number(c.req.param('id')))));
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
  api.get('/models', compress(), c => jsonBody(c, runtime.models));
  api.get('/agent', c => c.json(runtime.agent));
  api.get('/settings/workspace', c => {
    const settings = runtime.workspaceSettings;
    if (!settings) throw new RuntimeError(404, 'Project workspace settings are unavailable.');
    return c.json(settings);
  });
  api.put('/settings/workspace', async c => c.json(await runtime.setWorkspaceSettings(await body(c, workspacePreferences))));
  api.get('/conversations', compress(), async c => jsonBody(c, await runtime.list(c.req.raw.signal)));
  api.get('/conversations/awaiting-approval', async c => c.json(await runtime.waitingForApproval()));
  api.post('/conversations', async c => {
    const { requestId, firstMessage, ...input } = await body(c, conversation);
    trimConversation(input);
    if (!firstMessage) return c.json(await runtime.create(input, requestId), 201);
    if (!requestId) throw new RuntimeError(400, 'Supply a request ID for the first message.');
    return c.json(await runtime.submit(input, firstMessage.text, requestId.toLowerCase(), { timezone: firstMessage.timezone, allowQuestions: firstMessage.allowQuestions }), 201);
  });
  api.get('/conversations/search', compress(), async c => {
    const query = c.req.query('q') ?? '';
    const archived = c.req.query('archived') ?? 'false';
    if (archived !== 'true' && archived !== 'false') return c.json({ error: 'Invalid archive filter.' }, 400);
    return jsonBody(c, { results: await runtime.search(query, archived === 'true', c.req.raw.signal) });
  });
  const chat = api.basePath('/conversations/:id');
  chat.get('/', compress(), async c => jsonBody(c, await runtime.get(c.req.param('id'))));
  mountRoutines(api, runtime);
  chat.get('/session-info', async c => c.json(await runtime.sessionInfo(c.req.param('id'), c.req.raw.signal)));
  chat.patch('/', async c => {
    const configure = c.req.query('summary') === '1' ? runtime.configureSummary : runtime.configure;
    return c.json(await configure(c.req.param('id'), trimConversation(await body(c, patch))));
  });
  chat.get('/history', compress(), async c => {
    const { before, from, around } = c.req.query();
    return jsonBody(c, await runtime.history(c.req.param('id'), Number(before), {
      from: from === undefined ? undefined : Number(from), around: around === undefined ? undefined : Number(around)
    }));
  });
  chat.get('/artifacts/:artifactId/preview', async c => {
    if (c.req.header('Sec-Fetch-Dest') !== 'iframe' || c.req.header('Sec-Fetch-Site') !== 'same-origin') {
      throw new HTTPException(403, { message: 'Open this preview from its Pipal conversation.' });
    }
    const { html } = await runtime.webArtifact(c.req.param('id'), c.req.param('artifactId'));
    c.header('Content-Security-Policy', artifactPreviewPolicy);
    c.header('X-Frame-Options', 'SAMEORIGIN');
    c.header('X-DNS-Prefetch-Control', 'off');
    return c.html(html);
  });
  chat.get('/artifacts/:artifactId/download', async c => {
    const artifact = await runtime.downloadArtifact(c.req.param('id'), c.req.param('artifactId'));
    if ('base64' in artifact) {
      c.header('Content-Disposition', attachmentDisposition(artifact.title));
      c.header('Content-Type', 'application/octet-stream');
      return c.body(Buffer.from(artifact.base64, 'base64'));
    }
    c.header('Content-Disposition', webArtifactDisposition(artifact.title));
    return c.text(artifact.html);
  });
  chat.post('/messages', async c => {
    const { text, requestId, ...options } = await body(c, message);
    return c.json(await runtime.submit(c.req.param('id'), text, requestId, { ...options, prepare: uploads.prepare }), 202);
  });
  chat.post('/answers', async c => {
    const { questionId, answers, ...options } = await body(c, answer);
    return c.json(await runtime.answer(c.req.param('id'), { questionId, answers }, options), 202);
  });
  chat.delete('/steering/:submission', async c => {
    await runtime.removeSteer(c.req.param('id'), c.req.param('submission'));
    return c.json({ ok: true });
  });
  chat.post('/workspace-approvals/:task', async c => {
    const { allow, park } = await body(c, workspaceDecision);
    await runtime.approveWorkspace(c.req.param('id'), c.req.param('task'), allow, park);
    return c.json({ ok: true });
  });
  chat.post('/delegations/:child/cancel', async c => {
    const { assignmentId } = await body(c, cancelAssignment);
    await runtime.cancelDelegation(c.req.param('id'), c.req.param('child'), assignmentId);
    return c.json({ ok: true });
  });
  chat.post('/stop', async c => {
    await runtime.stop(c.req.param('id'), c.req.query('runId'));
    return c.json({ ok: true }, 202);
  });
  chat.post('/resume', async c => {
    const { runId, expectedModel } = await body(c, resumeRun);
    return c.json(await runtime.resume(c.req.param('id'), runId, expectedModel), 202);
  });
  chat.get('/events', conversationEvents(runtime, session, shutdown));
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
    // Hono wraps a non-Error disconnect reason as the error's cause.
    const { signal } = c.req.raw;
    if (signal.aborted && (error === signal.reason || error.cause === signal.reason)) return new Response(null, { status: 499 });
    if (error instanceof RuntimeError) return c.json({ error: error.message, code: error.code }, error.status);
    if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
    console.error(JSON.stringify({ event: 'request_failed', method: c.req.method }));
    return c.json({ error: 'Internal server error.' }, 500);
  });
  return Object.assign(app, { closeProviderLogin: login.close });
}
