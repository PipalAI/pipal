import { request } from './api.js';

// A single writer per editor. Compare every write against the last revision that
// this editor actually read, including pins and deletes.
export class Draft {
  id;
  source;
  body = $state('');
  pinned = $state(false);
  version = $state(0);
  storedBody = $state('');
  storedPin = $state(false);
  conflict = $state.raw(null);
  deleted = $state(false);
  saving = $state(false);
  error = $state('');
  dirty = $derived(this.body !== this.storedBody || this.pinned !== this.storedPin);
  refused = false;
  #pending;
  #removing = false;

  constructor(record) {
    this.id = record?.id ?? crypto.randomUUID();
    this.source = record?.source ?? null;
    if (record) this.accept(record);
  }

  #setBase(record) {
    this.storedBody = record.body;
    this.storedPin = record.pinned;
    this.version = record.version;
  }

  accept(record) {
    this.#setBase(record);
    this.body = record.body;
    this.pinned = record.pinned;
    this.conflict = null;
    this.deleted = false;
    this.error = '';
  }

  failed(error) {
    this.refused = error.status >= 400 && error.status < 500;
    if (error.status === 409 && error.note) this.conflict = error.note;
    else if (error.missing || error.status === 409) this.deleted = true;
    else this.error = error.message || 'Could not save the note.';
  }

  async flush(keepalive = false) {
    if (this.#pending) return this.#pending;
    this.saving = true;
    this.error = '';
    this.#pending = this.#write(keepalive);
    try { return await this.#pending; }
    finally { this.saving = false; this.#pending = undefined; }
  }

  #merge(note, body, pinned) {
    if (note.version <= this.version) return false;
    // A dropped response may be followed by a retry of the same write.
    if (note.body === body && note.pinned === pinned) return true;
    if (!this.version) return false; // No common revision for a new note.

    // Adopt only fields untouched both before and during the request.
    // Apply the pin even on a text conflict so Keep mine won't undo it.
    if (pinned === this.storedPin && this.pinned === pinned) this.pinned = note.pinned;
    // Never advance a pending delete past changes the user hasn't seen.
    if (this.#removing) return false;
    if (body === this.storedBody && this.body === body) this.body = note.body;
    return note.body === this.storedBody || note.body === body || note.body === this.body;
  }

  async #write(keepalive) {
    // Leave an empty body local. On leaving the editor, delete the last
    // saved version so Undo can restore its text.
    while (this.dirty && this.body.trim() && !this.conflict && !this.deleted) {
      const { id, body, pinned, version, source } = this;
      try {
        let result;
        if (version) {
          const changes = { version };
          if (body !== this.storedBody) changes.body = body;
          if (pinned !== this.storedPin) changes.pinned = pinned;
          result = await request('/' + id, { method:'PATCH', payload:changes, keepalive });
        } else {
          result = await request('', { method:'POST', payload:{ id, body, pinned, source }, keepalive });
        }
        // The server normalizes text. Keep any edits made since submission.
        if (this.body === body) this.body = result.body;
        this.#setBase(result);
      } catch (error) {
        if (error.status === 409 && error.note && this.#merge(error.note, body, pinned)) {
          this.#setBase(error.note);
          continue;
        }
        this.failed(error);
        return false;
      }
    }
    return !this.conflict && !this.deleted;
  }

  async remove() {
    this.#removing = true;
    try {
      if (!await this.flush()) return false;
      if (!this.version) return true;
      await request('/' + this.id + '?version=' + this.version, { method:'DELETE' });
      return true;
    } catch (error) {
      if (error.missing) return true;
      if (error.status === 409 && error.note && this.pinned === this.storedPin) this.pinned = error.note.pinned;
      this.failed(error);
      return false;
    } finally { this.#removing = false; }
  }

  keepMine() {
    if (this.deleted) {
      this.id = crypto.randomUUID();
      this.version = 0;
      this.storedBody = '';
      this.storedPin = false;
      this.deleted = false;
    } else if (this.conflict) {
      this.#setBase(this.conflict);
      this.conflict = null;
    }
  }
}
