# Pipal architecture

Pipal is a single-user chat workspace. One long-lived Node.js process serves the browser, runs model and tool calls, and owns a private data directory on the host. It listens only on loopback, and its protected API routes require a session obtained with a private workspace token or a passkey. A conversation can outlive both the tab that submitted a message and the process that accepted it. Pipal commits the input and the work needed to answer it together in SQLite. The browser observes that work through a stream it can reopen at any time.

## Contents

- [System map](#system-map): [Host lifecycle](#host-lifecycle)
- [Access and deployment](#access-and-deployment): [Request handling](#request-handling) · [Workspace sign-in](#workspace-sign-in) · [Passkey sign-in](#passkey-sign-in) · [ChatGPT sign-in](#chatgpt-sign-in) · [Remote access and trust](#remote-access-and-trust)
- [Follow one message](#follow-one-message): [Retrying a send](#retrying-a-send) · [Run limits and deadlines](#run-limits-and-deadlines) · [When the message includes files](#when-the-message-includes-files) · [Snapshots, reconnects, and older history](#snapshots-reconnects-and-older-history)
- [Data model](#data-model): [Durable records](#durable-records) · [Passkey records](#passkey-records) · [Identifiers](#identifiers) · [Snapshot and message shapes](#snapshot-and-message-shapes)
- [State ownership and recovery](#state-ownership-and-recovery): [What survives a crash](#what-survives-a-crash)
- [Concurrency and execution model](#concurrency-and-execution-model): [Queues and limits](#queues-and-limits) · [Pi scheduling](#pi-scheduling) · [Threads and processes](#threads-and-processes) · [Ordering guarantees](#ordering-guarantees)
- [Error model](#error-model): [Request errors](#request-errors) · [Run failures](#run-failures) · [Tool errors](#tool-errors) · [Client reactions](#client-reactions)
- [Models, agent settings, and tools](#models-agent-settings-and-tools): [Choosing a model](#choosing-a-model) · [Agent instructions and host tools](#agent-instructions-and-host-tools) · [Host extensions](#host-extensions) · [Project tools and shells](#project-tools-and-shells) · [Web artifacts](#web-artifacts) · [Parallel delegation](#parallel-delegation) · [Provider-hosted web search](#provider-hosted-web-search)
- [Reading and extending the workspace](#reading-and-extending-the-workspace): [Browser workspace](#browser-workspace) · [Searching saved chats](#searching-saved-chats) · [Context and usage](#context-and-usage) · [UI extensions and themes](#ui-extensions-and-themes)
- [Security model](#security-model)
- [Design decisions and trade-offs](#design-decisions-and-trade-offs)
- [Verifying changes](#verifying-changes)
- [Where to change what](#where-to-change-what)

## System map

```mermaid
flowchart TD
    browser["Browser · Svelte workspace"]
    subgraph host["Node.js host process"]
        http["Hono · sessions, passkeys, API, SSE and static files"]
        uploads["Upload store · attachment preparation"]
        core["Pipal core · admission, delegation, snapshots and chat search"]
        pi["Pi Durable · conversations, tasks and recovery"]
        ai["Pi AI · model registry with OpenAI, DeepSeek and local echo"]
        tools["Host tools"]
        signin["Temporary sign-in listener · 127.0.0.1:1455"]
    end
    subgraph data["Private data directory"]
        db[("durable.sqlite")]
        lock[("owner.sqlite")]
        token["access-token"]
        keys[("passkeys/auth.sqlite")]
        grant["chatgpt-auth.json"]
        originals["uploads/"]
        moddata["extensions/"]
    end
    browser -->|HTTP requests| http
    http -->|Live snapshots| browser
    browser -.->|OAuth redirect on the same device| signin
    http -->|Serves| build["packages/web/build"]
    http --> core --> pi --> db
    http -->|Token mode| token
    http -->|Passkey mode| keys
    http --> uploads --> originals
    core -->|AttachmentBatch| uploads
    core --> lock
    core -->|Builds| ai
    pi -->|Model requests| ai --> grant
    pi --> tools --> moddata
    tools -->|Host project reader| project["Project directory · extensions.coding_root"]
    tools -->|Spawns| procs["Docker CLI, ripgrep and diagnostics child processes"]
    procs -->|Create, start and remove| engine["Docker engine · one container per project call"]
    engine -->|Mounted at /workspace| projectvolume[("Project volume")]
    ai -.->|During ChatGPT sign-in| signin
    uploads -->|One fork per PDF| worker["Short-lived PDF worker process"]
    ai -->|Remote model calls and sign-in| providers["OpenAI (ChatGPT sign-in or API key) and DeepSeek"]
```

The three packages in the pnpm workspace meet at two interfaces. Hono calls the core runtime in-process, and the server also uses `@pipal/core/agent` at startup, `@pipal/core/web-artifacts` for the artifact extension, and `@pipal/core/workspace`, whose `contains()` path test the host project reader shares. The server imports Pi Durable directly for its tool definitions, Pi’s `read`, `edit`, and `write` tools, the Node execution environment that runs the host reader and the Docker client, the extension loader’s types, and image preparation, and Pi Schema for tool parameters. Its manifest pins both, so a Pi upgrade touches `packages/server` as well as core. The browser uses HTTP and shares only the JSON types, input limits, and small helpers exported by `@pipal/core/contracts`. A replacement client can implement the same protocol without importing Pi or opening SQLite. A browser client must be served from the configured origin, because the host sends no CORS headers, requires that exact origin on writes, and scopes its SameSite=Strict cookie to `/api/v1` under the build’s base path. Passkey ceremonies verify that origin too. [Shared contracts](../packages/core/src/contracts.ts) · [HTTP reference](server.md#http-interface) · [Build a custom client](customization.md#build-a-custom-client)

| Package | Responsibility | Entry point |
| --- | --- | --- |
| `packages/web` | Svelte 5 workspace. `App.svelte` owns navigation, drafts, pending request IDs, and the event stream for the selected chat. Vite compiles it, the CSS themes, and approved UI extensions into `packages/web/build`, which the host serves. | [Web entry](../packages/web/src/main.ts) · [App.svelte](../packages/web/src/App.svelte) |
| `packages/server` | Loads configuration, agent instructions, and host extension modules, then assembles the runtime. Hono enforces the host, origin, and session rules, checks request shape and byte limits, runs token or passkey sign-in, stores and prepares uploads, relays ChatGPT sign-in, streams snapshots, serves artifact previews and downloads, and serves the static build. Provides the diagnostics tools, the host project reader, and the Docker project tools. | [Host startup](../packages/server/src/main.ts) · [Hono routes](../packages/server/src/app.ts) |
| `packages/core` | Defines Pipal’s conversation rules: admission and deadlines, agent settings and tools, the workspace approval gate, delegation, web artifacts, routines, the model registry and ChatGPT credential store, the store lock, snapshots, chat search, and session statistics. It enforces the semantic input limits. Pi Durable supplies the transcript, task scheduler, and recovery. Pi AI supplies model protocols and streaming. | [createRuntime](../packages/core/src/index.ts) · [View projection](../packages/core/src/view.ts) |

### Host lifecycle

Node 26 runs the TypeScript sources directly. The `@pipal/core` exports point at `src/*.ts`, core and server imports carry explicit `.ts` extensions, and only `packages/web`, which Vite bundles, has a build step. Node strips types without checking them, so type errors surface in `pnpm check`. [Workspace scripts](../package.json) · [Compiler settings](../tsconfig.base.json)

`loadConfig()` reads the file named by `PIPAL_CONFIG`, or else `config.toml` in the working directory. `pnpm start` and the server’s dev script both run from the repository root. When the default file is absent, built-in defaults apply and resolve from the working directory. A missing `PIPAL_CONFIG` file is an error. Every fixed TOML table has a strict Pi Schema validator, so an unknown key fails startup and API keys can only come from the environment. `[extensions.modules]` instead maps extension names to module paths. Only names selected by `extensions.add` or a strict `extensions.enabled` list are loaded from it, and a built-in name there fails startup. Relative paths resolve from the config file’s directory. Host project inspection requires an explicit `extensions.coding_root`. `server.host` accepts only `127.0.0.1` or `::1`. `server.origin` must be HTTPS or local HTTP with no path, query, fragment, or credentials, and a local origin is one whose host is `localhost`, `127.0.0.1`, or `[::1]`. `server.auth` selects `token`, the default, or `passkey`, which requires the origin’s host to be `localhost` or an HTTPS hostname, not an IP address or a name with a trailing dot. `extensions.add` extends the defaults and `extensions.disabled` removes named defaults, while an explicit `extensions.enabled` list remains a strict replacement. The two modes cannot be combined. Strict lists produce a migration warning and never inherit new capabilities implicitly. Project access remains opt-in, as [Host extensions](#host-extensions) lists. Configuration and agent instructions load once, so changes take effect on restart. [Configuration loader](../packages/server/src/config.ts) · [Example configuration](../config.example.toml) · [Configuration guide](server.md#configuration)

`start()` in `main.ts` runs these steps in order:

1. Set `umask 077` and load the configuration. `PIPAL_PASSKEY_RECOVERY=1` outside passkey mode fails here.
2. Require `packages/web/build` and read its base path from `pipal-base-path.txt`, which each Vite build writes. A missing file, or a base other than `/` or a path such as `/ai/` or `/tools/ai/` whose segments hold only ASCII letters, digits, underscores, and hyphens, fails startup. Create `data_dir` with mode 0700, and refuse a `data_dir` inside the build.
3. Acquire the exclusive SQLite lease on the data directory, then load the single agent instruction file. Import enabled host modules and initialize their private extension directories. Add enabled built-in tools. Load configured workspace locations and probe enabled locations; unavailable locations retain their settings and report an error. Reject conflicting host and workspace readers. Initialize Code Mode only when enabled.
4. While holding the `owner.sqlite` lock, build the model registry and credential store, validate runtime budgets and the agent defaults, open `durable.sqlite`, and resume pending durable tasks with their saved deadlines and approval waits.
5. In token mode, load or create `access-token`. In passkey mode, open `passkeys/auth.sqlite` and write a setup or recovery code when one is due, as [Passkey sign-in](#passkey-sign-in) describes. Build the Hono app and listen. After the listener starts, import the OpenAI Responses implementation in the background for a configured OpenAI model or connected ChatGPT account, and OpenAI Completions for a configured DeepSeek model. The `ready` log line gives the origin, the workspace `url`, which is the origin followed by the base path, such as `http://127.0.0.1:8080/`, and either `accessTokenFile` or, while a code is active, `passkeyCodeFile`.

A second process using the same data directory fails before it imports host modules or contacts Docker. SQLite releases the lease when its owner exits.

Startup fails fast with a concise error and exit code 1. Causes include invalid configuration, missing build files or agent instructions, a failed module, unsafe filesystem roots, a store owned by another process, unavailable configured models, invalid credentials, or a listen error. Unreachable configured workspace locations are reported without discarding their saved settings. Every failure path releases the lock.

On the first SIGINT or SIGTERM, the host aborts its shutdown signal and stops accepting connections. The signal ends every event stream and refuses new ChatGPT sign-ins, and connections still open after 5 seconds are closed. The host then cancels and awaits a pending ChatGPT sign-in, closes the passkey store, and calls `runtime.close()`. That clears the deadline timers, waits for queued admissions and searches, closes the harness, the search index, and the credential store, and releases the lock. Later admissions and searches get 503. Closing the harness stops running tasks instead of waiting for answers, which kills any running Docker client or `rg` process and removes the project container. Pi keeps that work pending and sends a stopped model request again at the next start, without counting a crash. A stopped call to a tool that is not replay-safe, such as a shell, instead ends with an interrupted result at the next start. Each signal has its own one-time handler, so repeating the same signal ends the process at once, and the store recovers it like a crash. A different second signal is ignored until the HTTP server has closed. After that, both handlers are gone and any signal ends the process. [Host lifecycle](../packages/server/src/main.ts) · [Runtime close](../packages/core/src/index.ts)

## Access and deployment

### Request handling

Routes mount under the base path that the web build records, `/` by default. With a `pnpm build --base=/ai/` build, the host serves `/ai/healthz`, `/ai/api/v1/…`, and the app under `/ai/`, and redirects `GET /ai` to `/ai/` with 308, keeping the query. Elsewhere this document gives paths for the default base, and a build under `/ai/` puts `/ai` before each one. [Base path plugin](../packages/web/vite.config.ts) · [Host startup](../packages/server/src/main.ts)

Hono handles each request in this order:

1. Every response carries `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`. The artifact preview route replaces `DENY` with `SAMEORIGIN`, so that the workspace can frame it. A request whose `Host` is neither the `server.origin` host nor the loopback listener’s host gets 403, static files and `/healthz` included. With the default origin, `http://localhost:8080` is refused.
2. `GET /healthz` answers `{ok: true}`.
3. Under `/api`, responses are `no-store`. Every request other than GET or HEAD must carry an `Origin` equal to `server.origin`. The access status at `GET /api/v1/access` and the configured mode’s sign-in routes are public: `POST /session` in token mode, or the four options and verify routes under `/session/passkey/` in passkey mode. Passkey management and other workspace routes require a session. Bodies are limited to 10 MiB for `POST /api/v1/uploads` and 128 KiB otherwise.
4. JSON routes, the passkey routes included, read their body through `body()`, which requires `application/json` and validates the request against a schema. This layer checks request shape only.
5. Core enforces the semantic rules, such as the message length and emptiness, the history cursor, and the search query length. Hono’s HTTP errors and core’s `RuntimeError` (400, 404, 409, 429, or 503) keep their status and message. Any other error becomes a generic 500, and the log records only `{event: "request_failed", method}`.
6. An unknown `/api` path gets a JSON 404. Other paths under the base fall through to static files from `packages/web/build`. `/chats/:id` serves the app shell, and any other missing path, including one outside the base, gets a JSON 404.

Static files and the app shell need no session. Only the `/api` middleware checks one, and the cookie’s `Path`, `/api/v1` under the base path, means browsers send it only there. Because static files are public, startup refuses a `data_dir` inside the build. Vite’s content-hashed files under `/assets/` are cached as immutable, and other static responses are revalidated. The Host check rejects requests that reach the listener under another name, such as through DNS rebinding. The exact Origin check and the SameSite=Strict cookie stop cross-site writes. [Hono routes](../packages/server/src/app.ts) · [Body parsing](../packages/server/src/request.ts) · [HTTP reference](server.md#http-interface)

### Workspace sign-in

`server.auth` picks one of two sign-in modes. In token mode, the default, the lock holder creates `access-token` in the data directory on first start: 32 random bytes in base64url, written once with mode 0600. Every token-mode start fails if the file grants any group or other permission or does not hold a 43-character token. To rotate it, stop the host, move the file aside, and restart. `POST /api/v1/session` compares SHA-256 digests of the submitted and stored tokens in constant time. Token sign-in attempts are not throttled. Passkey mode never reads or creates the file and has no token route, as [Passkey sign-in](#passkey-sign-in) describes. [Session implementation](../packages/server/src/auth.ts)

Each sign-in adds a random session ID to an in-memory map and sets the `pipal_session` cookie: host-only, HttpOnly, SameSite=Strict, with `Path` set to `/api/v1` under the base path, such as `/ai/api/v1`, a 12-hour `Max-Age`, and Secure when `server.origin` uses HTTPS. Expiry counts from sign-in and does not slide. The host keeps at most 32 sessions, so a 33rd sign-in evicts the oldest, and a restart drops them all. Each session owns an abort signal. Sign-out, expiry, eviction, or a passkey revocation fires it, which ends that session’s event streams at once and cancels its pending ChatGPT sign-in. Every session reaches the same chats, uploads, and model accounts. The bundled client returns to the configured sign-in screen on any 401.

### Passkey sign-in

Passkey mode uses SimpleWebAuthn to verify the configured origin, hostname, a single-use challenge, and authenticator user verification. A private SQLite file stores credential public keys and counters. Setup and recovery codes expire ten minutes after startup. Adding or removing a key requires a fresh passkey assertion tied to the signed-in session. Removal revokes sessions created by that key, and recovery revokes all sessions. [Passkey routes](../packages/server/src/passkeys.ts) · [Setup and recovery](server.md#sign-in-with-a-passkey)

The host uses `@simplewebauthn/server` 14.1.0, and the sign-in screen and the Settings passkey list use `@simplewebauthn/browser` 14.0.0. The client offers passkeys only in a secure context with WebAuthn support. The origin’s hostname is the WebAuthn relying-party ID. The store records it, and startup fails when keys exist under a different one. `GET /api/v1/access`, public in both modes, tells the client which form to show: the token form, the setup form while no key is enrolled, or the passkey button, plus a Recover with a code button while a recovery code is active. [Passkey store](../packages/server/src/passkey-store.ts) · [Sign-in screen](../packages/web/src/lib/Access.svelte)

Enrollment needs a code from the host’s disk. Each passkey-mode start deletes any old `setup-code` and `recovery-code` in `passkeys/`. It then writes `setup-code` while no key is enrolled, or `recovery-code` under `PIPAL_PASSKEY_RECOVERY=1`, which fails startup when no key is enrolled. A code is 32 random bytes in base64url with mode 0600. The host keeps only its SHA-256 digest and compares digests in constant time. The first enrollment to verify claims the code in the same event-loop turn as its insert, then deletes the file, so a code enrolls one key. An expired code needs a restart.

Each ceremony takes two requests. For sign-in, the host signs the challenge, expiry and recovery epoch in a 120-second HttpOnly cookie. It remembers successfully used challenges through expiry to reject replays. For enrollment and key management, the cookie identifies a pending ceremony that the host consumes on verification. Authentication options leave `allowCredentials` empty, so the authenticator offers its discoverable credential. Registration options require a resident key and user verification, ask for no attestation, and exclude the enrolled keys. An assertion must name an enrolled key and carry the store’s user handle. SimpleWebAuthn rejects a signature counter that did not grow, unless both counters are 0, and Pipal saves the new counter only if the stored one is unchanged. A failed ceremony or verification check returns 403 with a fixed message.

A successful sign-in or enrollment ends the session that the browser’s cookie names, if any, and issues a new one that records the key’s credential ID, so that removing the key can revoke it. Adding a key takes two ceremonies on the same session: an assertion from any enrolled key, then the new key’s registration. Removal deletes the target only while another key remains. When the revoked sessions include the current one, the response reports `signedOut` and clears the cookie, and the client returns to the sign-in screen. A recovery enrollment also advances an epoch that voids every pending ceremony, and its own new session is issued after the others are revoked. [Key management](../packages/web/src/lib/Passkeys.svelte)

The sequence follows the sign-in screen through first setup or recovery, and through a sign-in with an enrolled key.

```mermaid
sequenceDiagram
    participant U as Authenticator
    participant B as Browser
    participant H as Hono and passkey routes
    participant S as Passkey store
    B->>H: GET /access
    H-->>B: passkey mode with the setup and recovery flags
    alt setup, or recovery while a recovery code is active
        B->>H: POST /session/passkey/enroll/options with the code and a key name
        H->>H: compare code digests and keep a challenge for 120 seconds
        H-->>B: registration options and the pipal_passkey cookie
        B->>U: create a discoverable credential with user verification
        U-->>B: attestation
        B->>H: POST /session/passkey/enroll/verify
        H->>H: take the ceremony and verify challenge, origin, RP ID and user verification
        H->>S: insert the key
        H->>H: claim the code and delete its file
        Note over H,S: a recovery code also voids pending ceremonies and revokes every session
    else keys enrolled
        B->>H: POST /session/passkey/options with an empty object
        H->>S: count keys, 409 when none
        H-->>B: authentication options and the pipal_passkey cookie
        B->>U: get a discoverable credential with user verification
        U-->>B: assertion with the user handle
        B->>H: POST /session/passkey/verify
        H->>H: validate signed cookie, expiry, epoch and replay state
        H->>S: read the key by credential ID
        H->>H: verify user handle, challenge, origin, RP ID, user verification and signature
        H->>S: compare-and-set the signature counter
    end
    H->>H: replace any session the cookie names with one that records the key
    H-->>B: pipal_session cookie
    B->>H: GET /models, /agent, /conversations, /providers/openai/status and /access
```

### ChatGPT sign-in

ChatGPT OAuth is a separate step that authorizes model requests for the host. Pi handles PKCE, token exchange, refresh, and a temporary loopback listener on `127.0.0.1:1455` that exists only during sign-in, so another program on that port makes the attempt fail. The server relays an attempt only to the browser session that started it. One attempt runs per host, and another session gets 409 until it ends. An attempt ends after 10 minutes, on cancel, when its session ends, or at host shutdown. The server shows the authorization link only when it targets OpenAI’s authorize endpoint with the expected redirect URI and a state. In API-key mode, starting a sign-in returns 409. [Provider login](../packages/server/src/provider-login.ts) · [Connect ChatGPT](server.md#connect-chatgpt)

When the browser and the host run on different devices, OpenAI’s final redirect to `127.0.0.1:1455` cannot reach Pi’s listener. The user pastes that full redirect URL into Pipal instead. The server accepts it only for the same endpoint with one code, one client ID, the attempt’s state, and no error, then hands it to Pi’s manual-code prompt. After the token exchange, model discovery runs before the credential is saved, as [Choosing a model](#choosing-a-model) describes.

The sequence follows one attempt and both ways the authorization code can come back. A failure at any step ends the attempt with a fixed message and saves no credential.

```mermaid
sequenceDiagram
    participant B as Browser
    participant H as Hono and providerLogin
    participant R as Pipal model registry
    participant Pi as Pi AI OAuth
    participant L as Listener on 127.0.0.1 port 1455
    participant O as OpenAI
    B->>H: POST /providers/openai/login
    H->>R: chatgpt.login with session, cancel, 10-minute, and shutdown signals
    H-->>B: 202, attempt pending
    R->>Pi: models.login openai oauth as Pipal
    Pi->>R: get the device ID, which the first attempt writes
    Pi->>L: listen with a new state and PKCE verifier
    Pi-->>H: auth_url, kept only for the expected endpoint, redirect, and state
    Pi-->>H: manual_code prompt
    loop every second while the attempt is pending
        B->>H: GET /providers/openai/status
        H-->>B: pending, then ready with the authorization link
    end
    B->>O: open the link, choose the account, approve
    alt browser on the host
        O-->>L: redirect with code, state, and client_id
        L->>Pi: callback result, and the manual prompt closes
    else browser on another device
        O-->>B: the redirect to 127.0.0.1 fails to load
        B->>H: POST /providers/openai/login/:id/callback with the pasted URL
        H->>Pi: the checked URL answers the manual_code prompt
    end
    Pi->>O: exchange the code with the PKCE verifier
    O-->>Pi: access and refresh tokens
    Pi->>R: the login wrapper continues
    R->>O: GET /v1/models with the new access token
    O-->>R: models visible to the account
    R->>R: keep listed models in the pinned catalog with their reasoning efforts
    R-->>Pi: credential with pipalModels
    Pi->>R: credentials.modify on the store queue
    R->>R: write a temporary file, fsync, rename, fsync the directory
    B->>H: GET /providers/openai/status
    H-->>B: connected, with the first model
```

### Remote access and trust

The listener accepts only loopback addresses. The documented remote setups put a reverse proxy on the same host. On a Linux server, Caddy terminates HTTPS and forwards `/ai` to a host that systemd runs from a `--base=/ai/` build. On a tailnet, Tailscale Serve plays that role. Either way, `server.origin` is the proxy’s exact HTTPS origin, and any base path comes from the build. A non-local origin must use HTTPS, which also marks the cookie Secure. Forwarded identity and protocol headers play no part in authentication. Once `server.origin` names the proxy, the loopback URL still serves static files and `/healthz`, but sign-in and every write through it get 403, because writes must carry the proxy origin. In passkey mode, switching between a local and a remote origin also needs fresh passkeys, as [Passkey sign-in](#passkey-sign-in) describes. [Configuration loader](../packages/server/src/config.ts) · [Remote access](server.md#configuration) · [Linux deployment](deployment.md)

This design targets a trusted operator with private local storage. The host sets `umask 077`, so the files and directories it creates are owner-only. Files that the Docker project tools write live in the project volume instead, with the modes that [Project tools and shells](#project-tools-and-shells) describes. Conversations, tool results, and uploads are plaintext at rest, and a remote provider receives the context used for its calls. Every signed-in session has access to the full single-user workspace. Logging is minimal: `ready` at startup, plain-text warnings about the Docker project’s configuration or availability, `request_failed` with only the HTTP method, `tool_denied` with the conversation and tool, and `passkey_code_cleanup_failed` when a used code file cannot be deleted. The repository’s tests cover local operation, including a build under a base path, as [Verifying changes](#verifying-changes) describes. [Trust boundary](server.md#trust-boundary) · [Verification](../README.md#verification)

## Follow one message

1. **A new chat starts as a browser draft** in tab-scoped session storage. On the first send, the web app posts the chosen model, thinking level, title, any YOLO choice and a creation UUID to `/api/v1/conversations`. The title is the first line of the text, or the first attachment’s name, cut to 72 characters. The runtime applies agent settings and creates an ownerless, top-level conversation, writing Pi’s agent settings and Pipal’s `pipal.chat` document in the creating commit. The 201 response carries the initial snapshot. The client opens the event stream before it uploads files or posts the message. The same commit records the UUID, creation settings and conversation ID in a keyed session document. A retry after a lost reply resolves to that chat. [Conversation creation](../packages/core/src/index.ts)
2. **The client submits the input** as `{text, requestId, textFiles?, attachmentIds?, timezone?}` to `/api/v1/conversations/:id/messages`. Text files travel inline. Images and PDFs are uploaded first and referenced by up to four upload IDs. The browser captures its IANA timezone for each new send attempt and preserves it with the request ID across retries. A fresh admitted message saves the validated timezone in `pipal.chat` and grants include it as a default in model instructions; omission keeps the previous default. Delegated tasks inherit it. Rejected sends and duplicate submissions cannot overwrite it. Hono checks the request shape, and `runtime.submit()` checks the content: the prompt plus formatted text files must fit 32,768 characters and may be empty only when uploads are present. [Request handling](#request-handling)
3. **The host commits before acknowledging.** Admission runs through `exclusive()`, one in-process promise chain that every conversation shares, called the admission queue below. After it rejects a closing host (503), an unknown chat (404), and a delegated child (409), it reads Pi’s pending submissions and then checks inside one Pi commit, in order: a prior receipt for this request ID, an archived chat (409), a running chat (409), a model that is no longer configured (400), and the host’s concurrency limit (429). `conv.admit()` then places the user entry and the generation task and records the receipt, and the same commit stores the run deadline and brings a saved chat’s tools and instructions up to date with host configuration, as [Agent instructions and host tools](#agent-instructions-and-host-tools) describes. Every check before admission only reads, because Pi requires an admission inside a commit to come before the commit’s first table write. After the commit, still in the queue, the runtime arms the deadline timer, and the route returns 202 with the receipt. Each chat holds at most one unsettled submission, and nothing queues behind a run. [Admission](../packages/core/src/index.ts)
4. **Pi Durable runs the conversation.** It builds the model context from the active transcript, which compaction can shorten, and the conversation’s agent settings, then calls the selected provider through Pi AI. A model can answer directly or request tools. The harness runs tool calls one at a time, overriding Pi’s parallel default, and feeds their results back into the conversation. A run ends with an answer, a failure, a stop, or its deadline.
5. **The browser observes the run.** The events route opens a runtime watch and sends an initial `snapshot` and subsequent updates. Every snapshot combines the committed recent window with live fields such as `partial`, `liveTools`, `liveSearches`, and `status`, so a stream opened mid-run shows the partial answer immediately. The client shows no optimistic copy of a sent message. The user entry appears when the admission commit reaches the watch. Closing the tab ends the watch and leaves generation running. [Client send and subscribe](../packages/web/src/App.svelte) · [HTTP handlers](../packages/server/src/app.ts) · [Admission and observation](../packages/core/src/index.ts)

### Retrying a send

A receipt is Pi’s submission ID, stored in `durable.sqlite` with a request ID scoped to one conversation. `previousSubmission()` runs first in every admission commit. It compares the new request with the stored entry: the text, the ordered upload IDs, and the ordered text files with their names and contents. A match returns 202 with the original receipt, whatever happened to the run, and even after a restart or an archive. A mismatch returns 409. The prepared form of uploads is not compared, because a retry after a model change may prepare them differently. Concurrent copies of one request converge on one receipt, since each pass through the admission queue checks for it first. A matching retry never starts a second run, so sending the same text again after a failure needs a new request ID. No route looks up a receipt, and outcomes arrive only in snapshots. [Admission](../packages/core/src/index.ts) · [Request ID rules](server.md#http-interface)

The bundled client saves draft text, new-chat settings, attachment names and acknowledged upload IDs in session storage under the workspace base path. Before posting a message it saves the request ID and a SHA-256 digest of the payload. An explicit retry of the same message reuses the ID after a reload. Files without an upload ID need reattaching. A 202 clears the draft, and a sign-out or 401 clears the workspace’s drafts in this tab. Uploads take no request key, so losing an upload reply can leave an unreferenced original. [Client send](../packages/web/src/App.svelte) · [Browser attachments](../packages/web/src/lib/attachments.ts)

### Run limits and deadlines

| Setting | Default (range) | Enforcement | What the client sees |
| --- | --- | --- | --- |
| `runtime.max_concurrent_runs` | 2 (1–16) | Checked only at admission, against unsettled submissions in top-level conversations. Independent child tasks have a separate host-wide pool bounded by this same limit. A top-level run holds no ordinary run slot while it waits for a workspace approval or parks in `wait_delegate`. | HTTP 429 |
| `runtime.max_turns` | 50 for workspace-capable top-level chats, 20 otherwise (1–100) | An explicit setting overrides the default. Children have a separate `worker_max_turns` budget. Pi counts tool rounds; Pipal reserves the last model request for a final answer. | A final reply with **Resume response**, or a resumable turn-limit error |
| `runtime.run_timeout_ms` | 120000 (1000–3600000) | Admission stores a wall-clock deadline in `pipal.chat`, and a wall-clock host timer aborts the run. Approval waits and time spent executing a project command extend it. A visible reply in progress can receive one finishing window. A new value applies only to later admissions. | Status `failed`, error `time limit reached` |

With `max_turns = 1`, the first request can still use tools. If it does, Pi records a resumable turn-limit failure after those tools finish.

Admission records the run’s deadline in the same commit as its user input. A host timer checks the saved deadline and marks timeout failures durably. Each child has an independent `worker_timeout_ms` budget and timer. Stopping or timing out a parent response leaves independent child tasks alive.

Workspace approvals pause the budget of the conversation that owns the request. `wait_delegate` accounts for the parent’s waiting time without consuming its response budget; timed waits leave children alive. An approval decision identifies the exact request and re-arms the affected deadline. Use explicit cancellation to end an independent child.

`bash` and `git_clone` reserve their own bounded command time, then return unused time to the conversation’s response budget. A top-level reply already streaming visible text can receive one finishing window of up to 90 seconds. Recovery honors saved deadlines and does not grant a new finishing window for a previously expired run.

Snapshots derive `status` from Pi’s `pi.live` document and the `timeLimit` marker. It reads `running` while a run exists. Otherwise an aborted last run reads `failed` with the `error` `time limit reached` when the marker is set, and `stopped` when it is not, as after a user stop. Any other failure reads `failed` with an `error` such as `turn limit`, `model error`, or `interrupted`, and `idle` means no recorded failure. Pi’s failure record is durable and clears when the next run starts, and the admission that accepts the chat’s next submission clears the marker, so the last outcome survives reconnects and restarts. A running snapshot includes its Pi task ID as `runId`. The browser sends it to `POST /stop`, which aborts that task and waits for it to end, without cancelling independent children. After a timeout, user stop, or turn-limited run, an unarchived top-level chat exposes its task ID as `resumableRunId`. A successful final text reply produced with the last turn of a tool-using run can also be resumed. **Resume response** admits a follow-up with a fresh deadline. Pi omits aborted assistant messages from model context, so the follow-up supplies up to 16,384 characters from the end of the interrupted reply. The stable request ID `resume:<taskId>` deduplicates retries. A stale Stop ID leaves a later run active. Callers that omit the ID retain Pi’s conversation-wide abort. The 202 therefore arrives after the run has wound down. Stopping an idle chat changes nothing, and stopping a delegated child returns 409. [Snapshot projection](../packages/core/src/view.ts) · [Runtime stop](../packages/core/src/index.ts)

### When the message includes files

1. **The browser classifies files at attach time.** PNG, JPEG, GIF, WebP, and PDF files become upload drafts. Any other file must decode as strict UTF-8 without binary control characters, and travels inline as a name and text. The draft check applies the shared limits from `@pipal/core/contracts`.
2. **The client uploads on send.** It posts each image or PDF as a raw body to `/api/v1/uploads`, one at a time, and skips a draft item that already has an upload ID. The host checks the name and size, sniffs the type from the bytes, which must match the declared `Content-Type`, and checks image dimensions. It writes `uploads/<uuid>/original`, then `metadata.json`, and returns the immutable ID.
3. **When the message names uploads, the route passes an `AttachmentBatch`** to `runtime.submit()`. The batch holds the upload IDs and a `prepare(supportsImages)` closure over the upload store. Core decides when to call it and never reads files itself.
4. **With uploads, admission runs at least twice.** The first pass runs every admission check in the queue and the commit, then returns a prepare step instead of committing, and writes nothing. Preparation runs outside both. Admission then repeats from the start and commits only when the batch was prepared for the current model’s image support. If that support changed in between, core prepares again, while a switch to a model with the same image support reuses the prepared batch. Nothing is reserved meanwhile, so a later pass can still return 409 or 429. A retry that finds its receipt returns on the first pass without preparing. Messages with only text files carry no batch and commit in one pass.
5. **The upload store prepares each file in order.** At most two batches prepare at once across the host, and a third gets 429. Images need an image-capable model. Pi Durable’s `pi-images` worker thread fits them to at most 2,000 px a side and 2 MiB of base64 and prepares stills for GIF, animated WebP, and APNG. Each PDF goes to a forked PDF.js process with an empty environment and a 256 MiB V8 old-space limit. A monitor thread samples resident memory every 25 ms and kills the process above 1 GiB. The parent enforces a 20-second deadline. It returns page-labeled text and, for an image-capable model, a rendering of each page. The renderer samples every eighth row. Pages with fewer than 55 percent matching horizontal neighbours go directly to JPEG. Other pages keep the default PNG if it fits within 512 KiB and use JPEG otherwise. A text-only model rejects a PDF with no selectable text.
6. **The commit stores a `pipal.attachment-message` entry.** Its model message holds the prepared content: the prompt and text files as one text part, then a `File: <name>` part and the prepared parts for each upload. Its `data` holds `{text, textFiles?, attachments}` with each upload’s ID, name, type, and PDF mode. Messages with only text files use the same entry kind.

The sequence follows the first message of a new chat with one image or PDF, from the browser draft to the committed entry and its snapshot.

```mermaid
sequenceDiagram
    participant B as Browser
    participant H as Hono routes
    participant U as Upload store
    participant C as Core runtime
    participant P as Pi Durable
    participant W as PDF process or image worker thread
    B->>H: POST /conversations with model, thinking level, and title
    H->>C: create
    C->>P: one commit writes pi.agent and pipal.chat
    H-->>B: 201 with the initial snapshot
    B->>H: GET /conversations/:id/events
    H-->>B: snapshot event
    B->>H: POST /uploads with the raw bytes
    H->>U: check name, size, signature, and dimensions, then write original and metadata.json
    H-->>B: 201 with the upload ID
    B->>H: POST /conversations/:id/messages with text, requestId, and attachmentIds
    H->>C: submit with an AttachmentBatch
    C->>P: pass 1 in the admission queue runs every check
    P-->>C: a prepare step for the current image support, nothing written
    C->>U: prepare, outside the queue
    U->>W: convert each file in order
    W-->>U: page text, page images, or a resized image
    U-->>C: prepared parts within 12 MiB
    C->>P: pass 2 repeats the checks and submits a pipal.attachment-message
    P-->>C: submission ID, stored with the deadline in one commit
    C->>C: arm the deadline timer
    C-->>H: receipt
    H-->>B: 202 with the receipt
    P-->>C: the view watch wakes on the commit
    C-->>H: snapshot with the user entry and status running
    H-->>B: snapshot event
    Note over B,C: this snapshot can arrive before or after the 202
    P->>P: the generation sends the prepared content to the model
    C-->>H: snapshots with the partial, then the answer
    H-->>B: snapshot events
```

Preparation leaves the admission queue because every chat’s admissions and deadline expiries share that queue, and a PDF can take up to 20 seconds. PDF.js parses synchronously, so its separate process also keeps the event loop free and lets the timeout interrupt parsing and rendering. Image preparation has no timeout. A preparation failure writes nothing. The original and the draft’s upload IDs remain, so the user can choose another model and resend. The 202 waits for preparation, but a client disconnect does not cancel it, and the message may still commit, which a retry with the same request ID then finds. Preparation is not durable, so after a restart a retry prepares again from the stored original. [Prepare loop](../packages/core/src/index.ts) · [Upload store](../packages/server/src/uploads.ts) · [PDF worker lifecycle](../packages/server/src/pdf.ts) · [Page conversion](../packages/server/src/pdf-worker.ts)

Prepared content lives only in the entry in `durable.sqlite`, up to 12 MiB per message. Pi sends it again with every later request while the entry stays in context, and model calls never read `uploads/` after the commit. Model context and recovery therefore depend on SQLite alone, while `uploads/` serves display and retries. Snapshots and history pages return only the entry’s `data`, and the transcript loads each original from `/api/v1/uploads/<id>`. Readers page through entries in small batches because Pi loads each entry’s model input. If the chat later moves to a text-only model, Pi AI replaces saved images with a placeholder at request time, while PDF page text remains. [Attachment entry](../packages/core/src/view.ts)

Uploads are never deleted. There is no delete route or cleanup, and an upload belongs to no conversation or session, so any message can reference any stored ID. The upload route serves originals inline under a `sandbox` Content Security Policy. The strict UTF-8 and binary checks on text files run only in the browser, so a replacement client must apply them itself. The message and attachment limits that the browser shares live in `contracts.ts`. The others are host constants, and none is configurable. [Browser attachments](../packages/web/src/lib/attachments.ts) · [Attachment limits](server.md#http-interface)

### Snapshots, reconnects, and older history

Core’s `watch()` opens Pi’s conversation view with a window of at least 24 entries, plus a document watch on `pipal.chat`, which is not one of the view’s built-in documents. Both wake one loop, which builds a snapshot from the latest values and then waits. The loop also watches `pi.live` for every running child. A change in a child triggers a parent snapshot only if the child’s approval requests change. Changes that arrive while the event-stream write is pending fold into the next snapshot, so a slow reader skips intermediate updates. Pi’s window starts with the newest 24 entries, grows to 48, and then drops back to the newest 24, moving `before` to the entry just before it. `GET /conversations/:id` uses the same window. The bound stays small because Pi loads each entry’s model input, image data included. An entry can hold several model messages, and each message’s ID is `<entryId>.<index>`. [Watch and history](../packages/core/src/index.ts) · [Snapshot projection](../packages/core/src/view.ts)

The browser requests `?delta=1`. Every connection starts with a complete `snapshot`. The server diffs consecutive JSON snapshots after projecting approvals and redacting artifacts. It skips unchanged views and can retain ranges of prior text, tool output or committed messages. The client applies each revision to an immutable replica for that connection. Transcript paging and message reuse keep their own view of the window. The default endpoint sends complete snapshots, and `?compact=1` can omit unchanged committed messages. Reconnecting needs no replay cursor. [Stream contract](server.md#http-interface)

The events route opens the watch before it sends headers, so a missing chat gets a JSON 404 rather than an empty stream. Every 15 seconds it sends a `ping` event on delta streams and a heartbeat comment on other streams. The stream ends when the client disconnects, when its session signs out, expires, is evicted, or is revoked, and at host shutdown. A server-side error sends a versioned `resync` event and closes the stream. On `resync` or an invalid frame, the browser discards its replica and opens a fresh stream. A `HEAD` request reads one snapshot so that a missing chat gets 404, then returns the stream headers without opening a streaming watch. [Event stream](../packages/server/src/app.ts) · [Stream contract](server.md#http-interface)

Older pages use the `before` cursor. `GET /conversations/:id/history?before=<entryId>` reads 25 entries at or below the cursor, returns the newest 24 in chronological order, and returns the 25th entry’s ID as the next cursor. The runtime rejects a cursor that is not a positive integer. The snapshot, event, and history routes also accept a delegated child’s ID. [Browser workspace](#browser-workspace) describes how the client merges pages.

## Data model

Pipal adds no tables to `durable.sqlite`. A chat is a Pi Durable conversation plus Pipal’s `pipal.chat` document, and passkey mode keeps its records in a separate SQLite file. Pipal’s other records in the store use Pi’s own record types: the `pipal.attachment-message`, `pipal.web-artifact`, and `pipal.routine-message` entry kinds, the conversation-scoped `pipal.routines` document, the task-scoped `pipal.published-artifact` document, the `pipal.workspace-decision` and `pipal.routines-changed` signals, and the background `pipal.routine-alarm` task. The browser sees JSON projections that `view.ts` and `index.ts` build from Pi records, and the JSON types live in `contracts.ts`. [Projection](../packages/core/src/view.ts) · [Shared types](../packages/core/src/contracts.ts)

### Durable records

| Record | Writer | What Pipal stores or reads |
| --- | --- | --- |
| `pi.agent` document | Pipal, through Pi’s `configure()`, when it creates a chat, changes the model or level, or brings a saved chat’s tools and instructions up to date at admission | `model` as `{provider, modelId}`, `thinkingLevel` (absent for Auto), `instructions`, `maxTurns`, and `extensions` as a list of names. Admission resolves the model from it, and summaries read the model and level. |
| `pi.live` document | Pi’s scheduler and tasks | `run` marks a busy chat for admission and PATCH. `generation.message` holds the partial answer and its live searches, `tools` the current tool round, and `runFailure` the reason the last run ended without an answer. A workspace call waiting for approval keeps its request, with the workspace scope, the arguments, the request time, and the park number, in its slot’s `details` until the decision, which empties them. |
| `pi.usage` document | Pi, in the commit that records each response or tool result | Token and cost totals keyed by `provider/modelId` and by tool name, including failed attempts and compaction summaries. Only session statistics read it. |
| `pipal.chat` document | Pipal, at creation, PATCH, delegation, admission, approval decisions, and deadline expiry | Version 1, keeping only the latest value: `title` (default “New conversation”), `archived`, `createdAt`, optional `timezone` from the latest accepted browser message, the `deadline` that each admission sets and each approval decision extends, `yoloScope`, the workspace scope of the chat’s YOLO grant, when one is set, and `timeLimit: true` when the chat’s own deadline aborts a run. The next accepted submission clears that marker. A conversation without it returns 404. |
| `pipal.routines` document | Pipal, when the routines API, chat tools, or an archive changes a routine, when a routine alarm dispatches, and when the deadline ends a routine’s run | Version 1, keeping only the latest value as a base and at most 32 deltas: `items`, with each routine’s `id`, `revision`, `name`, `prompt`, `schedule`, `state`, `nextRunAt`, and `lastRun` as `{scheduledAt, submissionId?, error?, timeLimit?}`, and `alarm`, the ID and time of the chat’s `pipal.routine-alarm` task. A routine saved before revisions has no `revision` and reads as revision 1. A fork starts without routines. Listing, archiving, and a deadline expiry read a snapshot first, so none of them creates an empty document. |
| `pipal.routine-tool-result` document | The routine mutation tools, in task scope | The original JSON result in `text`, committed atomically with the routine mutation and alarm. Replay returns this receipt even after later edits or deletion, preventing duplicate creation and repeated changes. |
| `pipal.published-artifact` document | The `publish_web_artifact` tool, in task scope | `entryId`, the artifact entry that the call published, written in the same commit so that a replay returns the same artifact |
| `pi.user` entry | Pi, for a plain text submission | One user message |
| `pipal.attachment-message` entry | Pipal, through the `entry` option of `conv.admit()`, for a message with uploads or text files | `data` holds `{text, textFiles?, attachments}`, and the user message holds the prepared content. |
| `pipal.routine-message` entry | Pipal, through the `entry` option of `conv.admit()`, for a scheduled prompt | `data` holds `{routineId, name, scheduledAt}`, and the user message holds the prompt. |
| `pipal.web-artifact` entry | The `publish_web_artifact` tool | `data` holds `{title, html, revises?}`, where `revises` is the ID of the artifact it replaces. The entry has no model message, so the model sees only the tool result. |
| `pi.assistant` entry | Pi’s generation task, for every response, failed and cut-off attempts included | The assistant message: text, thinking, tool calls, usage, `stopReason`, `durationMs`, and Pipal’s `pipal` search metadata |
| `pi.tool-result` entry | Pi’s tool tasks | The tool result with `isError`, `details`, and `durationMs`. Pi renders its diagnostics, such as a thrown error’s text or a shell’s exit code, at the end of its content. A workspace call’s stored details no longer carry its arguments once it has been decided. |
| `pi.system` entry | Pi’s generation, when the prompt sections or tool set change | A system message that declares the instructions and tools. Snapshots and search skip it, and session statistics count it. |
| `pi.compaction` entry | Pi’s compaction tasks | A summary written as a user message, with `head` naming the first entry it keeps |
| `pi.reset` entry | Pi, for `Conversation.reset()` or a tool’s `handoff` control | Pipal never calls `reset()`, and no bundled tool returns a handoff. |

Pipal keeps Pi’s default compaction policy. Before a request, Pi waits for a summary when the estimated context exceeds the model’s window minus 16,384 tokens, and starts a background summary within a further 32,768 tokens. A context-overflow error also compacts, then retries. A summary leaves roughly the newest 20,000 tokens unsummarized. Search and session statistics skip compaction and reset entries, and the cache re-billing estimate restarts after them. [Session statistics](../packages/core/src/session-info.ts) · [Cache re-billing estimate](../packages/core/src/cache-rebilled.ts)

Pi also stores submissions, tasks, checkpoints, and signals. Pipal looks up submissions through `inspect()`, `submissionByRequest()`, and submission IDs and handles. Delegation supervisors wait for `SubmissionSettled`. The approval route checks the waiting task and sends it `{allow}` through `pipal.workspace-decision`. Routines check their last submission and the `pi.live` records of the chat and any child it is waiting for to identify pending approvals. A routine change sends `pipal.routines-changed` to the alarm it replaces.

Pi AI messages have four roles. `messages()` drops Pi’s own `system` messages, and `chatMessage()` maps the other three to `ChatMessage` roles. A `user` message stays `user`, except a compaction summary, which becomes `system`. `assistant` stays `assistant`, and `toolResult` becomes `tool`.

### Passkey records

In passkey mode, `passkeys/auth.sqlite` holds two STRICT tables, which `openPasskeyStore()` creates.

| Table | Columns | Contents |
| --- | --- | --- |
| `identity` | `singleton`, `rp_id`, `user_id` | One row: the hostname that every key is bound to, and 32 random bytes that serve as the WebAuthn user ID, and so the expected user handle, of every key |
| `passkeys` | `id`, `name`, `public_key`, `counter` | One row per enrolled key: the base64url credential ID, a name of 1 to 80 characters, the COSE public key, and the last signature counter |

With no key enrolled, a start under a new hostname rewrites `rp_id`. Codes live in files beside the database, and ceremonies and sessions live in host memory, as [State ownership and recovery](#state-ownership-and-recovery) lists. [Passkey store](../packages/server/src/passkey-store.ts)

### Identifiers

Pi draws conversation, entry, task, submission, and document IDs from one counter in `durable.sqlite`. An ID is unique across record types, only increases, and is never reused. Pi reserves ID 1 for a root conversation that Pipal never creates.

| Identifier | Form | Origin and scope |
| --- | --- | --- |
| Conversation ID | Positive integer, a decimal string in JSON | Pi’s counter. Routes accept only `^[1-9]\d*$` within the safe-integer range, and anything else returns 404. |
| Entry ID | Positive integer | Pi’s counter, so entry IDs order a conversation’s history. The `before` cursor is an entry ID. |
| Message ID | `<entryId>.<index>` | `index` is the message’s position in the entry’s `model` array, counting dropped system messages. A `pipal.web-artifact` entry has no model messages, and its card message uses index 0. |
| Artifact ID | Positive integer, a decimal string in JSON | The `pipal.web-artifact` entry ID. Tools and routes accept it only within the delegation tree of the conversation that published it. |
| Task ID | Positive integer | Pi’s counter. A tool reads its own as `api.taskId`, which stays the same across reruns. A waiting workspace call exposes its task ID as `liveTools[].approval.taskId`, which the approval route takes. |
| Approval park | Non-negative integer | The number of times a waiting workspace call has parked for a decision, kept in its checkpoint and its slot’s details and exposed as `liveTools[].approval.park`. Each park sleeps on its own signal key, `<scope>#<park>`. A call parked before the details held the number reads it from that key, and one that an earlier build parked on the bare scope key reports 0. The approval route takes it and decides only the park that the call sleeps on. |
| Submission receipt | `{id, requestId}` | `id` is Pi’s submission ID as a decimal string. Every accepted or repeated send returns it. |
| Request ID | 1 to 128 characters of `[A-Za-z0-9_-]` over HTTP | Chosen by the client and scoped to one conversation. Core checks only the length. |
| Delegate request ID | `delegate:<taskId>` | Built from the delegate call’s task ID, so a replay finds its submission. HTTP request IDs cannot contain the colon. |
| Upload ID | Lowercase UUID | `randomUUID()`, which also names `uploads/<id>/`. It belongs to no conversation or session. |
| Tool call ID | Provider string | The assistant’s `calls[].id` matches `callId` on live tools and saved results in the same tool round. The transcript uses it to show progress and output alongside the original arguments. |
| Search activity ID | Provider string or `search-<n>` | The provider’s item ID, or a provisional ID from the Responses output index |
| Sign-in attempt ID | UUID | Created by `providerLogin()` and valid only for the session that started it |
| Session ID | 43-character base64url | 32 random bytes, held in host memory and in the `pipal_session` cookie |
| Enrollment or key-management ceremony key | 43-character base64url | 32 random bytes in the `pipal_passkey` cookie, naming one pending ceremony in host memory for 120 seconds |
| Passkey credential ID | base64url, at most 4,096 characters at the routes | Chosen by the authenticator. The primary key in `passkeys/auth.sqlite`, recorded with each session it creates so that removal can revoke them. |
| WebAuthn user ID | 32 random bytes | Created with the passkey store and shared by every key. Assertions must carry it, in base64url, as the user handle. |
| Setup or recovery code | 43-character base64url | 32 random bytes in `passkeys/setup-code` or `passkeys/recovery-code`. The host keeps only its SHA-256 digest. |
| Device ID | UUID | Written to `chatgpt-auth.json` by the first ChatGPT sign-in attempt and sent to OpenAI as `ext_agent_host_id=urn:uuid:<id>` |

### Snapshot and message shapes

`snapshot()` and `chatMessage()` in `view.ts` build these objects. `GET /conversations` returns the fields from `id` through `yolo` as a `ConversationSummary`, and chat search adds a `snippet`.

| `ConversationSnapshot` field | Meaning | Derived from |
| --- | --- | --- |
| `id` | Conversation ID | `view.conversation.id` |
| `title`, `archived`, `createdAt` | Title, archive flag, and creation time in milliseconds | `pipal.chat` |
| `model`, `thinkingLevel` | `provider/modelId`, or `''` when unset, and the level, or `null` for Auto | `pi.agent` |
| `yolo` | `true` while the chat’s YOLO grant matches the configured workspace scope and the bound workspace remains available, absent otherwise | `pipal.chat` `yoloScope` |
| `messages` | Committed messages in the window, oldest first | `messages(view.entries)` |
| `before` | Entry ID just before the window, absent at the start of the transcript | `view.before` |
| `status` | `running` while a run exists. Otherwise `failed` after an `aborted` failure with the time-limit marker, `stopped` after any other `aborted` failure, `failed` after any other failure, and `idle` with no recorded failure. | `pi.live.run`, `runFailure.reason`, and `pipal.chat` `timeLimit` |
| `error` | `time limit reached` for an `aborted` failure with the time-limit marker, otherwise the failure reason with underscores as spaces. Absent after a stop. | `pi.live.runFailure.reason` and `pipal.chat` `timeLimit` |
| `retry` | The generation attempt in backoff, when that wait was scheduled, when the next try is due, and a public reason | `pi.live.generation.attempt` and `retry` |
| `compactions` | Active summary tasks, including their trigger, whether generation waits, and any scheduled retry | `pi.live.compactions` |
| `lastCompactionFailure` | Historical task ID, trigger and public failure reason until a summary succeeds | `pi.live.compactionFailure` |
| `failureReason` | Fixed category for a terminal `model error`, with `unknown` as the fallback | `pi.live.runFailure.detail` |
| `delegations` | Child task identities, titles, states, approvals, and published artifacts | Durable task records and child snapshots |
| `partial` | Text of the in-flight response, `''` when none | `pi.live.generation.message` |
| `liveSearches` | Hosted searches of the in-flight response, present only when nonempty | `pipal` metadata on that partial |
| `liveTools` | The current tool round as `{name, status, output, delegation?, approval?}`, with `status` one of `pending`, `running`, `sleeping`, `waiting`, or `done`. `approval` is a `WorkspaceApprovalRequest`, `{taskId, park, arguments, hiddenCharacters?, stale?}`, on a workspace call of this conversation that waits for a decision. A sleeping `delegate` slot lists the requests that its specialist waits on in `delegation.approvals`, each as `{name, approval}` with the specialist’s tool name and the same `park`. A `read_web_artifact` slot has empty `output`. | `pi.live.tools` |
| `contextWindow` | `{used, limit, source}`, as [Context and usage](#context-and-usage) describes | `readSnapshot()` in `index.ts` |

| `ChatMessage` field | Present on | Meaning and source |
| --- | --- | --- |
| `id`, `role`, `text` | Every message | The message ID, the mapped role, and Pi AI’s `contentText()` of the content. For an attachment entry, `text` is the prompt alone. A successful `read_web_artifact` result shows a fixed line in place of the HTML, and a failed `publish_web_artifact` result drops the arguments that a validation error repeats. |
| `timestamp` | Every message | Milliseconds, from the Pi message |
| `textFiles`, `attachments` | User messages from `pipal.attachment-message` | The entry’s `data`. Each attachment has `id`, `name`, `mimeType`, and, for a PDF, `mode`. |
| `routineName` | User messages from `pipal.routine-message` | The routine’s name when it sent the prompt |
| `calls` | Assistant messages | Tool calls as `{id, name, arguments}`, with arguments as indented JSON, and `[]` when none. A `publish_web_artifact` call shows only its `title` and `revises`. |
| `failed` | Assistant and tool messages | `stopReason` `error` or `aborted` for an assistant, and `isError` for a tool |
| `searches`, `sources` | Assistant messages with search metadata | `readSearchMetadata()`, with a saved `running` search reported as `interrupted` |
| `name` | Tool messages | The tool name |
| `delegation` | `delegate` results | `{conversationId, title, status, artifacts?}` from the result’s `details`, where `artifacts` lists the cards for the artifacts that the specialist published |
| `artifact` | Tool messages for `pipal.web-artifact` entries, with empty `text` and ID `<entryId>.0` | A `WebArtifactRef`, `{id, conversationId, title, revises?}`, from the entry’s ID, its conversation, and its `data` |

## State ownership and recovery

Paths below are relative to `storage.data_dir`, which defaults to `./data` beside the config file.

| Location | Contents and lifetime |
| --- | --- |
| `durable.sqlite` and its sidecars | Pi owns conversation entries, agent settings, live run state, submissions and receipts, tasks, checkpoints, and the usage ledger. Pipal adds the `pipal.attachment-message`, `pipal.web-artifact`, and `pipal.routine-message` entry kinds, the task-scoped `pipal.published-artifact` document, the `pipal.workspace-decision` and `pipal.routines-changed` signals, the `pipal.routine-alarm` task, the `pipal.routines` document, which stores a chat’s routines and their last runs, and the `pipal.chat` document, which stores the title, archive flag, creation time, deadline, and YOLO scope. Storage uses WAL with `synchronous=NORMAL`, so a commit survives process death, but the latest commits can roll back after power loss. |
| `owner.sqlite` | A separate connection holds an exclusive transaction for the runtime’s lifetime. A second runtime on the same directory fails at once. The OS releases the lock on process exit, so the file stays in place. |
| `uploads/<id>/` | The original bytes and `metadata.json`, which is written last. Nothing deletes them. |
| `access-token` | The workspace token in token mode, created once by the lock holder with mode 0600. Token-mode startup checks its permissions and format, and passkey mode neither reads nor creates it. |
| `passkeys/auth.sqlite` | The owner’s public credential records and hostname in passkey mode, as [Passkey records](#passkey-records) lists. The lock holder creates `passkeys/` with mode 0700 and the file with mode 0600, and every passkey-mode start requires both to be owner-only, except on Windows. Browser sessions are in memory. |
| `passkeys/setup-code`, `passkeys/recovery-code` | A one-time enrollment code with mode 0600. Each passkey-mode start deletes both files and writes the one that is due, and a successful enrollment deletes its file, as [Passkey sign-in](#passkey-sign-in) describes. |
| `chatgpt-auth.json` | In OAuth mode, the device ID, OAuth credential, and discovered model list. The first ChatGPT sign-in attempt creates it with the device ID. Credential changes go through one queue, and the one-time device-ID write is synchronous. Each write replaces the file atomically: temporary file, fsync, rename, then a directory fsync. A missing file is fine. When the file exists, startup requires a private, single-link regular file of at most 1 MiB, opened without following symlinks, with valid data. API keys come from the host environment instead. |
| `extensions/<name>/` | Files a host module keeps, such as its own SQLite database. For a module whose default export is a function, Pipal creates the directory with mode 0700 under the store lock and calls the function with `{dataDir}` set to it. Modules that export an extension object get no directory. The module owns the contents. |
| Host memory | Browser sessions and the passkey each one used, pending passkey ceremonies and the active code’s digest, the pending OAuth attempt, watches, deadline timers, the admission and search queues, the project runner’s queue, and the chat search index. A restart loses them, and the runtime derives new timers from the saved deadlines. |
| Docker engine | The project volume, which holds every change that the project tools make, and one short-lived labeled container per project call. Pipal neither backs up nor restores the volume, and the first project call after a start removes leftover labeled containers. A plain local volume has no size limit, so it can fill the filesystem of the engine’s data root, which is often the one that holds the data directory, and a full disk makes store commits fail. [Volume size](server.md#project-tools-and-shells) |
| Browser | Tab-scoped session storage keeps draft text, attachment names, acknowledged upload IDs and pending request identities. File contents stay in memory until submitted. Local storage keeps display preferences (`pipal.appearance`, `pipal.sidebarWidth`, `pipal.codeWrap`), and session storage keeps the selected chat (`pipal.current`). The HttpOnly cookies carry only the session ID and, during a passkey ceremony, its key. Server-side recovery needs none of it. |

The host opens `chatgpt-auth.json`, `durable.sqlite`, the token or passkey store, and uploads only after it takes the lock. Agent instruction loading, module startup code, the coding and workspace root checks, and the Docker project’s startup steps also run under the lock, as [Host lifecycle](#host-lifecycle) shows. Exclusive ownership makes the in-process admission queue and the credential-file queue sufficient for a single host. It also ties each writable store to one process on a filesystem with SQLite-compatible locking. [Store lock](../packages/core/src/store-lock.ts) · [Credential store](../packages/core/src/credentials.ts)

Pi Durable 1.9.0 opens stores at SQLite schema v3 and migrates an older store on first open. [Quiesced backup before upgrading](server.md#quiesced-backup-and-restore)

To back up or restore, stop the owner and copy the complete private directory, sidecars included. In passkey mode that includes `passkeys/`, and restored keys work only at the same hostname. Configuration, agent instructions, the coding project, the Docker project volume, and any shared workspace live separately, so restoring the store does not undo file changes that tools made. A restored store resumes unfinished work as soon as it opens, except runs whose saved deadline has passed, which startup aborts unless they wait for a workspace approval. With the default 120-second deadline, a run in an older backup is aborted rather than resumed. [Backup and restore](backup.md) · [Quiesced backup](server.md#quiesced-backup-and-restore)

### What survives a crash

`Harness.open` fixes the recovery budgets. Each provider request has a timeout of `min(run_timeout_ms, 90 s)` with SDK retries off, so every retry is a durable attempt that `pi.live` shows. A failed attempt is retried at most twice, with backoff from 250 ms capped at 5 seconds, where Pi’s defaults are three retries from 2 seconds. The restart limit is 3 instead of Pi’s 5. Idle contexts stay cached for one minute. If the host dies during generation, Pi counts the cut-off request as a failed attempt. It keeps any stored partial text as an aborted entry and sends a new request after the backoff. Snapshots mark that entry `failed: true`, and the bundled transcript renders it like any other reply. Both requests may be billed. With no retry left, the run fails with `interrupted`. Live text reaches SQLite within about a second, so a crash can lose up to a second of text the browser already showed. A clean shutdown is not a crash, and Pi sends the stopped request again on the next start. In both cases a partial that reached SQLite becomes an aborted entry before the new request starts. [Harness settings](../packages/core/src/index.ts)

The sequence shows a host that dies while a model streams its answer, and the process that replaces it.

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as Host before the crash
    participant D as durable.sqlite
    participant M as Model provider
    participant N as Restarted host
    A->>M: model request, attempt 1
    M-->>A: streamed text
    A-->>B: snapshots with the partial
    A->>D: the partial is stored within about a second
    Note over A: the process dies and the OS releases owner.sqlite
    B->>B: the EventSource errors and shows Reconnecting
    N->>N: take the owner.sqlite lock
    N->>D: open the store, turning running tasks back to pending and counting a restart
    N->>D: arm each pending deadline from pipal.chat, then resume
    alt the deadline already passed
        N->>D: record the time limit and abort, and the run reads failed
    else a retry is left
        N->>D: the stored partial becomes an aborted pi.assistant entry
        N->>N: wait 250 ms, or 500 ms after a second cut-off
        N->>M: new request, attempt 2, or attempt 3 after a second cut-off
        M-->>N: answer
        N->>D: answer entry, submission done
    else no retry is left
        N->>D: the run fails with interrupted
    end
    B->>N: the EventSource reconnects
    N-->>B: a full snapshot with the aborted reply and the outcome
```

Pi commits a tool call’s intent before `execute()` runs. A tool registered with `replay: 'safe'` runs again after a crash with its last checkpoint and the same `api.taskId`, and ends with a `restart_limit` error result after three consecutive cut-offs. Any other tool gets an error result saying the call was interrupted and may have partially run. A later model turn can request the action again. A connector that writes to another service therefore needs a downstream idempotency key or a way to check the outcome before repeating an ambiguous write. [Host extensions](#host-extensions) gives the policy of each bundled tool. Every rerun checks the current grant. A workspace call that waits for approval is parked rather than running, so a crash or restart leaves it waiting with its request intact. [Runtime decision and crash scenarios](adr-runtime.md#recovery-evidence) · [Tool recovery for module authors](customization.md#give-a-host-tool-its-own-database)

A storage or commit error ends Pi’s harness. Later calls reject, watches end, and running tasks are aborted. The host observes `harness.closed`, logs `storage_failed`, stops listening and exits with a failure status for its supervisor. Its `onReport` handler logs task and extension failures as structured events on stderr: `event`, which is `task_faulted`, `task_error` or `extension_error`, `task` with the task’s `id` and `kind`, the `conversation` ID, a faulted task’s `reason`, the `extension` when Pi names one, and `error` with the error’s `name`, its `code` when it has one, and a `RuntimeError`’s HTTP `status`. An error message can quote a prompt, tool arguments, or model output, so the line carries no message and no other user content. Each name, code, kind, and extension keeps at most 64 characters of letters, digits, and `_.:-`. Pi’s crash-loop reports go unlogged. Each failed generation attempt also logs `model_request_failed` with its conversation ID, task ID, fixed failure category, and HTTP status when available. [Runtime setup](../packages/core/src/index.ts) · [Fault log event](../packages/core/src/fault-log.ts) · [Keep module tables out of the store](customization.md#give-a-host-tool-its-own-database)

## Concurrency and execution model

One Node.js process does almost all the work on its main event loop. Pipal adds a few in-process queues and bounds on top of Pi Durable’s scheduler, and moves only image, PDF, and command work off that loop. The store lock makes these in-process structures sufficient, as [State ownership and recovery](#state-ownership-and-recovery) explains.

### Queues and limits

| Mechanism | Code | What it serializes or bounds |
| --- | --- | --- |
| Admission queue | `exclusive()` in [index.ts](../packages/core/src/index.ts) | Every admission pass of every conversation, every deadline timer’s expiry, and every workspace approval decision, in arrival order. Attachment preparation runs between passes, outside it. `close()` waits for it. |
| Search chain | `searches` in index.ts | Chat search requests, each of which lists chats, updates the index, and queries it. A failed request does not block the next one. `close()` waits for it. |
| Credential queue | `ChatGPTStore` in [credentials.ts](../packages/core/src/credentials.ts) | `modify()` and `delete()`, which carry sign-in saves, token refreshes, and logouts. The one-time device-ID write is synchronous and outside it. `close()` drains it. |
| Preparation limit | `preparing` in [uploads.ts](../packages/server/src/uploads.ts) | At most two attachment batches at once, and a third gets 429. It is a counter, not a queue, and each batch prepares its files in order. |
| Sign-in attempt | `attempt` in [provider-login.ts](../packages/server/src/provider-login.ts) and `loginAbort` in [models.ts](../packages/core/src/models.ts) | One ChatGPT sign-in per host. Another session’s start and any disconnect get 409 while it runs. |
| Routine alarms | `createRoutines()` in [routines.ts](../packages/core/src/routines.ts) | One background Pi task per chat with an active routine, asleep until the earliest occurrence. Its dispatch enters the admission queue. A running chat makes it wait for the run’s current task, and a full host makes it try again every 5 seconds. |
| Deadline timers | `arm()` in index.ts | One unreferenced timer per accepted top-level submission, and at startup one per recovered pending submission, specialists included. A deadline already past at startup aborts at once, before `createRuntime()` returns, unless the run waits for a workspace approval. Timer expiry enters the admission queue. An approval decision extends the deadlines and re-arms the timers. |
| Passkey ceremonies | `flows` in [passkeys.ts](../packages/server/src/passkeys.ts) | At most 128 pending enrollment and key-management ceremonies across the host, counted after expired ones and those of ended sessions are pruned. Each lasts 120 seconds or until its verify request, and another gets 429. |
| Passkey verifications | `verifying` in passkeys.ts | At most 8 SimpleWebAuthn verifications at once. Another gets 429. |
| Project runner | The queue in [project-shell.ts](../packages/server/src/project-shell.ts) | Every `read`, `edit`, `write`, `publish_file`, and `bash` call on the Docker project, across all conversations, runs one at a time in arrival order. A queued call has no time limit of its own, and a stop removes it from the queue. |

### Pi scheduling

Pi Durable serializes state changes on one mutation line per store. The line runs one job at a time, a commit callback and its settlement, and stores the writes of several commits together before it publishes them in line order. Chord’s SQLite driver runs one transaction at a time on its connection and opens each with `BEGIN IMMEDIATE`. Every Pipal commit, from an admission to the usage read in `readSessionInfo()`, takes its turn on that line, so a slow commit callback delays every conversation. [Pinned Pi baseline](adr-runtime.md#upstream-baseline)

Pi’s scheduler runs the tasks of different conversations concurrently, interleaved on the event loop, and decides every task transition on the line. A run is a chain of tasks: a generation, its tool round, and the next generation. With `toolExecution: 'sequential'`, Pi creates a call’s tool task only after the previous call of the round settles. A compaction can run as a background task beside a run. A parked tool, such as a waiting delegate, holds no invocation until a signal or timer wakes it. [Harness settings](../packages/core/src/index.ts)

A chat with an active routine keeps its definitions and earliest alarm ID in a conversation-scoped Pi document. The host registers a background task with `defineTask()` and creates it with `tx.createTask()`. Its sleep has a deadline and a signal key so editing or pausing can wake it early. At dispatch, the task checks its ID, submits the prompt through Pipal's regular admission rules with `conv.admit(tx, …)`, saves the receipt, and creates the next alarm in one `runtime.commit()`. In a running chat it instead waits for the run’s current task, and Pi wakes it when that task ends. When the dispatch commit fails, Pi rolls it back, and a second commit records the failure on the due routine. A recurring routine moves on to its next occurrence, or pauses when none can be calculated, and a one-off finishes, so one routine cannot stop the chat’s alarm. A routine change also replaces an alarm that faulted. Pi arms one timer for its earliest sleep. Node’s timers stop while the machine sleeps, so the timer that Pipal gives Pi checks the wall clock at least once a minute. The Routines panel reads the outcome from Pi's submission record. A run in progress reads `waiting` while a call of the chat, or of the specialist that its sleeping `delegate` call runs, waits for a workspace decision, which a listing reads from `pi.live` each time instead of storing it. A deadline expiry sets `timeLimit` on the last run, so a deadline abort reads `failed` with `time limit reached`, while a stop reads `stopped`. Each routine’s `revision` starts at 1 and increases when a request replaces, pauses, or resumes it, or when archiving or the scheduler changes its `state`, so a replacement that names an older revision gets 409. Moving `nextRunAt` and recording `lastRun` leave it unchanged. The calendar parser calculates occurrence times. [Routine runtime](../packages/core/src/routines.ts) · [Calendar rules](../packages/core/src/routine-schedule.ts) · [Routines API](server.md#routines)

A service-change routine probes one local service outside the admission queue. The dispatch commit checks the alarm, routine revision, and due time before using that observation. It persists the last stable state with the next alarm and, on a transition, the prompt's receipt. If admission must wait, the alarm checkpoints the observation and retains the preceding state until dispatch. [Service-change routines](server.md#service-change-routines)

With a Telegram routine channel configured, dispatch also creates a background delivery task in the same transaction. It follows the submission across tool rounds, reads the final answer or failure from that occurrence’s receipt, and sends the post outside the transaction. A deadline marker keyed by generation distinguishes a timeout from a stop after a later occurrence replaces the routine’s last run. [Delivery task](../packages/core/src/routine-notifications.ts) · [Telegram setup and retries](server.md#telegram-routine-notifications)

Each event stream runs its own loop over a Pi view watch and a `pipal.chat` document watch, as [Snapshots, reconnects, and older history](#snapshots-reconnects-and-older-history) describes. The watch listeners only resolve a promise, so a slow reader never holds up a commit.

### Threads and processes

| Runs on | Work |
| --- | --- |
| Main event loop | Hono handlers and stream writes, Pi’s scheduler and tasks, model streaming and the hosted-search adapters, host tool `execute()` calls, snapshot projection, credential writes, upload checks, and the ChatGPT callback listener. `node:sqlite` is synchronous, so statements on `durable.sqlite`, the `owner.sqlite` lease, the passkey store, and the search index block the loop while they run. |
| `pi-images` worker thread | Decoding, resizing, and re-encoding images from uploads and the isolated project reader. Pi Durable starts the shared thread on demand, lets it exit after 5 seconds idle, and prepares on the main thread when a worker cannot start. |
| PDF child process | One `fork()` of `pdf-worker.ts` per PDF, as [When the message includes files](#when-the-message-includes-files) describes. Two batches at most, each preparing files in order, means at most two at once. |
| Diagnostics child processes | `execFile()` of a fixed executable, as [Host extensions](#host-extensions) describes, with output capped at 4 MiB by default and 32 MiB for macOS service logs |
| Project shell processes | A Docker client and one isolated container per shell command or file operation |
| ripgrep child processes | `rg` for each `find` or `grep` call, as [Project tools and shells](#project-tools-and-shells) describes |

Tool calls in one conversation run one at a time, while calls in different conversations can overlap. The project runner runs one file or shell call at a time for its Docker volume and queues the rest in arrival order. [Upload preparation](../packages/server/src/uploads.ts) · [PDF worker lifecycle](../packages/server/src/pdf.ts) · [Command runner](../packages/server/src/diagnostics-command.ts) · [Project shell](../packages/server/src/project-shell.ts)

### Ordering guarantees

- A routine occurrence’s admission, its receipt, the next alarm, and the end of the alarm that dispatched it commit together, so a crash or restart cannot send the occurrence twice.
- Admissions, deadline expiries, and workspace approval decisions form one order across all conversations. Apart from the conversation lookup and the list of pending submissions, which a pass reads just before its commit, each pass reads and writes inside one Pi commit, so nothing commits between its checks and its write.
- Admission never starts a run beyond the concurrent-run limit, because only admissions create top-level submissions. A run that settles between the pending-list read and the commit still counts, so a send can get a 429 that a retry moments later would not. A run waiting for a workspace approval holds no slot, and a decision resumes it without an admission check, so the number of active runs can exceed the limit after a decision.
- A 202 from the messages route follows the commit that stores the user entry, the generation task, the receipt, and the deadline. The snapshot that shows the entry can arrive before or after the 202.
- Snapshots on one stream never go backward. Committed entries appear after Pi stores them, while partial text and tool output can appear up to a second before they reach SQLite.
- Tool calls of one round run in call order, each after the previous one settles, and their results keep that order.
- A specialist’s answer and the parent’s wake signal commit together, so a parked parent cannot miss its child’s outcome, across restarts too.
- A stop returns 202 only after every live, non-background task in the conversation’s ownership scope has ended.
- Credential changes apply in queue order. A token refresh that has started finishes before a logout deletes the credential, and a refresh that starts after a logout finds nothing to refresh.
- Search requests run in arrival order, and each indexes every entry of the searched tab’s top-level chats that was committed before its pass begins.
- A passkey challenge serves only the first verify request that presents its cookie with a valid body, whether or not that request succeeds.
- Concurrent enrollments with one setup or recovery code race on verification. The first to finish claims the code, and the rest get 403.

## Error model

Failures reach the browser in three ways: the host refuses a request, a run ends without an answer, or a tool call fails inside a run that continues.

### Request errors

Core raises `RuntimeError` for expected failures. The server raises Hono’s `HTTPException` for its own checks, such as sessions, body parsing, upload limits, ChatGPT sign-in, and passkey ceremonies, and its upload code also raises `RuntimeError`. [Request handling](#request-handling) describes how `app.onError` maps both. The table lists what produces each status.

| Status | Causes | Raised in |
| --- | --- | --- |
| 400 | Invalid JSON or fields, a bad archive filter, a bad title, an unconfigured model, an unsupported thinking level, YOLO without an available workspace, an empty or oversized message or request ID, a bad history cursor or search query, an image for a text-only model, a bad upload filename, an unreadable or oversized image, an undecodable image or PDF, or a pasted sign-in URL that fails its checks | [request.ts](../packages/server/src/request.ts), [app.ts](../packages/server/src/app.ts), [index.ts](../packages/core/src/index.ts), [uploads.ts](../packages/server/src/uploads.ts), [provider-login.ts](../packages/server/src/provider-login.ts) |
| 401 | No live session, which includes the token route in passkey mode, or a wrong access token | app.ts |
| 403 | An unrecognized `Host`, a write without the exact `Origin`, a wrong or expired setup or recovery code, a passkey ceremony that is missing, expired, already used, of another kind, or bound to another session, a passkey that fails verification, or an artifact preview requested other than by a same-origin iframe | app.ts, [passkeys.ts](../packages/server/src/passkeys.ts) |
| 404 | An unknown conversation, upload, sign-in attempt, passkey to remove, `/api` path, static file, or path outside the base, an unknown web artifact or one outside the conversation’s delegation tree, or a malformed workspace approval task ID | index.ts, uploads.ts, provider-login.ts, passkeys.ts, app.ts |
| 409 | A reused request ID with other content, an archived or running chat, a settings change during a run, a write to a delegated child, a workspace approval for a task that is not waiting for a decision in that conversation or that now sleeps on another park, a routine replacement whose `revision` is out of date, a sign-in or disconnect conflict, ChatGPT sign-in in API-key mode, passkey sign-in before any key is enrolled, a passkey that is already registered, or removal of the last passkey | index.ts, provider-login.ts, passkeys.ts |
| 413 | A body over 128 KiB, an upload over 10 MiB, a batch over 20 MiB, or prepared content over 12 MiB | app.ts, uploads.ts |
| 415 | A JSON route without `application/json`, or upload bytes that do not match the declared type | request.ts, uploads.ts |
| 429 | The concurrent-run limit, two batches already preparing, 128 protected passkey ceremonies, or 8 passkey verifications in progress | index.ts, uploads.ts, passkeys.ts |
| 500 | A failed credential removal, or any unexpected error | provider-login.ts, app.ts |
| 503 | An admission pass or search after `close()` began | index.ts |

A refused admission or a failed preparation writes nothing. ChatGPT sign-in reports failures through its attempt instead of a status: `status: 'failed'` carries one of four fixed messages, for port 1455 in use, no eligible models, an expired attempt, or anything else, so provider error text never reaches the browser. Any error that SimpleWebAuthn throws during passkey verification likewise becomes the fixed 403 message. [Sign-in relay](../packages/server/src/provider-login.ts) · [Passkey routes](../packages/server/src/passkeys.ts)

### Run failures

A run that ends without an answer records Pi’s `runFailure` in `pi.live`. Snapshots project its reason as `status` and `error` while no run is active. Pipal’s `timeLimit` marker in `pipal.chat` tells a deadline abort from a stop. For `model_error`, Pipal classifies the stored detail into a public reason such as `quota` or `context_limit`. The Routines panel uses the same category for an occurrence that failed with `model_error`. The raw diagnostic stays in the store.

| Pi reason | Snapshot | When it happens in Pipal |
| --- | --- | --- |
| `aborted` | `stopped`, no `error` | `POST /stop`, which also stops a running specialist |
| `aborted` with `timeLimit` | `failed`, `time limit reached` | A deadline expiry, in the chat and in each specialist that its unfinished `delegate` calls run |
| `turn_limit` | `failed`, `turn limit` | A tool round reached the saved `maxTurns` |
| `model_error` | `failed`, `model error` | A provider error that Pi does not retry or that still fails after two retries, or a failed compaction that a request waited for, after a context overflow or above the blocking threshold |
| `interrupted` | `failed`, `interrupted` | The host died during requests more often than the retry budget allows |
| `restart_limit` | `failed`, `restart limit` | A generation was cut off three times in a row |
| `no_model` | `failed`, `no model` | The saved model is gone when the generation prepares, for example after a restart without its credential |
| `faulted`, `orphaned` | `failed`, same text | A task threw where it cannot recover, storage rejected its commit, or no registered task definition can run it |
| `reset`, `nothing_to_answer` | `failed`, same text | Not expected, because Pipal never calls `reset()` or submits a continue |

Pi retries an error response only when Pi AI classifies its text as transient, such as overload, rate limiting, a 5xx status, or a network failure, and never a quota or billing limit. Every failed attempt still appends a `pi.assistant` entry with `stopReason: 'error'`, which snapshots mark `failed: true`. [Snapshot projection](../packages/core/src/view.ts)

### Tool errors

A tool failure does not fail the run. When `execute()` throws, Pi records a `pi.tool-result` with `isError` and the error text in its diagnostics block, and the model continues with that result. Pipal’s own tools report failures the same way: a denied grant, which also logs `tool_denied`, a denied delegation or a specialist that ended without an answer, a workspace action that the user denied, a workspace or project path that the checks refuse, a missing project directory, an unknown artifact, a missing `rg`, a failed diagnostics command, a Docker or container error with its message, and a shell command that exits nonzero, times out, cannot start, or is stopped. A call that is not replay-safe and is cut off by a crash or a shutdown gets an interrupted result instead, as [What survives a crash](#what-survives-a-crash) describes. Snapshots show each as a `tool` message with `failed: true`, and only a reason in the table above ends the run. [Runtime grant checks](../packages/core/src/index.ts) · [Delegate implementation](../packages/core/src/workers.ts)

### Client reactions

[Browser workspace](#browser-workspace) covers the stream: Reconnecting…, the `/agent` probe, the 401 lock, the version check, and retries after a non-200 response. For requests, `request()` turns any non-2xx response into an `ApiError` with the status and the body’s `error` text. `report()` locks the workspace on 401 and otherwise shows the text in the alert above the composer. A failed send keeps its draft, upload IDs, and pending request ID, as [Retrying a send](#retrying-a-send) describes, so the user can send again after a 409, 429, or 503. A run failure needs no request. The snapshot’s `error`, such as `turn limit`, appears in the same alert, where `time limit reached` reads “This response reached its time limit.” A stopped run reads Response stopped in the status line. The ChatGPT dialog, the passkey list, session statistics, delegate transcripts, and approval cards handle their own errors and pass a 401 to the same lock. The sign-in screen and the passkey list show the host’s error text and map browser WebAuthn errors to fixed messages through `passkeyError()`. [API helper](../packages/web/src/lib/api.ts) · [App.svelte](../packages/web/src/App.svelte) · [Passkey messages](../packages/web/src/lib/passkey.ts)

## Models, agent settings, and tools

Pi’s `pi.agent` document stores the conversation’s model, thinking level, instructions, turn cap, and enabled extensions. Pipal’s `pipal.chat` document stores application state, workspace identity, and child-task records. Host configuration determines available tools; conversations retain their selected runtime settings.

### Choosing a model

`modelRegistry()` sets up the providers at startup. The catalog is computed on each lookup, so ChatGPT models appear at sign-in and disappear at logout without a restart. It always includes `faux/faux-1`, labeled Local echo, which repeats the last user message and lets the full conversation path run offline. Models are addressed as `provider/modelId`. Setting `runtime.openai_model` selects API-key mode: startup requires `OPENAI_API_KEY` and an ID in the pinned Pi catalog, and the registry exposes exactly that model. That mode never opens `chatgpt-auth.json`, because a stored OAuth grant would take precedence over the key in Pi. Otherwise the host runs in OAuth mode and exposes the models saved with the ChatGPT credential. An optional `runtime.deepseek_model` with `DEEPSEEK_API_KEY` adds one DeepSeek model beside either OpenAI mode. The browser receives each model’s ID, provider, name, reasoning flag, image support, and thinking levels. [Model registry](../packages/core/src/models.ts) · [Credential store](../packages/core/src/credentials.ts)

At ChatGPT sign-in, Pipal lists the account’s models and requires at least one Pi chat model with `list` visibility before saving the grant. It saves the models and last successful discovery time with the credential. For a model that lists reasoning efforts, Pipal exposes the Pi thinking levels that map to an offered native effort. Token rotation preserves this snapshot.

Model and provider-status reads use the saved snapshot immediately. Once it is five minutes old, or if an older credential has no discovery timestamp, the first read starts a background check with the account’s current OAuth token. Concurrent reads share the check. A valid result replaces the entire list, including when all eligible models disappear. The grant stays connected so a later check can discover restored access. A failed request or malformed catalog leaves the last successful snapshot intact, and reads can retry after one minute. Signing in, disconnecting, or closing the registry cancels the outstanding check. Opening the browser’s Runtime picker reads the current server catalog and agent defaults.

New chats resolve the default to the first connected ChatGPT model, configured OpenAI model, configured DeepSeek model, or Local echo, in that order. An embedded host can supply a single agent model and thinking default. Delegated children inherit their parent’s actual selected settings. The agent endpoint returns resolved defaults to the browser.

A saved chat keeps its model reference after the credential disappears, for example after a ChatGPT logout. Snapshots and statistics still resolve its context window and prices against the full pinned catalogs, but a submission returns 400 until the user selects a configured model. A thinking level of `null` means Auto, which leaves the level to Pi Durable, and version 1.9.0 resolves it as `off`. Changing the model keeps a compatible level and resets an unsupported one to Auto, and an explicitly unsupported level returns 400. [Model and thinking settings](server.md#http-interface)

### Agent instructions and host tools

One agent configuration loads at startup. `agent.instructions` points to a plain Markdown file, defaulting to `agents/chat.md` beside the config file. New chats use the host model default unless the request supplies one. Delegated children inherit the parent’s model and thinking level. `GET /agent` returns the resolved defaults and available workspace capabilities. [Agent loader](../packages/core/src/agent.ts)

Pi renders enabled extensions’ prompt sections and the configured Markdown instructions. Each accepted input refreshes instructions and offered tools while preserving the conversation’s model and thinking level. There are no named profiles or profile switching. The host’s actual enabled extensions define the agent’s tools; unavailable workspace tools remain absent. Every workspace execution checks the chat’s pinned binding and current approval grant. Disabling an extension removes it at restart, including for delegated tasks. [Runtime](../packages/core/src/index.ts)

### Host extensions

| Extension | Package | Tools and replay policy | Enabled by default | Bundled access |
| --- | --- | --- | --- | --- |
| `pipal.clock` | server | `current_time`, replay-safe | Yes | Pipal |
| `pipal.delegate` | core | `delegate`, `delegation_status`, `wait_delegate`, `continue_delegate`, `cancel_delegate`; replay-safe control operations | Yes | Top-level chats |
| `pipal.routines` | core | `create_routine`, `list_routines`, `update_routine`, `pause_routine`, `delete_routine`; replay-safe, scoped to the calling chat | Yes | Top-level chats |
| `pipal.system-diagnostics` | server | `system_overview`, `top_processes`, `service_status`, `listening_port`, and `service_logs`, all replay-safe | Yes | Pipal |
| `pipal.project-read` | server | Pi’s `read` plus `ls`, `find`, and `grep`, all replay-safe | No | Pipal when coding tools are not loaded |
| `pipal.web-artifacts` | core | `publish_web_artifact` and `read_web_artifact`, replay-safe | Yes | Pipal |
| `pipal.coding` and `pipal.bash` | server | Pi’s `read`, replay-safe, and `edit`, `write`, `bash`, and optional `git_clone`, replay-unsafe | Available for opt-in workspace setup | Pipal after workspace setup |
| `pipal.web-search` | core | Provider search on compatible models during generation | Yes | Pipal |
| `pipal.public-web` | server | `read_url` through Jina Reader and `search_public_web` through Exa | Yes, keyless | Pipal |
| `pipal.workspace` | core | `workspace_list`, `workspace_search`, and `workspace_read`, replay-safe | No; requires `extensions.workspace_root` | Pipal when enabled |

Local and remote origins default to routines, delegation, a clock, diagnostics, web artifacts, hosted search, and public-web tools. Coding and Bash are also default extensions, but project access requires workspace setup. `extensions.add` extends these defaults, and `extensions.disabled` removes intentional opt-outs. New defaults apply on upgrade unless excluded. Existing `extensions.enabled` lists preserve their strict allowlist semantics and warn that new defaults will not be inherited. Migrating one requires reviewing its omissions and preserving intentional restrictions in `disabled`. Pipal receives enabled tools directly and can delegate self-contained tasks to independent children. The retired `pipal.powershell` name is ignored with a warning. [Default list](../packages/server/src/config.ts) · [Bundled instructions](../agents/chat.md)

`system_overview` reads Node’s `os` module and `statfs`. The other diagnostics run fixed executables through `execFile`, never a command line built from model text. They use `/bin/ps`, `/bin/launchctl`, `/usr/bin/systemctl`, `/usr/sbin/lsof`, `/usr/bin/ss`, `/usr/bin/journalctl`, and `/usr/bin/log`, or Windows PowerShell with a fixed script into which `listening_port` inserts only the validated port. Each runs with a reduced environment and a 5-second timeout. Model input reaches them only as a sort key, a scope, an integer port, a line count, or a service or process name that matches a fixed pattern. `top_processes` returns ten processes and `listening_port` at most 50 listeners. `service_logs` returns 30 lines by default and at most 100, taken on macOS from the last five minutes of the unified log. [Diagnostics](../packages/server/src/system-diagnostics.ts) · [Command runner](../packages/server/src/diagnostics-command.ts)

The workspace tools resolve every path inside a root that must be a visible directory, must not contain the home directory, and must not overlap the data directory. They read UTF-8 files of up to 16 KiB and bound listing and search output. [Workspace tools](../packages/core/src/workspace.ts)

Custom host modules default-export `{name, tools}`, where each tool has a name, description, JSON Schema `parameters`, and an `execute` function. Modules can also export Pi prompt `sections` and a Code Mode `namespace`. Extra tool fields such as `replay: 'safe'` pass through, and the exported name must equal the TOML key. A module can instead default-export a function. While holding the store lock, Pipal creates `extensions/<name>/` in the data directory and calls the function with `{dataDir}` set to that path, so such a module’s name must contain no slashes or dot segments. The host imports enabled modules at startup with the service user’s OS privileges. Enabling a module exposes its tools to the agent; the operator must trust the module itself, including its startup code. [Extension loader](../packages/server/src/extensions.ts) · [Example custom tool](../examples/tools/clock.mjs) · [What installing an extension authorizes](customization.md#what-installing-an-extension-authorizes)

### Project tools and shells

`pipal.project-read` inspects the directory in `extensions.coding_root`. The directory may contain Pipal storage, which remains excluded. Startup requires a visible project directory outside storage and refuses the home directory and its ancestors. `createProjectReadExtension()` wraps Pi’s `read` with a read-only file interface and adds `ls`, `find`, and `grep`. Pi’s reader returns up to 2,000 lines or 50 KiB of text per call, or one supported image. This host reader never sees the Docker project. The host rejects enabling both this reader and `pipal.coding`, whose tools share the name `read`. [Project tools](../packages/server/src/coding.ts) · [Operator configuration](server.md#project-tools-and-shells)

`projectPath()` checks that a path stays inside the project and outside Pipal storage. It excludes hidden paths except `.gitignore`. Existing components must be directories or single-link regular files. The reader opens files without following symlinks. The checks assume that the operator controls the project and its parent directories. [Path checks](../packages/server/src/coding-environment.ts)

`ls` lists one directory, omits entries that fail those checks, and stops with a truncation notice at the 200th directory entry. `find` and `grep` run ripgrep and match file globs in a child process group with a 10-second deadline and only `PATH` in the environment. Ripgrep’s ignore files and its default skipping of hidden files and directories apply, and Pipal adds exclusions for `.git` and, when the project contains it, the data directory. `find` lists the files that ripgrep visits whose path relative to the search directory matches the glob, or whose base name does when the glob has no slash. `grep` passes its pattern to ripgrep as a regular expression with `--max-filesize 2M` and at most 50 matching lines per file, applies the optional glob, and returns `path:line:text` lines with the text cut to 300 characters. All three keep at most 200 lines of output, and a missing `rg` fails the call with an install hint. [Project search](../packages/server/src/coding-search.ts)

`loadWorkspaceLocations()` reads the owner’s preferences from `workspace-settings.json` in the data directory and probes enabled locations before the harness resumes. Without saved preferences, all locations start off; configured SSH or Docker backends are available for opt-in but are not enabled automatically. Docker configuration no longer requires copying the default extensions into an explicit list. Location access requires an explicit Settings save. When creating a chat, the runtime verifies the selected directory and saves the location and its identity alongside the chat. Delegated calls and workers use that binding. Every tool execution checks the current grant and the backend identity. Revoking access interrupts outstanding work. [Location management](../packages/server/src/workspace-locations.ts) · [Runtime](../packages/core/src/index.ts)

For local and SSH workspaces, Node runs the same file and Bash helper on the chosen machine. The local helper runs as the unprivileged service user. SSH uses the configured development login and verified host key. The approval scope includes the transport, host, account, project and directory identity. [Persistent workspace](../packages/server/src/development-workspace.ts)

For the Docker workspace, `createProjectTools()` inspects the engine, volume and image. The approval scope consists of the pinned image ID, volume name, creation time and optional Git clone capability. The first project call after opening the location cleans up containers labeled `pipal.project=<volume>` from interrupted calls. [Offline project shell](../packages/server/src/project-shell.ts)

Each Bash command or file operation runs in a fresh container with that label, created from the pinned image ID, and Pipal removes the container when the call ends, a stop included. When a removal fails, the next call first removes every labeled container. Only the project volume is mounted, at `/workspace`, with a read-only container filesystem, a 256 MiB `/tmp`, every capability dropped, `no-new-privileges`, no network, 1 GiB of memory, 128 processes, and the lower of 2 and the engine’s CPU count. The container runs its command under GNU `timeout`. Calls go through one runner queue per project, so a call waits in arrival order while another conversation’s call runs, and a stop takes it out of the queue. Pipal decides a timeout from the elapsed time, so exit code 124 or 137 means a timeout only once the time limit has passed. A call whose pinned image was pruned fails with a request to restart.

With `extensions.project_shell.allow_git_clone` enabled, `pipal.bash` also exposes `git_clone` behind the same approval gate. While holding the project queue, an offline worker creates a new staging directory. The fetch container uses the Docker bridge and mounts only that directory via `volume-subpath`. Pipal inspects the mount before starting Git with fixed arguments and an empty credential environment. An offline worker renames the finished checkout to the requested directory. Errors and stops discard staging. An abrupt server or engine crash can leave a hidden `.pipal-clone-*` directory in the volume. [Project clone worker](../packages/server/src/clone-stage.mjs)

The file tools send each operation to a Node.js worker inside the container, [project-files.mjs](../packages/server/src/project-files.mjs), as JSON on standard input, so file content never enters a command line. The worker resolves paths under `/workspace`, refuses `.git`, symbolic links, and multiply linked files, and reads or writes files of up to 512 KiB. A write stages the content in a temporary directory beside the target, gives a new file mode 0600, keeps an existing file’s mode, and renames the file into place. `read`, `edit`, and `write` are Pi’s tools over a container-backed environment, so `read` returns text with Pi’s truncation notices and continuation offsets, or one supported image, and fails for an offset past the end of the file. The isolated reader uses the shared `pi-images` processor to fit images to the model’s limits. A failed worker reports its exit code and the container’s stderr, and only a missing `node` binary gets a hint about the image. Each worker run has 15 seconds. [Project file tools](../packages/server/src/project-coding.ts)

The Docker workspace shell starts in `/workspace`, where a short prelude checks `working_dir` and changes into it, so a missing directory fails with “No such project directory” and creates nothing. The prelude then runs the command with `/bin/bash --noprofile --norc -c`. The timeout defaults to 60 seconds, from 1 to 3,600, and a command too long for Docker’s command line fails before any container starts.

Core’s grant wrapper gates every tool of a workspace extension except `read`. Unless the chat’s YOLO scope matches the current workspace scope, a call records the workspace scope, its arguments as indented JSON, the request time, and its park number in its slot’s details, and parks until a `pipal.workspace-decision` signal brings the user’s decision. Snapshots project the request as `liveTools[].approval`. Its arguments show format characters such as bidirectional controls and zero-width characters, U+2028 and U+2029, non-ASCII spaces, and control characters other than newline and tab as `\uXXXX` escapes, with `hiddenCharacters: true` when any were escaped, and the card warns about them. A child’s waiting request appears in its snapshot and in the parent’s, in the parent’s `delegations` entry as `approvals`, so the parent chat shows it from its own stream, whatever the agent metadata says about project access. The approval route delivers a decision only while the call waits for one in the addressed conversation, and only when the decision names the park that the call sleeps on. Each park of a call sleeps on a key of its own, `<scope>#<n>`, and the request carries `n` as `park`. A decision for an earlier park, such as one sent from a card that a re-park has replaced, gets 409, so a request that the user has not seen is never decided. A request parked under an earlier scope, or for a tool that has been disabled, appears with `stale: true`. Denying it fails the call, and approving it never runs it under the current scope: the call parks again for a fresh approval, or fails when the tool is no longer enabled, with the grant error or, if the tool is no longer installed, Pi’s unavailable-tool error. A call that wakes with a decision empties its slot’s details, so the stored tool result does not repeat a write’s content. While a call waits, its top-level run holds no concurrency slot, and the affected conversation’s deadline pauses, as [Run limits and deadlines](#run-limits-and-deadlines) describes. [Runtime gate](../packages/core/src/index.ts) · [Approval display](../packages/core/src/workspace-approval.ts)

A YOLO grant stores the current workspace scope in `pipal.chat`; a different scope invalidates it. Children inherit the parent’s current grant only for the same workspace. Approvals always identify a specific task, workspace, and request. Changing model or thinking level does not broaden workspace access.

Combined stdout and stderr stream into the live tool slot and keep the last 50 KiB or 2,000 lines. Pipal reports the exit code and retains output on stop. Pi marks a cut-off command interrupted at the next start and skips replay. [Tool activity](../packages/web/src/lib/ToolActivity.svelte)

### Web artifacts

The project coding tool `publish_file` stores a project file of up to 512 KiB as a durable download. Its card includes the filename and artifact ID. The authenticated download route reads the published bytes, so changing the workspace copy preserves earlier downloads. Only web artifacts have a preview.

Core publishes artifacts as immutable conversation entries in `durable.sqlite`. The publish tool records its entry ID in a task-scoped document in the same commit, so a replay returns the same ID. A revision points to an earlier artifact. The tools and routes find an artifact from any conversation in its delegation tree, which is the top-level chat and the specialists it delegated to, and other conversations get not found. A `delegate` result lists the artifacts that the specialist published in `Delegation.artifacts`, so the parent shows their cards and can revise them. Snapshots and history carry card metadata, while the preview and download routes retrieve the source after the session and delegation-tree checks. [Artifact storage](../packages/core/src/web-artifacts.ts) · [API routes](../packages/server/src/app.ts) · [Preview card](../packages/web/src/lib/WebArtifact.svelte)

The preview route answers only a same-origin iframe request, by `Sec-Fetch-Dest` and `Sec-Fetch-Site`, and replaces `X-Frame-Options: DENY` with `SAMEORIGIN`. It sends this Content Security Policy:

```text
sandbox allow-scripts allow-forms allow-modals; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; worker-src blob:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'
```

The web client creates the frame only when the user opens a preview, with the same three sandbox tokens. Without `allow-same-origin`, the frame has an opaque origin, so it cannot read the workspace, cookies, or any storage. Without `allow-popups` or `allow-top-navigation`, it cannot open windows or navigate the workspace, and the workspace’s `frame-src 'self'` keeps the frame from loading another site. `default-src 'none'` blocks fetch, XHR, WebSocket, EventSource, beacons, and external subresources, and `form-action 'none'` blocks real submissions, so a form works only when a script handles its submit event. The policy permits inline scripts and styles, `eval`, WebAssembly, `alert`, `confirm`, and `prompt`, and `data:` or `blob:` images, media, and workers. CSP does not govern WebRTC, so the frame’s scripts can still open STUN and TURN connections to any host, as [Security model](#security-model) notes. The download route sends the source as an attachment named after the title, with an RFC 5987 `filename*` and an ASCII `filename` fallback.

### Parallel delegation

The `pipal.delegate` extension offers `delegate`, `delegation_status`, `wait_delegate`, `continue_delegate`, and `cancel_delegate`. It is enabled by default and can be disabled through the host extension list. Children cannot delegate again. Calls can start independent research, writing, or coding assignments without requiring a workspace.

`delegate({task})` creates a durable supervisor owned by the parent conversation and a child owned by the supervisor, then returns its ID immediately. A retry of the same tool invocation reuses that task. Cancellation records a marker and wakes its durable supervisor in the same commit, so a restart cannot lose an acknowledged cancellation. The child receives only its explicit assignment, inherits the parent’s model, thinking level, enabled tools, workspace binding, and applicable approval mode, and has an independent deadline and turn budget. Multiple children can run concurrently within the configured limits. Workspaces are shared, so callers must avoid conflicting edits. [Implementation](../packages/core/src/workers.ts)

`wait_delegate` parks on a durable completion signal and wakes when the task settles or the timeout expires. A timeout does not cancel the child. The parent can continue other work, finish its answer, or stop its current response while children keep running. Explicit cancellation aborts the requested child assignment. Follow-ups use `continue_delegate` to reuse its context and workspace, refreshing current tools and instructions. Child admission, continuation, cancellation, and result collection retain their identities across retries and restarts.

Snapshots expose child progress in `delegations`, including task title, status, approvals, and artifacts. Expanded transcripts use the child’s snapshot, history, and event routes. The sidebar and search list top-level chats only. Sending messages, PATCH, and direct stop on a child return 409; management goes through its parent’s delegation tools or cancellation endpoint. Workspace approval decisions still target the child that owns the request. [Child transcript](../packages/web/src/lib/DelegateTranscript.svelte)

### Provider-hosted web search

The default-enabled `pipal.web-search` extension uses Pi Durable’s `beforeProviderRequest` hook when the host enables search and the selected model supports it. Compaction uses the provider’s ordinary tool-free summary request.

Pipal can also use the independently enabled `pipal.public-web` host extension to send queries to Exa and public page URLs to Jina Reader. Its instructions favor provider-hosted search when available. Both web extensions operate independently of the project shell. [Configuration](server.md#configuration)

The hook selects an adapter by provider, API protocol and model ID. On an eligible request it adds `web_search` to OpenAI Responses or `deepseek_web_search` to DeepSeek Flash. Explicit tool choices, existing hosted search restrictions, and incompatible reasoning modes or response formats keep their original behavior. [Capability selection](../packages/core/src/hosted-search-capabilities.ts) · [Generation hook and stream adapter](../packages/core/src/hosted-search.ts)

Pi’s normalized events carry no search progress, so each adapter reads raw provider events through `onProviderStreamEvent`, after any observer Pi passes in. The Responses adapter reads `web_search_call` items and message annotations from `response.output_item.added` and `response.output_item.done`, and progress from `response.web_search_call.in_progress`, `.searching`, and `.completed`. It reads citations from `response.output_text.annotation.added` and `response.content_part.done`, and walks the whole `output` of `response.completed`, `response.done`, `response.incomplete`, and `response.failed`, because some deployments report actions or citations only there. It keys a call by its item ID, or by `search-<output index>` until an ID arrives, and marks a call still running when its item or response ends as `interrupted`. The DeepSeek adapter reads `call_started` and `call_completed` from the first choice’s `server_tool_event`, final records from `delta.server_tool_calls`, and `url_citation` entries from `delta.annotations`, keeping only `deepseek_web_search` calls that have an ID. Both record `{id, status, action?, query?, queries?, url?, pattern?}` and replace the search list only when a call actually changes. [Responses events](../packages/core/src/responses-search.ts) · [DeepSeek events](../packages/core/src/deepseek-search.ts) · [Shared recording](../packages/core/src/hosted-search-adapter.ts)

Pi Durable publishes a partial only once it has content, so a search that starts before any text would stay invisible. When the search list changes, the wrapper emits a `text_start` and `text_end` pair whose partial is the provider’s latest partial plus one empty text block, with the metadata attached. Pi commits that partial to `pi.live` within its 100 ms throttle, and snapshots read `liveSearches` from it. The wrapper adds the empty block only to these events, so it never enters a completed answer or an error message. A stop or crash while it is in the latest committed partial can keep it in the aborted entry that Pi saves from that partial. It sits after the provider’s blocks without shifting their indices. Every other partial is forwarded with the current metadata, and when a provider reports a hosted event before its `start` event, the wrapper publishes on `start`.

`cite()` keeps only `http` and `https` URLs that parse, one source per URL in first-seen order, and lets a later nonempty title fill in or replace the stored one. `withSearchMetadata()` attaches `pipal: {version: 1, searches?, sources?}` to partials and to the terminal `done` or `error` message whenever either list is nonempty, so Pi persists the sources with the answer and an interrupted attempt keeps its search record. Snapshots report search activity separately from tool calls. Saved answers carry `searches` and `sources`, a running reply carries `liveSearches` without sources, and a saved search still marked running reads as interrupted. Metadata with another version yields nothing, and older entries with top-level search fields remain readable. Session statistics count each hosted search as a tool call. [Recorded metadata](../packages/core/src/search-metadata.ts) · [Search activity view](../packages/web/src/lib/SearchActivity.svelte)

## Reading and extending the workspace

### Browser workspace

`main.ts` mounts `App.svelte`, which owns the workspace state with Svelte 5 runes: the stage (loading, locked, ready, or unavailable), the model catalog, agent metadata, sidebar rows, the selected chat, per-chat drafts, pending request IDs, and the open panel. UI extensions start loading when the app mounts, alongside parallel requests for models, agent settings, conversations, provider status, and the sign-in mode. The app reads the URL after both finish. A 401 shows the sign-in screen. A successful sign-in repeats the API requests and reuses the extension load. Most components under `lib/` receive their data as props. The sign-in screen, the passkey list, session statistics, ChatGPT sign-in, the Routines dialog, and delegate transcript components fetch their own. [Web entry](../packages/web/src/main.ts) · [App.svelte](../packages/web/src/App.svelte)

The client builds its URLs on the build’s base path, Vite’s `import.meta.env.BASE_URL`. They take the form `/chats/:id` or `/chats/new` under that path, with `?view=archived` or `?view=recent` when the sidebar’s view differs from the chat’s own state. The base path itself, or its `index.html`, opens the chat saved in session storage, or else the newest unarchived chat. The browser loads sidebar rows at startup and updates them from the selected chat’s snapshots and PATCH responses. While the sidebar is visible, it also checks for waiting approvals every 15 seconds. The host scans sleeping tasks and returns the root chat for each pending decision, including those in specialists. The sidebar groups recent chats into Today and Earlier by creation time, against a local midnight it recomputes every minute. **Archived** at the foot of the sidebar switches the list to the archive, a search shows its results as one group, and chats in the list that share a title also show their creation time.

Visible tabs open one event stream for the selected chat and another for each expanded, live specialist transcript. Hiding the page releases the connections. Returning to it opens fresh streams, each starting with a full snapshot. A collapsed specialist shows approvals from the parent chat’s stream. Switching chats closes the old stream and advances the epoch, so pending callbacks can detect a change of selection. When the connection drops, the browser retries. If an HTTP error closes the stream, the client retries after three seconds. A visible stream also reconnects if it receives no initial snapshot in 45 seconds or goes 45 seconds without a frame or ping. A stream error and a subsequent reconnect also refresh the agent metadata. A 401 on that request locks the workspace. A snapshot with an unsupported version closes the stream and asks for a reload. [Browser subscription](../packages/web/src/lib/watch-conversation.ts)

The `Transcript` class merges the live window with older pages by immutable message ID. It retains messages displaced during paging or while the user is reading earlier messages in the main chat. If a fresh window has no overlap with the previous one, it discards the old pages and resumes paging from the new cursor so that adjacent messages remain contiguous. [Browser transcript](../packages/web/src/lib/transcript.svelte.ts)

The Routines dialog polls a chat’s routines every 5 seconds, every 1.5 seconds while a last run is `running`, and the list of every chat every 30 seconds. After a failed refresh it tries again after a delay that doubles up to a minute. A change shows the server’s copy at once and then refreshes. **View in chat** waits for the chat’s first snapshot, then loads older pages until the reply appears, and focuses it. A last run that is `waiting` reads Waiting for approval with **Open chat**, which opens the chat at its newest entries and focuses the approval card. Saving an edit sends the `revision` that the editor loaded. When the routine has changed since, the 409 leaves the form’s input in place beside **Reload routine**, which opens the routine as it is now in a fresh editor. [Routines dialog](../packages/web/src/lib/Routines.svelte)

Assistant text and the live partial pass through Marked and a DOMPurify allowlist before display. User text, text files, and tool output render as plain text. One command list, built-in actions plus extension commands, feeds both the composer’s slash suggestions and the ⌘K quick switcher. Sending text that equals a command, with no attachments, runs the command. The quick switcher matches the titles of chats already loaded, separately from server-side chat search. [Markdown renderer](../packages/web/src/lib/Markdown.svelte)

### Searching saved chats

Sidebar search runs on the host. The runtime creates an in-memory SQLite FTS5 index on the first search after startup. Each search request lists every top-level conversation and checks the latest entry IDs for the requested set, recent or archived, in one read-only harness transaction. The runtime reads and indexes new entries only for chats with a newer entry ID, then queries the index. Requests run one at a time on a promise chain separate from the admission queue, so a first-time backfill does not delay a send. The index is never pruned, an abandoned request still runs, and shutdown waits for the chain. Rebuilding after a restart takes time, but keeps the index independent of Pi’s private SQL schema and avoids a second persistent copy of the transcript. [Transcript search](../packages/core/src/transcript-search.ts)

The index holds the visible user and assistant text of committed entries, including attached text files, read four entries at a time because Pi loads full attachment inputs. Tool results, compaction summaries, child transcripts, and model-only PDF content stay outside it. Titles match live as case-insensitive substrings of the whole query and come first. Each query word then becomes a quoted prefix term, joined with OR, so FTS syntax never reaches the parser. The remaining chats follow by their best match, ranked by bm25 and then recency, with one excerpt of up to 240 characters each, up to 50 results in all. The client debounces input and cancels superseded requests. [Search route](server.md#http-interface)

### Context and usage

The composer meter shows the snapshot’s `contextWindow`. Core computes it for every snapshot and caches it per newest committed entry, so streamed text counts only after it commits. When the newest entries are a completed reply without tool calls followed only by user messages, core adds estimates for those messages to the reply’s reported token count. Otherwise it loads Pi’s active context and estimates everything after the latest measured response since the compaction head. `source` is `reported` only when the newest entry is that reply and it came from the selected model. `limit` is the model’s catalog context window, or `null` when unknown. [Context measurement](../packages/core/src/context-window.ts)

Session statistics are fetched on demand from `GET /conversations/:id/session-info`, and snapshots carry no usage. Core reads the usage ledger and the latest entry ID in one commit, then scans immutable entries up to that ID, 16 at a time, outside the transaction. Opening statistics during a run therefore gives a consistent cutoff without holding the transaction throughout the scan. The ledger is the conversation’s own spend, including failed attempts and entries outside the current context. The same commit reads each specialist’s ledger using the parent conversation index. Session info reports specialist token usage and cost separately, and the browser adds them to the parent’s figures for the combined total. [Session statistics](../packages/core/src/session-info.ts)

The cache re-billing figure is Pipal’s own estimate. For each response it counts the tokens of the previous prompt that this prompt repeats without reading them from cache. A miss counts only after the conversation has reported cache use and only above 1,024 tokens, and it is priced at the paid input rate minus the cache-read rate. Compaction and reset clear the baseline. [Cache re-billing estimate](../packages/core/src/cache-rebilled.ts)

### UI extensions and themes

Changing which UI extensions ship in the static build requires a rebuild and a reload. A browser can turn individual installed extensions on or off in Settings and reload to apply its choices. `pnpm ui-extension enable <id> <checkout> <full-commit>` copies the regular files of that exact commit from Git objects, not from the working tree, into a read-only snapshot under `packages/web/src/.pipal-ui/`. It then atomically replaces a pointer file in `.pipal-ui-active/` that records the source and commit and re-exports the snapshot. Edits in a publisher’s checkout therefore cannot silently change a rebuild. Disabling removes only the pointer and keeps snapshots for rollback. [Extension installer](../scripts/ui-extension.mjs) · [Install from Git](customization.md#install-from-git)

Vite bundles the built-in prompt starters and every active pointer as separate chunks. Before the workspace becomes ready, the browser registry skips locally disabled IDs, imports the rest in parallel and checks each module’s structure in ID order. The exported ID must match the file name, slot fields must be components, and commands must be well formed and unique. A module registers all of its contributions or none, and failures appear under Settings → Extensions → Browser extension errors. Commands join the slash list and the quick switcher. A `newConversation` component renders on the welcome screen, and a `composerActions` component renders in the composer toolbar, each inside an error boundary. Validation is not a security check. A module’s code has already run when it is imported, and it shares the page and the signed-in session. Giving a model a new host tool requires host configuration. [Browser registry](../packages/web/src/lib/load-ui-extensions.ts) · [Registration rules](customization.md#registration-and-troubleshooting)

Themes are CSS files discovered at build time. The `pipal-themes` Vite plugin builds a palette catalog and a stylesheet for the bundled themes and each installed extension that supplies themes. The plugin emits `packages/web/src/appearance-init.js` as a content-hashed asset. The page runs it synchronously after the theme catalog to apply browser preferences before paint. Extension theme stylesheets are preloaded so the browser can fetch them while it loads the base stylesheet. The page’s Content Security Policy forbids inline scripts, so this pre-paint script is a same-origin file. It enables the stylesheets for the current selection of extensions, removes disabled palettes from the catalog, and sets the scheme and palette attributes on `<html>`. The module loader uses the same snapshot of disabled extension IDs. [Vite configuration](../packages/web/vite.config.ts) · [Add a theme](customization.md#add-a-theme)

## Security model

Pipal assumes one trusted operator. The access token, or in passkey mode an enrolled passkey, decides who can use the workspace, and the service account’s OS privileges bound what the host and its tools can do. With the Docker project tools enabled, those privileges include the account’s Docker engine access, which on a rootful engine is equivalent to root on the engine’s host. The table lists each trust boundary, the checks Pipal applies there, and what it explicitly does not protect. [Trust boundary](server.md#trust-boundary) · [What installing an extension authorizes](customization.md#what-installing-an-extension-authorizes)

| Boundary | Checks | Not protected |
| --- | --- | --- |
| Browser to host | A loopback listener, the `Host` allowlist, and the exact `Origin` on writes. A session cookie that is HttpOnly, SameSite=Strict, scoped to `/api/v1` under the build’s base path, Secure on HTTPS, and expires 12 hours after sign-in. Token digests compared in constant time. In passkey mode, assertions with user verification checked against the configured origin and hostname, single-use challenges behind an HttpOnly ceremony cookie, signature counters, and host-issued enrollment codes. Strict JSON schemas, though WebAuthn credential bodies drop unknown fields instead of rejecting them. Body limits and no CORS headers. `nosniff`, `X-Frame-Options: DENY`, or `SAMEORIGIN` on the artifact preview, plus `no-referrer` and `no-store` on `/api`. A Content Security Policy in `index.html` with `script-src 'self'`, `connect-src 'self'`, `frame-src 'self'`, `object-src 'none'`, and `base-uri 'none'`. Assistant Markdown through a DOMPurify allowlist. | Token sign-in attempts are not throttled, and passkey requests have only host-wide caps. Anyone who can read a live setup or recovery code on the host can enroll a key, `GET /access` tells anyone whether setup or recovery is open, and authenticators are not attested. Any session gets the whole workspace, and a session is not bound to a device. GET requests skip the Origin check and rely on the cookie and the missing CORS headers. Static files are public. Another app on the same origin, such as one at another path behind the same proxy, passes the Origin check, and its pages’ requests to Pipal carry the session cookie. Pipal terminates no TLS. |
| Host to model providers | API keys only from the environment. Pi runs OAuth with PKCE and state, on `127.0.0.1` during sign-in. The authorization link must target OpenAI’s authorize endpoint with the expected redirect URI, and Pipal and Pi both check a pasted callback. Discovery refuses redirects and stops after 20 seconds. Sign-in failures reach the browser only as fixed messages. | The provider receives the full context of every call, attachments and tool output included. When enabled on the host on a compatible model, hosted search can send conversation content to the provider’s search. Fetched web content can steer the model toward granted tools. |
| Host to tools and modules | A module loads only when `extensions.add` (or a strict `extensions.enabled` list) names it and TOML gives its path. The loader checks the export’s shape and name and gives a function export a private directory. The harness’s default extension selection is empty, workspace execution rechecks its binding and approval grant, and Pi reruns a cut-off call only when it is replay-safe. | Module code runs at startup and on every call with the service account’s files, environment variables, and network. Startup code runs while holding the store lock. A grant covers every tool in a module, and children inherit the parent’s permissions. |
| Project shell | The signed-in owner enables a location. Local uses the service account, SSH uses a separate development login, and Docker runs shell commands in a network-isolated container with a persistent volume. Edits and commands use the chat’s approval policy. |
| Project files | Read-only tools check that each path stays within the configured root and outside storage and `.git`. They reject symlinks and multiply linked files. | The checks assume trusted parent directories. Visible project files and `.gitignore` can enter the model context. Keep credentials outside the shared project. |
| Web artifacts | Immutable entries readable only within one delegation tree, authenticated delivery to a same-origin iframe, an opaque iframe origin without storage, navigation, or popups, and a preview CSP that blocks fetches, sockets, external subresources, and form submissions. The frame is created only by opening a preview. | Inline scripts execute in the frame and can consume browser resources. CSP does not govern WebRTC, so an opened preview can open STUN and TURN connections to any host, which can carry data from the artifact or text typed into it, such as conversation details that a prompt-injected model wrote into the artifact, and reveal the user’s IP address. The downloaded HTML executes under the conditions of the browser or application that opens it. |
| UI extensions to browser | `enable` requires a full commit ID and copies regular files from Git objects. Extensions are bundled at build time, the registry checks their structure, and each slot renders inside an error boundary. | An extension runs in the page with the signed-in session and can call every API route. Registration checks are not a sandbox. |
| Workspace files | A dedicated root that is a visible directory, not the home directory or an ancestor of it, and disjoint from the data directory. Relative paths without hidden segments, realpath containment, and `O_NOFOLLOW`. Single-link regular files of strict UTF-8 up to 16 KiB without NUL bytes. Bounded listing and search, and no write tool. | The checks assume trusted parent directories, so an untrusted local writer could race them. Any readable file under the root can reach the model and its provider. |
| Uploads | 10 MiB per file, four per message, and 20 MiB per batch. A file signature that matches the declared type. Images up to 32 megapixels, and filenames up to 255 characters without control characters, slashes, or backslashes. Random UUID names and mode 0600. Originals served inline with `sandbox; default-src 'none'`. PDFs parsed in a child with an empty environment, a 256 MiB old-space limit, a 1 GiB sampled resident-memory limit, and a 20-second deadline. Node permissions limit JS access to the uploaded file and server dependencies. Native canvas code runs with the service account’s privileges. The image worker decodes each image during preparation and re-encodes animated, rotated, or oversized ones. | Uploads are never deleted and belong to no session or conversation, so any session can read any upload ID. Text-file checks run only in the browser. No content scanning. |
| Data directory | `umask 077`, directories 0700, and files 0600. Token-mode startup checks the token file’s permissions and format, and passkey-mode startup requires an owner-only `passkeys/` directory and `auth.sqlite`, except on Windows. Startup opens the credential file without following symlinks, requiring a private single-link file of at most 1 MiB. The directory may not sit inside the web build, overlap the workspace, or contain the coding root, and `owner.sqlite` excludes a second host. | Conversations, uploads, tool output, and the OAuth refresh token are plaintext at rest, and backups carry the same secrets. Any process running as the service account can read it, including in-process modules. |

[Host lifecycle](#host-lifecycle) · [Request handling](#request-handling) · [Passkey sign-in](#passkey-sign-in) · [Remote access and trust](#remote-access-and-trust) · [Host extensions](#host-extensions) · [Project tools and shells](#project-tools-and-shells) · [Apps on the same origin](deployment.md#enable-https-and-sign-in)

## Design decisions and trade-offs

Each row names a choice, why Pipal makes it, what it costs, and where the mechanism is described.

| Decision | Reason | Cost | Details |
| --- | --- | --- | --- |
| Compact event stream | Reconnecting starts with a complete current window. Live-only updates reuse the committed messages. | Clients opting into compact events keep the most recent full window per connection. | [Snapshots](#snapshots-reconnects-and-older-history) |
| In-memory FTS index | No dependence on Pi’s private SQL schema, and no second persistent copy of every transcript | The first search after a restart backfills each chat in the tab while later searches wait, and the index is never pruned. | [Searching saved chats](#searching-saved-chats) |
| `owner.sqlite` lease | The OS releases it when the process dies, so no stale lock needs cleanup, and in-process queues suffice. | One process per data directory, a filesystem with SQLite-compatible locking | [State ownership](#state-ownership-and-recovery) · [Observation](adr-runtime.md#admission-and-observation) |
| Sequential tool rounds | Calls in a model round keep their recorded order. Delegation returns immediately, allowing independent children to overlap. | Host tools still follow Pi’s sequential invocation policy within one agent. | [Pi scheduling](#pi-scheduling) |
| Durable parallel delegation | Independent child tasks survive disconnects and parent-response stops; parked waits wake on completion. | One level only, bounded concurrency, and explicit assignments rather than automatic transcript copying. | [Parallel delegation](#parallel-delegation) |
| Runtime-owned validation | Every caller, from Hono to the tests and the recovery worker, meets the same semantic rules, and the HTTP layer stays a shape check. | The browser repeats some limits for early feedback, and the strict text-file check exists only there. | [Request handling](#request-handling) |
| Build-time UI extensions | The browser runs only code bundled from reviewed commits, and the CSP keeps `script-src 'self'`. | Changing the installed set requires a rebuild. Each browser can disable installed extensions for that workspace. | [UI extensions](#ui-extensions-and-themes) |
| Loopback-only listening | Pipal carries no TLS code, because a proxy on the same host, such as Caddy or Tailscale Serve, terminates TLS. Sign-in stays Pipal’s own token or passkey check, and the proxy’s identity headers play no part. | Remote use requires that proxy, and writes through the loopback URL fail once `server.origin` names it. | [Remote access](#remote-access-and-trust) |
| No CORS | One origin keeps the cookie and Origin rules simple and lets the browser block cross-site reads. | A custom browser client must be served from the configured origin. | [System map](#system-map) |
| Prepared attachments in SQLite | Model context and recovery depend on `durable.sqlite` alone, and `uploads/` serves only display and retries. | Up to 12 MiB per message in the store, resent with every request while in context, and small read pages because Pi loads model input with each entry | [Attachments](#when-the-message-includes-files) |
| Opt-in passkeys with host-issued codes | Sign-in needs an authenticator with user verification, the host stores only public keys, and setup and recovery need read access to the host’s files, which the operator already has. | Keys are bound to one hostname, so changing it means moving `passkeys/` aside and enrolling again. Recovery needs a restart with `PIPAL_PASSKEY_RECOVERY=1`, and token mode stays the default. | [Passkey sign-in](#passkey-sign-in) |
| Read-only host tools and an opt-in project shell | Host project tools inspect files. Project edits run in a Docker volume. | Host project inspection needs an explicit grant, and writable projects need a Docker image and volume. | [Host extensions](#host-extensions) |
| Pi’s reader behind a checking environment | Read-only host inspection keeps Pi’s `read` behavior and confines its file access to the coding root. | The checks assume trusted parent directories, and the host reader cannot see the Docker project; a workspace-enabled agent uses its project reader for that work. | [Project tools and shells](#project-tools-and-shells) |
| A Docker container per project call | Pipal’s `read`, `edit`, `write`, and `bash` see only the project volume, with no network and no capabilities, and Pi’s `read`, `edit`, and `write` keep their behavior over a container-backed environment. | The image and the engine become trusted dependencies, and engine access is root-equivalent on a rootful engine. Each call pays a container start, one call at a time runs per project, and a command cut off by a crash or shutdown is never retried. | [Project tools and shells](#project-tools-and-shells) · [Security model](#security-model) |
| Per-call approval with an opt-in YOLO grant | Each edit, write, and command waits for the user, while reads run freely, and a durable park survives restarts without holding a concurrency slot or using up the run deadline. | A forgotten request keeps its run waiting until a decision or a stop. YOLO removes review for that chat’s eligible calls until the scope changes . | [Project tools and shells](#project-tools-and-shells) · [Run limits and deadlines](#run-limits-and-deadlines) |
| One configurable agent | Pipal receives enabled tools for research, writing, diagnostics, coding, and review. | Host enablement, workspace binding, and approvals govern access for parents and children. | [Agent instructions and host tools](#agent-instructions-and-host-tools) |

## Verifying changes

`pnpm dev` runs one `vite build` first, because the host refuses to start without `packages/web/build` and its `pipal-base-path.txt`, and then two watchers in parallel. Neither build passes `--base`, so `pnpm dev` serves the workspace at `/`. `vite build --watch --emptyOutDir=false` rebuilds that directory in place, including after a UI extension approval. There is no Vite dev server or hot module replacement, so reload the tab after a rebuild. `node --watch packages/server/src/main.ts`, run from the repository root, restarts the host when server or core source changes. Each restart drops every session and pending ChatGPT sign-in, so the browser asks you to sign in again. In passkey mode it also discards any unused setup or recovery code and writes a fresh one if one is due. [Workspace scripts](../package.json) · [Run locally](../README.md#run-locally)

| When changing | What to run and what it exercises |
| --- | --- |
| Package interfaces, HTTP behavior, configuration, or startup | `pnpm check` runs `tsc --noEmit` for core and server and `svelte-check` for web, then type-checks `tests/` and the test configs. `pnpm test` runs the package suites in `packages/*/test/` and the cross-package suites in `tests/`, including the crash suite and the UI extension installer test. It covers runtime behavior, HTTP and session boundaries, provider fixtures, extensions, and restoring a quiesced copy. `pnpm exec vitest run packages/server` repeats the server tests alone. [Runtime tests](../packages/core/test/runtime.test.ts) · [API tests](../packages/server/test/app.test.ts) · [Host tests](../packages/server/test/host.test.ts) |
| Attachments or PDF handling | Runtime tests cover attachment admission and a model change during preparation. API tests cover upload checks and limits. PDF tests cover text extraction, page rendering, and document limits. The browser suite covers retries by reference. [PDF tests](../packages/server/test/pdf.test.ts) |
| Pi versions, admission, tool replay, or delegation | `pnpm spike` reruns only the crash suite. Each case forks a worker that drives `createRuntime()` directly with Pi AI’s faux provider. A one-off routine sends the routine case’s prompt, and each other case submits two concurrent copies of one request. The driver kills the worker with SIGKILL during generation, a checkpointed tool, a delegated run, or after an external service acknowledged a write. A new process must settle the run without a client retry. It must return the original receipt for a repeated request and reject a changed one, and a routine must report one completed run. The tool case also checks that a second process cannot open the live store. These cases exercise process death on one machine. Power-loss durability requires separate testing. The host tests also cover direct bundled tool access and saved-chat upgrades. [Recovery tests](../tests/recovery.test.ts) · [Recovery worker](../tests/recovery-worker.ts) · [Pinned Pi baseline](adr-runtime.md#upstream-baseline) · [Host tests](../packages/server/test/host.test.ts) |
| Sign-in or passkeys | API tests cover token sign-in, the Origin rules, and sign-out. Passkey tests cover the passkey origin rule, setup bound to the origin and the ceremony cookie, expired challenges and codes, and a single claim of a setup code under concurrent verifications, with SimpleWebAuthn’s registration check mocked. The e2e passkey case below runs real ceremonies against a virtual authenticator. [API tests](../packages/server/test/app.test.ts) · [Passkey tests](../packages/server/test/passkeys.test.ts) |
| Host tools, project tools, or shells | Project tool tests use the faux provider to check the host reader’s tool set and host enablement, refused writes and paths into storage or outside the project, and ripgrep search. [Configuration tests](../packages/server/test/extension-config.test.ts) check the extension allowlist, the legacy shell alias, and the warning for obsolete PowerShell settings. The project shell and file tool tests mock the Docker CLI and run the real file worker in a temporary directory, covering the container flags, startup errors and cleanup, the queue, stops, timeouts, working directories, and Pi’s reader over the container. The isolated project tests put the real Docker tools behind the approval gate with a mocked engine, check that `read` skips it, and start without the tools when the engine, the volume, or the image is unavailable. Runtime tests use a test extension to cover the gate, YOLO, the paused deadline across a restart, the run limit while a run waits, hidden characters, stale requests, and a specialist’s request. Diagnostics tests cover the probes. [Project tool tests](../packages/server/test/coding.test.ts) · [Project shell tests](../packages/server/test/project-shell.test.ts) · [File tool tests](../packages/server/test/project-coding.test.ts) · [Isolated project tests](../packages/server/test/isolated-project.test.ts) · [Diagnostics tests](../packages/server/test/system-diagnostics.test.ts) · [Host tests](../packages/server/test/host.test.ts) · [Runtime tests](../packages/core/test/runtime.test.ts) |
| Browser flows, UI extensions, or the stream contract | `pnpm build` followed by `pnpm test:e2e` runs Playwright in desktop Chromium and a mobile Pixel 7 profile. Each test reads the build’s base path from `packages/web/build/pipal-base-path.txt` and starts its own host on a free port with a temporary data directory. `chat.spec.ts` and `passkeys.spec.ts` spawn `main.ts`, wait for `/healthz` under that path, and sign in with the generated token or a virtual authenticator. `artifacts.spec.ts` and `workspace.spec.ts` use `withBrowserHost()` from [browser-host.ts](../packages/server/test/fixtures/browser-host.ts), which runs `createRuntime()` and `createApp()` in the Playwright process with the faux provider, agent settings and extensions, and a fixed token, without `main.ts` or a `/healthz` wait. After `pnpm build --base=/ai/`, the same suite runs under `/ai/`. The host serves `packages/web/build`, the same directory a running `pnpm dev` rewrites. Chromium needs a one-time `pnpm exec playwright install chromium --only-shell`. Cases include reconnects, attachment retries, delegate transcripts, live Bash output, sandboxed web artifacts and a specialist’s artifact revised from its parent, workspace approvals, YOLO, hidden characters, stale requests, and a specialist’s approval in its parent chat, paging while streaming, and routines, including a one-off delivered while no browser is open. The passkey case restarts its host twice, the second time with `PIPAL_PASSKEY_RECOVERY=1`, and drives Chromium’s virtual authenticator over CDP through setup, sign-in, adding a backup key, removing the key that signed in, and recovery from a second page. [Browser tests](../tests/browser/chat.spec.ts) · [Artifact browser test](../tests/browser/artifacts.spec.ts) · [Workspace approval browser test](../tests/browser/workspace.spec.ts) · [Passkey browser test](../tests/browser/passkeys.spec.ts) · [Verification setup](../README.md#verification) |

## Where to change what

| Change | Files to touch | Tests that cover it |
| --- | --- | --- |
| A model provider | In `modelRegistry()` in [models.ts](../packages/core/src/models.ts), register the Pi AI provider with `models.setProvider()`, limit `getModels` and `getAllModels` to the configured IDs, require its key from the environment, and wrap it with `withHostedSearch()`. Extend `recordedModel()` so saved chats keep prices and context windows. Add a `runtime.<name>_model` key to the strict schema in [config.ts](../packages/server/src/config.ts) and return it under its `ModelRegistryOptions` name, because `start()` spreads the configuration into `createRuntime()`. | [chatgpt.test.ts](../packages/core/test/chatgpt.test.ts), [host.test.ts](../packages/server/test/host.test.ts), [openai.test.ts](../packages/server/test/openai.test.ts), and the e2e “conversation settings” case |
| A hosted-search adapter | Subclass `HostedSearchAdapter` in [hosted-search-adapter.ts](../packages/core/src/hosted-search-adapter.ts) with `toolType`, `shouldAddTool()`, and `observe()`, recording calls through `setCall()` and sources through `cite()`. Select it in `hostedSearchAdapter()` in [hosted-search-capabilities.ts](../packages/core/src/hosted-search-capabilities.ts) by provider, API, and model ID. | [hosted-search-capabilities.test.ts](../packages/core/test/hosted-search-capabilities.test.ts), an adapter test like [responses-search.test.ts](../packages/core/test/responses-search.test.ts), the saved-metadata case in [runtime.test.ts](../packages/core/test/runtime.test.ts), and the e2e live search case |
| A built-in host extension or tool | Define it with Pi Durable’s `defineExtension()` and `defineTool()`, in core like [workspace.ts](../packages/core/src/workspace.ts) or in the server like [system-diagnostics.ts](../packages/server/src/system-diagnostics.ts). Register it in `start()` in [main.ts](../packages/server/src/main.ts), add its name to `builtins` in config.ts, decide whether it joins the default list in `loadConfig()`, which leaves project access opt-in. The agent receives host-enabled tools automatically. Set `replay: 'safe'` only when a rerun is harmless. | [host.test.ts](../packages/server/test/host.test.ts), the grant cases in [runtime.test.ts](../packages/core/test/runtime.test.ts), a tool test like [workspace.test.ts](../packages/core/test/workspace.test.ts) or [coding.test.ts](../packages/server/test/coding.test.ts), and `pnpm spike` for replay |
| A project file tool or path rule | Path rules belong to `codingEnvironment()` in [coding-environment.ts](../packages/server/src/coding-environment.ts), `ls`, `find`, and `grep` to `codingSearch()` in [coding-search.ts](../packages/server/src/coding-search.ts), and the extension to `createProjectReadExtension()` in [coding.ts](../packages/server/src/coding.ts). | [coding.test.ts](../packages/server/test/coding.test.ts) |
| Developer workspace | The location catalog handles Settings, probes and tool routing. The persistent runner handles local and SSH operations. The offline runner manages Docker containers and volumes. [Location catalog](../packages/server/src/workspace-locations.ts) · [Persistent runner](../packages/server/src/development-workspace.ts) · [Offline runner](../packages/server/src/project-shell.ts) |
| Workspace approvals or YOLO | The gate is in the grant wrapper in [index.ts](../packages/core/src/index.ts), along with `approveWorkspace()`, the deadline and concurrency handling of waiting runs, and the YOLO rules in `create()`, `patch()`, and the delegate setup. [workspace-approval.ts](../packages/core/src/workspace-approval.ts) defines the decision signal, the park keys, and the argument display, `snapshot()` in [view.ts](../packages/core/src/view.ts) projects requests into `liveTools`, a delegated child’s into its parent’s `delegations` list, and [WorkspaceApproval.svelte](../packages/web/src/lib/WorkspaceApproval.svelte) renders the card and sends its park with the decision. | The approval cases in [runtime.test.ts](../packages/core/test/runtime.test.ts), [workspace-approval.test.ts](../packages/core/test/workspace-approval.test.ts), [isolated-project.test.ts](../packages/server/test/isolated-project.test.ts), [approval-text.test.ts](../packages/web/test/approval-text.test.ts), and [workspace.spec.ts](../tests/browser/workspace.spec.ts) |
| Web artifacts | The tools, the entry and document kinds, and the delegation-tree lookup are in [web-artifacts.ts](../packages/core/src/web-artifacts.ts). Card messages come from `messages()` in view.ts, the preview and download routes and the preview policy from [app.ts](../packages/server/src/app.ts), and the card from [WebArtifact.svelte](../packages/web/src/lib/WebArtifact.svelte). | The artifact cases in [runtime.test.ts](../packages/core/test/runtime.test.ts) and [app.test.ts](../packages/server/test/app.test.ts), and [artifacts.spec.ts](../tests/browser/artifacts.spec.ts) |
| Routines | Storage, the alarm task, and dispatch are in [routines.ts](../packages/core/src/routines.ts), calendar rules and the wall-clock timer in [routine-schedule.ts](../packages/core/src/routine-schedule.ts), and the admission of a scheduled prompt in `prepareRoutineAdmission()` in [index.ts](../packages/core/src/index.ts). The routes are in [app.ts](../packages/server/src/app.ts), and the dialog is [Routines.svelte](../packages/web/src/lib/Routines.svelte) with [RoutineEditor.svelte](../packages/web/src/lib/RoutineEditor.svelte). | [routine-schedule.test.ts](../packages/core/test/routine-schedule.test.ts), the routine cases in [runtime.test.ts](../packages/core/test/runtime.test.ts) and [app.test.ts](../packages/server/test/app.test.ts), the routine crash case in `pnpm spike`, and the routine cases in [chat.spec.ts](../tests/browser/chat.spec.ts) |
| Delegation | Authorization and inherited child setup live in [index.ts](../packages/core/src/index.ts); durable supervisors and control tools live in [workers.ts](../packages/core/src/workers.ts). [chat.md](../agents/chat.md) explains task scoping and result collection. | Core delegation tests, browser task flows, and the crash suite |
| Sign-in or passkeys | Sessions, their credential binding, and revocation are in `sessions()` in [auth.ts](../packages/server/src/auth.ts). Passkey routes, ceremonies, and their limits are in `mountPasskeys()` in [passkeys.ts](../packages/server/src/passkeys.ts), and the schema, hostname binding, and codes in `openPasskeyStore()` in [passkey-store.ts](../packages/server/src/passkey-store.ts). A passkey sign-in route that needs no session goes in `publicPosts`, which the `/api/*` middleware consults through `isPublicPasskeyPost()` in passkey mode. Token mode’s only public POST, `/session`, is hard-coded in that middleware. The browser side is [Access.svelte](../packages/web/src/lib/Access.svelte), [Passkeys.svelte](../packages/web/src/lib/Passkeys.svelte), and [passkey.ts](../packages/web/src/lib/passkey.ts). | [passkeys.test.ts](../packages/server/test/passkeys.test.ts), [app.test.ts](../packages/server/test/app.test.ts), and [passkeys.spec.ts](../tests/browser/passkeys.spec.ts) |
| A custom host tool | No Pipal change: write a module and enable it in TOML, as [Custom tool extensions](server.md#custom-tool-extensions) and [Give a host tool its own database](customization.md#give-a-host-tool-its-own-database) describe. | The module cases in [host.test.ts](../packages/server/test/host.test.ts) |
| Agent settings | Update `AgentConfig` or `AgentInfo` in [contracts.ts](../packages/core/src/contracts.ts) and their runtime use in [index.ts](../packages/core/src/index.ts). Instructions load through [agent.ts](../packages/core/src/agent.ts). | Agent loader, runtime, and host tests |
| An HTTP route | Add the handler to `createApp()` in [app.ts](../packages/server/src/app.ts) on `api`, the `/api/v1` sub-app under the base path, before the `/api/*` 404 fallback, with a `strictObject` schema read through `body()` from [request.ts](../packages/server/src/request.ts). The app-wide middleware already applies the Host rule, and the `/api/*` middleware applies the Origin, session, and body-limit rules. A route that must work without a session needs a place in that middleware’s public check. Put semantic checks in the runtime as `RuntimeError`, shared JSON types in contracts.ts, and the route in [HTTP interface](server.md#http-interface). | [app.test.ts](../packages/server/test/app.test.ts), and the e2e suite for client use |
| A snapshot field | Add it to `ConversationSnapshot` in contracts.ts and derive it in `snapshot()` in [view.ts](../packages/core/src/view.ts), or in `readSnapshot()` in index.ts when it needs Pi reads. Every update resends it, so keep it small. An incompatible change needs a new SSE `version`, which the bundled client refuses. | [runtime.test.ts](../packages/core/test/runtime.test.ts), [app.test.ts](../packages/server/test/app.test.ts), [chat.spec.ts](../tests/browser/chat.spec.ts) |
| A UI command or slot | A built-in command goes in `builtInActions` in [App.svelte](../packages/web/src/App.svelte), which also reserves its name. An extension command needs no Pipal change, as [Write your first UI command](customization.md#write-your-first-ui-command) describes. A new slot needs an entry in `slots` in [load-ui-extensions.ts](../packages/web/src/lib/load-ui-extensions.ts), a field on `UiExtension` and `UiRegistry`, and an `ExtensionSlot` in App.svelte. | [load-ui-extensions.test.ts](../packages/web/test/load-ui-extensions.test.ts), [ui-extension-install.test.ts](../tests/ui-extension-install.test.ts), and the e2e extension and slash-command cases |
| A theme | Add a CSS file under `themes/light/` or `themes/dark/` in an enabled UI extension, as [Add a theme](customization.md#add-a-theme) describes. The `pipal-themes` plugin and the pre-paint script pick it up at build time. | The e2e appearance case |
