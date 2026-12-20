import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { CompactionEntry, ResetEntry, type Conversation, type ConversationId, type EntryId, type EntryRecord, type Harness } from '@earendil-works/pi-durable';
import { formatMessageText } from './contracts.ts';
import { Chat } from './chat.ts';
import { AttachmentMessage, ResumeMessage, messageId, resumeLabel, readPages, topLevelPages } from './view.ts';

const resultLimit = 50;
const hitMarker = '\u0001';
type Titles = Map<ConversationId, string>;

function excerpt(fragment: string) {
  const text = fragment.replaceAll(hitMarker, '');
  if (text.length <= 240) return text;
  // FTS5 bounds excerpts by tokens. A single unbroken token before the hit can
  // exceed our entire display budget, so clip around the first matching token.
  const start = Math.min(text.length - 238, Math.max(0, fragment.indexOf(hitMarker) - 60));
  return (start > 0 ? '…' : '') + text.slice(start, start + 238) + (start + 238 < text.length ? '…' : '');
}

function hit(row: Record<string, unknown>) {
  return { snippet: excerpt(String(row.body)), messageId: String(row.message) };
}

// This derived index is rebuilt on the first search after a restart. Keeping it
// in memory avoids a second on-disk transcript and dependencies on Pi's SQL schema.
export function createTranscriptIndex(harness: Harness) {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE VIRTUAL TABLE transcript USING fts5(chat UNINDEXED, body, message UNINDEXED, tokenize='porter unicode61')");
  const insert = db.prepare('INSERT INTO transcript (chat, body, message) VALUES (?, ?, ?)');
  const matches = `
    SELECT chat, rowid
    FROM transcript
    WHERE transcript MATCH ? AND chat IN (SELECT value FROM json_each(?))
  `;
  const rank = 'rank, chat DESC, rowid DESC';
  const byRank = db.prepare(`${matches} ORDER BY ${rank}`);
  const titlesFirst = db.prepare(`${matches} ORDER BY chat IN (SELECT value FROM json_each(?)) DESC, ${rank}`);
  // node:sqlite binds JS numbers as REAL. FTS5 needs an integer rowid alongside MATCH.
  const singleSnippet = db.prepare(`
    SELECT message, snippet(transcript, 1, char(1), '', ' … ', 16) AS body
    FROM transcript WHERE rowid = CAST(? AS INTEGER) AND transcript MATCH ?
  `);
  // Ranking may sort thousands of matching messages. Format just the excerpt that wins for each chat.
  // Keep the rowid filter out of FTS5's constraints so it scans MATCH once for all winners.
  const snippets = db.prepare(`
    SELECT chat, message, snippet(transcript, 1, char(1), '', ' … ', 16) AS body
    FROM transcript WHERE transcript MATCH ?1
      AND CASE WHEN rowid IN (SELECT CAST(value AS INTEGER) FROM json_each(?2)) THEN 1 ELSE 0 END
  `);
  const coverage = new Map<ConversationId, EntryId>();
  const indexedThrough = (chat: ConversationId) => coverage.get(chat) ?? 0;

  function indexEntry(chat: ConversationId, entry: EntryRecord) {
    if (!entry.model || CompactionEntry.is(entry) || ResetEntry.is(entry)) return;
    // Attachments and resumes expose one user message. Never index extracted PDFs or the resume prompt.
    const userText = AttachmentMessage.is(entry) ? formatMessageText(entry.data.text, entry.data.textFiles)
      : ResumeMessage.is(entry) ? resumeLabel : undefined;
    for (let index = 0; index < entry.model.length; index++) {
      const message = entry.model[index];
      if (message.role !== 'user' && (message.role !== 'assistant' || userText !== undefined)) continue;
      const body = userText ?? contentText(message.content);
      if (body.trim()) insert.run(chat, body.replaceAll(hitMarker, ' '), messageId(entry, index));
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
    let last: EntryId | undefined;
    db.exec('BEGIN');
    try {
      for await (const entries of pages) {
        for (const entry of entries) {
          indexEntry(chat, entry);
          last = entry.id;
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (last !== undefined) coverage.set(chat, last);
  }

  // A write during a scan invalidates its destination too. Watch only while a
  // scan can be reused, and never retain whole chat documents in the index.
  let current: Map<boolean, Titles> | undefined;
  function generation() {
    if (current) return current;
    const observation = harness.observeCommits({
      advance({ changes }) {
        if (changes.some(change => change.type === 'entry' || change.type === 'conversation' ||
            ('record' in change && change.record.kind === Chat.definition.kind))) {
          current = undefined;
          observation.detach();
        }
      },
      end() { current = undefined; }
    });
    return current = new Map<boolean, Titles>();
  }

  async function search(query: string, archived = false, signal?: AbortSignal) {
    // Cold scans already yield between pages. Give queued cancellations a turn on warm searches too.
    if (current?.has(archived)) await setImmediate();
    signal?.throwIfAborted();
    const cache = generation();
    let chats = cache.get(archived);
    if (!chats) {
      chats = new Map();
      for await (const page of topLevelPages(harness, signal)) {
        const ids: ConversationId[] = [];
        for (const { id } of page) {
          const meta = await harness.snapshot(Chat, id, context);
          if (meta?.archived !== archived) continue;
          chats.set(id, meta.title.toLowerCase());
          ids.push(id);
        }
        if (ids.length) await update(ids, signal);
      }
      signal?.throwIfAborted();
      cache.set(archived, chats);
    }
    const needle = query.toLowerCase();
    const results = new Map<ConversationId, ReturnType<typeof hit> | null>();
    for (const [id, title] of chats) {
      if (title.includes(needle)) results.set(id, null);
      if (results.size === resultLimit) break;
    }
    const words = [...new Set(needle.match(/[\p{L}\p{N}\p{M}]+/gu))];
    if (words.length && chats.size) {
      // Untrusted query text becomes literal prefixes. FTS operators and punctuation
      // never reach the parser. Rank partial matches to handle remembered questions.
      const expression = words.map(word => `"${word}"*`).join(' OR ');
      // Visit title hits before the body cutoff. If titles fill the page, only look for their snippets.
      const titlesFillPage = results.size === resultLimit;
      const scope = JSON.stringify([...(titlesFillPage ? results : chats).keys()]);
      const rows = results.size && !titlesFillPage
        ? titlesFirst.iterate(expression, scope, JSON.stringify([...results.keys()]))
        : byRank.iterate(expression, scope);
      const winners = new Map<ConversationId, number>();
      for (const match of rows) {
        const id = Number(match.chat) as ConversationId;
        if (winners.has(id)) continue;
        results.set(id, null);
        winners.set(id, Number(match.rowid));
        if ((titlesFillPage ? winners : results).size === resultLimit) break;
      }
      if (winners.size === 1) {
        const [id, rowid] = winners.entries().next().value!;
        const row = singleSnippet.get(rowid, expression);
        if (row) results.set(id, hit(row));
      } else if (winners.size > 1) {
        for (const row of snippets.iterate({ 1: expression, 2: JSON.stringify([...winners.values()]) })) {
          results.set(Number(row.chat) as ConversationId, hit(row));
        }
      }
    }
    return results;
  }

  return { search, close: () => db.close() };
}
