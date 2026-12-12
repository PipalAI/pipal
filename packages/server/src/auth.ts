import { hash, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function loadAccessToken(dataDir: string) {
  const path = join(dataDir, 'access-token');
  try {
    await writeFile(path, randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  await using handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const info = await handle.stat();
  if (!info.isFile() || info.nlink !== 1 || info.size > 256 || (info.mode & 0o077)) {
    throw new Error('Use a private regular access-token file with permissions 0600.');
  }
  const token = (await handle.readFile('utf8')).trim();
  if (!/^[\w-]{43}$/.test(token)) throw new Error('Invalid access-token file. Move it aside while Pipal is stopped to generate a new token.');
  return token;
}

export const sessionSeconds = 12 * 60 * 60;
export const cookieName = 'pipal_session';
export const tokenDigest = (value: string) => hash('sha256', value, 'buffer');

export function sessions(accessToken?: string) {
  const valid = new Map<string, {
    controller: AbortController; expires: number; timer: NodeJS.Timeout; credential?: string
  }>();
  const key = accessToken === undefined ? undefined : tokenDigest(accessToken);

  function end(id?: string) {
    if (!id) return;
    const value = valid.get(id);
    if (!value) return;
    valid.delete(id);
    clearTimeout(value.timer);
    value.controller.abort();
  }

  function signal(id?: string) {
    const value = id ? valid.get(id) : undefined;
    if (value && value.expires > Date.now()) return value.controller.signal;
    end(id);
  }

  function issue(credential?: string) {
    // A single-user host retains at most 32 browser sessions.
    if (valid.size >= 32) end(valid.keys().next().value);
    const id = randomBytes(32).toString('base64url');
    const timer = setTimeout(() => end(id), sessionSeconds * 1000).unref();
    valid.set(id, { controller: new AbortController(), expires: Date.now() + sessionSeconds * 1000, timer, credential });
    return id;
  }

  return {
    login(token: string) {
      if (key && timingSafeEqual(key, tokenDigest(token))) return issue();
    },
    revoke(credential?: string) {
      for (const [id, value] of valid) {
        if (credential === undefined || credential === value.credential) end(id);
      }
    },
    issue, signal, end
  };
}
