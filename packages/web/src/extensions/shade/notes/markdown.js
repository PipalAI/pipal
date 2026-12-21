const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (text) => String(text).replace(/[&<>"']/g, (c) => ESCAPES[c]);

const BLANK = /^\s*$/;
const HEADING = /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(?:\[([ xX])\](?:\s+|$))?(.*)$/;
const OPEN_FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/;

// A fence closes on a run of its own character at least as long as the one that opened it.
function closesFence(line, fence) {
  const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
  return close !== null && close[1][0] === fence[0] && close[1].length >= fence.length;
}

/* ------------------------------------------------------------- highlight */

const span = (cls, text) => (text ? `<span class="shade-md-${cls}">${esc(text)}</span>` : "");

// Inline marks, leftmost first: code, bold, italic, strikethrough, links and
// bare URLs. Each keeps its markers, dimmed.
const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*|__[^_\n]+__)|(\*[^*\s][^*\n]*\*|_[^_\s][^_\n]*_)|(~~[^~\n]+~~)|(!?\[[^\]\n]*\]\([^)\s]*\))|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"*_~])/g;
const WORD = /[A-Za-z0-9]/;

function inlineMarks(text) {
  let out = "";
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    const token = m[0];
    const at = m.index;
    out += esc(text.slice(last, at));
    last = at + token.length;
    const wrap = (cls, size) =>
      `<span class="shade-md-${cls}">${span("mark", token.slice(0, size))}${inlineMarks(token.slice(size, -size))}${span("mark", token.slice(-size))}</span>`;
    if (m[1]) out += span("code", token);
    else if (m[2]) out += wrap("bold", 2);
    else if (m[3]) {
      // snake_case_names are not emphasis.
      const inWord = token[0] === "_" && (WORD.test(text[at - 1] ?? "") || WORD.test(text[last] ?? ""));
      out += inWord ? esc(token) : wrap("italic", 1);
    } else if (m[4]) out += wrap("strike", 2);
    else if (m[5]) {
      const open = token[0] === "!" ? 2 : 1;
      const mid = token.indexOf("](");
      out += span("mark", token.slice(0, open)) + span("link", token.slice(open, mid)) + span("mark", "](") +
        span("url", token.slice(mid + 2, -1)) + span("mark", ")");
    } else out += span("url", token);
  }
  return out + esc(text.slice(last));
}

const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(\[[ xX]\](?=\s|$))?(.*)$/;

function nextFence(line, fence) {
  if (fence) return closesFence(line, fence) ? null : fence;
  return line.match(OPEN_FENCE)?.[1] ?? null;
}

// Keep whole lines together. Reuse the blocks on both sides of an edit, even when
// Enter or Backspace changes the line numbers of everything below the cursor.
export function editorBlocks(src, previous = []) {
  let start = 0, end = src.length;
  let first = 0, last = previous.length;
  while (first + 1 < last && src.startsWith(previous[first].text, start)) {
    start += previous[first++].text.length;
  }
  while (first + 1 < last) {
    const { text } = previous[last - 1];
    const at = end - text.length;
    if (at <= start || src[at - 1] !== "\n" || !src.endsWith(text, end)) break;
    end = at;
    last--;
  }

  const blocks = previous.slice(0, first);
  let fence = previous[first]?.fence ?? null;
  function append(text) {
    blocks.push({ text, fence });
    for (const line of text.split("\n")) fence = nextFence(line, fence);
  }
  const lines = src.slice(start, end).split("\n");
  if (end < src.length) lines.pop();
  // Leave room for a few more lines before splitting an edited block.
  for (let i = 0; i < lines.length;) {
    const next = i + 48 < lines.length ? i + 32 : lines.length;
    append(lines.slice(i, next).join("\n") + (next < lines.length || end < src.length ? "\n" : ""));
    i = next;
  }
  // A changed fence can affect the following blocks until the next matching boundary.
  while (last < previous.length && previous[last].fence !== fence) {
    append(previous[last++].text);
  }
  return blocks.concat(previous.slice(last));
}

