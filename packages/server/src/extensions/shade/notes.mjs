import { randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const listLimit = 500;
const maxBodyLength = 1_000_000;
const retentionMs = 30 * 24 * 60 * 60 * 1000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const summaryColumns = 'id, title, snippet, pinned, created_at, updated_at, version, source_url, source_title';
const fullColumns = summaryColumns + ', body';

class NoteError extends Error {
  constructor(status, message, note) {
    super(message);
    this.status = status;
    this.note = note;
  }
}

function json(value, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}

function note(row) {
  const { source_url, source_title, pinned, ...rest } = row;
  return { ...rest, pinned: Boolean(pinned), source: source_url ? { url: source_url, title: source_title } : null };
}

function truncate(text, length) {
  if (text.length <= length) return text;
  // Count code points without allocating an array for the entire note.
  let end = 0;
  for (const character of text) {
    if (length-- === 0) break;
    end += character.length;
  }
  return text.slice(0, end);
}

// Match the reference notebook's first two nonempty Markdown lines.
function preview(body) {
  const result = [];
  for (const [line] of body.matchAll(/[^\n]+/g)) {
    if (/^\s*(?:```|~~~)/.test(line)) continue;
    const plain = line
      .replace(/^\s*(?:#{1,6}\s+|>+\s*|(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?)/, '')
      .replace(/!?\[([^\[\]]*)\]\(([^()]*)\)/g, '$1')
      .replace(/[*`~]+/g, '')
      .replace(/_+/g, (run, offset, text) => {
        const before = text[offset - 1] ?? '';
        const after = text[offset + run.length] ?? '';
        return /\w/.test(before) && /\w/.test(after) ? run : '';
      })
      .trim().replace(/\s+/g, ' ');
    if (plain) result.push(truncate(plain, result.length ? 160 : 120));
    if (result.length === 2) break;
  }
  return [result[0] ?? '', result[1] ?? ''];
}

function openNotes(directory) {
  const file = join(directory, 'notes.sqlite');
  // The factory receives Pipal's already-created, private extension directory.
  closeSync(openSync(file, 'a', 0o600));
  const db = new DatabaseSync(file, { timeout: 5000 });
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        snippet TEXT NOT NULL,
        body TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        deleted_at INTEGER,
        source_url TEXT,
        source_title TEXT
      );
      CREATE INDEX IF NOT EXISTS notes_live ON notes(deleted_at, pinned DESC, updated_at DESC);
    `);
    db.prepare('DELETE FROM notes WHERE deleted_at < ?').run(Date.now() - retentionMs);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

async function fields(request) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new NoteError(415, 'Use application/json.');
  }
  const value = await request.json().catch(() => null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new NoteError(400, 'Expected a JSON object.');
  }
  if (value.body !== undefined) {
    if (typeof value.body !== 'string') throw new NoteError(400, 'The note body must be text.');
    if (truncate(value.body, maxBodyLength).length < value.body.length) {
      throw new NoteError(413, 'A note can contain up to one million characters.');
    }
    value.body = value.body.replace(/\r\n/g, '\n').replaceAll('\0', '');
  }
  if (value.pinned !== undefined && typeof value.pinned !== 'boolean') {
    throw new NoteError(400, 'Pinned must be true or false.');
  }
  return value;
}

function sourceFields(source) {
  if (source == null) return [null, null];
  const { url, title = '' } = source;
  if (typeof title !== 'string' || typeof url !== 'string' || url.length > 2048 ||
      !/^https?:\/\/[^/\\\s?#]/i.test(url) || /[\s\p{Cc}\\]/u.test(url) || !URL.canParse(url)) {
    throw new NoteError(400, 'A source needs an HTTP or HTTPS URL and a text title.');
  }
  return [url, truncate(title.trim().replace(/\s+/g, ' '), 200)];
}

function getNote(db, id) {
  const row = db.prepare(`SELECT ${fullColumns} FROM notes WHERE id = ? AND deleted_at IS NULL`).get(id);
  if (!row) throw new NoteError(404, 'Note not found.');
  return note(row);
}

function listNotes(db, params) {
  const raw = params.get('limit') ?? String(listLimit);
  if (!/^-?\d+$/.test(raw)) throw new NoteError(400, 'Limit must be an integer.');
  const limit = Math.max(1, Math.min(Number(raw), listLimit));
  const query = (params.get('q') ?? '').trim().slice(0, 200);
  const { total } = db.prepare('SELECT COUNT(*) AS total FROM notes WHERE deleted_at IS NULL').get();
  let order = 'pinned DESC, updated_at DESC, rowid DESC';
  // The command switcher only needs titles. Filter the full phrase before applying its limit.
  if (params.get('scope') === 'title') {
    const notes = db.prepare(`
      SELECT id, title FROM notes WHERE deleted_at IS NULL AND instr(lower(title), lower(?))
      ORDER BY ${order} LIMIT ?
    `).all(query, limit);
    return { notes, total };
  }
  const terms = query.split(/\s+/).filter(Boolean).slice(0, 8);
  const conditions = ['deleted_at IS NULL'];
  const args = [];
  const patterns = terms.map(term => '%' + term.replace(/[\\%_]/g, '\\$&') + '%');
  for (const pattern of patterns) {
    conditions.push("(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' OR source_title LIKE ? ESCAPE '\\')");
    args.push(pattern, pattern, pattern);
  }
  if (patterns.length) {
    order = "(title LIKE ? ESCAPE '\\') DESC, " + order;
    args.push(patterns[0]);
  }
  const notes = db.prepare(`
    SELECT ${summaryColumns} FROM notes WHERE ${conditions.join(' AND ')}
    ORDER BY ${order} LIMIT ?
  `).all(...args, limit).map(note);
  return { notes, total };
}

function createNote(db, data) {
  if (data.id !== undefined && (typeof data.id !== 'string' || !uuid.test(data.id))) {
    throw new NoteError(400, 'A client-supplied ID must be a UUID.');
  }
  const id = data.id ?? randomUUID();
  const body = data.body ?? '';
  const pinned = Number(data.pinned ?? false);
  const [url, sourceTitle] = sourceFields(data.source);
  const [title, snippet] = preview(body);
  const now = Date.now();
  const row = db.prepare(`
    INSERT INTO notes (id, body, title, snippet, pinned, created_at, updated_at, source_url, source_title)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING ${fullColumns}
  `).get(id, body, title, snippet, pinned, now, now, url, sourceTitle);
  if (row) return json(note(row), 201);

  // A tab can retry its first save after a dropped response.
  const existing = db.prepare(`SELECT ${fullColumns} FROM notes WHERE id = ? AND deleted_at IS NULL`).get(id);
  if (!existing) throw new NoteError(409, 'This note was deleted.');
  if (existing.body !== body || existing.pinned !== pinned || existing.source_url !== url || existing.source_title !== sourceTitle) {
    throw new NoteError(409, 'This note changed elsewhere.', note(existing));
  }
  return json(note(existing));
}

function requireVersion(version) {
  if (!Number.isSafeInteger(version) || version < 1) throw new NoteError(400, 'A positive version is required.');
}

function updateNote(db, id, { body, pinned, version }) {
  requireVersion(version);
  const columns = [];
  const args = [];
  if (body !== undefined) {
    columns.push('body = ?', 'title = ?', 'snippet = ?', 'updated_at = ?');
    args.push(body, ...preview(body), Date.now());
  }
  if (pinned !== undefined) {
    columns.push('pinned = ?');
    args.push(Number(pinned));
  }
  if (!columns.length) throw new NoteError(400, 'Supply a body or pinned state.');
  const row = db.prepare(`
    UPDATE notes SET ${columns.join(', ')}, version = version + 1
    WHERE id = ? AND version = ? AND deleted_at IS NULL RETURNING ${fullColumns}
  `).get(...args, id, version);
  if (!row) throw new NoteError(409, 'This note changed elsewhere.', getNote(db, id));
  return json(note(row));
}

function deleteNote(db, id, params) {
  const version = params.has('version') ? Number(params.get('version')) : null;
  if (version !== null) requireVersion(version);
  const { changes } = db.prepare(`
    UPDATE notes SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL AND (? IS NULL OR version = ?)
  `).run(Date.now(), id, version, version);
  if (!changes) throw new NoteError(409, 'This note changed elsewhere.', getNote(db, id));
  return json({ ok: true });
}

function restoreNote(db, id) {
  db.prepare(`
    UPDATE notes SET deleted_at = NULL, version = version + 1 WHERE id = ? AND deleted_at >= ?
  `).run(id, Date.now() - retentionMs);
  return json(getNote(db, id));
}

export default function shade({ dataDir }) {
  let database;
  const db = () => database ??= openNotes(dataDir);
  return {
    name: 'shade',
    async fetch(request, path) {
      try {
        const { method } = request;
        const { searchParams } = new URL(request.url);
        if (path === '/notes') {
          if (method === 'GET' || method === 'HEAD') return json(listNotes(db(), searchParams));
          if (method === 'POST') return createNote(db(), await fields(request));
          throw new NoteError(405, 'Method not allowed.');
        }
        const match = /^\/notes\/([a-zA-Z0-9_-]{6,64})(\/restore)?$/.exec(path);
        if (!match) throw new NoteError(404, 'Unknown notes endpoint.');
        const [, id, restore] = match;
        if (restore) {
          if (method === 'POST') return restoreNote(db(), id);
        } else {
          if (method === 'GET' || method === 'HEAD') return json(getNote(db(), id));
          if (method === 'PATCH') return updateNote(db(), id, await fields(request));
          if (method === 'DELETE') return deleteNote(db(), id, searchParams);
        }
        throw new NoteError(405, 'Method not allowed.');
      } catch (error) {
        if (!(error instanceof NoteError)) throw error;
        return json({ error: error.message, ...(error.note ? { note: error.note } : {}) }, error.status);
      }
    }
  };
}
