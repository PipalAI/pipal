import { visibleArguments } from '@pipal/core/contracts';

/** Multiline fields get a readable preview alongside the complete, escaped arguments. */
export function multilineArguments(text: string) {
  const fields: { name: string; text: string }[] = [];
  function collect(name: string, value: unknown) {
    if (typeof value === 'string' && value.includes('\n')) {
      fields.push({ name, text: visibleArguments(value).arguments });
    }
  }
  try {
    const args = JSON.parse(text);
    for (const key of ['command', 'content']) collect(key, args?.[key]);
    if (Array.isArray(args?.edits)) {
      for (const [index, edit] of args.edits.entries()) {
        for (const key of ['oldText', 'newText']) collect(`edits[${index}].${key}`, edit?.[key]);
      }
    }
  } catch { /* Older records can contain plain text. */ }
  return fields;
}
