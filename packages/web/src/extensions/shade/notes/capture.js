import { blockquote, toMarkdown } from './markdown.js';

const region = '[data-pipal-region="transcript"]';
const skip = '.speaker,.actions,.code-bar,.visually-hidden,[aria-hidden="true"],.delegate-transcript,.sent-files img,.sent-files small';
const rows = 'article[data-message-id], details.tool-activity, details.tool-group';
const mainFlow = transcript => transcript?.querySelector(':scope > .transcript-flow');

function closedDetailsBody(node) {
  const parent = node.parentElement;
  return parent?.matches('details:not([open])') && node !== parent.querySelector(':scope > summary');
}

function speaker(row) {
  if (!row.dataset.messageId) return 'Tool';
  // Workspace changes are standalone notices with their own message anchors.
  if (row.querySelector(':scope > .workspace-change')) return null;
  return row.querySelector('.speaker')?.textContent.trim() || 'Message';
}

// Keep the original ancestors so a partial selection in a code block, table
// or nested list retains its Markdown structure and fence language.
export function captureSelection(conversationId) {
  const selection = document.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const transcript = document.querySelector(region);
  if (!transcript || !transcript.contains(range.startContainer) || !transcript.contains(range.endContainer)) return null;
  const flow = mainFlow(transcript);
  if (!flow) return null;
  const parts = [];
  let gap = 0;
  for (const row of flow.children) {
    if (row.classList.contains('history-gap')) gap = parts.length;
    if (!row.matches(rows) || !range.intersectsNode(row)) continue;
    // Touching a row at a range endpoint can leave Markdown structure (such
    // as an empty table cell) even when none of its content was selected.
    let hasContent = false;
    const text = toMarkdown(row, {
      skip: node => {
        if (!range.intersectsNode(node) || node.matches(skip) || closedDetailsBody(node)) return true;
        const { display, visibility } = getComputedStyle(node);
        if (display === 'none' || visibility !== 'visible') return true;
        if (node.matches('img,hr')) hasContent = true;
        return false;
      },
      text: (node, end = node.length) => {
        if (!range.intersectsNode(node) || closedDetailsBody(node)) return '';
        const selected = node.nodeValue.slice(node === range.startContainer ? range.startOffset : 0,
          node === range.endContainer ? Math.min(end, range.endOffset) : end);
        if (selected.trim()) hasContent = true;
        return selected;
      },
      url: (href, node) => {
        // Internal upload links do not attach a file to a reply. Keep the filename.
        if (node.closest('.sent-files')) return null;
        try {
          const url = new URL(href, location.href);
          return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : null;
        } catch { return null; }
      }
    });
    if (!hasContent || !text.trim()) continue;
    parts.push({ text, name: speaker(row), id: row.dataset.messageId });
  }
  if (!parts.length) return null;
  if (gap && gap < parts.length) parts.splice(gap, 0, { text: '_Intervening messages omitted._' });
  const source = new URL(location.href);
  const anchored = parts.find(part => part.id);
  source.hash = anchored ? 'message-' + anchored.id : '';
  const title = document.querySelector('[data-pipal-region="header"] h1')?.textContent || 'Conversation';
  const rects = [...range.getClientRects()].filter(rect => rect.width && rect.height);
  const first = rects[0], last = rects.at(-1);
  if (!last || last.bottom < 0 || last.top > innerHeight) return null;
  return {
    conversationId,
    body: parts.map(p => parts.length > 1 && p.name ? '**' + p.name + ':**\n' + p.text : p.text).join('\n\n'),
    quote() { return blockquote(this.body); },
    source: { url: source.href, title },
    left: last.right,
    top: Math.max(8, Math.min(innerHeight - 52, first.top > 56 ? first.top - 52 : last.bottom + 4))
  };
}
