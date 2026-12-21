# Build and install a Pipal extension

Publish your extension as a Git repository. The operator clones it on the machine that runs Pipal. A single checkout can supply UI commands, [Svelte](https://svelte.dev/docs/svelte/overview) components and model-callable tools. Installed UI extensions are available to everyone who opens that Pipal instance.

## Learn from the bundled extensions

Both examples run in a default Pipal checkout. Start with [Prompt Starters](../packages/web/src/extensions/prompt-starters/index.ts) to see a command and a composer button share one action. For a larger example, follow [Shade](../packages/web/src/extensions/shade/README.md#read-the-code) from its UI slots, themes and search results to its [HTTP-only notebook module](../packages/server/src/extensions/shade/notes.mjs). Try disabling each example in **Settings → Extensions** and reloading.

## Package an extension as a Git repository

For example, a publisher could lay out a checklist extension like this. Include only the pieces your feature uses.

```text
pipal-checklist/
  README.md               # Installation steps and compatible Pipal versions
  package.json            # Optional display name and description for Settings
  index.ts                # UI entry point (index.js also works)
  ChecklistButton.svelte  # Optional composer control
  host/
    checklist.mjs         # Optional tools for the model
```

Provide one UI entry point, either `index.ts` or `index.js`, at the root of the extension repository. Start with the [checklist command below](#write-your-first-ui-command). Commit the files it imports, including any Svelte components and styles. The approval pins files in that Git commit. Keep extension imports within the repository or use dependencies provided by the Pipal build. Repositories containing symlinks or submodules are unsupported. Keep host imports out of the UI entry point. Pipal loads the host module separately in Node.js when the operator enables it.

To describe the extension in **Settings → Extensions**, add `displayName` and `description` strings to the root `package.json`. For example, use `"displayName": "Checklist"` and `"description": "Turn a draft into a checklist with /checklist."`. Pipal includes these fields in the public web build so people can read them even when the extension is off.

## What installing an extension authorizes

A UI extension runs in the same page as the workspace. It can read displayed conversations and make API requests with the signed-in session. The fields in `UiContext` are conveniences for authors. The browser gives the module the same access as the rest of the client. At build time, extension imports and CSS asset references can also copy files readable by the build account into the public web bundle. Review these references in the commit you enable.

Enabling a host module authorizes its code to run **at server startup**, with the Pipal service account’s access to files, environment variables, network, and reachable Docker engines. Enabled tools are available to Pipal and its delegated tasks, subject to workspace binding and approval checks at execution. Authors can separate read-only tools and tools that change external state into modules so operators can enable them independently. [Server trust boundary](server.md#trust-boundary)

## Install from Git

From the Pipal root, clone the extension into a sibling directory. Replace `<extension-repo-url>` and `<release-tag>` with the publisher’s URL and a compatible release. You can do this with `pnpm dev` running. Choose your own extension ID. Pipal reserves `prompt-starters` and `shade` for its bundled extensions.

```sh
git clone --branch '<release-tag>' '<extension-repo-url>' ../pipal-checklist
git -C ../pipal-checklist rev-parse HEAD
```

Review that revision and its dependencies. Pass the full commit ID you reviewed to `enable`, using the extension’s exported `id` as the first argument.

```sh
pnpm ui-extension enable checklist ../pipal-checklist '<full-reviewed-commit>'
pnpm --filter @pipal/web build
```

For a running server, rebuild only the web client and reload the workspace. Use the same base path as before, for example `pnpm --filter @pipal/web build --base=/ai/`. If `pnpm dev` is running, wait for its watch build and reload. For a fresh checkout, run `pnpm build` followed by `pnpm start`. Type `/checklist` in a new chat to verify this example.

Pipal copies files from the commit into `packages/web/src/.pipal-ui/<id>-<commit>/`. The active record at `packages/web/src/.pipal-ui-active/<id>.js` identifies the source and selected commit. Pulling new commits or editing the working tree leaves the built extension on its approved revision. Use the CLI to manage these generated files.

UI extension modules may evaluate before sign-in because their chunks are public and API calls that require a session return HTTP 401 without one.

### Update, roll back or disable

To turn an installed UI extension off in your browser, uncheck it under **Settings → Extensions** and choose **Reload to apply**. You can enable it again in the same list. This preference covers the extension’s commands, components, search and palettes. Host tools are configured separately in TOML.

Fetch the publisher’s next release into the sibling checkout, find its full commit ID, and inspect the diff against the active commit. Run the same `enable` command with the new commit. To roll back, enable the previous commit. To remove the extension from the UI, run `pnpm ui-extension disable checklist`. Rebuild and reload after each change. Disabling removes the active record. Previously approved snapshots remain on disk for rollback.

If you previously installed an extension by placing it under `packages/web/src/extensions/`, the new build requires explicit enablement. Move its Git checkout beside Pipal, or put a loose source folder into its own Git repo and commit it. Then enable the reviewed commit as above. If you moved a module used by the host, update its configured path before restarting Pipal.

### Enable a host tool from the same repository

Hosting a UI and a tool in one repository still gives the operator two separate choices. For the host, use a dedicated checkout pinned to a reviewed commit so development edits cannot change what the next server restart imports. For example, create a detached worktree from the reviewed repository.

```sh
git -C ../pipal-checklist worktree add --detach ../pipal-checklist-host '<full-reviewed-host-commit>'
```

With `config.toml` at the Pipal root and `host/checklist.mjs` exporting the name `example.checklist`, merge these entries into your configuration. Append the module to `extensions.add` to retain the current and future defaults. Declaring its path alone does not load it. If you use a strict `extensions.enabled` allowlist, add its name there instead; do not combine the two modes.

```toml
[extensions]
add = ["example.checklist"]

[extensions.modules]
"example.checklist" = "../pipal-checklist-host/host/checklist.mjs"
```

Restart Pipal. Enabled tools become available automatically, including in existing chats on their next message. A tools-only repository needs just this host setup. To disable a tool, remove its host enablement and restart. [Working tool module setup](server.md#custom-tool-extensions)

## Choose what to extend

| I want to… | Start here |
| --- | --- |
| Add a slash command or quick-switcher action | [Write a UI command](#write-your-first-ui-command) in JavaScript or TypeScript |
| Put a control in the composer or content on the new-chat screen | [Add a Svelte component](#add-a-component) to the extension |
| Change the workspace colors, typography or layout | [Add a CSS theme](#add-a-theme) |
| Change Pipal’s instructions or give the model a new tool | [Configure instructions and host tools](#extend-what-the-model-can-do) |
| Keep data from a host tool, such as saved notes | [Give the tool its own database](#give-a-host-tool-its-own-database) |
| Replace the sidebar, transcript, composer or entire workspace | [Build a custom client](#build-a-custom-client) against Pipal’s HTTP API |

## Write your first UI command

Follow the [local setup](../README.md#run-locally) to install Pipal’s dependencies, run `pnpm dev` and unlock the workspace. Create `index.ts` in your extension’s Git repository, for example `../pipal-checklist/`. The type import below resolves against Pipal when the approved snapshot is built. A command-only extension can also use ordinary JavaScript in `index.js`.

```ts
import type { UiExtension } from '../../lib/ui-extensions';

export default {
  id: 'checklist',
  commands: [{
    command: '/checklist',
    label: 'Start a checklist',
    available: context => context.canEditDraft,
    run(context) {
      context.setDraft('- [ ] ' + context.draft);
    }
  }]
} satisfies UiExtension;
```

Commit `index.ts` in the extension repo, then run `pnpm ui-extension enable checklist ../pipal-checklist <full-commit>` from the Pipal root. Repeat this step with a new commit for each change you want to test. After the watch build finishes, reload Pipal. In a new chat, type `/checklist` and press Enter. The composer should contain `- [ ] ` ready to edit. To try the same command on existing text, type `Call the supplier`, open the quick switcher with **⌘K** or **Ctrl+K**, and choose **Start a checklist**. The draft should read `- [ ] Call the supplier`. Neither action requires a model connection. For a one-off build, run `pnpm check` and `pnpm build` from the repository root.

Pipal calls `available(context)` to decide when to offer a command. Its `run(context)` can be synchronous or return a promise. The context supplies `conversationId` (`null` on a new chat), the selected `model` ID, its catalog entry `modelInfo` when available, the current `draft` text and `canEditDraft`. The optional `uiExtensions` list contains the IDs that registered successfully. Use `setDraft(text)` to update the text while preserving the draft’s attachments and focusing the composer. [UI extension types](../packages/web/src/lib/ui-extensions.ts)

### Respond to server capabilities

Set `usesHostExtensions: true` on the UI extension to request the shared list of enabled host extension IDs. Pipal fetches it after sign-in and updates `context.hostExtensions` when it arrives. Treat an absent list as unavailable. Call `context.refreshHostExtensions?.()` to refresh it after a workspace change. A failed refresh retains the last successful list.

For example, Shade checks `context.hostExtensions?.includes('shade')` before [mounting Notes](../packages/web/src/extensions/shade/HeaderActions.svelte), [offering its commands or searching titles](../packages/web/src/extensions/shade/notes/commands.ts). The browser can still show the welcome panel and palettes when the operator turns off the notebook. Server routes enforce access independently.

## Add a component

**Use Svelte 5 for components you register with Pipal.** All slots accept a Svelte component with one reactive prop, `context`. Keep shared logic in ordinary JavaScript or TypeScript. If you already have a custom element, a small Svelte wrapper can render it and pass through the values it needs.

| Export field | Where Pipal renders the component |
| --- | --- |
| `newConversation` | Below the welcome heading when there is no selected conversation |
| `composerActions` | Beside Runtime in the composer toolbar |
| `headerActions` | Immediately before the Appearance button in the workspace header |
| `sidebar` | Above the workspace navigation footer |
| `appearance` | Inside the Appearance picker |

On small screens, including when a phone keyboard is open, the welcome region scrolls and stays anchored to its end next to the composer. Put content that must stay visible last.

To link back to a message in the main transcript, set the chat URL’s fragment to `#message-` followed by the article’s `data-message-id`. The `data-pipal-message-links` attribute on the transcript indicates that Pipal handles loading earlier pages and focusing the linked message.

An extension can also export an asynchronous `search(query, context)`. Return results with a stable `id`, a display `label` and a `run()` action. The quick switcher calls this function when someone types a search term.

To give the checklist command a button, create `ChecklistButton.svelte` beside `index.ts`. The toolbar sits inside the message form, so use `type="button"` for a control that edits a draft.

```svelte
<script lang="ts">
  import type { UiContext } from '../../lib/ui-extensions';
  let { context }: { context: UiContext } = $props();
</script>

<button type="button" disabled={!context.canEditDraft}
  onclick={() => context.setDraft('- [ ] ' + context.draft)}>
  Start a checklist
</button>
```

In `index.ts`, add `import ChecklistButton from './ChecklistButton.svelte';` and add `composerActions: ChecklistButton,` beside `id` in the default export. Commit both files, enable that commit, then reload after the build and click **Start a checklist** with a draft in the composer. For a working example that shares prompt logic between a command and a component, see the [bundled prompt starters](../packages/web/src/extensions/prompt-starters/index.ts).

### Registration and troubleshooting

Use a unique extension ID starting with a lowercase letter, followed by lowercase letters, digits, dots, underscores or hyphens. Command names start with a slash and a lowercase letter and may continue with lowercase letters, digits, underscores or hyphens. Pipal reserves its built-in commands and registers enabled modules in extension ID order. An ID mismatch or command conflict prevents the whole module from registering.

For compile errors, check the build output. For import or registration failures, open **Settings → Extensions → Browser extension errors**. UI contributions ship with the web client and run with the signed-in user’s workspace access.

## Add a theme

An enabled UI extension can supply `themes/light/*.css` and `themes/dark/*.css` in its repository. Give each palette a unique ID within its scheme. On a separate line, `/* Preferred theme */` selects the initial palette for that scheme. Use `/* Default theme */` to also start in that scheme on a first visit. Pipal checks installed Git extensions before bundled ones and respects saved choices. Shade starts in [Starship Dawn](https://www.arpitjalan.com/posts/starship-dawn-a-dark-theme-for-omarchy/) and offers Catppuccin Latte as its preferred light palette. When no enabled extension supplies a preferred palette, the workspace uses its base colors.

For a theme-only extension, create a Git repository with a root `index.js` containing `export default { id: "ocean" };`. Add `themes/light/ocean.css` with the following contents, commit both files, and enable that revision with `pnpm ui-extension enable ocean ../ocean <full-commit>`. After rebuilding and reloading, select **Ocean** under **Appearance → Light theme**.

```css
/* Theme: Ocean */
[data-scheme="light"][data-palette="ocean"] {
  --palette-bg: #f8fbfc;
  --palette-fg: #182c38;
  --palette-accent: #155879;
}
```

The lowercase, hyphen-separated filename is the palette ID. The build rejects duplicate IDs within a scheme. Prefix your theme IDs when distributing several palettes. Match the selector to the directory and ID so the picker swatch and the workspace use the same colors. The optional first-line comment sets the display name. Add a file under `themes/dark/` with a dark selector for a dark variant. **System** remembers each scheme's selection.

Borders, panels and muted text derive from the palette. Use `--palette-accent` for controls and links, `--palette-on` for text on accent-colored buttons and `--palette-selection` for selected rows. Use `--pipal-font` for the interface, `--pipal-font-chat` for messages and the composer, and `--pipal-font-mono` for code. The Corners control sets `--radius` and `--radius-sm`. Leave them unset to honor the user’s choice. For layout changes, scope selectors to the active theme and address a workspace region by name. Available `data-pipal-region` values are `sidebar`, `header`, `welcome`, `welcome-title`, `transcript`, and `composer`.

```css
:root[data-scheme="light"][data-palette="ocean"] [data-pipal-region="composer"] {
  border-inline-start: 3px solid var(--pipal-accent);
}
```

## Extend what the model can do

Pipal has one configurable agent. Edit the plain Markdown file `agents/chat.md`, or set `[agent] instructions` to another file. Instructions load at startup. Host configuration selects enabled tools and model defaults; chats keep their selected model and thinking level. [Bundled instructions](../agents/chat.md)

Delegation is enabled by default through `pipal.delegate`. An explicit extension list must include it to offer delegation. The model supplies a self-contained task to `delegate`, which starts a child immediately and returns its ID. Use `wait_delegate` to collect results, `delegation_status` to inspect progress, `continue_delegate` for follow-ups, and `cancel_delegate` to stop an assignment. Children inherit model, thinking level, tools, and workspace; nested delegation is disabled. [Parallel delegation](server.md#parallel-delegation)

For a capability that needs host access, start with the [clock module](../examples/tools/clock.mjs). It exports an extension name and tools. Pi prompt `sections` can supply shared instructions. The optional `namespace` describes its tools in Code Mode. Each tool describes its inputs with JSON Schema and implements `execute`. Register the module path in TOML and enable its name on the host. Restart Pipal and start or continue a chat. Host modules run with the service user’s OS privileges. [Example module setup](server.md#custom-tool-extensions)

You can combine these pieces into one user-facing feature. For example, a UI command could call `context.setDraft('Use the clock tool to tell me the current UTC time.')`. The user can edit and send that request. A tool-capable model with the clock extension enabled can then call the host tool. Installing the UI command alone grants no host capability.

### Give a host tool its own database

A host module that keeps data, such as saved notes, can default-export a function instead of the extension object. At startup, Pipal creates a private directory named after the extension under `extensions/` in its data directory. It calls the function with `{ dataDir }` set to that directory, then loads the extension the function returns. With the default `storage.data_dir`, this module keeps its notes in `data/extensions/example.notes/notes.sqlite`. It uses Node’s built-in `node:sqlite`, so it needs no dependencies.

```js
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export default function ({ dataDir }) {
  let db;
  function notes() {
    if (!db) {
      db = new DatabaseSync(join(dataDir, 'notes.sqlite'));
      db.exec('CREATE TABLE IF NOT EXISTS notes (task_id INTEGER PRIMARY KEY, text TEXT NOT NULL)');
    }
    return db;
  }
  return {
    name: 'example.notes',
    tools: [{
      name: 'save_note',
      description: 'Save a note for later.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false
      },
      replay: 'safe',
      async execute({ text }, api) {
        notes().prepare('INSERT OR IGNORE INTO notes (task_id, text) VALUES (?, ?)').run(api.taskId, text);
        return { output: [{ type: 'text', text: 'Saved the note.' }] };
      }
    }]
  };
}
```

**Keep your tables out of `durable.sqlite`.** Pi Durable takes a write lock on that database for every transaction, including reads. A second connection can stall the server, and a failed Pi commit stops every conversation until Pipal restarts. Leave the other files in the data directory to Pipal as well.

Open the database when a tool first runs, as `notes()` does. Module startup and tool execution both run under the data-directory lease. Pipal runs no module code at shutdown. SQLite keeps every committed change when the process exits.

Pi saves each tool call before `execute` runs. If Pipal stops mid-call, Pi reruns the call on the next start only when the tool sets `replay: 'safe'`. Otherwise the model gets an `interrupted` error and may request the same action in a new call. A rerun keeps the call’s `api.taskId`, and Pi never reuses a task ID in the same store. Keying each row on that ID with `INSERT OR IGNORE` makes a rerun harmless. [Tool recovery policy](adr-runtime.md#recovery-evidence)

Build paths from `dataDir` rather than a fixed location. After a restore, Pipal passes the directory inside the restored copy, and the [backup procedure](backup.md) archives it with the rest of the store. A host module can expose its own HTTP endpoints by exporting `fetch(request, path)` alongside its name. Pipal forwards signed-in requests under `/api/v1/extensions/<name>/` and passes the remaining path, including its leading slash. Return a Web `Response`. Pipal checks the session and origin, strips cookie and authorization headers before dispatch, and limits the body to 8 MiB. Extension responses default to a sandboxed CSP that blocks scripts and subresources. Enabling the host module makes these endpoints available to all signed-in workspace clients. HTTP-only modules can omit `tools`. Model-callable tools require host enablement. Register and enable model tools like any other [host tool](#enable-a-host-tool-from-the-same-repository).

## Build a custom client

The component slots add content inside the bundled workspace. To take control of navigation, message rendering or the composer itself, edit the workspace in your checkout. The web entry point mounts the root component, which owns those regions and decides where extensions appear. [Web entry point](../packages/web/src/main.ts) · [Workspace component](../packages/web/src/App.svelte)

You can build the **entire workspace in Svelte 5**, including navigation, the transcript, settings and the composer. A custom Svelte client talks to the same HTTP and streaming APIs as the bundled client. Other frameworks and plain JavaScript can use those APIs too. Model-callable host tools run in Node.js and can live in the same Git repository as your Svelte UI.

Point the web entry at your own client, or configure your own frontend build to emit `index.html`, its assets and `pipal-base-path.txt` containing the base path (usually `/`) into `packages/web/build/`. Run `pnpm --filter @pipal/server build` and `pnpm start` to serve that build and the API from the same origin. Keep your source outside the output directory because the stock `pnpm build` regenerates it. A replacement client chooses which features to expose and must mount any UI extensions it wants to support.

To bring up a minimal chat client, implement this round trip first. All paths below use the `/api/v1` prefix.

1. In token mode, prompt for the workspace token and post `{token}` as JSON to `/session`. In passkey mode, use the WebAuthn sign-in routes. Serve the client on the configured origin so the browser supplies the matching Origin on writes and sends the session cookie on API requests. [Sign-in routes](server.md#http-interface)
2. Post `{}` to `/conversations` and take the conversation ID from the returned snapshot.
3. Open an `EventSource` at `/conversations/:id/events` under the API prefix. Listen for the named `snapshot` event. Each version 1 payload contains the current snapshot, so replace the displayed conversation window on each update. Close the stream when switching conversations.
4. Post `{text, requestId}` to `/conversations/:id/messages`. Generate a UUID for each new submission and reuse it with the same payload on retry. A 202 response acknowledges submission. Render the reply as it arrives on the stream.

A `liveTools` entry can carry `approval`. A parent snapshot’s `delegations` array includes each child’s `approvals`, with the tool `name` and its `approval`. Show the arguments, warn when `hiddenCharacters` is set, and post `{allow, park}` to `/conversations/:id/workspace-approvals/:task` for the conversation that owns the request: the parent or the child at `conversationId`. A 409 means the request was decided or replaced; use the latest snapshot. A message’s `artifact` or a child task’s `artifacts` lists downloadable cards; web artifacts also support preview. [Approval and artifact fields](server.md#http-interface)

The HTTP API covers agent settings, models, uploads, history and cancellation as well. Extensions can handle their own HTTP endpoints. Changes to run behavior belong in the server or core runtime. [HTTP and streaming reference](server.md#http-interface) · [Server routes](../packages/server/src/app.ts) · [Core runtime](../packages/core/src/index.ts)