export function highlight(src, fence = null) {
  const out = [];
  for (const line of String(src ?? "").split("\n")) {
    const before = fence;
    fence = nextFence(line, fence);
    if (before || fence) {
      out.push(span(before && fence ? "codeblock" : "fence", line));
      continue;
    }
    let m = line.match(/^(\s{0,3})(#{1,6})(\s.*)?$/);
    if (m) {
      out.push(`${esc(m[1])}<span class="shade-md-heading">${span("mark", m[2])}${inlineMarks(m[3] ?? "")}</span>`);
      continue;
    }
    if (RULE.test(line)) {
      out.push(span("hr", line));
      continue;
    }
    m = line.match(/^(\s*)(>+)(.*)$/);
    if (m) {
      out.push(`${esc(m[1])}${span("quote-mark", m[2])}<span class="shade-md-quote">${inlineMarks(m[3])}</span>`);
      continue;
    }
    m = line.match(LIST_ITEM);
    if (m) {
      const [, indent, marker, space, box, rest] = m;
      const done = Boolean(box) && box[1] !== " ";
      const gap = done ? rest.match(/^\s*/)[0] : ""; // the strike starts at the words
      out.push(esc(indent) + span("bullet", marker) + esc(space) + (box ? span(done ? "box-done" : "box", box) : "") +
        (done ? `${esc(gap)}<span class="shade-md-done">${inlineMarks(rest.slice(gap.length))}</span>` : inlineMarks(rest)));
      continue;
    }
    out.push(inlineMarks(line));
  }
  return out.join("\n");
}

/* ---------------------------------------------------------------- render */

const safeUrl = (url) => /^(https?:\/\/|mailto:)/i.test(url);
const anchor = (url, inner) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
// A code span ends at a whole run of as many backticks as opened it.
const CODE_SPAN = /(?<!`)(`+)(?!`)([^\n]+?)(?<!`)\1(?!`)/g;
const TABLE_TOKEN = new RegExp(CODE_SPAN.source + String.raw`|\\[\\|]|\|`, "g");

// Finished HTML waits in numbered slots, out of reach of later passes. A link's
// label can hold a code slot, so slots are restored recursively. Its URL never
// holds one, which keeps slot contents out of attribute values.
function inlineHtml(raw) {
  const slots = [];
  const keep = (htmlText) => `\u0001${slots.push(htmlText) - 1}\u0002`;
  let s = String(raw).replace(/[\u0001\u0002]/g, "");
  s = s.replace(CODE_SPAN, (_, ticks, code) => {
    // codeSpan pads longer delimiters so literal backticks stay inside.
    if (ticks.length > 1 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
    return keep(`<code>${esc(code)}</code>`);
  });

  function render(text) {
    // Images are not fetched: a preview should not load anything by itself.
    text = text.replace(/(!?)\[([^\]\n]*)\]\(([^()\s\u0001\u0002]+)\)/g, (whole, bang, label, url) =>
      safeUrl(url) ? keep(anchor(url, label ? render(label) : esc(url))) : whole);
    text = text.replace(/https?:\/\/[^\s<>()\u0001\u0002]*[^\s<>().,;:!?'"*_~\u0001\u0002]/g, (url) => keep(anchor(url, esc(url))));
    return esc(text)
      .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?=[^\w]|$)/g, "$1<strong>$2</strong>")
      .replace(/\*(?=[^\s*])([\s\S]*?[^\s*])\*/g, "<em>$1</em>")
      .replace(/(^|[^\w])_(?=[^\s_])([\s\S]*?[^\s_])_(?=[^\w]|$)/g, "$1<em>$2</em>")
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");
  }

  const restore = (text) => text.replace(/\u0001(\d+)\u0002/g, (_, i) => restore(slots[Number(i)]));
  return restore(render(s));
}

function list(lines, i, base) {
  let out = "";
  const stack = []; // open lists: { indent, tag }
  while (i < lines.length) {
    const line = lines[i];
    const m = line.match(ITEM);
    if (!m) {
      if (BLANK.test(line) && i + 1 < lines.length && ITEM.test(lines[i + 1])) {
        i++;
        continue;
      }
      if (!BLANK.test(line) && /^\s{2,}\S/.test(line) && stack.length) {
        out += `<br>${inlineHtml(line.trim())}`; // a continuation of the item
        i++;
        continue;
      }
      break;
    }
    const indent = m[1].replace(/\t/g, "    ").length;
    const tag = /\d/.test(m[2]) ? "ol" : "ul";
    while (stack.length && indent < stack[stack.length - 1].indent) out += `</li></${stack.pop().tag}>`;
    const top = stack[stack.length - 1];
    if (top && indent === top.indent && top.tag !== tag) out += `</li></${stack.pop().tag}>`;
    const parent = stack[stack.length - 1];
    if (!parent || indent > parent.indent) {
      const start = tag === "ol" ? parseInt(m[2], 10) : 1;
      out += `<${tag}${start !== 1 ? ` start="${start}"` : ""}>`;
      stack.push({ indent, tag });
    } else {
      out += "</li>";
    }
    if (m[3] === undefined) out += `<li>${inlineHtml(m[4])}`;
    else {
      const done = m[3] !== " ";
      out += `<li class="task-list-item"><label><input type="checkbox" data-line="${base + i}"${done ? " checked" : ""}> ${inlineHtml(m[4])}</label>`;
    }
    i++;
  }
  while (stack.length) out += `</li></${stack.pop().tag}>`;
  return [out, i];
}

function blockBoundary(line) {
  return BLANK.test(line) || OPEN_FENCE.test(line) || HEADING.test(line) ||
    RULE.test(line) || /^\s*>/.test(line) || ITEM.test(line);
}

function tableCells(line) {
  const row = line.trim();
  const cells = [];
  let start = 0;
  // Skip code spans and backslash escapes before looking for the next separator.
  for (const token of row.matchAll(TABLE_TOKEN)) {
    if (token[0] !== "|") continue;
    if (token.index > 0) cells.push(row.slice(start, token.index));
    start = token.index + 1;
  }
  if (start < row.length) cells.push(row.slice(start));
  return cells.map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function tableHead(lines, i) {
  const divider = lines[i + 1];
  if (!divider || !/[|:]/.test(divider)) return null; // Plain dashes already mark a rule.
  const marks = tableCells(divider);
  if (!marks.length || marks.some((mark) => !/^:?-+:?$/.test(mark))) return null;
  const cells = tableCells(lines[i]);
  return cells.length === marks.length ? { cells, marks } : null;
}

function table(lines, i, head) {
  const attrs = head.marks.map((mark) => {
    if (mark.startsWith(":")) return mark.endsWith(":") ? ' align="center"' : ' align="left"';
    return mark.endsWith(":") ? ' align="right"' : "";
  });
  const row = (tag, cells) => "<tr>" + attrs.map((attr, column) =>
    `<${tag}${attr}>${inlineHtml(cells[column] ?? "")}</${tag}>`).join("") + "</tr>";
  const body = [];
  i += 2;
  while (i < lines.length && !blockBoundary(lines[i])) body.push(row("td", tableCells(lines[i++])));
  const tbody = body.length ? `<tbody>${body.join("")}</tbody>` : "";
  return [`<table><thead>${row("th", head.cells)}</thead>${tbody}</table>`, i];
}

function blocks(lines, base) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(OPEN_FENCE);
    if (fence) {
      const code = [];
      i++;
      while (i < lines.length && !closesFence(lines[i], fence[1])) {
        code.push(lines[i]);
        i++;
      }
      i++; // the closing fence, if any
      const lang = fence[2] ? ` class="language-${esc(fence[2])}"` : "";
      out.push(`<pre><code${lang}>${esc(code.join("\n"))}</code></pre>`);
      continue;
    }
    if (BLANK.test(line)) {
      i++;
      continue;
    }
    const heading = line.match(HEADING);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${inlineHtml(heading[2] ?? "")}</h${level}>`);
      i++;
      continue;
    }
    if (RULE.test(line)) {
      out.push("<hr>");
      i++;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const start = i;
      const inner = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) inner.push(lines[i++].replace(/^\s*>\s?/, ""));
      out.push(`<blockquote>${blocks(inner, base + start)}</blockquote>`);
      continue;
    }
    if (ITEM.test(line)) {
      const [listHtml, next] = list(lines, i, base);
      out.push(listHtml);
      i = next;
      continue;
    }
    const head = tableHead(lines, i);
    if (head) {
      const [tableHtml, next] = table(lines, i, head);
      out.push(tableHtml);
      i = next;
      continue;
    }
    const para = [lines[i++]];
    while (i < lines.length && !blockBoundary(lines[i]) && !tableHead(lines, i)) para.push(lines[i++]);
    out.push(`<p>${para.map((l) => inlineHtml(l.trim())).join("<br>")}</p>`);
  }
  return out.join("");
}

