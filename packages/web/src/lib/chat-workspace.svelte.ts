import type { ConversationPatch, ConversationSnapshot, ConversationSummary, Delegation, QuestionReply, UserQuestion, WorkspaceChoice } from '@pipal/core/contracts';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { Transcript } from './transcript.svelte';
import { onMissingUpdate, validSummary, watchConversation } from './watch-conversation';
import { api, ApiError } from './api';
import { ChatRuntime } from './chat-runtime.svelte';
import { Drafts } from './drafts';
import { createConversation, postAnswer, postMessage, type UploadProgress } from './message-delivery';
import { workspaceSettingsKey } from './workspace-choice';

type JumpTarget = 'approval' | { messageId: string };
type Preview = { text: string; files: string[]; previousUser?: string; messageId?: string };

function delegationNotice(child: Delegation) {
  const names = child.approvals?.map(item => item.name).join(', ');
  return names ? [`${child.title} needs approval for ${names}.`] : [];
}

// One instance per selection, even when returning to the same chat.
class ActiveConversation {
  readonly id: string;
  readonly transcript = new Transcript();
  watch?: ReturnType<typeof watchConversation>;
  connection = $state('Connecting');
  follow = $state(true);
  jump = $state.raw<JumpTarget>();
  loadingFiles = $state(false);
  busy = $state(false);
  current = $derived(this.transcript.snapshot);
  running = $derived(this.current?.status === 'running');
  archived = $derived(!!this.current?.archived);
  latestUser = $derived(this.current?.messages.findLast(item => item.role === 'user')?.id);
  // Text-only deltas retain both arrays, so they need no new approval announcement.
  #liveTools = $derived(this.current?.liveTools);
  delegations = $derived(this.current?.delegations);
  approvalNotice = $derived((this.#liveTools ?? []).flatMap(({ name, approval }) =>
    approval ? [`Approval needed for ${name}.`] : [])
    .concat((this.delegations ?? []).flatMap(delegationNotice)).join(' '));

  // A receipt can precede the stream. Never insert this preview into the
  // transcript, whose messages must remain usable for paging and links.
  accepted = $state.raw<Preview>();

  constructor(id = '') {
    this.id = id;
  }

  reached(messageId: string) {
    // Entry IDs increase even if a busy run pushes the input out of the latest page.
    const tail = this.current?.messages.at(-1);
    return tail && Number(tail.id.split('.')[0]) >= Number(messageId.split('.')[0]);
  }

  close() {
    this.watch?.();
  }
}

const basePath = import.meta.env.BASE_URL;
const chatsPath = basePath + 'chats/';
const currentKey = 'pipal.current:v2';
export function chatPath(id: string) {
  return chatsPath + (id ? encodeURIComponent(id) : 'new');
}

// Keep write-ins in memory across navigation, separate from the ordinary message draft.
export class QuestionDraft {
  index = $state(0);
  error = $state('');
  choices = $state<{ pick: number; text: string }[]>([]);
  constructor(readonly id: string, readonly questions: UserQuestion[], readonly text: string) {
    this.choices = questions.map(() => ({ pick: -1, text: '' }));
  }
}

class PendingSend {
  constructor(readonly questionId?: string) {}
  uploading = $state.raw<UploadProgress>();
  preview = $state.raw<Preview>();
}

