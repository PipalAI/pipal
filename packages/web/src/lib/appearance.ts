import { get, readable } from 'svelte/store';

type Scheme = 'light' | 'dark';

interface Palette {
  id: string;
  name: string;
  scheme: Scheme;
  extension?: string;
}

export function palettesFor(scheme: Scheme): Palette[] {
  const tags = [...document.querySelectorAll<HTMLMetaElement>(`meta[name="pipal-theme"][data-scheme="${scheme}"]`)];
  const options: Palette[] = tags.map(tag => ({
    id: tag.content, name: tag.dataset.label ?? tag.content, scheme, extension: tag.dataset.extension
  }));
  options.sort((a, b) => a.name.localeCompare(b.name));
  // Keep the base colors selectable when extensions add only optional palettes.
  if (!tags.some(tag => tag.dataset.preferred)) options.unshift({ id: '', name: 'Default', scheme });
  return options;
}

export const palettes = { light: palettesFor('light'), dark: palettesFor('dark') };

export interface Appearance {
  mode: 'system' | 'light' | 'dark';
  lightTheme: string;
  darkTheme: string;
  corners: 'sharp' | 'rounded';
}

export type AppearanceState = Appearance & { scheme: Scheme };

export function currentPalette({ scheme, lightTheme, darkTheme }: AppearanceState) {
  const id = scheme === 'dark' ? darkTheme : lightTheme;
  return palettes[scheme].find(palette => palette.id === id);
}

export function selectPalette(scheme: Scheme, id: string) {
  const current = get(appearance);
  const mode = current.scheme === scheme ? current.mode : scheme;
  applyAppearance(scheme === 'dark' ? { darkTheme: id, mode } : { lightTheme: id, mode });
}

function readAppearance(): AppearanceState {
  // The blocking head script validates storage and sets these attributes before any module runs.
  const { mode, lightTheme, darkTheme, corners, scheme } = document.documentElement.dataset;
  return { mode, lightTheme, darkTheme, corners, scheme } as AppearanceState;
}

export function applyAppearance(settings: Partial<Appearance>) {
  window.dispatchEvent(new CustomEvent('pipal:set-appearance', { detail: settings }));
}

export const appearance = readable(readAppearance(), set => {
  function update() { set(readAppearance()); }
  update();
  window.addEventListener('pipal:appearance', update);
  return () => window.removeEventListener('pipal:appearance', update);
});
