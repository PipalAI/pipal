import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { CompactionEntry, ResetEntry, type Conversation, type ConversationId, type EntryId, type EntryRecord, type Harness } from '@earendil-works/pi-durable';
import { formatMessageText } from './contracts.ts';
import { QuestionAnswer, questionsFrom } from './questions.ts';
import { Chat } from './chat.ts';
import { AttachmentMessage, ResumeMessage, messageId, resumeLabel, chatPageSize, readPages, topLevelPages } from './view.ts';

const resultLimit = 50;
const rankBatch = 1024;
const hitMarker = '\u0001';
type Titles = Map<ConversationId, string>;
type Generation = { chats?: Titles; dirty: Set<ConversationId>; detach(): void };

function excerpt(fragment: string) {
  const text = fragment.replaceAll(hitMarker, '');
  if (text.length <= 240) return text;
  // When clipping, keep the hit near the start of the sidebar preview, even after a long token.
  const start = Math.max(0, fragment.indexOf(hitMarker) - 24);
  const clip = text.slice(start, start + 238).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
  // Copy the short preview so a slice cannot keep the full FTS result alive.
  return [start > 0 ? '…' : '', clip, start + 238 < text.length ? '…' : ''].join('');
}

function hit(row: Record<string, unknown>) {
  return { snippet: excerpt(String(row.body)), messageId: String(row.message) };
}

// This derived index is rebuilt on the first search after a restart. Keeping it
// in memory avoids a second on-disk transcript and dependencies on Pi's SQL schema.
export function createTranscriptIndex(harness: Harness) {
  // FTS5 derives BM25 statistics from the entire table, even for filtered queries.
  const scopes = new Map<boolean, ReturnType<typeof createScope>>();
  return {
    search(query: string, archived = false, signal?: AbortSignal) {
      let scope = scopes.get(archived);
      if (!scope) {
        scope = createScope(harness, archived);
        scopes.set(archived, scope);
      }
      return scope.search(query, signal);
    },
    close() { for (const scope of scopes.values()) scope.close(); }
  };
}

