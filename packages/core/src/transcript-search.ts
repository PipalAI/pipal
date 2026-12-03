import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { CompactionEntry, ResetEntry, type Conversation, type EntryId, type EntryRecord } from '@earendil-works/pi-durable';
import { formatMessageText, type ConversationSearchResult, type ConversationSummary } from './contracts.ts';
import { AttachmentMessage, ResumeMessage, resumeLabel } from './view.ts';

const resultLimit = 50;
const hitMarker = '\u0001';

function excerpt(fragment: string) {
  const text = fragment.replaceAll(hitMarker, '');
  if (text.length <= 240) return text;
  // FTS5 bounds excerpts by tokens. A single unbroken token before the hit can
  // exceed our entire display budget, so clip around the first matching token.
  const start = Math.min(text.length - 238, Math.max(0, fragment.indexOf(hitMarker) - 60));
  return (start > 0 ? '…' : '') + text.slice(start, start + 238) + (start + 238 < text.length ? '…' : '');
}

function searchableText(entry: EntryRecord): string[] {
  // Attachment model input can contain extracted PDF pages and image bytes. Index
  // only the user-facing message, including its expandable text files.
  if (AttachmentMessage.is(entry)) {
    return [formatMessageText(entry.data.text, entry.data.textFiles)];
  }
  if (ResumeMessage.is(entry)) return [resumeLabel];
  if (CompactionEntry.is(entry) || ResetEntry.is(entry)) return [];
  return (entry.model ?? [])
    .filter(message => message.role === 'user' || message.role === 'assistant')
    .map(message => contentText(message.content));
}

// This derived index is rebuilt on the first search after a restart. Keeping it
// in memory avoids a second on-disk transcript and dependencies on Pi's SQL schema.
export function createTranscriptIndex() {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE VIRTUAL TABLE transcript USING fts5(chat UNINDEXED, body, tokenize='porter unicode61')");
  const insert = db.prepare('INSERT INTO transcript (chat, body) VALUES (?, ?)');
  const matches = db.prepare(`
    SELECT chat, rowid
    FROM transcript
    WHERE transcript MATCH ? AND chat IN (SELECT value FROM json_each(?))
    ORDER BY rank, CAST(chat AS INTEGER) DESC, rowid DESC
  `);
  // node:sqlite binds JS numbers as REAL. FTS5 needs an integer rowid alongside MATCH.
  const singleSnippet = db.prepare(`
    SELECT snippet(transcript, 1, char(1), '', ' … ', 16) AS body
    FROM transcript WHERE rowid = CAST(? AS INTEGER) AND transcript MATCH ?
  `);
  // Ranking may sort thousands of matching messages. Format just the excerpt that wins for each chat.
  // Keep the rowid filter out of FTS5's constraints so it scans MATCH once for all winners.
  const snippets = db.prepare(`
    SELECT rowid, snippet(transcript, 1, char(1), '', ' … ', 16) AS body
    FROM transcript WHERE transcript MATCH ?1
      AND CASE WHEN rowid IN (SELECT CAST(value AS INTEGER) FROM json_each(?2)) THEN 1 ELSE 0 END
  `);
  const coverage = new Map<string, EntryId>();
  const indexedThrough = (chat: string) => coverage.get(chat) ?? 0;

  async function update(conversation: Conversation) {
    const chat = String(conversation.id);
    const previous = indexedThrough(chat);
    const range = { order: 'ascending' as const, minEntryId: (previous + 1) as EntryId };
    let page = await conversation.entries(range, 4, undefined, context);
    if (!page.items.length && !page.next) return;
    // Searches are serialized. Build one FTS segment for this batch while loading attachments a page at a time.
    let last: EntryId | undefined;
    db.exec('BEGIN');
    try {
      for (;;) {
        for (const entry of page.items) {
          for (const body of searchableText(entry)) {
            if (body.trim()) insert.run(chat, body.replaceAll(hitMarker, ' '));
          }
          last = entry.id;
        }
        if (!page.next) break;
        page = await conversation.entries(range, 4, page.next, context);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (last !== undefined) coverage.set(chat, last);
  }

  function search(chats: ConversationSummary[], query: string): ConversationSearchResult[] {
    const needle = query.toLowerCase();
    const titles = chats.filter(chat => chat.title.toLowerCase().includes(needle)).slice(0, resultLimit);
    const byId = new Map(chats.map(chat => [chat.id, chat]));
    const excerpts = new Map<string, string>();
    const words = [...new Set(needle.match(/[\p{L}\p{N}\p{M}]+/gu))];
    if (words.length) {
      // Untrusted query text becomes literal prefixes. FTS operators and punctuation
      // never reach the parser. Rank partial matches to handle remembered questions.
      const expression = words.map(word => `"${word}"*`).join(' OR ');
      const winners = new Map<number, string>();
      for (const match of matches.iterate(expression, JSON.stringify([...byId.keys()]))) {
        const id = String(match.chat);
        if (excerpts.has(id)) continue;
        // Reserve rank order before the snippet scan returns rows in its own order.
        excerpts.set(id, '');
        winners.set(Number(match.rowid), id);
        if (excerpts.size === resultLimit) break;
      }
      if (winners.size === 1) {
        const [rowid, id] = winners.entries().next().value!;
        const row = singleSnippet.get(rowid, expression);
        if (row) excerpts.set(id, excerpt(String(row.body)));
      } else if (winners.size > 1) {
        for (const row of snippets.iterate({ 1: expression, 2: JSON.stringify([...winners.keys()]) })) {
          excerpts.set(winners.get(Number(row.rowid))!, excerpt(String(row.body)));
        }
      }
    }
    const results = titles.map(chat => ({ ...chat, snippet: excerpts.get(chat.id) ?? null }));
    for (const chat of titles) excerpts.delete(chat.id);
    for (const [id, snippet] of excerpts) {
      if (results.length === resultLimit) break;
      results.push({ ...byId.get(id)!, snippet });
    }
    return results;
  }

  return { indexedThrough, update, search, close: () => db.close() };
}
