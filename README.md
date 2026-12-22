<p align="center"><img src="branding/svg/logo.svg" alt="Pipal" width="96" height="96"></p>

# Pipal

> **Deprecated.** Development continues in [Starbay Pilot](https://github.com/starbayhq/pilot). Visit [the Pilot website](https://pilot.starbayhq.com/) or read [Pilot’s Handbook](https://pilot.starbayhq.com/handbook/). The instructions below describe Pipal.

A minimal, durable AI harness.

![Pipal’s new chat screen with recent chats in the sidebar and a prompt to draft release notes from Git commits.](docs/screenshots/new-chat.png)

*Pipal with [Starship Dawn](https://www.arpitjalan.com/posts/starship-dawn-a-dark-theme-for-omarchy/), Shade’s default theme.*

I named Pipal after the [*peepal*](https://en.wikipedia.org/wiki/Ficus_religiosa) (पीपल), the Hindi name for the sacred fig tree. I think of Pipal’s core as the sturdy trunk of that tree. Its extensions are the branches. Each one grows from the same base and adds something of its own, like web search for the assistant or a prompt button in the chat.

I also chose the name for the wordplay in *Pi pal*. Pi is the agent harness I built Pipal on. It keeps conversations going across restarts, and its support for custom tools lets the assistant grow while the core stays small.

One Node.js process runs [Hono](https://hono.dev/docs), which serves the API and the Vite-built [Svelte](https://svelte.dev/docs/svelte/overview) chat UI. When you send a message, [Pi Durable](https://github.com/earendil-works/pi/tree/23b38e60d3506a7fefc2b31db65e680f4d7a8350/packages/durable) records it in SQLite and runs the conversation. [Pi AI](https://github.com/earendil-works/pi/tree/23b38e60d3506a7fefc2b31db65e680f4d7a8350/packages/ai) calls the selected model, and Hono streams the conversation back to the browser using server-sent events. You can close the tab during a reply and reconnect later. If the host restarts, Pi Durable resumes unfinished work from the store. [Architecture guide](docs/architecture.md) · [Runtime decision and recovery evidence](docs/adr-runtime.md)

## Run locally

Use Node.js 26.13.1 LTS and pnpm 12.30.1. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open **http://127.0.0.1:8080**. Unlock Pipal with the token from `data/access-token` on the host. To sign in with a passkey, enable [passkey mode](docs/server.md#sign-in-with-a-passkey).

`pnpm dev` builds the UI and starts the server. Refresh the browser after a UI rebuild. Edits to server or core modules restart the backend automatically. For a one-off build of the server and UI, run `pnpm build` followed by `pnpm start`.

On supported POSIX hosts other than macOS, local server starts reuse Node’s private compile cache when available. macOS supports an operator-provisioned cache through `NODE_COMPILE_CACHE`. [Startup cache settings](docs/server.md#startup-cache)

To use your ChatGPT plan, open **Settings** at the foot of the sidebar and choose **Connect ChatGPT**, or enter `/login` in the composer. Follow the OpenAI sign-in link, choose your account and approve plan usage. In a new chat, Pipal uses the connected model automatically. For an existing conversation, select it in the composer. Setup happens in the browser. For an offline test, select **Local echo**. It repeats the text you send. [ChatGPT connection](docs/server.md#connect-chatgpt)

[Configure API models](docs/server.md#api-models) for OpenAI, DeepSeek, Claude, Gemini or OpenRouter. You can also use a paid OpenCode Go plan for chat. Each signed-in user can use the models you enable.

## Deploy on a server

Run Pipal on a Linux server or DigitalOcean Droplet with Caddy and systemd. Build with `pnpm build --base=/ai/` to serve the workspace at a path such as `https://home.example.com/ai/`. [Deployment guide](docs/deployment.md)

To install Pipal on Android, open the workspace's HTTPS URL in your browser. Choose **Install** from the browser menu. Depending on the browser version, it may appear under **Add to home screen** or **Install and create shortcut**.

## Versioning

Pipal's core, server, and web client ship together. The root `package.json` holds their shared version. Read it with `pnpm pkg get version` from the repository root. **Settings → Account → Workspace session** shows the web build's version, and the server logs its version in the `ready` event at startup. For an untagged checkout, include the output of `git describe --tags --match 'v[0-9]*' --always --dirty` in bug reports to identify the revision.

Pipal uses semantic versioning. During `0.x`, bump the patch for compatible fixes and the minor for features or breaking changes. For example, renaming a configuration key or removing a documented extension hook requires a minor bump. Cut `1.0.0` when the documented interfaces are stable. From then on, breaking changes bump the major, compatible features bump the minor, and compatible fixes bump the patch. The HTTP API prefix (`/api/v1`) and the event stream's envelope version track protocol compatibility independently of the Pipal release.

The first release uses the version already in the root manifest. For later releases, bump it once for the changes since the last tag. For example, `pnpm version patch --no-git-tag-version` prepares a patch bump for review. After verification, give the release commit an annotated `vMAJOR.MINOR.PATCH` tag matching the manifest. Summarize the changes and any migration steps in the tag message. [Verification steps](#verification)

## Conversations and tools

Press **⌘K** (Mac) or **Ctrl+K** (Windows/Linux) to open the quick switcher. Search recent and archived chats by title or choose an action. Use the arrow keys and Enter to open a result, or Escape to return to your draft. Actions with a slash command show the command beside their name. You can also enter it in the composer.

Type `/` at the start of an empty message to see available commands above the composer. Keep typing to filter the list, then use ↑ or ↓ to highlight a command. Enter or a tap runs it, Tab fills it in, and Escape dismisses the list while preserving your text.

Use **Search chats** in the sidebar to find a conversation by its title or by words in a saved message. Message matches show an excerpt. Search covers the chats in view: recent chats, or the archive after you choose **Archived** at the foot of the sidebar. It runs locally. The shortcut button at the right of **Search chats** opens the quick switcher.

New web chats start with the first line of your message or an attachment name. After the first and fifth successful replies, Pipal asks the chat’s model for a short title in the background. Rename a chat to keep your own title. Local echo skips title generation.

Choose **Pin** from a chat’s options to keep it above recent chats. The most recently pinned chat comes first. Archiving hides a pin until you restore the chat.

When two chats share a title, a short date or time appears beside each one. Hover over the title, focus the link with the keyboard or open **Chat options** to see the full creation time.

Drag the sidebar’s right edge to resize it on desktop. You can also focus the divider and use the left and right arrow keys. Pipal remembers the width in this browser. Double-click the divider to restore the default.

Click the model name in the composer to open **Runtime**, where you can change the conversation’s model. With ChatGPT connected, the list includes your account’s visible chat models supported by Pi. Reasoning models also have a **Thinking** control. **Auto** turns thinking off when the model offers **Off**, and otherwise uses the provider’s default effort. Changing these settings applies to the next message and preserves the transcript. The assistant sees the configured provider, model ID and thinking setting. The provider may resolve that ID to a different model.

Shade opens in [Starship Dawn](https://www.arpitjalan.com/posts/starship-dawn-a-dark-theme-for-omarchy/). Choose **Appearance** in the workspace header to switch between 17 palettes, select **Light** for Catppuccin Latte, or use **System** to follow your device. The selected corner style applies across the workspace.

Pipal uses Instrument Sans for the interface and 16px chat text, with JetBrains Mono for code. Expand **Shade preferences** to choose **UI font** and **Chat font** independently or change the text size. Pipal saves these preferences in this browser. [Add a theme](docs/customization.md#add-a-theme)

Successful commands collapse to a single line with a check mark. Expand the row to read the full output and inspect **Arguments**. In a code block, **Wrap long lines** changes how the code fits on screen. **Copy** keeps the original line breaks.

The browser supports streaming Markdown, stop, token usage, and conversation rename, archive and restore. Older messages load on demand. On touchscreens, Return inserts a newline and **Send** submits the message.

To return to a message, select its timestamp and choose **Copy message link**. Opening the link highlights the message and loads nearby replies. In a long chat, choose **Load messages in between** to keep reading toward the latest reply. Anyone opening the link needs access to the same Pipal instance.

Drafts survive a reload in the same tab, including text in **New chat**. Look for **Draft** beside **New chat** to return to an unfinished prompt. Reattach local files when prompted. Use **Cancel upload** to stop before the message is sent. Files the server has already confirmed stay attached for retry. If a send reply is lost, check the chat and press **Send** to retry. Signing out clears the tab’s drafts.

Use **Attach files**, drop a file on the composer, or paste a screenshot. Select a thumbnail to check the image before sending. PNG, JPEG, GIF, and WebP images require an image-capable model. PDFs work with either kind of model, but a PDF with no selectable text requires an image-capable model. A text-only model receives selectable text labeled by page. An image-capable model also sees a rendering of each page, including scans, charts, and diagrams. Animated images contribute a still frame. Check the note under an image to see what changed for the model. Click the attachment to open the original.

Each message allows four images or PDFs, up to 10 MiB per file and 20 MiB combined. Each PDF can have up to 12 pages and 32,768 characters of selectable text. For longer documents, export the relevant pages. UTF-8 text files such as diffs, Markdown, or logs appear as collapsed filenames in chat. Select a filename to read it. The model receives the full text, which shares the message’s 32,768-character limit.

Click the context meter beside Send to see how much of the selected model’s window the conversation occupies. Choose **Session stats** or enter `/session` in the composer for the full report. It shows the shared SQLite file and conversation ID, lifetime message and tool counts, per-model token usage, and estimated cost at API prices. Token counts and estimated costs exclude automatic chat titles. The cache re-billing estimate shows how much of that cost Pipal attributes to repeated input after a cache miss.

Every conversation uses **Pipal**, one agent for research, writing, planning, coding, review, and host diagnostics. It calls the enabled tools directly, so a request that combines research and another action stays in the same conversation. Open **Starters** in the composer toolbar for editable prompts, or type `/starter` to insert one.

When the assistant needs a detail, choose an option or write your own answer above the message box. Use **Back** to review, then **Send answer**. **Skip** folds the questions without sending anything. Your message draft and files stay separate.

To steer a reply in progress, type a correction and press **Enter** or use **Steer**. Queued text appears above the composer. Use **Copy** to keep the full text or **×** to remove it from the queue. Pipal reads the remaining messages after the current round of tools or, if the final answer is streaming, starts a follow-up automatically. **Stop response** discards any guidance still queued.

Use delegation for small independent tasks: Pipal can start several child agents, continue its own work, and collect their results. Children receive an explicit assignment and inherit the parent’s model, thinking level, allowed tools, and selected workspace. Their status and approval requests appear in the parent chat. **Stop response** ends the parent reply and shows how many delegated tasks remain active. Choose **Cancel** on a task to stop its current assignment. This leaves background jobs running and preserves completed actions.

Pipal’s instructions live in the plain Markdown file `agents/chat.md`, configured by `[agent] instructions`. It receives the host’s enabled tools, including custom modules and MCP servers. Editing the file takes effect after restart; existing chats adopt the instructions and tools on their next message. Host configuration controls capabilities, workspace access requires setup, and command approvals still apply. Actions in another app require that app’s configured tool extension or MCP connection.

Read-only host diagnostics are enabled by default. Ask “What’s taking the most RAM?” or check a service, local TCP listener, or recent service logs. Use `extensions.add` for extra tools and `extensions.disabled` for opt-outs without replacing the defaults. [Host diagnostics](docs/server.md#configuration)

You can also ask Pipal a question by sending a private text message to your Telegram bot. Pipal replies in the DM and keeps the conversation in a regular web chat named **Telegram**. [Set up Telegram DMs](docs/server.md#telegram-direct-messages)

### Routines

Try asking “Every morning at 7 AM in Kolkata, post a digest of the top 15 Hacker News stories from the past 24 hours in this chat.” Pipal confirms the schedule and next run. It uses your browser’s timezone unless you specify another. You can also ask it to list, edit, pause, resume or delete routines in the current chat without a project workspace.

- **Schedule a message** by typing in an existing chat and selecting the calendar beside Send. Edit the suggested name and pick a date and time. Only text is scheduled. If you attach files, the original draft stays in the composer. The quick switcher also offers **Schedule message**. Enter `/schedule` for a blank prompt.
- **Repeat a prompt** daily, on weekdays or with five-field cron. Open **Chat options → Routines → New routine** or enter `/routines`. Choose **Weekly** to pick one or more days. Check the timezone and expand **More runs** to see upcoming dates.
- **Find a result** under **Routines** in the sidebar, including for archived chats. Select **View in chat** to jump to the reply, **Open chat** to review a pending approval, or the chat title to manage its schedules.

To monitor a service on the Pipal host, ask “Check Caddy every five minutes and tell me when it goes down or comes back.” Or create a recurring routine and set **Run prompt** to **On service state change**. The first successful check establishes a baseline. Later checks call the model only when the service switches between active and inactive. [Service check setup](docs/server.md#service-change-routines)

Pipal runs prompts on the server while your browser is closed. Each run uses the chat’s current model and the workspace selected when you scheduled it. After a workspace switch, edits and commands require approval. Runs that reach their time limit show as failed.

If the routine changes during an edit, Pipal keeps your unsaved input and offers **Reload routine**. Archiving a chat pauses its routines. After restoring the chat, resume the ones you want. [Timing and API details](docs/server.md#routines)

To receive routine results in a Telegram channel, configure a bot and channel on the host. Each post includes the routine name, times in its saved timezone, and the final answer or failure reason. [Set up Telegram routine notifications](docs/server.md#telegram-routine-notifications)

### Web artifacts

Ask Pipal to make an interactive demo, calculator, or widget. **Open preview** runs the artifact in a sandboxed frame and **Download HTML** saves its source. Ask for a revision in the same chat to publish a new version alongside the original. Artifacts are self-contained HTML documents with inline CSS and JavaScript.

The preview has no storage, cookies, navigation, or popups, and its policy blocks fetches and external resources. Browsers still let its scripts open WebRTC connections, which can send data from the artifact, or text typed into it, to another host. Keep sensitive information out of previews. Opening downloaded HTML separately runs it outside Pipal’s sandbox. [Web artifacts](docs/server.md#web-artifacts)

### Web search

Pipal prefers the model provider’s built-in tools for searching and opening pages. Including a URL in a message does not automatically send it to Jina Reader. Request timestamps ground relative dates without a separate clock call. `current_time` remains available for a fresh reading.

Hosted search (`pipal.web-search`) is enabled by default, including when you configure extra tools with `extensions.add`. Compatible OpenAI models support hosted search through ChatGPT sign-in or an API key, and DeepSeek Flash supports it through a DeepSeek API key. Expand the search activity in the transcript to see the reported queries or pages. Source links supplied by the provider stay with the answer when you reopen the conversation. **Copy source links** copies those URLs, one per line. **Copy Markdown** keeps the answer as written.

Public URL reading and fallback search (`pipal.public-web`) are also enabled by default. Pipal offers Exa search only when hosted search is disabled or unavailable for that request. The model can call Jina Reader as a last resort if it still needs the contents of a public page. Both services work without API keys. Existing strict `extensions.enabled` lists retain only the capabilities they name. See the [migration guidance](docs/server.md#configuration). The built-in `pipal.clock` tool provides current UTC time for requests such as “the past 24 hours.” Pipal can use either web extension in a Docker chat while its shell stays offline. [Configure web access](docs/server.md#configuration)

### Project access

To work locally, open **Settings → Workspace**, check **This machine**, and save. New chats can then use projects under `<storage.data_dir>/projects/`. Commands run as the Pipal service user and can read that account’s files, including chats and the saved model login. Foreground commands and background jobs inherit only [selected environment variables](docs/deployment.md#run-projects-on-the-pipal-host).

To build under another account or on another machine, open **Advanced** in the Workspace tab for SSH setup instructions. A configured **SSH machine** appears alongside **This machine**. Choose the default for new chats in **Settings → Workspace**. [Compare the two locations](docs/development-workspace-comparison.md)

In a new chat, click the workspace name beside the model in the composer. Choose an enabled location or **No workspace** to chat without project tools. Separately enabled host tools remain available. For **This machine** and **SSH machine**, choose a project or enter a new name. Pipal suggests `pipal-scratch` on first use. Click **Use workspace** before sending the first message.

To switch during a conversation, finish or stop the reply and any delegated tasks. Click the workspace name beside the chat title, choose a destination and click **Switch workspace**. Pipal keeps the conversation, draft and model, records the switch in the chat and resets approvals to manual. Files, background jobs and existing routines stay in their original workspace. The default for new chats stays the same.

Location settings persist across restarts. On a fresh install, enable a configured location in Settings before using it. Changing the default leaves existing chats and their workers on their selected projects. Disabling the location cancels outstanding workspace actions. A detached Docker service keeps running on the machine that started it. [Deployment guide](docs/deployment.md#configure-a-developer-workspace) · [Project tools and shells](docs/server.md#project-tools-and-shells)

File edits and shell commands ask for approval by default. Enable **Start new chats in YOLO mode** in **Settings → Workspace** to approve these actions automatically in new chats with workspace access. Use **Runtime → Workspace approvals** to choose the mode for a specific chat.

Ask Pipal for a Git patch or another project file. Its **Download file** link saves the published version, even if the workspace changes later.

Choose **Resume response** above the composer if you stop a reply, it hits a time, turn or output limit, or the provider disconnects after sending text. Pipal continues in the same chat using saved results and the end of the reply. Tool requests cut short by the model’s output limit are marked **not run**. Your unsent draft stays in the composer.

In the **Docker** workspace, shell commands run without network access. With web search enabled, Pipal can look up a package’s documentation. With `extensions.project_shell.allow_git_clone = true`, you can also ask “Clone `https://github.com/pallets/flask.git` into `flask`.” The checkout persists at `/workspace/flask` across calls and chats. To download dependencies with `npm install` or `pip install`, choose **This machine** or **SSH machine** and check out the project there. [Docker setup and clone requirements](docs/server.md#project-tools-and-shells)

The Docker project uses a named volume that can start empty. Use rootless Docker or a dedicated engine. A rootful engine on the Pipal host gives root-equivalent access, and the volume can grow to fill its filesystem.

`pipal.project-read` provides read-only inspection of a configured host directory when coding tools are unavailable. In a configured development workspace, Pipal reads and reviews the selected project directly.

You can grant a dedicated, read-only directory through `pipal.workspace`.

1. Create a dedicated directory of shareable text files outside the data directory.
2. Add `"pipal.workspace"` to `extensions.add` and set `extensions.workspace_root` to that directory in TOML. This preserves the default tools. If you use a strict `extensions.enabled` list, add it there instead.
3. Restart Pipal. Existing chats pick up the enabled workspace tools on the next message.
4. Ask “Where is this function called?” The tools can list directories, search for literal text with line numbers, and read UTF-8 files up to 16 KiB. For a review of staged or uncommitted changes, attach the diff.

To remove workspace access from Pipal, disable the extension on the host.

Use an operator-controlled workspace. Keep credentials outside it and prevent untrusted local writes during path resolution. Extensions run with the service user's OS privileges. [Trust boundary](docs/server.md#trust-boundary)

## Customize Pipal

Pipal enables [Prompt Starters](packages/web/src/extensions/prompt-starters/index.ts) and [Shade](packages/web/src/extensions/shade/README.md) by default. Open **Settings → Extensions** to turn either one off, then choose **Reload to apply**. Pipal remembers the choice for this workspace in this browser.

Shade shows a terminal-style summary in new chats. To hide just the summary, open **Appearance → Shade preferences** and uncheck **Show Shade home panel**.

Select a passage in a chat and choose **Quote** to put it above your draft, or **Save note** to keep it in Notes. Open **Notes** beside **Appearance** or type `/new-note`. The quick switcher finds notes by title. Signed-in browsers share one Markdown notebook per Pipal instance. Operators can [disable Notes on the server](docs/server.md#configuration) while keeping Shade’s appearance options. [Migrate a standalone Shade installation](packages/web/src/extensions/shade/README.md#migrate-a-standalone-installation)

Clone a UI extension beside your Pipal checkout and review the Git commit you want to run. From the Pipal root, use `pnpm ui-extension enable <id> <checkout> <full-commit>`, then rebuild and reload the workspace. The build uses the approved revision even if the checkout changes. A repository can also supply model-callable tools, which the operator enables separately. [Package, install and update an extension](docs/customization.md#install-from-git)

You can build your entire Pipal UI in Svelte 5, from a single composer button to a replacement workspace. The bundled workspace accepts Svelte components in its extension slots. A replacement client can use Svelte or any other framework with Pipal’s HTTP and streaming APIs. [Customization guide](docs/customization.md#choose-what-to-extend)

Give Pipal new capabilities by registering and enabling a host tool. [Custom tool extensions and clock example](docs/server.md#custom-tool-extensions)

## Contributing

See the [commit message guidelines](AGENTS.md#commit-messages) for the format and examples.

For artwork, colors, and icon exports, see the [branding guide](branding/README.md).

### Verification

```sh
pnpm check
pnpm test
pnpm build
pnpm exec playwright install chromium --only-shell
pnpm test:e2e
```

For a quick check, run one file with `pnpm test packages/web/test/message-delivery.test.ts` or, after building, `pnpm test:e2e tests/browser/questions.spec.ts --project=desktop`.

The test suite kills and restarts a host during model generation and tool execution to verify recovery. Run `pnpm spike` to run just those cases. Playwright drives the production client and server with desktop and mobile Chromium.

To exercise the same browser tests on the subpath deployment, run `pnpm build --base=/ai/` before `pnpm test:e2e`. Stop Pipal before taking a filesystem backup. [Backup and restore](docs/backup.md)

## Acknowledgments

Pipal draws design inspiration from [term-llm](https://github.com/term-llm/term-llm). The agent harness that powers Pipal comes from [Pi](https://github.com/earendil-works/pi).