function createScope(harness: Harness, archived: boolean) {
  const db = new DatabaseSync(':memory:');
  const schema = "CREATE VIRTUAL TABLE transcript USING fts5(body, message UNINDEXED, tokenize='porter unicode61')";
  db.exec(schema);
  // Use SQLite's Unicode tables to deduplicate query terms before Porter stemming.
  db.exec('CREATE VIRTUAL TABLE words USING fts3tokenize(unicode61)');
  const terms = db.prepare('SELECT DISTINCT token FROM words WHERE input = ?');
  const insert = db.prepare('INSERT INTO transcript (body, message) VALUES (?, ?)');
  const remove = db.prepare('DELETE FROM transcript WHERE rowid IN (SELECT value FROM json_each(?))');

  // Mapping rowid to chat in memory lets FTS rank without loading each matching message.
  const owners = new Map<number, ConversationId>();
  const best = new Map<ConversationId, { chat: ConversationId; rowid: number; rank: number }>();
  let count = 0;
  // Searches are serialized. Pass only a checkpoint per batch through node:sqlite's iterator.
  db.function('collect', (key, score) => {
    const rowid = Number(key);
    const chat = owners.get(rowid)!;
    const rank = Number(score);
    const prior = best.get(chat);
    if (!prior || rank < prior.rank || (rank === prior.rank && rowid > prior.rowid)) best.set(chat, { chat, rowid, rank });
    return ++count % rankBatch;
  });
  const matches = db.prepare('SELECT 1 FROM transcript WHERE transcript MATCH ? AND collect(rowid, rank) = 0');
  // Unary + keeps rowid out of FTS5's constraints so MATCH scans once for all winners.
  const snippets = db.prepare(`
    SELECT rowid, message,
      -- snippet() compares candidate windows for every hit. On long messages, keep
      -- that work for multi-word queries with few hits. The subquery computes
      -- highlight() once, both to count hits (one byte per marker) and to show them.
      coalesce((SELECT marked
        FROM (SELECT highlight(transcript, 0, char(1), '') AS marked WHERE octet_length(body) >= 1536)
        WHERE ? OR octet_length(marked) - octet_length(body) > 256),
        snippet(transcript, 0, char(1), '', ' … ', 16)) AS body
    FROM transcript WHERE transcript MATCH ?
      AND +rowid IN (SELECT value FROM json_each(?))
  `);
  const coverage = new Map<ConversationId, EntryId>();
  const indexedThrough = (chat: ConversationId) => coverage.get(chat) ?? 0;

  function indexEntry(rows: number[], entry: EntryRecord) {
    if (!entry.model || CompactionEntry.is(entry) || ResetEntry.is(entry)) return;
    // Attachments and resumes expose one user message. Never index extracted PDFs or the resume prompt.
    const userText = AttachmentMessage.is(entry) ? formatMessageText(entry.data.text, entry.data.attachments)
      : ResumeMessage.is(entry) ? resumeLabel : QuestionAnswer.is(entry) ? entry.data.text : undefined;
    const questions = questionsFrom(entry);
    if (questions) {
      rows.push(Number(insert.run(questions.map(q => q.question).join('\n').replaceAll(hitMarker, ' '), messageId(entry, 0)).lastInsertRowid));
      return;
    }
    for (let index = 0; index < entry.model.length; index++) {
      const message = entry.model[index];
      if (message.role !== 'user' && (message.role !== 'assistant' || userText !== undefined)) continue;
      const body = userText ?? contentText(message.content);
      if (body.trim()) rows.push(Number(insert.run(body.replaceAll(hitMarker, ' '), messageId(entry, index)).lastInsertRowid));
      if (userText !== undefined) break;
    }
  }

  // Check one page per commit so large workspaces release the commit line between pages.
  async function update(ids: ConversationId[], signal?: AbortSignal) {
    const changed = await harness.commit(async tx => {
      const pending: ConversationId[] = [];
      for (const id of ids) {
        const latest = await tx.latestEntryId(id);
        if (latest !== undefined && latest > indexedThrough(id)) pending.push(id);
      }
      return pending;
    }, context);
    for (const id of changed) {
      const conversation = await harness.conversation(id, context);
      if (conversation) await backfill(conversation, signal);
    }
  }

  async function backfill(conversation: Conversation, signal?: AbortSignal) {
    const chat = conversation.id;
    const minEntryId = (indexedThrough(chat) + 1) as EntryId;
    // A page can contain full attachments. Let serialized searches build one FTS segment per batch.
    const pages = readPages(cursor => conversation.entries({ order: 'ascending', minEntryId }, 4, cursor, context), signal);
    const rows: number[] = [];
    let last: EntryId | undefined;
    db.exec('BEGIN');
    try {
      for await (const entries of pages) {
        for (const entry of entries) {
          indexEntry(rows, entry);
          last = entry.id;
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    // Publish the row mapping only after the whole chat commits.
    for (const rowid of rows) owners.set(rowid, chat);
    if (last !== undefined) coverage.set(chat, last);
  }

  // Keep up to one page of changed IDs. Invalidate the whole generation if
  // writes overtake a refresh or the backlog exceeds one page.
  let current: Generation | undefined;
  function generation(): Generation {
    if (current) return current;
    const dirty = new Set<ConversationId>();
    const observation = harness.observeCommits({
      advance({ changes }) {
        for (const change of changes) {
          const id = change.type === 'entry' ? change.value.conversationId
            : change.type === 'conversation' ? change.value.id
            : 'record' in change && change.record.kind === Chat.definition.kind ? change.conversationId : undefined;
          if (id === undefined) continue;
          // Ignore metadata-only edits unrelated to the title or the search scope.
          if (change.type === 'document' && change.kind === 'change' && change.ops.length &&
              change.ops.every(op => op[0] !== 'r' && op[1][0] !== 'title' && op[1][0] !== 'archived')) continue;
          dirty.add(id);
          if (current?.chats && dirty.size <= chatPageSize) continue;
          current = undefined;
          observation.detach();
          return;
        }
      },
      end() { current = undefined; }
    });
    return current = { dirty, detach: () => observation.detach() };
  }

  async function search(query: string, signal?: AbortSignal): Promise<Map<ConversationId, ReturnType<typeof hit> | null>> {
    // Cold scans already yield between pages. Give queued cancellations a turn on warm searches too.
    if (current?.chats) await setImmediate();
    signal?.throwIfAborted();
    const cache = generation();
    let chats = cache.chats;
    if (!chats || cache.dirty.size) {
      const dirty = chats && cache.dirty;
      const pages = dirty ? [Array.from(dirty, id => ({ id }))] : topLevelPages(harness, signal);
      cache.chats = undefined;
      chats ??= new Map();
      let added = false;
      for await (const page of pages) {
        const ids: ConversationId[] = [];
        for (const { id } of page) {
          const meta = await harness.snapshot(Chat, id, context);
          if (meta?.archived === archived) {
            if (dirty && !chats.has(id)) {
              // Top-level scans already exclude delegated children.
              if (await harness.commit(async tx => (await tx.conversation(id))?.owner, context)) continue;
              added = true;
            }
            chats.set(id, meta.title.toLowerCase());
            ids.push(id);
          } else chats.delete(id);
        }
        if (ids.length) await update(ids, signal);
      }
      signal?.throwIfAborted();
      // A concurrent commit can touch both refreshed and skipped chats. Retry once with a full scan.
      if (dirty && current !== cache) return search(query, signal);
      // A chat that left this scope must also leave its BM25 corpus.
      const moved = new Set<ConversationId>();
      for (const id of dirty ?? coverage.keys()) if (!chats.has(id) && coverage.has(id)) moved.add(id);
      cache.dirty.clear();
      if (moved.size && moved.size === coverage.size) {
        // Reset a fully vacated index without retokenizing every deleted message or retaining its pages.
        db.exec('DROP TABLE transcript; VACUUM; ' + schema);
        owners.clear();
        coverage.clear();
      } else if (moved.size) {
        const rows: number[] = [];
        for (const [rowid, id] of owners) if (moved.has(id)) rows.push(rowid);
        remove.run(JSON.stringify(rows));
        for (const rowid of rows) owners.delete(rowid);
        for (const id of moved) coverage.delete(id);
      }
      // A new or restored chat can belong anywhere among title matches.
      if (added) chats = new Map([...chats].sort(([a], [b]) => b - a));
      cache.chats = chats;
    }
    const needle = query.toLowerCase();
    const results = new Map<ConversationId, ReturnType<typeof hit> | null>();
    for (const [id, title] of chats) {
      if (title.includes(needle)) results.set(id, null);
      if (results.size === resultLimit) break;
    }
    // JS folds newer scripts that unicode61 keeps distinct. Include the original spelling too.
    const words = /[^\p{ASCII}]/u.test(query)
      ? terms.all((query + ' ' + needle).replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')).map(row => row.token)
      : [...new Set(needle.match(/[a-z0-9]+/g))];
    if (words.length && chats.size) {
      // Untrusted query text becomes literal prefixes. FTS operators and punctuation
      // never reach the parser. Rank partial matches to handle remembered questions.
      const expression = words.map(word => `"${word}"*`).join(' OR ');
      count = 0;
      try {
        for (const _row of matches.iterate(expression)) {
          await setImmediate();
          signal?.throwIfAborted();
        }
        if (results.size < resultLimit) {
          for (const { chat } of [...best.values()].sort((a, b) => a.rank - b.rank || b.chat - a.chat)) {
            results.set(chat, null);
            if (results.size === resultLimit) break;
          }
        }
        const winners: number[] = [];
        for (const id of results.keys()) {
          const match = best.get(id);
          if (match) winners.push(match.rowid);
        }
        if (winners.length) {
          if (count >= rankBatch) {
            await setImmediate();
            signal?.throwIfAborted();
          }
          let yieldAt = performance.now() + 5;
          for (const row of snippets.iterate(Number(words.length === 1), expression, JSON.stringify(winners))) {
            results.set(owners.get(Number(row.rowid))!, hit(row));
            if (performance.now() >= yieldAt) {
              await setImmediate();
              signal?.throwIfAborted();
              yieldAt = performance.now() + 5;
            }
          }
        }
      } finally {
        best.clear();
      }
    }
    return results;
  }

  return { search, close() { current?.detach(); db.close(); } };
}
