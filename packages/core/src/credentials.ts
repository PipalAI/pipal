import { randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, fstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { revokeChatGPT } from './chatgpt-session.ts';
import type { AuthOperationOptions, Credential, CredentialStore, OAuthCredential } from '@earendil-works/pi-ai';

export interface PlanModel { id: string; name: string; efforts?: string[] }
interface ChatGPTCredential extends OAuthCredential { pipalModels: PlanModel[]; pipalModelsFetchedAt?: number }
type Saved = { deviceId: string; credential?: ChatGPTCredential };
const maxFileBytes = 1_048_576;

function isPlanModel(value: unknown): value is PlanModel {
  if (!value || typeof value !== 'object') return false;
  const model = value as Partial<PlanModel>;
  return typeof model.id === 'string' && !!model.id && typeof model.name === 'string'
    && (model.efforts === undefined || (Array.isArray(model.efforts) && model.efforts.every(e => typeof e === 'string')));
}

function isChatGPTCredential(value: unknown): value is ChatGPTCredential {
  if (!value || typeof value !== 'object') return false;
  const credential = value as Partial<ChatGPTCredential>;
  return credential.type === 'oauth' && typeof credential.access === 'string' && !!credential.access
    && typeof credential.refresh === 'string' && !!credential.refresh && Number.isFinite(credential.expires)
    && (credential.pipalModelsFetchedAt === undefined || (Number.isSafeInteger(credential.pipalModelsFetchedAt) && credential.pipalModelsFetchedAt >= 0))
    && Array.isArray(credential.pipalModels) && credential.pipalModels.every(isPlanModel);
}

// The durable-store owner lock also covers this file. Rename replaces the complete
// token pair together; the promise chain serializes refresh with logout in that owner.
export class ChatGPTStore implements CredentialStore {
  private readonly path: string;
  private saved?: Saved;
  private removing?: Promise<void>;
  revoked?: boolean;
  private line: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.path = join(dataDir, 'chatgpt-auth.json');
    let fd: number;
    try { fd = openSync(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new Error('Cannot open the Pipal ChatGPT credential file.');
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.size > maxFileBytes) {
        throw new Error('The Pipal ChatGPT credential file must be a private regular file (mode 0600).');
      }
      let data;
      try { data = JSON.parse(readFileSync(fd, 'utf8')); }
      catch { throw new Error('The Pipal ChatGPT credential file is unreadable.'); }
      if (typeof data?.deviceId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(data.deviceId)
        || (data.credential !== undefined && !isChatGPTCredential(data.credential))) {
        throw new Error('The Pipal ChatGPT credential file has invalid data.');
      }
      this.saved = data;
    } finally { closeSync(fd); }
  }

  private replace(next: Saved) {
    const contents = JSON.stringify(next);
    if (Buffer.byteLength(contents) > maxFileBytes) throw new Error('The Pipal ChatGPT credential file would exceed its size limit.');
    const temp = this.path + '.' + randomUUID() + '.tmp';
    const fd = openSync(temp, 'wx', 0o600);
    try {
      try { writeFileSync(fd, contents); fsyncSync(fd); }
      finally { closeSync(fd); }
      renameSync(temp, this.path);
    } catch (error) {
      unlinkSync(temp);
      throw error;
    }
    this.saved = next;
    const dir = openSync(dirname(this.path), 'r');
    try { fsyncSync(dir); } finally { closeSync(dir); }
  }

  deviceId() {
    if (!this.saved) this.replace({ deviceId: randomUUID() });
    return this.saved!.deviceId;
  }

  get disconnecting() { return !!this.removing; }
  private get current() { return this.removing ? undefined : this.saved?.credential; }
  get catalog() { return this.current?.pipalModels; }
  get catalogFetchedAt() { return this.saved?.credential?.pipalModelsFetchedAt; }

  async read(id: string, options?: AuthOperationOptions) {
    options?.signal?.throwIfAborted();
    return id === 'openai' ? this.current : undefined;
  }
  async list(options?: AuthOperationOptions) {
    options?.signal?.throwIfAborted();
    return this.current ? [{ providerId: 'openai', type: 'oauth' as const }] : [];
  }
  private enqueue<T>(task: () => Promise<T>) {
    const result = this.line.then(task);
    this.line = result.catch(() => {});
    return result;
  }
  modify(id: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: AuthOperationOptions) {
    return this.enqueue(async () => {
      options?.signal?.throwIfAborted();
      if (id !== 'openai') throw new Error('Unsupported credential provider.');
      const current = this.saved?.credential;
      const next = await fn(current);
      options?.signal?.throwIfAborted();
      if (!next) return current;
      if (!isChatGPTCredential(next)) throw new Error('Invalid ChatGPT credential.');
      this.replace({ deviceId: this.saved?.deviceId ?? randomUUID(), credential: next });
      this.revoked = undefined;
      return next;
    });
  }
  // A refresh already in the queue can rotate the token. Detach its result before contacting OpenAI.
  async delete(id: string, options?: AuthOperationOptions) {
    if (id !== 'openai') return;
    return this.removing ??= this.enqueue(async () => {
      options?.signal?.throwIfAborted();
      const credential = this.saved?.credential;
      if (!this.saved || !credential) return;
      try { this.replace({ deviceId: this.saved.deviceId }); }
      finally {
        // A directory sync can fail after the rename has already removed the token.
        if (!this.saved.credential) this.revoked = await revokeChatGPT(credential, options?.signal);
      }
    }).finally(() => { this.removing = undefined; });
  }
  async drain() { await this.line; }
}
