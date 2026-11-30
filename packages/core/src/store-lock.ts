import { mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** An exclusive transaction on a dedicated local SQLite file acts as a process lease.
 * SQLite and the OS release it when the connection or process dies. Never unlink it.
 */
export function acquireStoreLock(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32' && (statSync(dataDir).mode & 0o077)) {
    throw new Error('Restrict storage.data_dir permissions to 0700.');
  }
  const db = new DatabaseSync(join(dataDir, 'owner.sqlite'));
  try {
    db.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    db.close();
    if (error instanceof Error && /database is locked/i.test(error.message)) {
      throw new Error('Another Pipal process owns this data directory.', { cause: error });
    }
    throw error;
  }
  return () => { if (db.isOpen) db.close(); };
}
