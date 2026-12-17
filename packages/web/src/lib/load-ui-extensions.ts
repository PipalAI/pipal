import type { bundledUiExtensions } from './bundled-ui-extensions';
import type { UiCommand, UiComponent, UiExtension } from './ui-extensions';

const slots = ['newConversation', 'composerActions', 'sidebar', 'headerActions', 'appearance'] as const;
export type UiSlotEntry = { id: string; component: UiComponent };

export class UiRegistry {
  ids: string[] = [];
  usesHostExtensions = false;
  commands: UiCommand[] = [];
  search: { id: string; search: NonNullable<UiExtension['search']> }[] = [];
  sidebar: UiSlotEntry[] = [];
  headerActions: UiSlotEntry[] = [];
  appearance: UiSlotEntry[] = [];
  newConversation: UiSlotEntry[] = [];
  composerActions: UiSlotEntry[] = [];
  errors: string[] = [];
}

type Loader = () => Promise<UiExtension>;

export function installedModules(): Record<string, Loader> {
  const approved = import.meta.glob<UiExtension>('../.pipal-ui-active/*.js', { import: 'default' });
  const modules: Record<string, Loader> = {
    'prompt-starters': async () => (await import('../extensions/prompt-starters/index')).default,
    shade: async () => (await import('../extensions/shade/index')).default
  } satisfies Record<typeof bundledUiExtensions[number], Loader>;
  // A pre-existing approved pin takes precedence until the operator removes it.
  for (const [path, load] of Object.entries(approved)) {
    modules[path.slice('../.pipal-ui-active/'.length, -'.js'.length)] = load;
  }
  return modules;
}

const descriptions = new Map([
  ['prompt-starters', 'Insert a prompt in a new chat with the Starters menu or /starter.'],
  ['shade', 'Customize themes and fonts, see workspace details in new chats and keep Markdown notes.']
]);

export function extensionDetails(id: string) {
  const metadata = document.querySelector<HTMLMetaElement>(`meta[name="pipal-extension"][content="${CSS.escape(id)}"]`);
  return {
    name: metadata?.dataset.label || (id === 'prompt-starters' ? 'Prompt starters' : id),
    description: metadata?.dataset.description || descriptions.get(id) || 'No description provided.'
  };
}

/** Vite bundles each extension separately so a failed import leaves the workspace usable. */
export async function loadUiExtensions(
  reservedCommands: readonly string[],
  modules = installedModules(),
  disabled: ReadonlySet<string> = new Set()
): Promise<UiRegistry> {
  const registry = new UiRegistry();
  const commands = new Set(reservedCommands);
  const ids = Object.keys(modules).filter(id => !disabled.has(id)).sort();
  const imports = await Promise.allSettled(ids.map(async id => modules[id]()));
  for (const [index, result] of imports.entries()) {
    const id = ids[index];
    try {
      if (result.status === 'rejected') throw result.reason;
      const extension = result.value;
      if (extension?.id !== id) throw new Error(`Expected the enabled extension to export ID ${id}.`);
      if (!/^[a-z][a-z0-9._-]*$/.test(id)) throw new Error('Expected a default export with a lowercase extension ID.');
      for (const slot of slots) {
        if (extension[slot] !== undefined && typeof extension[slot] !== 'function') {
          throw new Error(`Expected a Svelte component for ${slot}.`);
        }
      }
      if (extension.search !== undefined && typeof extension.search !== 'function') {
        throw new Error('Expected a function for search.');
      }
      if (extension.usesHostExtensions !== undefined && typeof extension.usesHostExtensions !== 'boolean') {
        throw new Error('Expected a boolean for usesHostExtensions.');
      }
      const entries = extension.commands === undefined ? [] : extension.commands;
      if (!Array.isArray(entries)) throw new Error('Expected an array of commands.');
      const names = new Set<string>();
      for (const entry of entries) {
        if (typeof entry?.command !== 'string' || !/^\/[a-z][a-z0-9_-]*$/.test(entry.command)
            || typeof entry.label !== 'string' || !entry.label.trim() || typeof entry.run !== 'function'
            || (entry.available !== undefined && typeof entry.available !== 'function')) {
          throw new Error('Each command needs a lowercase /name, a label and a run function.');
        }
        if (commands.has(entry.command) || names.has(entry.command)) throw new Error(`Duplicate command ${entry.command}.`);
        names.add(entry.command);
      }
      // Commit the whole contribution after validation, so a broken extension claims no names.
      for (const name of names) commands.add(name);
      if (extension.usesHostExtensions === true) registry.usesHostExtensions = true;
      if (extension.search) registry.search.push({ id, search: extension.search });
      registry.commands.push(...entries);
      for (const slot of slots) {
        const component = extension[slot];
        if (component) registry[slot].push({ id, component });
      }
      registry.ids.push(id);
    } catch (error) {
      registry.errors.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return registry;
}
