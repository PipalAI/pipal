# Shade

Shade is Pipal’s bundled example of an extension with a browser interface and a server module. New chats show a terminal-style summary of the model, appearance and enabled features. Open **Enabled features** to refresh the list of server extensions.

![Shade’s welcome screen with the Starship Dawn dark palette, a peepal tree and the Local echo model.](screenshots/welcome.png)

## Personalize the workspace

Shade opens in [Starship Dawn](https://www.arpitjalan.com/posts/starship-dawn-a-dark-theme-for-omarchy/). In **Appearance**, choose **Light** for Catppuccin Latte or **System** to follow your device. Shade remembers your palette for each mode. Expand **Shade preferences** to change fonts, text size or browser toolbar color, or turn off **Show Shade home panel**. Accent choices apply to Shade palettes.

**UI font** applies to navigation, titles and controls. **Chat font** applies to the composer, sent messages, replies and note previews. Both default to **Instrument Sans**, with 16px chat text at the standard browser size. Code, tool names and the note editor use **JetBrains Mono**. If you previously saved a single font, both settings start with that choice.

For example, try `/shade-chat-font-literata` for serif messages and `/shade-ui-font-dm-sans` for the interface. Use `/shade-font-instrument-sans` to return both to the default.

Use **Ctrl+K** or **⌘K** and type a palette name to switch quickly.

<details>
<summary>View the Appearance picker</summary>

![Appearance with separate UI and chat font selectors set to Instrument Sans, Starship Dawn in dark mode and Catppuccin Latte in light mode.](screenshots/appearance.png)

</details>

## Keep Markdown notes

Open **Notes** next to **Appearance**, or type `/new-note`. The first nonempty line becomes the title. Notes autosave. You can pin a note, preview Markdown, or insert it into the current draft. Click a task in Preview to check it off, or press **Ctrl+Enter** or **⌘Enter** on its line in the editor.

Code blocks wrap by default in **Preview**. Use **Wrap code lines** to switch to horizontal scrolling. The browser remembers this choice. Your note keeps its original line breaks.

Select text in a chat and choose **Quote** to put it above your draft as a Markdown blockquote. You can edit the reply before sending. Attachments in the selection appear as filenames. Files already in your draft stay attached.

Choose **Save note** to keep the selection in your notebook. A selection containing messages links back to the first selected message. Tool output alone links to the chat. The quick switcher searches note titles, and the search field inside Notes also matches body text.

All signed-in browsers and workspaces on the same Pipal instance share one notebook. Shade exposes no model tools. Pipal sends note text to the model only if you include it in a message or otherwise supply it as context.

![A Markdown checklist open beside the workspace in Catppuccin Latte, with code wrapping enabled in Preview.](screenshots/notes.png)

## Turn Shade off

- To disable the browser extension, uncheck **shade** in **Settings → Extensions** and choose **Reload to apply**. Other browsers can still use the notebook.
- To turn off Notes for the instance, add `"shade"` to `extensions.disabled` in the server configuration, restart and reload. For a strict `extensions.enabled` allowlist, omit `"shade"` instead. The welcome screen and appearance controls work independently.

Both choices preserve saved notes. The notebook lives at `<storage.data_dir>/extensions/shade/notes.sqlite`. Include the extension directory in [backups](../../../../../docs/backup.md). Concurrent edits prompt you to resolve a conflict. Delete offers Undo, and deleted notes are eligible for restoration for 30 days.

## Migrate a standalone installation

An existing approved Shade revision supplies the browser code and palettes until you remove its pin. An explicitly selected host module keeps using its configured file. To switch both to the bundled release, follow these steps from the Pipal root.

1. If you installed the UI from Git, run `pnpm ui-extension disable shade`. This removes the old activation record and restores the bundled UI on rebuild.
2. Remove the old `shade` path from `[extensions.modules]`. With default tools, remove the redundant `"shade"` entry from `extensions.add`. With a strict allowlist, keep `"shade"` in `extensions.enabled` to use Notes.
3. Run `pnpm build`, restart Pipal and reload the workspace. The extension ID, saved browser preferences, palette IDs and notebook path stay the same. A previously selected Pipal palette falls back to the new default for that mode.

## Read the code

Start with [Prompt Starters](../prompt-starters/index.ts) for a short example of a command and a component. Then follow a feature through Shade.

| Feature | Entry points |
| --- | --- |
| Register components, commands and search | [index.ts](index.ts) and [UiExtension](../../lib/ui-extensions.ts) |
| Display workspace state and refresh the available host extensions | [Home.svelte](Home.svelte) |
| Contribute palettes and settings | [themes](themes), [Appearance.svelte](Appearance.svelte) and [preferences.ts](appearance/preferences.ts) |
| Offer a panel, commands and search only when Notes is available | [HeaderActions.svelte](HeaderActions.svelte) and [commands.ts](notes/commands.ts) |
| Store notes through authenticated HTTP requests | [Browser client](notes/api.js) and [server module](../../../../server/src/extensions/shade/notes.mjs) |

The [extension guide](../../../../../docs/customization.md) explains how to publish your own extension. Shade also uses Pipal’s internal transcript markup for [selection capture](notes/capture.js) and [workspace styles](appearance/workspace.css). Those selectors can change with Pipal. Prefer the documented slots and region attributes in standalone extensions.

Run `pnpm check` and `pnpm exec vitest run shade` from the Pipal root. After `pnpm build`, run `pnpm exec playwright test tests/browser/shade*.spec.ts` to exercise the extension on desktop and mobile.

Shade’s palettes draw on [Omarchy](https://github.com/basecamp/omarchy). Its welcome screen and notebook grew out of [term-llm-hacker](https://github.com/arpitjalan/term-llm-hacker). See the [Shade and palette license](LICENSE) and the font licenses for [Instrument Sans](../../lib/fonts/instrument-sans/LICENSE), [JetBrains Mono](../../lib/fonts/jetbrains/LICENSE), [Literata](appearance/fonts/literata/LICENSE), [DM Sans](appearance/fonts/dm-sans/LICENSE) and [Fira Code](appearance/fonts/fira/LICENSE).

The Latin variable WOFF2 files for [Instrument Sans](https://fontsource.org/fonts/instrument-sans), [Literata](https://fontsource.org/fonts/literata) and [DM Sans](https://fontsource.org/fonts/dm-sans) come from the corresponding `@fontsource-variable` packages at version 5.3.1. Pipal bundles the upright and italic `wght` files and serves them locally.
