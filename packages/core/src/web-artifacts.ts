import type { Context } from '@earendil-works/chord/context';
import { defineDoc, defineEntry, defineExtension, defineTool, type ConversationId, type Cursor, type EntryId, type EntryRecord, type ToolExecutionApi, type Tx } from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';
import type { WebArtifactRef } from './contracts.ts';

const artifactLimit = 64 * 1024;
const idPattern = /^[1-9][0-9]{0,15}$/;
export const artifactId = str({ pattern: idPattern.source });
export const publishArtifactTool = 'publish_web_artifact';
export const readArtifactTool = 'read_web_artifact';
type WebArtifact = { title: string; html: string; revises?: string };
type FileArtifact = { title: string; base64: string; revises?: string };
export const WebArtifactEntry = defineEntry<WebArtifact>('pipal.web-artifact');
export const FileArtifactEntry = defineEntry<FileArtifact>('pipal.file-artifact');
const PublishedArtifact = defineDoc<{ entryId?: EntryId }>({
  kind: 'pipal.published-artifact', version: 1, scope: 'task', initial: () => ({}), checkpointWhen: () => true
});
const previewLimits = 'The preview runs in a sandboxed frame that blocks fetches and external subresources, with no storage (localStorage, sessionStorage, IndexedDB, cookies), and no navigation or popups. Inline scripts and styles, eval, WebAssembly, forms handled in JavaScript, alert/confirm/prompt, and data: or blob: images, media and workers work.';

// A delegation tree is a top-level chat and the specialist conversations its tool calls own.
async function treeRoot(tx: Tx, id: ConversationId) {
  for (let owner = (await tx.conversation(id))?.owner; owner; owner = (await tx.conversation(id))?.owner) id = owner.conversationId;
  return id;
}

function isArtifact(entry: EntryRecord | undefined) {
  return WebArtifactEntry.is(entry) || FileArtifactEntry.is(entry);
}

/** An artifact published in the delegation tree of `conversationId`. */
export async function findArtifact(tx: Tx, conversationId: ConversationId, id: string) {
  const entryId = Number(id);
  if (!idPattern.test(id) || !Number.isSafeInteger(entryId)) return;
  const entry = await tx.entry(entryId as EntryId);
  if (!isArtifact(entry)) return;
  if (entry.conversationId === conversationId || await treeRoot(tx, entry.conversationId) === await treeRoot(tx, conversationId)) return entry;
}

export async function findWebArtifact(tx: Tx, conversationId: ConversationId, id: string) {
  const entry = await findArtifact(tx, conversationId, id);
  return WebArtifactEntry.is(entry) ? entry : undefined;
}

export function artifactMetadata(entry: EntryRecord): WebArtifactRef | undefined {
  if (isArtifact(entry)) {
    const { title, revises } = entry.data;
    return { id: String(entry.id), conversationId: String(entry.conversationId), title,
      ...(FileArtifactEntry.is(entry) && { kind: 'file' }), ...(revises !== undefined && { revises }) };
  }
}

// Both artifact types share revision access checks and one durable publication per tool task.
function saveArtifact(api: ToolExecutionApi, ctx: Context, data: WebArtifact | FileArtifact) {
  return api.commit(async tx => {
    const published = await tx.doc(PublishedArtifact, api.taskId);
    if (published.entryId !== undefined) return published.entryId;
    const type = 'html' in data ? WebArtifactEntry : FileArtifactEntry;
    if (data.revises !== undefined && !type.is(await findArtifact(tx, api.conversationId, data.revises))) {
      const label = type === FileArtifactEntry ? 'file' : 'artifact';
      throw new Error(`The ${label} to revise was not found in this chat or its delegation.`);
    }
    const entry = await tx.appendEntry<WebArtifact | FileArtifact>(type, api.conversationId, { data });
    published.entryId = entry.id;
    return entry.id;
  }, ctx);
}

// Snapshot once per tool task. A replay after the commit can finish even if the file has disappeared.
export async function publishProjectFile(api: ToolExecutionApi, ctx: Context, title: string, load: () => Promise<Uint8Array>, revises?: string) {
  const saved = await api.snapshot(PublishedArtifact, api.taskId, ctx);
  let id = saved?.entryId;
  if (id === undefined) {
    const bytes = await load();
    if (bytes.length > 512 * 1024) throw new Error('A published file can be up to 512 KiB.');
    const base64 = Buffer.from(bytes).toString('base64');
    id = await saveArtifact(api, ctx, { title, base64, ...(revises !== undefined && { revises }) });
  }
  return { output: [{ type: 'text' as const, text: `Published file ${id}: ${title}. It is available to download in this chat.` }] };
}

/** The artifacts published in one conversation, in order. */
export async function artifactRefs(api: ToolExecutionApi, conversationId: ConversationId, ctx: Context) {
  const refs: WebArtifactRef[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await api.commit(tx => tx.scanEntries({ conversationId, order: 'ascending' }, 100, cursor), ctx);
    for (const entry of page.items) {
      const ref = artifactMetadata(entry);
      if (ref && entry.conversationId === conversationId) refs.push(ref);
    }
    cursor = page.next;
  } while (cursor);
  return refs;
}

/** HTML artifacts for extensions that consume the original web-artifact API. */
export async function webArtifactRefs(api: ToolExecutionApi, conversationId: ConversationId, ctx: Context) {
  return (await artifactRefs(api, conversationId, ctx)).filter(ref => !ref.kind);
}

export const webArtifactsExtension = defineExtension({
  name: 'pipal.web-artifacts',
  tools: [
    defineTool({
      name: publishArtifactTool,
      description: `Publish a self-contained HTML experiment or widget in this chat with a preview and download. Include CSS and JavaScript inline. ${previewLimits} Use revises to publish a new version of an artifact from this chat or another chat in the same delegation.`,
      parameters: obj({
        title: str({ minLength: 1, maxLength: 100 }),
        html: str({ minLength: 1, maxLength: artifactLimit, description: 'Full HTML document, up to 64 KiB. Use inline scripts and styles, with no external resources or network requests.' }),
        revises: opt(artifactId)
      }),
      replay: 'safe',
      async execute({ title, html, revises }, api, ctx) {
        title = title.trim();
        if (!title || !html.trim() || html.includes('\0') || Buffer.byteLength(html) > artifactLimit) {
          throw new Error('Supply a title and a non-empty HTML document up to 64 KiB.');
        }
        const id = await saveArtifact(api, ctx, { title, html, ...(revises !== undefined && { revises }) });
        return { output: [{ type: 'text', text: `Published web artifact ${id}: ${title}. The user can open its preview or download its HTML from this chat.` }] };
      }
    }),
    defineTool({
      name: readArtifactTool,
      description: 'Read the HTML source of a published artifact from this chat or another chat in the same delegation, by its artifact ID.',
      parameters: obj({ id: artifactId }),
      replay: 'safe',
      outputLimits: { maxBytes: artifactLimit, maxLines: artifactLimit },
      async execute({ id }, api, ctx) {
        const entry = await api.commit(tx => findWebArtifact(tx, api.conversationId, id), ctx);
        if (!entry) throw new Error('Web artifact not found in this chat or its delegation.');
        return { output: [{ type: 'text', text: entry.data.html }] };
      }
    })
  ]
});
