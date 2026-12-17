import { api } from './api';
import type { SwitcherItem } from './CommandSwitcher.svelte';
import { readDisabledExtensions } from './extension-preferences';
import { installedModules, loadUiExtensions, UiRegistry } from './load-ui-extensions';
import type { UiContext } from './ui-extensions';

// Browser modules load once, but server capabilities belong to a signed-in session.
export function createExtensions(reserved: string[], ready: () => boolean, handleUnauthorized: (e: unknown) => boolean) {
  const modules = installedModules();
  const installed = Object.keys(modules).sort();
  const initial = document.documentElement.dataset.disabledExtensions;
  const disabled = initial ? new Set<string>(JSON.parse(initial)) : readDisabledExtensions(installed);
  const loading = loadUiExtensions(reserved, modules, disabled);
  let registry = $state.raw(new UiRegistry());
  let host = $state.raw<readonly string[]>();
  let request: AbortController | undefined;

  async function refresh() {
    if (!ready() || !registry.usesHostExtensions) return;
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    try {
      const names = await api<string[]>('extensions', 'GET', undefined, signal);
      if (!signal.aborted) host = names;
    } catch (error) {
      // Keep the last known list and open extension panels on failure.
      if (!signal.aborted) handleUnauthorized(error);
    }
  }
  $effect(() => {
    void refresh();
    return () => {
      request?.abort();
      host = undefined;
    };
  });

  async function search(query: string, context: UiContext): Promise<SwitcherItem[]> {
    const results = await Promise.all(registry.search.map(async ({ id, search }) => {
      try {
        return (await search(query, context)).map(item => ({
          ...item, id: id + ':' + item.id, group: 'Extensions' as const
        }));
      } catch (error) {
        console.error('Could not search extension ' + id, error);
        return [];
      }
    }));
    return results.flat();
  }

  return {
    installed, disabled, refresh, search,
    async load() { registry = await loading; },
    get registry() { return registry; },
    get host() { return host; }
  };
}
