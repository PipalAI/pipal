import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ConversationId, DocumentId, Seq } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { expect, it } from 'vitest';

it('reads each Pi checkpoint and its deltas while another connection holds the write lock', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pipal-sqlite-'));
  const path = join(root.path, 'test.sqlite');
  const storage = await openNodeSqliteStorage(path, { prefix: 'chat_', busyTimeoutMs: 0 });
  try {
    const conversationId = await storage.mintId<ConversationId>();
    const id = await storage.mintId<DocumentId>();
    const seq: Seq[] = [];
    const result = await storage.commit([
      [{ type: 'conversation', value: { id: conversationId } }, {
        type: 'document.create',
        record: { id, kind: 'test', scope: { kind: 'conversation', conversationId }, history: 'rewindable', fork: 'asOf' },
        content: { kind: 'base', version: 1, value: { text: 'a' } }
      }],
      [{ type: 'document.change', id, content: { kind: 'delta', version: 1, ops: [['a', ['text'], 'b']] } }],
      [{ type: 'document.change', id, content: { kind: 'base', version: 2, value: { text: 'c' } } }],
      [{ type: 'document.change', id, content: { kind: 'delta', version: 2, ops: [['a', ['text'], 'd']] } }]
    ], (i, revision) => { seq[i] = revision; }, BACKGROUND_CONTEXT);
    expect(result.kind).toBe('stored');

    using writer = new DatabaseSync(path);
    writer.exec('BEGIN IMMEDIATE');
    const read = (at: Seq | 'current') => storage.document(id, at, BACKGROUND_CONTEXT);
    expect(await read(seq[1]!)).toMatchObject({ value: { text: 'ab' }, version: 1, deltasSinceBase: 1 });
    expect(await read(seq[2]!)).toMatchObject({ value: { text: 'c' }, version: 2, deltasSinceBase: 0 });
    expect(await read('current')).toMatchObject({ value: { text: 'cd' }, version: 2, deltasSinceBase: 1 });
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
});
