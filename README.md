<p align="center"><img src="packages/web/public/brand/logo.svg" alt="Pipal" width="96" height="96"></p>

# Pipal

A minimal, durable AI harness.

I named Pipal after the [*peepal*](https://en.wikipedia.org/wiki/Ficus_religiosa) (पीपल), the Hindi name for the sacred fig tree. I think of Pipal’s core as the sturdy trunk of that tree. Its extensions are the branches. Each one grows from the same base and adds something of its own, like web search for the assistant or a prompt button in the chat.

I also chose the name for the wordplay in *Pi pal*. Pi is the agent harness I built Pipal on. It keeps conversations going across restarts, and its support for custom tools lets the assistant grow while the core stays small.

One Node.js process runs [Hono](https://hono.dev/docs), which serves the API and the Vite-built [Svelte](https://svelte.dev/docs/svelte/overview) chat UI. When you send a message, [Pi Durable](https://github.com/earendil-works/pi/tree/867444aa64f64a5dd69efe74a620530fa5fd37ea/packages/durable) records it in SQLite and runs the conversation. [Pi AI](https://github.com/earendil-works/pi/tree/867444aa64f64a5dd69efe74a620530fa5fd37ea/packages/ai) calls the selected model, and Hono streams the conversation back to the browser using server-sent events. You can close the tab during a reply and reconnect later. If the host restarts, Pi Durable resumes unfinished work from the store. [Architecture guide](docs/architecture.md) · [Runtime decision and recovery evidence](docs/adr-runtime.md)

## Run locally

Use Node.js 26.13.1 LTS and pnpm 12.23.0. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open **http://127.0.0.1:8080**. Unlock Pipal with the token from `data/access-token` on the host. To sign in with a passkey, enable [passkey mode](docs/server.md#sign-in-with-a-passkey).

`pnpm dev` builds the UI and starts the server. Refresh the browser after a UI rebuild. Edits to server or core modules restart the backend automatically. To run a one-off build, use `pnpm build` followed by `pnpm start`.

On supported POSIX hosts other than macOS, local server starts reuse Node’s private compile cache when available. macOS supports an operator-provisioned cache through `NODE_COMPILE_CACHE`. [Startup cache settings](docs/server.md#startup-cache)

To use your ChatGPT plan, open **Settings** at the foot of the sidebar and choose **Connect ChatGPT**, or enter `/login` in the composer. Follow the OpenAI sign-in link, choose your account and approve plan usage. In a new chat, the bundled profiles use the connected model automatically. For an existing conversation, select it in the composer. Setup happens in the browser. For an offline test, select **Local echo**. It repeats the text you send. [ChatGPT connection and API-key setup](docs/server.md#connect-chatgpt)

## Deploy on a server

Run Pipal on a Linux server or DigitalOcean Droplet with Caddy and systemd. Build with `pnpm build --base=/ai/` to serve the workspace at a path such as `https://home.example.com/ai/`. [Deployment guide](docs/deployment.md)

To install Pipal on Android, open the workspace's HTTPS URL in your browser. Choose **Install** from the browser menu. Depending on the browser version, it may appear under **Add to home screen** or **Install and create shortcut**.

## Versioning

Pipal's core, server, and web client ship together. The root `package.json` holds their shared version. Read it with `pnpm pkg get version` from the repository root. **Settings → Account → Workspace session** shows the web build's version, and the server logs its version in the `ready` event at startup. For an untagged checkout, include the output of `git describe --tags --match 'v[0-9]*' --always --dirty` in bug reports to identify the revision.

Pipal uses semantic versioning. During `0.x`, bump the patch for compatible fixes and the minor for features or breaking changes. For example, renaming a configuration key or removing a documented extension hook requires a minor bump. Cut `1.0.0` when the documented interfaces are stable. From then on, breaking changes bump the major, compatible features bump the minor, and compatible fixes bump the patch. The HTTP API prefix (`/api/v1`) and the event stream's envelope version track protocol compatibility independently of the Pipal release.

The first release uses the version already in the root manifest. For later releases, bump it once for the changes since the last tag. For example, `pnpm version patch --no-git-tag-version` prepares a patch bump for review. After verification, give the release commit an annotated `vMAJOR.MINOR.PATCH` tag matching the manifest. Summarize the changes and any migration steps in the tag message. [Verification steps](#verification)

## Conversations and tools

Press **⌘K** (Mac) or **Ctrl+K** (Windows/Linux) to open the quick switcher. Search recent and archived chats by title, switch profiles, or choose an action. Use the arrow keys and Enter to open a result, or Escape to return to your draft. Actions with a slash command show the command beside their name. You can also enter it in the composer.

Type `/` at the start of an empty message to see available commands above the composer. Keep typing to filter the list, then use ↑ or ↓ to highlight a command. Enter or a tap runs it, Tab fills it in, and Escape dismisses the list while preserving your text.

Use **Search chats** in the sidebar to find a conversation by its title or by words in a saved message. Message matches show an excerpt. Search covers the chats in view: recent chats, or the archive after you choose **Archived** at the foot of the sidebar. It runs locally. The shortcut button beside **Settings** also opens the quick switcher.

Drag the sidebar’s right edge to resize it on desktop. You can also focus the divider and use the left and right arrow keys. Pipal remembers the width in this browser. Double-click the divider to restore the default.

Click the model name in the composer to open **Runtime**, where you can change the conversation’s profile and model. With ChatGPT connected, the list includes your account’s visible chat models supported by Pi. Reasoning models also have a **Thinking** control. **Auto** turns thinking off when the model offers **Off**, and otherwise uses the provider’s default effort. Changing these settings applies to the next message and preserves the transcript.

Pipal ships with one theme in light and dark. Open **Appearance** in the workspace header to choose a mode or follow your device with **System**. Installed themes add a palette choice for each mode they support. The selected corner style applies across the workspace. Pipal saves these preferences in this browser. [Add a theme](docs/customization.md#add-a-theme)

The browser supports streaming Markdown, code copying, tool-call details, stop, token usage, and conversation rename, archive and restore. Older messages load on demand. On touchscreens, Return inserts a newline and **Send** submits the message.

Drafts survive a reload in the same tab, including text in **New chat**. Reattach local files when prompted. Uploaded images and PDFs keep their references. If a send reply is lost, check the chat and press **Send** to retry. Signing out clears the tab’s drafts.

Use **Attach files**, drop a file on the composer, or paste a screenshot. PNG, JPEG, GIF, and WebP images show a preview and require an image-capable model. PDFs work with either kind of model, but a PDF with no selectable text requires an image-capable model. A text-only model receives selectable text labeled by page. An image-capable model also sees a rendering of each page, including scans, charts, and diagrams. Animated images contribute a still frame. Click an attachment in the transcript to open the original.

Each message allows four images or PDFs, up to 10 MiB per file and 20 MiB combined. Each PDF can have up to 12 pages and 32,768 characters of selectable text. For longer documents, export the relevant pages. UTF-8 text files such as diffs, Markdown, or logs appear as collapsed filenames in chat. Select a filename to read it. The model receives the full text, which shares the message’s 32,768-character limit.

Click the context meter beside Send to see how much of the selected model’s window the conversation occupies. Choose **Session stats** or enter `/session` in the composer for the full report. It shows the shared SQLite file and conversation ID, lifetime message and tool counts, per-model token usage, and estimated cost at API prices. The cache re-billing estimate shows how much of that cost Pipal attributes to repeated input after a cache miss.

New conversations start with the **Chat** profile, which can automatically delegate to a specialist. To work directly with a specialist, choose its profile in the new-chat composer, under **Runtime → Profile**, or in the quick switcher. Open **Starters** in the composer toolbar for editable prompts, or type `/starter` to insert one.

- **Chat** handles general questions, editing, and planning. Use **Polish a draft** or **Plan a project** from its starters.
- **Developer** publishes web demos and works from code you paste or attach. With a [Developer workspace](#project-access) enabled, it also reads and edits the selected project's files and runs commands.
- **Code reviewer** checks a supplied patch and reports concrete regressions with locations and triggering conditions. With host project inspection enabled, it also traces callers and tests.
- **Sysadmin** checks live memory, CPU, disk capacity, and service status on the machine running Pipal. Try “What's taking the most RAM on this system?” with a tool-capable model, or share a log for diagnosis.

Existing Editor and Planner conversations retain their history and saved instructions. You can continue those chats or switch them to another profile in Runtime. If a custom profile delegated to either retired profile, update its `delegates` list before restarting.

Profiles live in `agents/*.md`. YAML frontmatter selects the model and extensions, and the body supplies instructions. Creation uses the selected profile defaults with the explicit conversation model taking precedence. Changing profile reapplies its settings. Changing model preserves a compatible thinking level and resets an incompatible level to Auto. Editing a profile file takes effect on restart for new or reapplied settings, and an existing conversation also takes the edited instructions at its next message. Tool permission is checked against current host configuration at each invocation. The global turn limit caps the profile limit.

The bundled Sysadmin profile grants the read-only `pipal.system-diagnostics` tools when enabled on the host. They are enabled by default. If you have an explicit `extensions.enabled` list, add `"pipal.system-diagnostics"` to use them. Existing Sysadmin conversations pick up the grant on their next message. Tool results enter the chat history and are available to the selected model.

Sysadmin also has read-only tools for local TCP listeners and recent service logs. [Host diagnostics](docs/server.md#configuration)

### Routines

Open **Routines** in the sidebar to see schedules across all chats, including archived chats. Select a chat title to manage its routines.

In an existing chat, open **Chat options → Routines → New routine**, or enter `/routines`. Give the routine a name and a prompt, choose a schedule and timezone, and check the next occurrence before saving. For a one-off prompt, enter `/schedule`, or choose **Schedule message** in the quick switcher to schedule the text already in the message box. Recurring prompts can run daily, on weekdays, weekly, or on a custom five-field cron schedule.

Pipal runs the prompt on the server while your browser is closed. The prompt and reply appear in the same chat using its current model, tools, and approval settings. Open **Routines** to edit or pause a schedule and view its last result. A run that needs you to approve a workspace action reads **Waiting for approval**, and **Open chat** takes you to the request. A run that hits its time limit reads as failed. If a routine changes while you edit it, for example in another tab or when a one-off runs, Pipal won't save over the change. It keeps your edits and offers **Reload routine**. Archiving a chat pauses its routines. After restoring the chat, resume the ones you want. [Timing and API details](docs/server.md#routines)

### Automatic delegation

Ask **Chat** as usual. With a tool-capable model, it can choose a specialist based on your request and use the result in its reply. General questions stay with Chat.

| Try asking | Specialist |
| --- | --- |
| “How's my system looking now?” | **Sysadmin** checks the machine running Pipal. |
| “Find and fix the bug in this project.” | **Developer** investigates and fixes the source in a configured Docker project, or proposes a patch for code you share. |
| “Review this diff for regressions.” | **Code reviewer** checks the patch and reports findings. |

Expand the specialist's transcript in the same conversation to see the assignment and answer. A specialist's approval requests and published artifacts also appear in the main conversation. The sidebar marks the chat **Needs approval** while a decision is pending. Session stats show the chat’s and specialists’ token usage and estimated cost. **Stop** also cancels the active specialist. After a restart, an existing conversation picks up its profile’s current instructions and tool grants on the next message. [Configure delegation](docs/server.md#automatic-delegation)

### Web artifacts

Ask Chat or Developer to make an interactive demo, calculator, or widget. **Open preview** runs the artifact in a sandboxed frame and **Download HTML** saves its source. Ask for a revision in the same chat to publish a new version alongside the original, including for an artifact that a specialist published. Artifacts are self-contained HTML documents with inline CSS and JavaScript.

The preview has no storage, cookies, navigation, or popups, and its policy blocks fetches and external resources. Browsers still let its scripts open WebRTC connections, which can send data from the artifact, or text typed into it, to another host. [Web artifacts](docs/server.md#web-artifacts)

### Web search

To let Chat and Developer search through the model provider, add `"pipal.web-search"` to `extensions.enabled` and restart. Compatible OpenAI models support hosted search through ChatGPT sign-in or an API key, and DeepSeek Flash supports it through a DeepSeek API key. Expand the search activity in the transcript to see the reported queries or pages. Source links supplied by the provider stay with the answer when you reopen the conversation.

To let Developer read a public URL or search when hosted search is unavailable, add `"pipal.public-web"` to `extensions.enabled` and restart. Jina Reader receives page URLs, and Exa receives fallback search queries. Both work without API keys. Developer can use either extension in a Docker chat while its shell stays offline. [Configure web access](docs/server.md#configuration)

### Project access

To work locally, open **Settings → Workspace**, check **This machine**, and save. New Developer chats can then use projects under `<storage.data_dir>/projects/`. Commands run as the Pipal service user and can read that account’s files, including chats and the saved model login.

To build under another account or on another machine, open **Advanced** in the Workspace tab for SSH setup instructions. A configured **SSH machine** appears alongside **This machine**. If you enable both, choose a default for new chats and switch locations in **Runtime** before your first message. [Compare the two locations](docs/development-workspace-comparison.md)

In a new Developer chat, **Runtime** shows the location and suggests `pipal-scratch`. Select an existing project or enter your own name before sending. That chat and its workers keep their location and project when the default changes. Disabling the location cancels outstanding workspace actions. A detached Docker service keeps running on the machine that started it. [Deployment guide](docs/deployment.md#configure-a-developer-workspace) · [Project tools and shells](docs/server.md#project-tools-and-shells)

File edits and shell commands ask for approval by default. Enable **Start new chats in YOLO mode** in **Settings → Workspace** to approve these actions automatically in new chats with workspace access. Use **Runtime → Workspace approvals** to choose the mode for a specific chat.

Ask Developer for a Git patch or another project file. Its **Download file** link saves the published version, even if the workspace changes later.

If a reply reaches its turn or time limit, or you stop it, choose **Resume response** above the composer. Pipal continues in the same chat using the saved tool results and the end of any interrupted reply. Your unsent draft stays in the composer.

In the **Docker** workspace, shell commands run without network access. With web search enabled, Developer can look up a package’s documentation. With `extensions.project_shell.allow_git_clone = true`, you can also ask “Clone `https://github.com/pallets/flask.git` into `flask`.” The checkout persists at `/workspace/flask` across calls and chats. To download dependencies with `npm install` or `pip install`, select **This machine** or **SSH machine** in a new chat. [Docker setup and clone requirements](docs/server.md#project-tools-and-shells)

The Docker project uses a named volume that can start empty. Use rootless Docker or a dedicated engine. A rootful engine on the Pipal host gives root-equivalent access, and the volume can grow to fill its filesystem.

Code reviewer can't see the Docker project, so Developer sends it the relevant diff, surrounding code, and behavior to verify when it delegates a review. `pipal.project-read` separately gives Code reviewer read and search access to a host directory, which may not include Developer's changes.

You can grant a dedicated, read-only directory through `pipal.workspace`.

1. Create a dedicated directory of shareable text files outside the data directory.
2. Add `"pipal.workspace"` to `extensions.enabled` and set `extensions.workspace_root` to that directory in TOML. An explicit list replaces the defaults, so also include the defaults listed in `config.example.toml`.
3. Restart Pipal, then select Developer or Code reviewer. Existing chats pick up profile grants on the next message. The bundled profiles already grant the workspace tools when enabled.
4. Ask “Where is this function called?” The tools can list directories, search for literal text with line numbers, and read UTF-8 files up to 16 KiB. For a review of staged or uncommitted changes, attach the diff.

For a custom profile, add `optional_extensions: [pipal.workspace]` to its frontmatter. To remove workspace access from a bundled profile, remove that grant.

Use an operator-controlled workspace. Keep credentials outside it and prevent untrusted local writes during path resolution. Extensions run with the service user's OS privileges. [Trust boundary](docs/server.md#trust-boundary)

## Customize Pipal

Open **Settings → Extensions** to turn an installed UI extension on or off, including the bundled prompt starters. Choose **Reload to apply** when you’re ready. Pipal remembers the choice for this workspace in this browser.

Clone a UI extension beside your Pipal checkout and review the Git commit you want to run. From the Pipal root, use `pnpm ui-extension enable <id> <checkout> <full-commit>`, then rebuild and reload the workspace. The build uses the approved revision even if the checkout changes. A repository can also supply model-callable tools, which the operator enables separately. [Package, install and update an extension](docs/customization.md#install-from-git)

You can build your entire Pipal UI in Svelte 5, from a single composer button to a replacement workspace. The bundled workspace accepts Svelte components in its extension slots. A replacement client can use Svelte or any other framework with Pipal’s HTTP and streaming APIs. [Customization guide](docs/customization.md#choose-what-to-extend)

Give the model new capabilities by registering a host tool and granting it to a profile. [Custom tool extensions and clock example](docs/server.md#custom-tool-extensions)

## Contributing

See the [commit message guidelines](AGENTS.md#commit-messages) for the format and examples.

### Verification

```sh
pnpm check
pnpm test
pnpm build
pnpm exec playwright install chromium --only-shell
pnpm test:e2e
```

The test suite kills and restarts a host during model generation and tool execution to verify recovery. Run `pnpm spike` to run just those cases. Playwright drives the production client and server with desktop and mobile Chromium.

To exercise the same browser tests on the subpath deployment, run `pnpm build --base=/ai/` before `pnpm test:e2e`. Stop Pipal before taking a filesystem backup. [Backup and restore](docs/backup.md)

## Acknowledgments

Pipal draws design inspiration from [term-llm](https://github.com/term-llm/term-llm). The agent harness that powers Pipal comes from [Pi](https://github.com/earendil-works/pi).
