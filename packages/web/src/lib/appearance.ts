import { readable } from 'svelte/store';

type Scheme = 'light' | 'dark';

interface Palette {
  id: string;
  name: string;
}

export function palettesFor(scheme: Scheme): Palette[] {
  const tags = document.querySelectorAll<HTMLMetaElement>(`meta[name="pipal-theme"][data-scheme="${scheme}"]`);
  const palettes = Array.from(tags, tag => ({ id: tag.content, name: tag.dataset.label ?? tag.content }));
  return palettes.sort((a, b) => Number(b.id === 'pipal') - Number(a.id === 'pipal') || a.name.localeCompare(b.name));
}

export interface Appearance {
  mode: 'system' | 'light' | 'dark';
  lightTheme: string;
  darkTheme: string;
  corners: 'sharp' | 'rounded';
}

type AppearanceState = Appearance & { scheme: Scheme };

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
