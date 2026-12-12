import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { defineMiddleware } from 'hono/handler';
import { uploadLimit } from '@pipal/core/contracts';
import { isPublicPasskeyPost } from './passkeys.ts';

export function hostGuard(origin: string, localOrigin = origin) {
  const allowedHosts = new Set([new URL(origin).host, new URL(localOrigin).host]);
  return defineMiddleware(async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    if (!allowedHosts.has(new URL(c.req.url).host)) return c.json({ error: 'Unrecognized host.' }, 403);
    await next();
  });
}

export function apiGuard({ origin, basePath, passkeyAuth, session }: {
  origin: string; basePath: string; passkeyAuth: boolean; session: (c: Context) => AbortSignal;
}) {
  const limitJson = bodyLimit({ maxSize: 128 * 1024, onError: c => c.json({ error: 'Request body exceeds 128 KiB.' }, 413) });
  const limitExtension = bodyLimit({ maxSize: 8 * 1024 * 1024, onError: c => c.json({ error: 'Extension request exceeds 8 MiB.' }, 413) });
  const limitUpload = bodyLimit({ maxSize: uploadLimit, onError: c => c.json({ error: 'Attachments must be 10 MiB or smaller.' }, 413) });
  return defineMiddleware(async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const read = c.req.method === 'GET' || c.req.method === 'HEAD';
    if (!read && c.req.header('Origin') !== origin) {
      return c.json({ error: 'A matching Origin is required.' }, 403);
    }
    const path = c.req.path.slice(basePath.length);
    const publicAccess = read && path === '/api/v1/access';
    const publicLogin = c.req.method === 'POST'
      && (passkeyAuth ? isPublicPasskeyPost(path) : path === '/api/v1/session');
    if (!publicAccess && !publicLogin) session(c);
    if (path.startsWith('/api/v1/extensions/')) return limitExtension(c, next);
    return c.req.method === 'POST' && path === '/api/v1/uploads' ? limitUpload(c, next) : limitJson(c, next);
  });
}
