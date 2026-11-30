import type { Context } from '@earendil-works/chord/context';
import { defineDoc, defineEntry, defineExtension, defineTool, type ConversationId, type Cursor, type EntryId, type ToolExecutionApi, type Tx } from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';

const artifactLimit = 64 * 1024;
const idPattern = /^[1-9][0-9]{0,15}$/;
const artifactId = str({ pattern: idPattern.source });
export const publishArtifactTool = 'publish_web_artifact';
export const readArtifactTool = 'read_web_artifact';
export const WebArtifactEntry = defineEntry<{ title: string; html: string; revises?: string }>('pipal.web-artifact');
const PublishedArtifact = defineDoc<{ entryId?: EntryId }>({
  kind: 'pipal.published-artifact', version: 1, scope: 'task', initial: () => ({}), checkpointWhen: () => true
});
const previewLimits = 'The preview runs in a sandboxed frame that blocks fetches and external subresources, with no storage (localStorage, sessionStorage, IndexedDB, cookies), and no navigation or popups. Inline scripts and styles, eval, WebAssembly, forms handled in JavaScript, alert/confirm/prompt, and data: or blob: images, media and workers work.';

// A delegation tree is a top-level chat and the specialist conversations its tool calls own.
async function treeRoot(tx: Tx, id: ConversationId) {
  for (let owner = (await tx.conversation(id))?.owner; owner; owner = (await tx.conversation(id))?.owner) id = owner.conversationId;
  return id;
}

/** A web artifact published in the delegation tree of `conversationId`. */
export async function findWebArtifact(tx: Tx, conversationId: ConversationId, id: string) {
  const entryId = Number(id);
  if (!idPattern.test(id) || !Number.isSafeInteger(entryId)) return;
  const entry = await tx.entry(WebArtifactEntry, entryId as EntryId);
  if (entry && (entry.conversationId === conversationId || await treeRoot(tx, entry.conversationId) === await treeRoot(tx, conversationId))) return entry;
}

/** The artifacts published in one conversation, in order. */
export async function webArtifactRefs(api: ToolExecutionApi, conversationId: ConversationId, ctx: Context) {
  // The WebArtifactRef shape, as JSON for tool details.
  const refs: { id: string; conversationId: string; title: string; revises?: string }[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await api.commit(tx => tx.scanEntries({ conversationId, order: 'ascending' }, 100, cursor), ctx);
    for (const entry of page.items) {
      if (!WebArtifactEntry.is(entry) || entry.conversationId !== conversationId) continue;
      const { title, revises } = entry.data;
      refs.push({ id: String(entry.id), conversationId: String(conversationId), title, ...(revises !== undefined && { revises }) });
    }
    cursor = page.next;
  } while (cursor);
  return refs;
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
        const id = await api.commit(async tx => {
          const published = await tx.doc(PublishedArtifact, api.taskId);
          if (published.entryId !== undefined) return published.entryId;
          if (revises !== undefined && !await findWebArtifact(tx, api.conversationId, revises)) {
            throw new Error('The artifact to revise was not found in this chat or its delegation.');
          }
          const entry = await tx.appendEntry(WebArtifactEntry, api.conversationId, { data: { title, html, ...(revises !== undefined && { revises }) } });
          published.entryId = entry.id;
          return entry.id;
        }, ctx);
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