// The list, drafts and pending sends survive navigation. Each selection gets
// its own stream, history requests and transient UI state.
export class ChatWorkspace {
  rows = $state.raw<ConversationSummary[]>([]);
  byId = $derived(new Map(this.rows.map(row => [row.id, row])));
  readonly waiting = new SvelteSet<string>();
  search = $state('');
  searchRevision = $state(0);
  readonly drafts = new Drafts();
  readonly runtime = new ChatRuntime(this);
  active = $state.raw(new ActiveConversation());
  archived = $state(false);
  error = $state('');
  #outbox = new SvelteMap<string, PendingSend>();
  #questions = new SvelteMap<string, QuestionDraft>();
  question = $derived(this.active.current?.pendingQuestionId && !this.active.accepted ? this.#questions.get(this.active.id) : undefined);
  #onSelect: (changed: boolean) => void;
  #unauthorized: (cause: unknown) => boolean;
  #session = 0;

  constructor(onSelect: (changed: boolean) => void, unauthorized: (cause: unknown) => boolean) {
    this.#onSelect = onSelect;
    this.#unauthorized = unauthorized;
  }

  pending = $derived(this.#outbox.get(this.active.id));
  sending = $derived(this.#outbox.size > 0);
  // The stream can deliver the committed user message before the POST returns.
  preview = $derived(this.active.accepted ??
    (this.pending?.preview && this.pending.preview.previousUser === this.active.latestUser ? this.pending.preview : undefined));
  busy = $derived(!!this.pending || this.active.busy);
  composingDisabled = $derived(this.busy || !!this.active.accepted || (!!this.active.id && !this.active.current));
  controlsDisabled = $derived(this.composingDisabled || this.active.running);

  report = (cause: unknown) => {
    if (!this.#unauthorized(cause)) this.error = cause instanceof Error ? cause.message : 'Could not reach Pipal.';
  };

  // Keep plain summaries and replace a row only when its metadata changes.
  remember(s: ConversationSummary) {
    const { id, title, archived, pinnedAt, model, thinkingLevel, createdAt, yolo, project, location, workspaceUnavailable, workspaceRevision } = s;
    const row = this.byId.get(id);
    if (row && (row.workspaceRevision ?? 0) > (workspaceRevision ?? 0)) return;
    const summary = { id, title, archived, pinnedAt, model, thinkingLevel, createdAt, yolo, project, location, workspaceUnavailable, workspaceRevision };
    if (!row) this.rows = [summary, ...this.rows].sort((a, b) => b.createdAt - a.createdAt);
    else if ((Object.keys(summary) as (keyof ConversationSummary)[]).some(key => summary[key] !== row[key])) {
      this.rows = this.rows.with(this.rows.indexOf(row), summary);
    }
  }

  #reset(id = '') {
    const { current, id: previous, approvalNotice } = this.active;
    if (current) {
      if (approvalNotice) this.waiting.add(previous);
      else this.waiting.delete(previous);
    }
    this.active.close();
    this.active = new ActiveConversation(id);
    this.error = '';
    this.#onSelect(true);
  }
  clear() {
    ++this.#session;
    this.#reset();
    this.runtime.invalidate(true);
    this.rows = [];
    this.waiting.clear();
    this.search = '';
    this.#outbox.clear();
    this.#questions.clear();
    this.drafts.clear();
  }

  #write(id: string, replace = false, hash = '') {
    let path = chatPath(id);
    if (this.archived !== !!this.byId.get(id)?.archived) path += this.archived ? '?view=archived' : '?view=recent';
    path += hash;
    if (location.pathname + location.search + location.hash === path) return;
    window.history[replace ? 'replaceState' : 'pushState'](null, '', path);
  }

  restore(initial = false) {
    const path = location.pathname.replace(/\/$/, '');
    const home = path === basePath.slice(0, -1) || path === basePath + 'index.html';
    let row: ConversationSummary | undefined;
    if (home) {
      let saved: string | null = null;
      try { saved = sessionStorage.getItem(currentKey); } catch { /* Storage is optional. */ }
      row = this.byId.get(saved ?? '') ?? this.rows.find(item => !item.archived);
    } else if (path.startsWith(chatsPath)) row = this.byId.get(path.slice(chatsPath.length));
    const missing = !home && path !== chatPath('') && !row;
    const view = new URLSearchParams(location.search).get('view');
    const id = row?.id ?? '';
    if (initial || this.active.id !== id || missing) this.#select(id, undefined, !initial);
    else this.#onSelect(false);
    this.archived = !missing && (view === 'archived' || (view !== 'recent' && !!row?.archived));
    const hash = row && !home ? location.hash : '';
    this.#write(id, true, hash);
    this.#followHash(hash);
    if (missing) this.error = 'Conversation not found.';
  }
  #followHash(hash: string) {
    const message = /^#message-([1-9]\d*\.\d+)$/.exec(hash);
    if (message) this.jumpTo({ messageId: message[1] });
    else this.active.jump = undefined;
  }
  jumpTo(target: JumpTarget) {
    this.active.follow = false;
    this.error = '';
    this.active.jump = target;
  }

  toggleArchiveFilter() {
    this.archived = !this.archived;
    this.#write(this.active.id);
  }
  choose({ id, archived }: Pick<ConversationSummary, 'id' | 'archived'>, hash = '') {
    this.archived = archived;
    this.#write(id, false, hash);
    if (!id || id !== this.active.id) this.#select(id);
    this.#followHash(hash);
  }
  #select(id: string, initial?: ConversationSnapshot, refresh = true) {
    this.#reset(id);
    this.runtime.invalidate();
    try {
      if (id) sessionStorage.setItem(currentKey, id);
      else sessionStorage.removeItem(currentKey);
    } catch { /* Storage is optional. */ }
    if (!id) {
      this.search = '';
      this.runtime.openDraft();
      if (refresh && this.runtime.managed) void this.runtime.refreshAgent(true);
      return;
    }
    const chat = this.active;
    const apply = (snapshot: ConversationSnapshot) => {
      chat.transcript.apply(snapshot, !chat.follow);
      if (chat.accepted?.messageId && chat.reached(chat.accepted.messageId)) chat.accepted = undefined;
      // An updated stream can retire a form before the answer POST returns.
      const questionId = snapshot.pendingQuestionId;
      if (questionId !== this.#questions.get(id)?.id) {
        if (this.#outbox.get(id)?.questionId) this.#outbox.delete(id);
        const message = questionId && snapshot.messages.findLast(item => item.id === questionId);
        if (message && message.questions?.length) this.#questions.set(id, new QuestionDraft(message.id, message.questions, message.text));
        else this.#questions.delete(id);
      }
      this.remember(snapshot);
    };
    const bound = initial ?? this.byId.get(id);
    this.runtime.rememberProject(bound?.project, bound?.location);
    if (initial) apply(initial);
    chat.watch = watchConversation(id, next => {
      chat.connection = 'Connected';
      apply(next);
    }, () => { chat.connection = 'Reconnecting'; },
    () => { chat.connection = 'Disconnected'; this.error = 'Reload to use this server version.'; },
    () => void this.runtime.refreshAgent());
  }
  workspaceChanged = async () => {
    try { localStorage.setItem(workspaceSettingsKey, crypto.randomUUID()); } catch { /* Storage is optional. */ }
    await this.runtime.refreshAgent(true);
  };

  chooseWorkspace = (location: WorkspaceChoice, project?: string) => {
    if (this.active.id || location !== this.runtime.location) void this.change({ location, project });
    else if (project !== undefined) void this.change({ project });
  };

  change = async (patch: ConversationPatch) => {
    if (!this.active.id) {
      this.runtime.changeDraft(patch);
      if (patch.location !== undefined) this.error = '';
      return;
    }
    if (patch.model !== undefined || patch.thinkingLevel !== undefined) {
      patch = { ...patch, expectedModel: this.runtime.model };
    }
    if (patch.location !== undefined || (patch.yolo !== undefined && this.runtime.managed)) {
      patch = { ...patch, workspaceRevision: this.runtime.row?.workspaceRevision ?? 0 };
    }
    await this.saveConversation(this.active.id, patch);
  };

  saveConversation = async (id: string, patch: ConversationPatch) => {
    const owner = this.active;
    const session = this.#session;
    const before = this.byId.get(id);
    owner.busy = true;
    this.error = '';
    try {
      const result = await api<ConversationSummary>('conversations/' + id + '?summary=1', 'PATCH', patch);
      if (session !== this.#session) return false;
      if (result?.id !== id || !validSummary(result)) throw new Error('Invalid conversation update.');
      // Once the stream has seen this workspace revision, it may already reflect newer approvals.
      const row = this.byId.get(id);
      if (row === before || (result.workspaceRevision ?? 0) > (row?.workspaceRevision ?? 0)) this.remember(result);
      else if (patch.pinned !== undefined && owner === this.active && row && row.pinnedAt === before?.pinnedAt) {
        this.remember({ ...row, pinnedAt: result.pinnedAt });
      }
      if (patch.model) {
        const draft = this.drafts.get(id);
        // A concurrent switch can change the returned summary after this selection.
        if (draft) this.drafts.set(id, { ...draft, settings: { model: patch.model, thinkingLevel: result.thinkingLevel } });
      }
      if (patch.location !== undefined) this.runtime.rememberProject(result.project, result.location);
      if (owner === this.active && id === owner.id && patch.archived !== undefined) {
        this.archived = result.archived;
        this.#write(id, true);
      } else if (id !== this.active.id && patch.pinned === undefined && this.search.trim()) this.searchRevision++;
      return true;
    } catch (e) {
      if (owner === this.active) this.report(e);
      return false;
    } finally { owner.busy = false; }
  };

  async answer(answers: QuestionReply['answers']) {
    const { question, active: { current } } = this;
    if (!question || !current || this.controlsDisabled) return;
    const { id } = current;
    const pending = new PendingSend(question.id);
    this.#outbox.set(id, pending);
    this.error = question.error = '';
    try {
      const messageId = await postAnswer(current, { questionId: question.id, answers });
      const chat = this.active;
      if (this.#outbox.get(id) === pending && chat.id === id && !chat.reached(messageId)) {
        chat.accepted = { messageId, text: 'Answer sent', files: [] };
      }
    } catch (cause) {
      if (this.#outbox.get(id) !== pending) return;
      if (id === this.active.id && this.#unauthorized(cause)) return;
      question.error = cause instanceof Error ? cause.message : 'Could not reach Pipal.';
      if (id === this.active.id && cause instanceof ApiError && cause.status === 409) this.active.watch?.resync();
    } finally {
      if (this.#outbox.get(id) === pending) this.#outbox.delete(id);
    }
  }

  // A send survives Back/Forward. Keep its draft locked by id, moving the lock
  // from the new-chat draft to the server id before starting the message POST.
  async send() {
    let owner = this.active;
    let id = owner.id;
    if (this.busy || this.runtime.draftModelChanged) return;
    let draft = this.runtime.draft;
    const expectedModel = this.runtime.model;
    const workspaceRevision = this.runtime.managed ? this.runtime.row?.workspaceRevision ?? 0 : undefined;
    const steerId = owner.current?.steering?.inputId;
    const input = { text: draft.text.trim(), files: draft.attachments.map(file => file.name), previousUser: owner.latestUser };
    const pending = new PendingSend();
    // A retry may already be in the transcript. Steers belong to the queue until picked up.
    if (!steerId && !draft.attempt) pending.preview = input;
    this.#outbox.set(id, pending);
    this.error = '';
    try {
      let receipt: Awaited<ReturnType<typeof postMessage>>;
      if (!id) {
        const created = await createConversation(this.drafts, draft, this.runtime.creationSettings, workspaceRevision);
        if (!created || this.#outbox.get(id) !== pending) return;
        if (created.error) {
          this.remember(created.snapshot);
          throw new Error(created.error);
        }
        this.#outbox.delete(id);
        id = created.snapshot.id;
        // A recovered receipt can belong to a chat with another send in flight.
        if (!this.#outbox.has(id)) this.#outbox.set(id, pending);
        if (created.draft) draft = created.draft;
        receipt = created.receipt;
        if (owner === this.active) {
          this.archived = created.snapshot.archived;
          this.#write(id, true);
          this.#select(id, created.snapshot);
          owner = this.active;
        } else this.remember(created.snapshot);
      }
      receipt ??= await postMessage(this.drafts, id, draft, {
        expectedModel, workspaceRevision, steerId,
        onUpload(progress) { pending.uploading = progress; },
        onEditedRetry() { pending.preview = input; }
      });
      // Cancel leaves the draft intact. Moving focus to Message could turn a second Enter into a retry.
      if (!receipt) return;
      const chat = this.active;
      if (id === chat.id && this.#outbox.get(id) === pending) {
        const { messageId, id: submission } = receipt;
        if (messageId) {
          if (!chat.reached(messageId)) chat.accepted = { ...input, messageId };
        } else if (steerId) {
          // A steer can reach the transcript before we see it in the queue.
          onMissingUpdate(chat.watch?.resync, () => chat.latestUser === input.previousUser
            && chat.current?.steering?.inputId === steerId && !chat.current.steering.queued.some(item => item.id === submission));
        }
      }
    } catch (cause) {
      if (id === this.active.id && this.#outbox.get(id) === pending) {
        if (!id && cause instanceof ApiError && cause.status !== 401 && this.runtime.location) void this.runtime.refreshAgent();
        this.report(cause);
      }
    } finally {
      if (this.#outbox.get(id) === pending) this.#outbox.delete(id);
    }
    return owner;
  }
}
