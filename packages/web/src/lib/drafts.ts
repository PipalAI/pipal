import { messageLimit } from '@pipal/core/contracts';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import type { Draft, DraftAttachment } from './attachments';

const prefix = 'pipal.draft:v2:' + import.meta.env.BASE_URL + ':';

// Keep the full edit intact. The cap applies to the final message (including text files).
export function lengthWarning(length: number) {
  const excess = length - messageLimit;
  if (excess > 0) return excess.toLocaleString() + (excess === 1 ? ' character' : ' characters') +
    ' over the ' + messageLimit.toLocaleString() + '-character limit.';
}

export function draftTitle(text: string) {
  return text.trim().slice(0, 72).split(/\r?\n/, 1)[0].replace(/[\uD800-\uDBFF]$/, '');
}

// Keep file contents out of tab storage. An acknowledged upload already has an immutable server reference.
function savedFile(file: DraftAttachment): DraftAttachment {
  if (file.kind === 'upload' && typeof file.uploadId === 'string' && file.uploadId &&
    typeof file.mimeType === 'string' && Number.isFinite(file.size)) {
    const { name, mimeType, size, uploadId } = file;
    return { kind: 'upload', name, mimeType, size, uploadId };
  }
  return { kind: 'missing', name: file.name };
}

function forgetSavedDraft(id: string) {
  try { sessionStorage.removeItem(prefix + id); } catch { /* Storage may be disabled. */ }
}

export class Drafts extends SvelteMap<string, Draft> {
  readonly unsaved = new SvelteSet<string>();

  override set(id: string, draft: Draft) {
    const hasSettings = id === '' && (draft.settings?.project || draft.settings?.location || draft.settings?.yolo !== undefined);
    if (!draft.text && !draft.attachments.length && !hasSettings) {
      this.delete(id);
      return this;
    }
    super.set(id, draft);
    try {
      sessionStorage.setItem(prefix + id, JSON.stringify({ ...draft, attachments: draft.attachments.map(savedFile) }));
      this.unsaved.delete(id);
    } catch {
      // A reload must never restore an earlier version as the current draft.
      forgetSavedDraft(id);
      this.unsaved.add(id);
    }
    return this;
  }

  override delete(id: string) {
    forgetSavedDraft(id);
    this.unsaved.delete(id);
    return super.delete(id);
  }

  restore() {
    try {
      for (const key of Object.keys(sessionStorage)) {
        if (!key.startsWith(prefix) || this.has(key.slice(prefix.length))) continue;
        try {
          const draft: Draft = JSON.parse(sessionStorage.getItem(key)!);
          if (typeof draft?.text === 'string' && Array.isArray(draft.attachments) &&
            draft.attachments.every(file => typeof file?.name === 'string')) {
            super.set(key.slice(prefix.length), { ...draft, attachments: draft.attachments.map(savedFile) });
          }
        } catch { /* A damaged draft does not prevent restoring the others. */ }
      }
    } catch { /* In-memory drafts still work. */ }
  }

  override clear() {
    super.clear();
    this.unsaved.clear();
    try {
      for (const key of Object.keys(sessionStorage)) if (key.startsWith(prefix)) sessionStorage.removeItem(key);
    } catch { /* Storage may be disabled. */ }
  }
}

// Compare retries without saving a second copy of the message or the contents of text attachments.
export async function messageDigest(message: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(message));
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
}