// Task checkboxes carry data-line, the source line they toggle (toggleTask).
export function renderMarkdown(src) {
  return blocks(String(src ?? "").replace(/\r\n?/g, "\n").split("\n"), 0);
}

/* --------------------------------------------------------------- editing */

const lineStart = (value, at) => at === 0 ? 0 : value.lastIndexOf("\n", at - 1) + 1;
const lineEnd = (value, at) => {
  const end = value.indexOf("\n", at);
  return end < 0 ? value.length : end;
};

// Enter at the end of a list item or quote: the next item, numbered on.
// Enter on an empty one ends the list instead. Null: an ordinary Enter.
export function continueList(value, caret) {
  const start = lineStart(value, caret);
  const before = value.slice(start, caret);
  if (value.slice(caret, lineEnd(value, caret)).trim()) return null; // mid-line
  const quote = before.match(/^(\s*>+\s?)(.*)$/);
  const item = before.match(/^(\s*)(?:([-*+])|(\d{1,9})([.)]))(\s+)(\[[ xX]\](?:\s+|$))?(.*)$/);
  if (item) {
    const [, indent, bullet, num, delim, space, box, rest] = item;
    if (!rest.trim()) return { from: start, to: caret, insert: "", select: [start, start] };
    const marker = bullet ?? `${Number(num) + 1}${delim}`;
    const next = `\n${indent}${marker}${space}${box ? "[ ] " : ""}`;
    return { from: caret, to: caret, insert: next, select: [caret + next.length, caret + next.length] };
  }
  if (quote) {
    if (!quote[2].trim()) return { from: start, to: caret, insert: "", select: [start, start] };
    const next = `\n${quote[1]}`;
    return { from: caret, to: caret, insert: next, select: [caret + next.length, caret + next.length] };
  }
  return null;
}

