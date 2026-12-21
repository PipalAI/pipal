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

// Internal upload links do not attach a file to a reply. Keep the filename.
function linkTarget(node, attribute) {
  const value = node.getAttribute(attribute);
  if (!value || node.closest?.('.sent-files')) return null;
  const url = URL.parse(value, globalThis.location?.href);
  return url && ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : null;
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
  // A selection within one message needs only its top-level row, even in a long chat.
  const common = range.commonAncestorContainer;
  const single = (common.nodeType === 1 ? common : common.parentElement)?.closest('.transcript-flow > *');
  for (const row of single?.parentElement === flow ? [single] : flow.children) {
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

/* ---------------------------------------------------------- page to note */

function blockquote(text) {
  return text.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");
}

const DROP = new Set([
  "SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "BUTTON", "SVG", "CANVAS", "IFRAME", "OBJECT", "EMBED",
  "SELECT", "TEXTAREA", "AUDIO", "VIDEO",
]);
const BLOCK = new Set([
  "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DETAILS", "DIV", "DL", "DT", "FIELDSET", "FIGCAPTION",
  "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "LI", "MAIN", "NAV", "OL",
  "P", "PRE", "SECTION", "SUMMARY", "TABLE", "UL",
]);

const oneLine = (text) => text.replace(/\s+/g, " ").trim();
// Spaces around emphasis go outside its markers: "a<b> b </b>c" is "a **b** c".
const wrapIn = (text, mark, end = mark) => {
  const [, lead, inner, trail] = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
  return inner ? `${lead}${mark}${inner}${end}${trail}` : text;
};
function backticks(text, minimum) {
  let size = minimum;
  for (const [run] of text.matchAll(/`+/g)) size = Math.max(size, run.length + 1);
  return "`".repeat(size);
}
const codeSpan = (text) => {
  const t = text.replace(/\n/g, " ");
  if (!t.trim()) return t;
  const ticks = backticks(t, 1);
  return ticks.length > 1 ? `${ticks} ${t} ${ticks}` : `${ticks}${t}${ticks}`;
};
// A paragraph's lines, each with its spaces evened out.
const tidy = (text) => text.split("\n").map((line) => line.replace(/[ \t]+/g, " ").trim()).join("\n").replace(/^\n+|\n+$/g, "");

/**
 * Serialize a selected transcript block. Keep the original ancestors for partial selections.
 * @template T
 * @param {T} root
 * @param {{
 *   skip?: (element: T) => boolean,
 *   text?: (node: { nodeValue: string }, end?: number) => string,
 * }} [options]
 */
export function toMarkdown(root, { skip = () => false, text = (n, end) => (n.nodeValue ?? "").slice(0, end) } = {}) {
  const tag = (n) => n.nodeName?.toUpperCase();
  const gone = (n) => n.nodeType === 1 && (DROP.has(tag(n)) || n.getAttribute("hidden") !== null || skip(n));
  const isBlock = (n) => n.nodeType === 1 && BLOCK.has(tag(n));

  function contents(n, literal = false) {
    let out = "";
    for (const child of n.childNodes) out += inline(child, literal);
    return out;
  }

  function inline(n, literal = false) {
    if (n.nodeType === 3) return literal ? text(n) : text(n).replace(/[\t\n\r ]+/g, " ");
    if (n.nodeType !== 1 || gone(n)) return "";
    const name = tag(n);
    if (name === "BR") return "\n";
    // Code and plain messages keep all whitespace and ignore inline styling.
    if (literal) return contents(n, true);
    switch (name) {
      case "STRONG": case "B": return wrapIn(contents(n), "**");
      case "EM": case "I": case "CITE": case "DFN": return wrapIn(contents(n), "_");
      case "DEL": case "S": case "STRIKE": return wrapIn(contents(n), "~~");
      case "SUB": return wrapIn(contents(n), "<sub>", "</sub>");
      case "SUP": return wrapIn(contents(n), "<sup>", "</sup>");
      case "CODE": case "KBD": case "SAMP": return codeSpan(contents(n, true));
      case "INPUT": return "";
      case "A": {
        const label = contents(n);
        const to = linkTarget(n, "href");
        if (!to || !label.trim()) return label;
        const [, lead, words, trail] = label.match(/^(\s*)([\s\S]*?)(\s*)$/);
        return `${lead}${words === to ? to : `[${words.replace(/\n/g, " ")}](${to})`}${trail}`;
      }
      case "IMG": {
        const alt = oneLine((n.getAttribute("alt") ?? "").replace(/[[\]]/g, ""));
        const to = linkTarget(n, "src");
        return to ? `![${alt}](${to})` : alt;
      }
      default: return contents(n);
    }
  }

  // A container's blocks, each a Markdown string.
  function blocks(n) {
    const out = [];
    let para = "";
    const flush = () => {
      const p = tidy(para);
      if (p.trim()) out.push(p);
      para = "";
    };
    for (const c of n.childNodes) {
      if (isBlock(c)) {
        if (gone(c)) continue;
        flush();
        out.push(...block(c));
      } else para += inline(c);
    }
    flush();
    return out;
  }

  function block(n) {
    const name = tag(n);
    if (/^H[1-6]$/.test(name)) {
      const words = oneLine(contents(n));
      return words ? [`${"#".repeat(Number(name[1]))} ${words}`] : [];
    }
    // Pipal displays the original Markdown of user messages as pre-wrapped
    // plain text. Preserve its line breaks and indentation on capture.
    if (n.classList?.contains("plain")) return [contents(n, true)];
    if (name === "PRE") return codeBlock(n);
    if (name === "UL" || name === "OL") return list(n);
    if (name === "LI") {
      const item = listItem(n, "- ");
      return item ? [item] : [];
    }
    if (name === "BLOCKQUOTE") {
      const inner = blocks(n).join("\n\n");
      return inner ? [blockquote(inner)] : [];
    }
    if (name === "HR") return ["---"];
    if (name === "TABLE") return table(n);
    return blocks(n);
  }

  function codeBlock(pre) {
    const code = Array.from(pre.childNodes).find((c) => c.nodeType === 1 && tag(c) === "CODE");
    const classes = `${(code ?? pre).getAttribute("class") ?? ""} ${pre.getAttribute("class") ?? ""}`;
    const toolbar = pre.previousElementSibling;
    const pipalLanguage = toolbar?.classList.contains("code-bar") ? toolbar.firstElementChild?.textContent : "";
    const lang = classes.match(/(?:^|\s)lang(?:uage)?-([\w+#.-]+)/)?.[1] || pre.getAttribute("data-lang") || pipalLanguage || "";
    const body = contents(pre, true).replace(/^\n+/, "").replace(/\s+$/, "");
    if (!body.trim()) return [];
    const fence = backticks(body, 3);
    return [`${fence}${lang}\n${body}\n${fence}`];
  }

  // Pipal renders a task as a leading glyph. Other renderers use a checkbox input.
  function checkbox(n) {
    for (const c of n.childNodes) {
      if (c.nodeType === 3) {
        const value = (c.nodeValue ?? "").trimStart();
        if (!value) continue;
        return /^[☑☐](?:\s|$)/.test(value) ? c : null;
      }
      if (c.nodeType !== 1) break;
      const name = tag(c);
      if (name === "INPUT") return (c.getAttribute("type") ?? "").toLowerCase() === "checkbox" ? c : null;
      return name === "P" || name === "LABEL" || name === "SPAN" ? checkbox(c) : null;
    }
    return null;
  }

  function listItem(li, marker) {
    const parts = blocks(li);
    if (!parts.length) return "";
    const box = checkbox(li);
    const glyph = box?.nodeType === 3 ? box.nodeValue.trimStart()[0] : null;
    if (glyph && text(box, box.nodeValue.indexOf(glyph) + 1).includes(glyph)) {
      parts[0] = parts[0].slice(1).trimStart();
    }
    const done = glyph ? glyph === "☑" : box && (typeof box.checked === "boolean" ? box.checked : box.getAttribute("checked") !== null);
    const pad = " ".repeat(marker.length);
    const body = parts.join("\n").split("\n").map((line, i) => (i && line ? pad + line : line)).join("\n");
    return `${marker}${box ? (done ? "[x] " : "[ ] ") : ""}${body}`;
  }

  function list(n) {
    const ordered = tag(n) === "OL";
    let number = Number.parseInt(n.getAttribute("start") ?? "1", 10);
    if (!Number.isFinite(number)) number = 1;
    const items = [];
    for (const c of n.childNodes) {
      if (c.nodeType !== 1) continue;
      const name = tag(c);
      // Items keep their numbers when the selection starts partway down.
      const marker = ordered ? `${number}. ` : "- ";
      if (name === "LI") number += 1;
      if (gone(c)) continue;
      if (name === "LI") {
        const item = listItem(c, marker);
        if (item) items.push(item);
      } else if (name === "UL" || name === "OL") {
        // A list directly inside a list belongs to the item before it.
        const nested = list(c).join("\n").split("\n").map((line) => (line ? `  ${line}` : line)).join("\n");
        if (nested.trim()) items.push(nested);
      }
    }
    return items.length ? [items.join("\n")] : [];
  }

  function table(n) {
    const rows = [];
    const delimiters = new Map([["left", ":---"], ["center", ":---:"], ["right", "---:"]]);
    const separator = [];
    let firstColumn = Infinity;
    const collect = (parent) => {
      for (const c of parent.childNodes) {
        if (c.nodeType !== 1 || gone(c)) continue;
        const name = tag(c);
        if (name === "TR") {
          const cells = Array.from(c.childNodes).filter((d) => tag(d) === "TD" || tag(d) === "TH");
          const row = [];
          for (const [i, cell] of cells.entries()) {
            if (gone(cell)) continue;
            row[i] = oneLine(contents(cell)).replace(/\|/g, "\\|");
            separator[i] ??= delimiters.get(cell.getAttribute("align")?.toLowerCase()) ?? "---";
            firstColumn = Math.min(firstColumn, i);
          }
          if (row.length) rows.push(row);
        } else if (name === "THEAD" || name === "TBODY" || name === "TFOOT") collect(c);
      }
    };
    collect(n);
    const width = Math.max(0, ...rows.map((r) => r.length));
    if (!width) return [];
    const line = (cells, fallback = "") => {
      const columns = Array.from({ length: width - firstColumn }, (_, i) => cells[firstColumn + i] ?? fallback);
      return `| ${columns.join(" | ")} |`;
    };
    const lines = rows.map((row) => line(row));
    lines.splice(1, 0, line(separator, "---"));
    return [lines.join("\n")];
  }

  return gone(root) ? "" : block(root).join("\n\n");
}
