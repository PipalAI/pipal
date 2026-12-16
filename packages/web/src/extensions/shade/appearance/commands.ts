import { applyAppearance, palettes, selectPalette } from '../../../lib/appearance';
import { accents, fonts, setPreference, sizes, toolbarColors } from './preferences';

function action(id: string, label: string, run: () => void) {
  return { command: `/shade-${id}` as const, label, run };
}

const themes = [...palettes.dark, ...palettes.light]
  .filter(palette => palette.extension === 'shade')
  .map(({ id, name, scheme }) => action('theme-' + id.replace(/^shade-/, ''), 'Theme · ' + name, () => selectPalette(scheme, id)));

export const appearanceCommands = [
  ...themes,
  ...Object.entries(fonts).map(([key, name]) =>
    action('font-' + key, 'Font · ' + name, () => setPreference('font', key as keyof typeof fonts))),
  ...accents.map(color => action('accent-' + color, 'Shade accent · ' + color, () => setPreference('accent', color))),
  ...Object.entries(sizes).map(([key, name]) =>
    action('size-' + key, 'Text size · ' + name, () => setPreference('size', key as keyof typeof sizes))),
  ...toolbarColors.map(color => action('toolbar-' + color, 'Toolbar color · ' + color, () => setPreference('toolbar', color))),
  ...(['system', 'light', 'dark'] as const).map(mode => action('mode-' + mode, 'Appearance · ' + mode, () => applyAppearance({ mode }))),
  ...(['sharp', 'rounded'] as const).map(corners => action('corners-' + corners, 'Corners · ' + corners, () => applyAppearance({ corners }))),
  action('show-home', 'Home panel · Show', () => setPreference('home', 'on')),
  action('hide-home', 'Home panel · Hide', () => setPreference('home', 'off'))
];
