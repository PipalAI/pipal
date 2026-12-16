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

  constructor(record) {
    this.id = record?.id ?? crypto.randomUUID();
    this.source = record?.source ?? null;
    if (record) this.accept(record);
  }

  accept(record) {
    this.body = this.storedBody = record.body;
    this.pinned = this.storedPin = record.pinned;
    this.version = record.version;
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
        this.storedBody = body;
        this.storedPin = pinned;
        this.version = result.version;
      } catch (error) {
        // A dropped response may be followed by a retry of the same write.
        if (error.status === 409 && error.note?.body === body && error.note.pinned === pinned) {
          this.storedBody = body;
          this.storedPin = pinned;
          this.version = error.note.version;
          continue;
        }
        this.failed(error);
        return false;
      }
    }
    return !this.conflict && !this.deleted;
  }

  async remove() {
    if (!await this.flush()) return false;
    if (!this.version) return true;
    try {
      await request('/' + this.id + '?version=' + this.version, { method:'DELETE' });
      return true;
    } catch (error) {
      if (error.missing) return true;
      this.failed(error);
      return false;
    }
  }

  keepMine() {
    if (this.deleted) {
      this.id = crypto.randomUUID();
      this.version = 0;
      this.storedBody = '';
      this.storedPin = false;
      this.deleted = false;
    } else if (this.conflict) {
      this.storedBody = this.conflict.body;
      this.storedPin = this.conflict.pinned;
      this.version = this.conflict.version;
      this.conflict = null;
    }
  }
}
