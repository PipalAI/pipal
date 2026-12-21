const region = '[data-pipal-region="transcript"]';
const skip = '.speaker,.actions,.code-bar,.visually-hidden,[aria-hidden="true"],.delegate-transcript,.sent-files img,.sent-files small';
const rows = 'article[data-message-id], details.tool-activity, details.tool-group';

function closedDetailsBody(node) {
  const parent = node.parentElement;
  return parent?.localName === 'details' && !parent.open && node !== parent.querySelector(':scope > summary');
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

// The transcript scrolls independently of the window. An endpoint behind the
// composer shouldn't leave controls floating over unrelated content.
function placement(range, transcript) {
  const bounds = transcript.getBoundingClientRect();
  const common = range.commonAncestorContainer;
  const element = common.nodeType === 1 ? common : common.parentElement;
  const box = element?.closest('pre,.table-scroll')?.getBoundingClientRect() ?? bounds;
  const top = Math.max(0, bounds.top, box.top), bottom = Math.min(innerHeight, bounds.bottom, box.bottom);
  const left = Math.max(0, bounds.left, box.left), right = Math.min(innerWidth, bounds.right, box.right);
  const visible = r => r.width && r.height && r.bottom > top && r.top < bottom && r.right > left && r.left < right;
  const rects = range.getClientRects();
  const last = Array.prototype.findLast.call(rects, visible);
  if (!last) return null;
  const first = Array.prototype.find.call(rects, visible);
  return {
    left: Math.min(right, last.right),
    top: Math.max(8, Math.min(innerHeight - 52, first.top > 56 ? first.top - 52 : last.bottom + 4))
  };
}

// Only ancestors of an endpoint can be partially selected. Record their
// child boundaries once, so clipping a word skips the rest of a long reply.
function selectedChildren(range, transcript) {
  const { startContainer, startOffset, endContainer, endOffset } = range;
  const first = new Map([[startContainer, startContainer.childNodes[startOffset]]]);
  const after = new Map([[endContainer, endContainer.childNodes[endOffset]]]);
  for (let n = startContainer; n !== transcript; n = n.parentNode) first.set(n.parentNode, n);
  for (let n = endContainer; n !== transcript; n = n.parentNode) after.set(n.parentNode, n.nextSibling);

  return function* (parent) {
    let child = first.has(parent) ? first.get(parent) : parent.firstChild;
    const stop = after.get(parent);
    for (; child && child !== stop; child = child.nextSibling) yield child;
  };
}

// Keep the original ancestors so a partial selection in a code block, table
// or nested list retains its Markdown structure and fence language.
export function captureSelection(conversationId, previous) {
  const selection = document.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const transcript = document.querySelector(region);
  if (!transcript?.contains(range.commonAncestorContainer)) return null;
  // A scroll or resize keeps the markup of the current selection.
  if (previous && previous.conversationId === conversationId) {
    const point = placement(range, transcript);
    // Retain the retry ID when a selection scrolls out of sight.
    return { ...previous, ...point, hidden: !point };
  }
  const flow = transcript.querySelector(':scope > .transcript-flow');
  if (!flow || !range.intersectsNode(flow)) return null;
  const children = selectedChildren(range, transcript);
  const parts = [];
  let gap = 0, point;
  for (const row of children(flow)) {
    if (row.nodeType !== 1) continue;
    if (row.classList.contains('history-gap')) gap = parts.length;
    if (!row.matches(rows)) continue;
    point ??= placement(range, transcript);
    if (!point) return null;
    // Touching a row at a range endpoint can leave Markdown structure (such
    // as an empty table cell) even when none of its content was selected.
    let hasContent = false;
    const text = toMarkdown(row, {
      children,
      skip: node => {
        if (node.matches(skip) || closedDetailsBody(node)) return true;
        const { display, visibility } = getComputedStyle(node);
        if (display === 'none' || visibility !== 'visible') return true;
        if (node.matches('img,hr')) hasContent = true;
        return false;
      },
      text: (node, end) => {
        // Only the checkbox probe reads a node outside the selected children.
        if (closedDetailsBody(node) || (end !== undefined && !range.intersectsNode(node))) return '';
        const selected = node.nodeValue.slice(node === range.startContainer ? range.startOffset : 0,
          node === range.endContainer ? Math.min(end ?? node.length, range.endOffset) : end);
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
  return {
    conversationId,
    body: parts.map(p => parts.length > 1 && p.name ? '**' + p.name + ':**\n' + p.text : p.text).join('\n\n'),
    quote() { return blockquote(this.body); },
    source: { url: source.href, title },
    ...point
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
const innerText = /\S(?:.*\S)?/s;
const wrapIn = (text, mark, end = mark) => text.replace(innerText, (inner) => mark + inner + end);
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
const tidy = (text) => text.split("\n").map((line) => line.replace(/[ \t]+/g, " ").trim()).join("\n").trim();

/**
 * Serialize a selected transcript block. Keep the original ancestors for partial selections.
 * @template T
 * @param {T} root
 * @param {{
 *   children?: (element: T) => Iterable<Node>,
 *   skip?: (element: T) => boolean,
 *   text?: (node: { nodeValue: string }, end?: number) => string,
 * }} [options]
 */
export function toMarkdown(root, {
  children = n => n.childNodes, skip = () => false, text = (n, end) => (n.nodeValue ?? "").slice(0, end)
} = {}) {
  const tag = (n) => n.nodeName?.toUpperCase();
  const gone = (n) => n.nodeType === 1 && (DROP.has(tag(n)) || n.getAttribute("hidden") !== null || skip(n));
  const isBlock = (n) => n.nodeType === 1 && BLOCK.has(tag(n));

  function contents(n, literal = false) {
    let out = "";
    for (const child of children(n)) out += inline(child, literal);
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
        if (!to) return label;
        return label.replace(innerText, (inner) => inner === to ? to : `[${inner.replace(/\n/g, " ")}](${to})`);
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
      const p = para && tidy(para);
      if (p) out.push(p);
      para = "";
    };
    for (const c of children(n)) {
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
    const body = contents(pre, true).replace(/^\n+/, "").trimEnd();
    if (!body) return [];
    const code = Array.from(pre.childNodes).find(c => tag(c) === "CODE");
    const classes = `${(code ?? pre).getAttribute("class") ?? ""} ${pre.getAttribute("class") ?? ""}`;
    const toolbar = pre.previousElementSibling;
    const pipalLanguage = toolbar?.classList.contains("code-bar") ? toolbar.firstElementChild?.textContent : "";
    const lang = classes.match(/(?:^|\s)lang(?:uage)?-([\w+#.-]+)/)?.[1] || pre.getAttribute("data-lang") || pipalLanguage || "";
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
    let number;
    const items = [];
    for (const c of children(n)) {
      if (c.nodeType !== 1) continue;
      const name = tag(c);
      // A partial selection starts after earlier items, including hidden ones.
      if (ordered && number === undefined) {
        number = Number.parseInt(n.getAttribute("start"), 10);
        if (!Number.isFinite(number)) number = 1;
        for (let p = c.previousElementSibling; p; p = p.previousElementSibling) {
          if (tag(p) === "LI") number++;
        }
      }
      const marker = ordered ? `${number}. ` : "- ";
      if (ordered && name === "LI") number++;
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
      for (const c of children(parent)) {
        if (c.nodeType !== 1 || gone(c)) continue;
        const name = tag(c);
        if (name === "TR") {
          const row = [];
          // A selection can start partway through the first row.
          let column;
          for (const cell of children(c)) {
            if (tag(cell) !== "TD" && tag(cell) !== "TH") continue;
            column ??= cell.cellIndex ?? 0;
            const i = column++;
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
    if (!rows.length) return [];
    const line = (cells, fallback = "") => {
      const columns = Array.from({ length: separator.length - firstColumn }, (_, i) => cells[firstColumn + i] ?? fallback);
      return `| ${columns.join(" | ")} |`;
    };
    const lines = rows.map((row) => line(row));
    lines.splice(1, 0, line(separator, "---"));
    return [lines.join("\n")];
  }

  return gone(root) ? "" : block(root).join("\n\n");
}
