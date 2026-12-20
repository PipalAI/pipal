import { visibleArguments } from '@pipal/core/contracts';

/** Multiline fields get a readable preview alongside the complete, escaped arguments. */
export function multilineArguments(text: string) {
  const fields: { name: string; text: string }[] = [];
  try {
    const args = JSON.parse(text);
    for (const name of ['command', 'content']) {
      const value = args?.[name];
      if (typeof value === 'string' && value.includes('\n')) {
        fields.push({ name, text: visibleArguments(value).arguments });
      }
    }
  } catch { /* Older records can contain plain text. */ }
  return fields;
}

/** Only describe complete, bounded requests. The tool result is the authority on what ran. */
export function requestedEdit(text: string) {
  if (text.length > 64 * 1024) return;
  try {
    const args = JSON.parse(text);
    if (typeof args?.path !== 'string' || !args.path || Object.keys(args).length !== 2 ||
        !Array.isArray(args.edits) || !args.edits.length || args.edits.length > 20) return;
    const edits: { oldText: string; newText: string }[] = [];
    for (const edit of args.edits) {
      if (typeof edit?.oldText !== 'string' || typeof edit.newText !== 'string' || Object.keys(edit).length !== 2) return;
      edits.push(edit);
    }
    return { path: visibleArguments(JSON.stringify(args.path)).arguments, edits };
  } catch { /* Older records can contain plain text. */ }
}

/** Emphasize one changed span without guessing the file's contents or matching separate hunks. */
export function replacement(oldText: string, newText: string) {
  // Quote both sides when spacing alone changes or characters would disappear.
  const escaped = [oldText, newText].some(value => /^\s+$|\p{Cs}/u.test(value) || visibleArguments(value).hiddenCharacters) ||
    (oldText !== newText && oldText.replace(/\s/g, '') === newText.replace(/\s/g, ''));
  const a = escaped ? visibleArguments(JSON.stringify(oldText)).arguments : oldText;
  const b = escaped ? visibleArguments(JSON.stringify(newText)).arguments : newText;
  const limit = Math.min(a.length, b.length);
  let start = 0, end = 0;
  while (start < limit && a[start] === b[start]) start++;
  while (start + end < limit && a.at(-end - 1) === b.at(-end - 1)) end++;
  // Expand the two boundaries to whole graphemes without splitting the entire edit.
  if (/[^\x00-\x7f]/.test(a + b)) {
    const segmenter = new Intl.Segmenter();
    const [left, right] = [a, b].map(text => {
      const parts = segmenter.segment(text);
      start = parts.containing(start)?.index ?? start;
      const last = parts.containing(text.length - end - 1);
      return last ? text.length - last.index - last.segment.length : end;
    });
    // Identical code units can belong to different flags on the two sides.
    end = left === right ? left : 0;
  }
  return { escaped, prefix: a.slice(0, start), suffix: a.slice(a.length - end),
    find: a.slice(start, a.length - end), insert: b.slice(start, b.length - end) };
}
