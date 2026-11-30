export function extensionPreferencePrefix(base: string) {
  return `pipal.disabledExtension:${base}:`;
}

function disabledExtensionKey(id: string) {
  return extensionPreferencePrefix(import.meta.env.BASE_URL) + id;
}

export function readDisabledExtensions(ids: readonly string[]): Set<string> {
  try {
    return new Set(ids.filter(id => localStorage.getItem(disabledExtensionKey(id)) !== null));
  } catch {
    return new Set();
  }
}

export function setExtensionEnabled(id: string, enabled: boolean) {
  const key = disabledExtensionKey(id);
  if (enabled) localStorage.removeItem(key);
  else localStorage.setItem(key, '1');
}