export const isListLine = (value, at) => ITEM.test(value.slice(lineStart(value, at), lineEnd(value, at)));

// Tab and Shift+Tab: indent or outdent every line the selection touches.
export function shiftLines(value, selStart, selEnd, outdent) {
  const from = lineStart(value, selStart);
  const to = lineEnd(value, Math.max(selStart, selEnd - (selEnd > selStart && value[selEnd - 1] === "\n" ? 1 : 0)));
  const lines = value.slice(from, to).split("\n");
  let delta0 = 0;
  let total = 0;
  const changed = lines.map((line, index) => {
    let next;
    if (outdent) next = line.replace(/^( {1,2}|\t)/, "");
    else next = `  ${line}`;
    const delta = next.length - line.length;
    if (index === 0) delta0 = delta;
    total += delta;
    return next;
  });
  const insert = changed.join("\n");
  const start = Math.max(from, selStart + delta0);
  return { from, to, insert, select: [start, Math.max(start, selEnd + total)] };
}

function taskEdit(value, start) {
  const line = value.slice(start, lineEnd(value, start));
  const match = line.match(/^(\s*(?:>\s?)*\s*(?:[-*+]|\d{1,9}[.)])\s+\[)([ xX])\](?=\s|$)/);
  if (!match) return null;
  const at = start + match[1].length;
  return { from: at, to: at + 1, insert: match[2] === " " ? "x" : " " };
}

export function toggleTask(value, lineIndex) {
  if (!Number.isInteger(lineIndex) || lineIndex < 0) return null;
  let start = 0;
  for (let i = 0; i < lineIndex; i++) {
    start = value.indexOf("\n", start) + 1;
    if (!start) return null;
  }
  return taskEdit(value, start);
}

// The task on the caret's line (Mod+Enter).
export function toggleTaskAt(value, caret) {
  const edit = taskEdit(value, lineStart(value, caret));
  return edit && { ...edit, select: [caret, caret] };
}

// Mod+B / Mod+I: wrap the selection in a marker, or unwrap it.
export function wrapSelection(value, selStart, selEnd, marker) {
  const n = marker.length;
  const inner = value.slice(selStart, selEnd);
  if (value.slice(selStart - n, selStart) === marker && value.slice(selEnd, selEnd + n) === marker) {
    return { from: selStart - n, to: selEnd + n, insert: inner, select: [selStart - n, selEnd - n] };
  }
  if (inner.length > 2 * n && inner.startsWith(marker) && inner.endsWith(marker)) {
    const bare = inner.slice(n, -n);
    return { from: selStart, to: selEnd, insert: bare, select: [selStart, selStart + bare.length] };
  }
  return { from: selStart, to: selEnd, insert: `${marker}${inner}${marker}`, select: [selStart + n, selEnd + n] };
}
