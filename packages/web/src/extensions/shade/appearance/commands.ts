import { applyAppearance, palettes, selectPalette } from '../../../lib/appearance';
import { accents, fonts, setPreferences, sizes, toolbarColors } from './preferences';

function action(id: string, label: string, run: () => void) {
  return { command: `/shade-${id}` as const, label, run };
}

const themes = [...palettes.dark, ...palettes.light]
  .filter(palette => palette.extension === 'shade')
  .map(({ id, name, scheme }) => action('theme-' + id.replace(/^shade-/, ''), 'Theme · ' + name, () => selectPalette(scheme, id)));

export const appearanceCommands = [
  ...themes,
  ...(Object.keys(fonts) as (keyof typeof fonts)[]).flatMap(font => [
    action('ui-font-' + font, 'UI font · ' + fonts[font], () => setPreferences({ uiFont: font })),
    action('chat-font-' + font, 'Chat font · ' + fonts[font], () => setPreferences({ chatFont: font })),
    action('font-' + font, 'Both fonts · ' + fonts[font], () => setPreferences({ uiFont: font, chatFont: font }))
  ]),
  ...accents.map(accent => action('accent-' + accent, 'Shade accent · ' + accent, () => setPreferences({ accent }))),
  ...Object.entries(sizes).map(([key, name]) =>
    action('size-' + key, 'Text size · ' + name, () => setPreferences({ size: key as keyof typeof sizes }))),
  ...toolbarColors.map(toolbar => action('toolbar-' + toolbar, 'Toolbar color · ' + toolbar, () => setPreferences({ toolbar }))),
  ...(['system', 'light', 'dark'] as const).map(mode => action('mode-' + mode, 'Appearance · ' + mode, () => applyAppearance({ mode }))),
  ...(['sharp', 'rounded'] as const).map(corners => action('corners-' + corners, 'Corners · ' + corners, () => applyAppearance({ corners }))),
  action('show-home', 'Home panel · Show', () => setPreferences({ home: 'on' })),
  action('hide-home', 'Home panel · Hide', () => setPreferences({ home: 'off' }))
];
