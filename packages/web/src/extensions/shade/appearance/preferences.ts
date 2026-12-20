import { derived, writable } from 'svelte/store';
import { appearance, currentPalette, type AppearanceState } from '../../../lib/appearance';

export const fonts = {
  'instrument-sans': 'Instrument Sans',
  system: 'System',
  'dm-sans': 'DM Sans',
  literata: 'Literata',
  jetbrains: 'JetBrains Mono',
  fira: 'Fira Code'
};
export const accents = ['theme', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'magenta'] as const;
export const sizes = { pipal: 'Default', comfortable: 'Comfortable', compact: 'Compact' };
export const toolbarColors = ['background', 'accent'] as const;

export interface Preferences {
  uiFont: keyof typeof fonts;
  chatFont: keyof typeof fonts;
  accent: typeof accents[number];
  size: keyof typeof sizes;
  toolbar: typeof toolbarColors[number];
  home: 'on' | 'off';
}
const key = 'pipal.shade.appearance';
const defaults: Preferences = {
  uiFont: 'instrument-sans', chatFont: 'instrument-sans',
  accent: 'theme', size: 'pipal', toolbar: 'background', home: 'on'
};
const choices = {
  uiFont: Object.keys(fonts), chatFont: Object.keys(fonts),
  accent: accents, size: Object.keys(sizes), toolbar: toolbarColors, home: ['on', 'off']
};

function read(): Preferences {
  const valid = { ...defaults };
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? '{}');
    // Older versions stored one font for the entire workspace.
    if (saved?.font) {
      saved.uiFont ??= saved.font;
      saved.chatFont ??= saved.font;
    }
    for (const field of Object.keys(defaults) as (keyof Preferences)[]) {
      if ((choices[field] as readonly string[]).includes(saved?.[field])) {
        Object.assign(valid, { [field]: saved[field] });
      }
    }
  } catch { /* Defaults also work with storage disabled. */ }
  return valid;
}

export const preferences = writable<Preferences>(read());

export function setPreferences(changes: Partial<Preferences>) {
  preferences.update(current => {
    const next = { ...current, ...changes };
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* This tab keeps the choice. */ }
    return next;
  });
}

const usesShadePalette = (look: AppearanceState) => currentPalette(look)?.extension === 'shade';
export const shadePalette = derived(appearance, usesShadePalette);

/** The component stays mounted while its native popover is closed. */
export function mountPreferences() {
  const root = document.documentElement;
  const meta = document.createElement('meta');
  meta.name = 'theme-color';
  document.head.prepend(meta);
  const restore = (event: StorageEvent) => {
    if (event.key === key || event.key === null) preferences.set(read());
  };
  const unsubscribe = derived([preferences, appearance], state => state).subscribe(([value, look]) => {
    root.dataset.shadeUiFont = value.uiFont;
    root.dataset.shadeChatFont = value.chatFont;
    if (value.size === 'pipal') delete root.dataset.shadeSize;
    else root.dataset.shadeSize = value.size;
    if (usesShadePalette(look)) root.dataset.shadeAccent = value.accent;
    else delete root.dataset.shadeAccent;
    // The host applies a palette before its store emits, so these computed colors are current.
    const property = value.toolbar === 'accent' ? '--pipal-accent' : '--palette-bg';
    meta.content = getComputedStyle(root).getPropertyValue(property).trim();
  });
  window.addEventListener('storage', restore);
  return () => {
    unsubscribe();
    window.removeEventListener('storage', restore);
    for (const field of ['shadeUiFont', 'shadeChatFont', 'shadeAccent', 'shadeSize']) delete root.dataset[field];
    meta.remove();
  };
}
