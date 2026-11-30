import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

type StoredPasskey = { id: string; name: string; publicKey: Uint8Array<ArrayBuffer>; counter: number };
export const codeSeconds = 10 * 60;
export const codeDigest = (code: string) => createHash('sha256').update(code).digest();

// The runtime holds Pipal's data-directory lease for the lifetime of this store.
export async function openPasskeyStore(dataDir: string, origin: string, recovery = false) {
  const rpID = new URL(origin).hostname;
  const directory = join(dataDir, 'passkeys');
  await mkdir(directory, { mode: 0o700, recursive: true });
  const path = join(directory, 'auth.sqlite');
  const directoryStat = await lstat(directory);
  if (!directoryStat.isDirectory() || (process.platform !== 'win32' && (directoryStat.mode & 0o077) !== 0)) {
    throw new Error('Pipal passkeys require an owner-only data/passkeys directory.');
  }
  try {
    await writeFile(path, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const fileStat = await lstat(path);
  if (!fileStat.isFile() || (process.platform !== 'win32' && (fileStat.mode & 0o077) !== 0)) {
    throw new Error('Pipal passkeys require an owner-only auth.sqlite file.');
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS identity (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        rp_id TEXT NOT NULL,
        user_id BLOB NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS passkeys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        public_key BLOB NOT NULL,
        counter INTEGER NOT NULL
      ) STRICT;
    `);
    const count = () => Number(db.prepare('SELECT count(*) AS count FROM passkeys').get()!.count);
    db.prepare('INSERT OR IGNORE INTO identity VALUES (1, ?, ?)').run(rpID, randomBytes(32));
    const identity = db.prepare('SELECT rp_id, user_id FROM identity WHERE singleton = 1').get()!;
    if (identity.rp_id !== rpID && count() > 0) {
      throw new Error('server.origin changed the passkey hostname. Restore the previous hostname or move the passkey store aside and enroll again.');
    }
    if (identity.rp_id !== rpID) db.prepare('UPDATE identity SET rp_id = ? WHERE singleton = 1').run(rpID);
    const userID = new Uint8Array(identity.user_id as Uint8Array);
    const setup = count() === 0;
    if (setup && recovery) throw new Error('No passkeys are enrolled. Start without PIPAL_PASSKEY_RECOVERY to set up a passkey.');
    await rm(join(directory, 'setup-code'), { force: true });
    await rm(join(directory, 'recovery-code'), { force: true });
    let grant: { kind: 'setup' | 'recovery'; digest: Buffer; expires: number; path: string } | undefined;
    if (setup || recovery) {
      const kind = setup ? 'setup' : 'recovery';
      const code = randomBytes(32).toString('base64url');
      const codePath = join(directory, kind + '-code');
      await writeFile(codePath, code + '\n', { flag: 'wx', mode: 0o600 });
      grant = { kind, digest: codeDigest(code), expires: Date.now() + codeSeconds * 1000, path: codePath };
    }
    return {
      origin, rpID, userID, grant, count,
      close: () => db.close(),
      list() {
        return db.prepare('SELECT id, name FROM passkeys ORDER BY rowid').all() as { id: string; name: string }[];
      },
      get(id: string): StoredPasskey | undefined {
        const row = db.prepare('SELECT name, public_key, counter FROM passkeys WHERE id = ?').get(id);
        if (row) return { id, name: row.name as string, publicKey: new Uint8Array(row.public_key as Uint8Array), counter: Number(row.counter) };
      },
      add(key: StoredPasskey) {
        return db.prepare('INSERT OR IGNORE INTO passkeys VALUES (?, ?, ?, ?)')
          .run(key.id, key.name, key.publicKey, key.counter).changes === 1;
      },
      updateCounter(key: StoredPasskey, counter: number) {
        return db.prepare('UPDATE passkeys SET counter = ? WHERE id = ? AND counter = ? AND public_key = ?')
          .run(counter, key.id, key.counter, key.publicKey).changes === 1;
      },
      remove(id: string) {
        return db.prepare('DELETE FROM passkeys WHERE id = ? AND (SELECT count(*) FROM passkeys) > 1').run(id).changes === 1;
      }
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export type PasskeyStore = Awaited<ReturnType<typeof openPasskeyStore>>;
