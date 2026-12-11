# TODO

## ideas from do.computer

- [x] **Track local background commands by job ID.** Start an approved background command, then inspect its status and output or stop it from another chat bound to the same project. A Pipal process restart preserves the job and its output. If the job supervisor disappears, the job reports its last known output and a lost status. [Pipal project tools](docs/server.md#project-tools-and-shells) · [Do Computer job interface](https://github.com/SawyerHood/do-computer/blob/862e73a4dc6c4e913588ec95dd1c33bae24b2377/packages/sandbox/src/jobs.ts#L50)

- [ ] **Share workspace behavior tests across backends.** Reuse the existing local, SSH, and Docker fixtures to check project binding, cancellation, and exit status consistently. Extend the job checks to SSH when it supports background commands. [Do Computer sandbox tests](https://github.com/SawyerHood/do-computer/blob/862e73a4dc6c4e913588ec95dd1c33bae24b2377/packages/sandbox/src/testing.ts#L100)

- [x] **Check routine conditions before calling a model.** A recurring routine can watch one local service, keep its last stable state across restarts, and run its prompt in the existing chat when that state changes. The first check establishes the baseline. [Pipal service-change routines](docs/server.md#service-change-routines) · [Do Computer schedule checks](https://github.com/SawyerHood/do-computer/blob/862e73a4dc6c4e913588ec95dd1c33bae24b2377/packages/agent/src/schedules.ts#L185)

## ideas from mote

- [x] **Load MCP tool schemas on demand.** Large catalogs use Pi Durable’s `tool-search` extension by default. Set `"exposure": "direct"` on a connector to offer its tools immediately. [MCP configuration](docs/server.md#mcp-tools) · [Mote connector design](https://github.com/slavingia/mote/blob/eb8f5b2399134e1bdfd3b8a02b5799c88bb6a76f/README.md#connectors)

- [ ] **Search editable Markdown playbooks across chats.** Add an opt-in, read-only search tool for a folder of operator-written runbooks. Return a few relevant snippets with file and line references so a fresh chat can find a procedure without loading every runbook into context. [Mote recall](https://github.com/slavingia/mote/blob/eb8f5b2399134e1bdfd3b8a02b5799c88bb6a76f/mote/recall.py#L30)

- [x] **Measure whole tasks before trimming prompts.** Across three tasks on GPT-6.2-Sol, hinted discovery used 41% more input with a 2.2 kB GitHub catalog and 64% less with a 32.1 kB catalog. Both modes answered correctly in both passes. These results informed the 24 KiB cutoff. [Mote prompt experiment](https://github.com/slavingia/mote/blob/eb8f5b2399134e1bdfd3b8a02b5799c88bb6a76f/mote/home.py#L185)

## Waiting on upstream

- [ ] **Delete chats permanently.** Add a confirmed **Delete chat…** action in both Recent and Archived. Keep **Archive** for chats the user may want to restore. Deletion should remove the conversation, its specialist transcripts, artifacts, and routines while preserving project files and uploads shared with other chats.

  **Blocked as of 2026-12-04.** Pipal stores multiple chats in one SQLite database. Conversation deletion remains unreleased in Pi Durable 1.9.0. Hiding Pipal’s chat metadata leaves the transcript on disk, and deleting rows directly would tie Pipal to Pi’s private schema.

  **Revisit when** Pi Durable publishes a release with conversation deletion for its SQLite backend. The open PR proposes `harness.deleteConversations(ids, context)` and covers owned conversations and background work. After upgrading, wire the released API into Pipal and verify that deletion survives restart, scheduled routines stay gone, and another chat can still open a shared upload. [Upstream issue #11026](https://github.com/earendil-works/pi/issues/11026) · [Implementation PR #12562](https://github.com/earendil-works/pi/pull/12562)

## Code review follow-ups

These findings come from the 2026-12-03 code review. The remaining items affect appearance or UI extension styling, change implementation details, or need a decision.

### Defects

- [x] **Apply expired deadlines before restarting recovered runs.** Recovery now checks all budget owners on the admission queue, records timeout markers, and aborts expired tasks before registering waits or arming timers. Regression tests cover multiple recovered chats, scheduled runs, approval pauses, and independent parent/worker deadlines.

- [x] **Pin the approved working directory for local and SSH tools.** The shared runner pins its working directory, verifies the project root’s identity from there, and lets Bash and file workers inherit the directory. Regression tests cover containment and directory replacement before pinning and before spawning.

- [x] **Mark Docker unavailable when its pinned volume or image is gone.** Confirmed identity loss now clears the open binding and exposes the failure in Settings, allowing an unchanged save to probe again. Regression tests cover missing and replaced resources, retry with a new identity, and ordinary failures that preserve the binding.

### Simplifications

- [ ] **Handle session expiry in one place.** About ten web components carry an `unauthorized` prop through `packages/web/src/App.svelte` and its children, with several repeating the same 401 check. A hook in `request()` in `packages/web/src/lib/api.ts` could remove about 11 lines. Wait until the client can distinguish an expired session from an extension’s own 401, which the authenticated extension route in `packages/server/src/app.ts` forwards to signed-in callers.

- [ ] **Look up delegated submissions by their request ID.** In `packages/core/src/workers.ts`, `Supervisor.start` admits the input with a request ID based on the assignment generation, then also saves its submission ID for `Supervisor.collect` and `describe()`. Replace that field and its reset in `assign()` with `tx.submissionByRequest()` for both reads, using the child ID and the existing generation-based key, and keep the admission result for arming the deadline. This saves one line net, and the supervisor can still deduplicate its submission.

- [ ] **Read routines only when an expiring run contains a scheduled input.** In `packages/core/src/index.ts`, `expire()` calls `hasRoutines()` on every arm and timer check before it knows whether an input has expired. On actual expiry, use the reserved `routine:` prefix to identify scheduled receipts among the timer input and the other live run inputs before calling `timeLimit()` in `packages/core/src/routines.ts`. Defer this change because it adds about four lines net.

- [ ] **Reuse Markdown tokens when they cover the full reply.** In `packages/web/src/lib/Markdown.svelte`, the render effect can lex the entire reply, then call `parse()` and lex it again when `needsFullRender()` finds link definitions or raw HTML. Parse the existing tokens when their source is the full reply, use the link table alone to detect definitions, and keep full-input parsing for a partial tail or a render that skipped lexing. This saves no lines and changes streaming Markdown and its fallbacks.

- [ ] **Use native select arrows in the runtime picker and routine editor.** `packages/web/src/lib/RuntimePicker.svelte` draws the arrow for `field` in CSS, and `packages/web/src/lib/RoutineEditor.svelte` adds two chevron icons to its selects. Restore native select appearance and remove the custom arrows and their reserved padding while keeping the control sizes and wrapper hooks. This saves about nine lines net and makes the arrows, including their disabled appearance, platform-dependent.

- [ ] **Share the transcript disclosure styles.** The custom headers in `packages/web/src/lib/ToolActivity.svelte`, `packages/web/src/lib/ToolGroup.svelte`, and `packages/web/src/lib/SearchActivity.svelte` repeat marker, focus, and caret rules, and the tool and search group headers repeat the status layout. Give the four headers a shared class in `packages/web/src/workspace.css` and scope open-state rotation to each header’s own disclosure, keeping the nested Arguments marker and existing class hooks. This saves about seven lines net and moves component-scoped rules to global CSS, which can change how UI extensions’ overrides apply.

### Decisions

- [ ] **Retire pre-release compatibility readers after checking stored formats.** The branches below read formats that current builds no longer write. Removing them would save roughly 65 lines across a dozen places. Each can go once the operator has checked every store they run, plus applicable browser storage and configuration, and verified that none still uses that format.

  - **Core.** `decisionPark()` in `packages/core/src/workspace-approval.ts` and `approvalRequests()` in `packages/core/src/index.ts` read bare workspace decision keys and approvals without a saved park. `locationOf()` and `pinnedScope()` read chat bindings without a location or Docker project scope, and `create()` reads creation receipts without a location. `readSearchMetadata()` in `packages/core/src/search-metadata.ts` reads assistant messages with top-level searches and sources. `present()`, `revise()`, and `edit()` in `packages/core/src/routines.ts` treat an absent routine revision as 1.
  - **Server.** `loadWorkspaceLocations()` in `packages/server/src/workspace-locations.ts` imports the old workspace grant when the settings file is absent and records the original Docker scope. `loadConfig()` in `packages/server/src/config.ts` ignores the old PowerShell grant and maps the old Docker shell extension name to the current one.
  - **Web.** `restoredLocation()` in `packages/web/src/App.svelte` restores named drafts and create attempts without a location as SSH. `preferredProject()` in `packages/web/src/lib/workspace-choice.ts` reads the old project preference without a location suffix. `packages/web/src/lib/SentMessage.svelte` folds long messages with inline `File:` content.

- [ ] **Decide whether to retire compact conversation streams.** The conversation events handler in `packages/server/src/app.ts` (`createApp()`) uses `?compact=1` to send `update` events without unchanged messages, and `connect()` in `packages/web/src/lib/watch-conversation.ts` uses `?delta=1`. Removing compact mode would save about three source lines and 15 lines of tests and docs, including coverage in `packages/server/test/app.test.ts` and `tests/sse-delta.test.ts`. Compact mode is documented in `docs/server.md`, so retiring it is the maintainer’s call.
