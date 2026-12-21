# Running Pipal

From the repository root, run `pnpm build` followed by `pnpm start`. Open the `url` printed by the server (default `http://127.0.0.1:8080/`). At first startup Pipal generates a 256-bit access token in `data/access-token`. Read it locally and paste it into the sign-in field. The startup log gives the file path. Treat the token as a password.

The web build writes Brotli and gzip sidecar files for JavaScript, CSS and HTML assets of at least 1 KiB. Vite uses Brotli quality 4 in watch mode for faster rebuilds and quality 11 for one-off builds. The server negotiates precompressed files when available. Hashed assets are cached as immutable, and other static files use `no-cache`. The model catalog, chat list, search results, chat snapshots and history pages support gzip or deflate for responses of at least 1 KiB. API responses use `no-store`. Event streams stay uncompressed.

## Startup cache

On supported POSIX hosts other than macOS, `pnpm start` and the local development watcher enable Node’s compile cache in `~/.cache/pipal-node` before loading the server. Pipal checks the directory ancestry and requires the cache and version directories to have mode `0700` and belong to the effective user. Existing files in each version directory must be singly linked regular files owned by the effective user, with group and other write permissions disabled. Pipal starts without the automatic cache if these checks fail or the path is unavailable.

macOS skips the automatic cache because directory modes alone cannot establish write access when extended ACLs are present. On any host, set `NODE_COMPILE_CACHE` to an operator-provisioned directory to let Node use it directly. Set `NODE_DISABLE_COMPILE_CACHE=1` to disable caching. You can delete the cache while the server is stopped.

`pnpm build` produces the server and browser bundles. Stop the host before a full rebuild because it can still request files from the previous build. For a UI-only update, rebuild [just the web client](customization.md) and reload. Keep the checkout and installed dependencies available. The server loads worker files from source. If you enable a custom host module listed in `[extensions.modules]`, Pipal runs the source server so the modules share its Pi registries.

The systemd unit sets `NODE_ENV=production` and supplies its own cache directory. With that environment, `node packages/server/src/main.ts` runs the same bundle as `pnpm start`. For development, `node packages/server/src/start.mjs` always runs the source server. [Linux deployment](deployment.md)

## Sign in with a passkey

Enable passkey mode in `config.toml`:

```toml
[server]
auth = "passkey"
origin = "http://localhost:8080"
```

Set `origin` to the HTTPS origin for remote access, such as `https://home.example.com`. Local HTTP requires the `localhost` hostname. Keep the hostname stable because it determines where your passkeys can be used. The access token is accepted only with `server.auth = "token"`, the default mode.

1. Start Pipal and open the workspace URL. Read the setup code from `data/passkeys/setup-code` on the host. The startup log prints the file path. The code expires ten minutes after startup and enrolls one passkey. Restart to generate a fresh setup code if it expired before enrollment.
2. Enter the code, name the passkey, and approve creation in your browser or password manager. Each sign-in requires user verification by the authenticator, such as a fingerprint or PIN.
3. Open **Settings → Account → Passkeys** and add a backup using a separate password manager or security key. Adding or removing a passkey requires a fresh check with an enrolled key. Pipal prevents removal of the last passkey. Removing a key ends any sessions created with it.

To recover when you lose access to every passkey, stop Pipal and start it once with `PIPAL_PASSKEY_RECOVERY=1 pnpm start`. Open the workspace URL in a signed-out browser and choose **Recover with a code**. Read `data/passkeys/recovery-code` on the host and use it within ten minutes to enroll a new key. Successful recovery ends all existing sessions. Remove lost keys in Settings, then start Pipal normally without the recovery setting. [Recovery under systemd](deployment.md#enable-https-and-sign-in)

Keep `data/passkeys/` private and back it up with the data directory. Credentials and their public keys live in `data/passkeys/auth.sqlite`. Browser sessions expire after 12 hours or on restart. To move to a different hostname, stop Pipal, move `data/passkeys/` to a private backup location, update `server.origin` and start Pipal to enroll a new key for that hostname.

## Connect ChatGPT

1. Unlock your Pipal workspace. Open **Settings** in the sidebar and choose **Connect ChatGPT**, or enter `/login` in the composer. Start sign-in and follow the link to OpenAI.
2. Choose your ChatGPT account and workspace and review the request to use your plan. OpenAI handles authentication and consent.
3. If the new tab says **Authentication successful**, return to Pipal. If it says **This site can’t be reached**, copy the entire address from the address bar. In the original Pipal tab, paste it into **Return link**. Pipal finishes sign-in automatically. The link contains a one-time code for that workspace. If the attempt has expired, start again and use the new link.
4. Once Pipal shows **Connected**, Pipal uses the connected model automatically in a new chat. In an existing conversation, select it in the composer.

If your personal plan supports credits, you can let Pipal keep working after your included usage runs out. In [ChatGPT usage settings](https://chatgpt.com/settings/usage), review automatic purchases first. Then allow apps to use credits and set this app’s weekly limit to 100%. The permission applies across participating apps. A lower limit keeps that app from using credits. OpenAI enforces these settings and any workspace limits. Pipal never switches to API billing on its own. [How OpenAI handles app usage and credits](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites)

The model picker includes the visible chat models that your ChatGPT account and the installed [Pi](https://github.com/earendil-works/pi) catalog both support. [OpenAI model discovery](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)

[Pi AI](https://github.com/earendil-works/pi/tree/23b38e60d3506a7fefc2b31db65e680f4d7a8350/packages/ai)’s OpenAI provider runs the browser authorization flow on the Pipal host and refreshes the saved credential as needed. For a browser on that machine, OpenAI redirects to Pi’s temporary listener at `http://127.0.0.1:1455/auth/callback`. If another application already owns port 1455, finish its login or release the port and retry. [Pi AI OAuth providers](https://github.com/earendil-works/pi/blob/23b38e60d3506a7fefc2b31db65e680f4d7a8350/packages/ai/README.md#oauth-providers)

Choose **Disconnect from Pipal** to remove the saved tokens and [end the OpenAI session](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions). If Pipal can’t confirm sign-out, remove Pipal from your connections in ChatGPT Settings.

Pipal remembers the connection number and account details on the host so you can sign in again. Pick a saved connection, choose **Use a different account**, or select **Forget connection** to remove a saved registration from this host. One plan is active at a time, including for routines that use ChatGPT.

Pipal sign-in controls access to your workspace. Connecting ChatGPT authorizes model requests for this single-user server. Anyone with workspace access can use the connected account’s allowance. OpenAI handles eligibility and lets you review or revoke Pipal’s access in ChatGPT settings. [Sign in with ChatGPT](https://developers.openai.com/siwc/quickstart)

## Configuration

Copy `config.example.toml` to `config.toml` to override the defaults. Set `PIPAL_CONFIG` to select a different file. Relative paths resolve from the configuration directory. An explicitly selected missing configuration file is an error. Restart to apply changes.

Pipal starts with routines, delegation, diagnostics, web artifacts, a clock, hosted web search, public URL reading and fallback search, plus coding and Bash tools that require workspace setup. Use `extensions.add` to add tools, custom modules, or MCP servers without copying that list. Use `extensions.disabled` to opt out of named defaults. A name cannot appear in both `add` and `disabled`. This mode inherits new defaults when Pipal is upgraded. Module paths and MCP configuration alone do not enable those capabilities; select their names in `add`.

Shade Notes (`shade`) is also enabled by default. Its HTTP API serves one notebook to all signed-in clients on the instance. It adds no model tools. Put `"shade"` in `extensions.disabled` and restart to disable the API. Reload the browser to hide Notes while keeping Shade’s welcome screen and palettes. Disabling Shade in **Settings → Extensions** affects only that browser. Both settings preserve `<storage.data_dir>/extensions/shade/notes.sqlite`. [Migrate a pinned installation](../packages/web/src/extensions/shade/README.md#migrate-a-standalone-installation)

For a strict allowlist, `extensions.enabled` still replaces all defaults; `enabled = []` enables none. It cannot be combined with `add` or `disabled`, even if a list is empty. Startup warns that a strict list does not inherit future default capabilities. Existing lists retain exactly their previous grants.

To migrate an existing allowlist, first review which omissions were intentional. Put non-default extensions in `add`, put default extensions you intentionally excluded in `disabled`, then remove `enabled`. Keeping `enabled` is appropriate when every future capability must be approved explicitly. Do not simply delete an allowlist that encodes access restrictions. The defaults are listed in the [host extension table](architecture.md#host-extensions).

Instructions load from the plain Markdown path in `[agent] instructions`, defaulting to `agents/chat.md`.

Pipal uses `pipal.workspace` when it is enabled with a dedicated `extensions.workspace_root`. Pipal with this extension enabled can list a directory, search recursively for case-sensitive literal text, and read individual UTF-8 files up to 16 KiB. Listing and search skip dotfiles, dot directories and any file the reader rejects, such as one over 16 KiB or a binary file. They report when a scan or its results were truncated. Supply a narrower relative directory to focus the scan.

`top_processes` ranks up to ten visible processes by resident memory or CPU on macOS, Linux, and Windows. `system_overview` reports physical memory, CPU count, uptime, and root volume capacity. `service_status` looks up a named launchd job on macOS or a systemd unit on Linux. `listening_port` checks one local TCP port and reports the process owners visible to the server account. It uses `lsof` on macOS, `ss` on Linux, and PowerShell on Windows. Use `service_logs` with a systemd unit on Linux or an executable name for the last five minutes of unified logs on macOS. Log results enter the model context and chat history.

Add `"codemode"` to let Pipal combine the default diagnostics tools and filter results in sandboxed JavaScript:

```toml
[extensions]
add = ["codemode"]
```

Restart, select a tool-capable model, and ask for overall memory and the three processes using the most RAM. The direct diagnostics tools are also available. Existing conversations pick up the host’s enabled tools on the next message. Remove `"codemode"` and restart to turn it off. Pi exposes approval-gated project actions and delegation only as direct model calls.

Pipal can search through a compatible model provider with `pipal.web-search`, which is enabled by default. Put it in `extensions.disabled` to turn hosted search off. The provider receives the queries. Compaction runs without this grant.

The independent `pipal.public-web` extension is also enabled by default. Its `read_url` tool sends public page URLs to Jina Reader for Markdown extraction. Its `search_public_web` tool sends queries to Exa and returns titles, URLs, excerpts and any publication dates Exa supplies in ISO format. Both services use keyless access and are subject to provider rate limits. These tools run outside the project, so the Docker workspace shell stays offline.

Both tools keep their JSON output within Pi’s 50 KiB limit. Pipal marks shortened pages and excerpts with `truncated: true`. If the full search results exceed the limit, Pipal keeps the highest-ranked results that fit and sets the same flag on the list.

Pipal selects the search backend for each model request. When the model and request settings support hosted search, Pipal withholds Exa. A hosted search error does not resend the query to Exa. For models or settings without hosted search, Pipal offers Exa.

The model decides whether to call `read_url`. The default instructions reserve it for page content that existing results and the provider’s built-in tools cannot supply. Pipal sends a URL to Jina Reader only when the tool runs. To use Exa even on compatible models, disable `pipal.web-search`. To turn off both Exa and Jina Reader, disable `pipal.public-web`. Restart after changing the extension list.

The default `pipal.clock` extension supplies current UTC time so Pipal can calculate date windows without relying on model knowledge.

Exa’s keyless endpoint requires a direct IPv4 connection. IPv6 and proxies can receive HTTP 403. [Exa MCP troubleshooting](https://exa.ai/docs/get-started/exa-mcp#troubleshooting)

The server listens on IPv4 or IPv6 loopback. For a public HTTPS URL, use a reverse proxy and set `server.origin` to the exact HTTPS origin. Run `pnpm build --base=/ai/` to mount the UI and API under `/ai/`, and have the proxy preserve that path. Forwarded identity and protocol headers have no role in application authentication. [Linux deployment with Caddy and systemd](deployment.md)

For access over a tailnet, keep the loopback listener, restrict access through your tailnet policy and run Tailscale Serve on the same host. For the default port and a root build, the proxy target is `tailscale serve --bg http://127.0.0.1:8080`. Set `server.origin` to the exact HTTPS origin from Serve and restart Pipal before signing in there. [Tailscale Serve reference](https://tailscale.com/docs/reference/tailscale-cli/serve)

### API models

Set the keys in the server process environment. Under `[runtime]` in `config.toml`, list only the models you want to offer. Each signed-in user can spend the configured account’s balance. A chat’s next reply can send earlier messages, attachments and tool results to the selected provider. Where available, scheduled prompts use the chat’s current model too.

```toml
[runtime]
api_models = [
  "anthropic/claude-sonnet-4-6",
  "google/gemini-3.5-flash",
  "opencode-go/kimi-k3",
  "openrouter/anthropic/claude-sonnet-4.6",
]
```

| Provider | Server environment | Model ID |
| --- | --- | --- |
| [Anthropic API](https://platform.claude.com/docs/en/manage-claude/authentication) | `ANTHROPIC_API_KEY` | Prefix a Claude API model ID with `anthropic/`. Use a Console API key. |
| [Gemini API](https://aistudio.google.com/docs/api-key) | `GEMINI_API_KEY` | Prefix a chat model ID with `google/`. [Deep Research](https://aistudio.google.com/docs/deep-research) needs a different API. |
| [OpenCode Go](https://opencode.ai/docs/console/harnesses/pi/) | `OPENCODE_API_KEY` | Use a personal Console key on a paid Go plan and prefix the model ID with `opencode-go/`. |
| [OpenRouter](https://openrouter.ai/docs/quickstart) | `OPENROUTER_API_KEY` | Prefix the complete model slug with `openrouter/`, including its publisher. |

Restart Pipal and open **Runtime** in the composer. Startup checks the IDs against the installed Pi catalog and requires each selected provider’s key. The provider verifies access when you send a request. A key alone never enables a model. Keep client subscription tokens out of these settings.

Select [OpenCode Go](https://opencode.ai/docs/console/go/) in **Runtime** for a chat you start yourself. Use it only with your own account. Choose **Check usage** for [plan limits and local reset times](https://opencode.ai/docs/console/go/#usage). Pause active routines before switching. Go chats use local titles and exclude scheduling, delegation and automated Telegram replies. If the server restarts during a reply, choose **Resume** to continue it. Turn off **Use balance** in OpenCode Console to prevent charges beyond your allowance.

Pipal uses a Gemini API key. Google limits [direct AI Ultra sign-in](https://aistudio.google.com/docs/google-ai-plan-in-other-apps) to listed apps. Pipal does not run the separate [Antigravity agent](https://antigravity.google/terms/) or accept its credentials.

Follow the [Gemini API terms](https://aistudio.google.com/docs/terms) for adult professional or business use in supported regions. Serving users in the EEA, Switzerland or the UK requires paid services. Keep sensitive, personal and confidential data out of unpaid requests.

For API-key access with OpenAI Platform billing, set `runtime.openai_model` to its Pi AI catalog ID and supply `OPENAI_API_KEY` in the host process environment. The browser lists the configured model in place of ChatGPT models. While `runtime.openai_model` is set, ChatGPT sign-in is unavailable and a saved connection goes unused. A conversation can select it explicitly. Keep secrets out of instruction files and TOML.

To use DeepSeek, set `deepseek_model = "deepseek-flash"` under `[runtime]` and supply `DEEPSEEK_API_KEY` in the host process environment. After restarting, select DeepSeek in the composer. This configuration works alongside ChatGPT sign-in or an OpenAI API-key model. DeepSeek Flash supports hosted web search through Pi’s Chat Completions adapter. Pipal also accepts `deepseek-v4-pro` for chat, with hosted search disabled on that model. [DeepSeek web tools](https://api-docs.deepseek.com/guides/web_tools/)

For new chats, Pipal prefers the connected ChatGPT model, then the configured OpenAI or DeepSeek model, then the first non-Go entry in `api_models`. Without any of these, it uses Local echo. Changing the default leaves existing chats and populated drafts on their selected models. Choose a replacement in Runtime if a model becomes unavailable. When an existing chat would move to another remote provider, review the destination and confirm the switch. Choosing Local echo keeps subsequent replies on the host.

### Parallel delegation

`pipal.delegate` is enabled by default. Put it in `extensions.disabled` to turn delegation off. Each `delegate({task})` call starts a durable child agent and immediately returns its ID. The parent can continue its work and launch other independent tasks. Research and writing tasks need no development workspace.

Children receive the explicit assignment rather than the parent transcript. They inherit its selected model, thinking level, allowed tools, workspace binding, and applicable approval mode. Give each child enough context, clear constraints, and an expected result. Avoid overlapping writes in their shared workspace. Delegation is one level deep, with bounded active tasks.

Use `delegation_status({id})` to inspect progress, `wait_delegate({id,seconds?})` to collect a result, `continue_delegate({id,task})` for a follow-up, and `cancel_delegate({id})` to cancel. Waiting parks durably and completion wakes it promptly. A timed wait or **Stop response** leaves the child running. After a stop, the parent shows counts of delegated tasks still running, waiting for approval or stopping. Choose **Cancel** on a task to stop that assignment. Neither control undoes completed actions or stops detached jobs. The UI lists task states, transcripts, artifacts, approvals, and cancellation controls in the parent chat. Child tasks have independent `runtime.worker_timeout_ms` and `runtime.worker_max_turns` budgets. Restart recovery reuses saved children and submission IDs.

Restart after changing host configuration or agent instructions. Existing chats refresh their instructions and enabled tools on the next accepted message while retaining their selected model and thinking level. [Customize the agent](customization.md#extend-what-the-model-can-do)



## Web artifacts

Pipal can publish a self-contained HTML document up to 64 KiB. Ask for a widget or interactive demo using a tool-capable model. Select **Open preview** to run its inline JavaScript and CSS in a sandboxed iframe with an opaque origin. **Download HTML** saves the original source under the artifact's title, with an ASCII fallback name for browsers that need one. Asking for a revision publishes a new version with a reference to the previous artifact.

The preview has no storage (localStorage, sessionStorage, IndexedDB, cookies) and no navigation or popups, and its Content Security Policy blocks fetch, XHR, WebSocket, beacons and external subresources. Inline scripts and styles, eval, WebAssembly, forms handled in JavaScript, alert/confirm/prompt, and data: or blob: images, media and workers work. The preview card warns about WebRTC before loading the frame. Opening downloaded HTML separately runs it outside this policy. The policy cannot stop WebRTC, so a preview's scripts can still open STUN or TURN connections to any host. Such a connection can carry data from the artifact, or text typed into the preview, and reveals the browser's IP address to that host.

A delegated specialist's artifacts appear with its result in the parent conversation. Every conversation in that delegation tree, the top-level chat and the specialists it delegated to, can read and revise them. Other conversations get not found.

`pipal.web-artifacts` is on by default for local and remote origins. Put it in `extensions.disabled` to turn its tools off. Saved conversations gain the tools on their next message after restart. Published versions are entries in `durable.sqlite` and are included in a quiesced backup.

## Project tools and shells

With `pipal.coding` enabled for a workspace, Pipal can attach an existing project file with `publish_file({path})`. **Download file** saves the exact bytes and filename captured at publication. Pass the earlier file’s artifact ID in `revises` to show **Download updated file** for a correction. Each version stays available after edits or deletion of the workspace copy. The project file limit is 512 KiB.

Enable **This machine** or **SSH machine** in **Settings → Workspace** to install dependencies and run detached services across chats. Settings shows the account and folder for each location. On this machine, Bash runs as the Pipal service user and can read that account’s files, including its chat database and saved model login. Local shell approvals and the YOLO setting explain this access. Foreground commands and background jobs inherit only [selected environment variables](deployment.md#run-projects-on-the-pipal-host). Set other build variables in the project or command. An SSH workspace runs under the configured development account. The first send in a new chat binds its location and project. Its workers inherit both. The **Docker** option runs each shell command in a fresh container with network access disabled. Project files persist on a volume. [Workspace deployment](deployment.md#configure-a-developer-workspace)

Use the workspace button beside the chat title to change locations in an idle chat. Choose an enabled location or **No workspace**, review the destination and click **Switch workspace**. Wait for running replies and delegated tasks to finish or stop them first. Switching clears YOLO and the option to resume an interrupted reply. Send a new message to continue. Files stay on the original machine or Docker volume. Background jobs keep running there.

On **This machine**, ask Pipal to run a build or test in the background and give you its job ID. `bash_background` starts an approved command and returns immediately. In any chat on the same project, ask to list recent jobs, check a job's status and latest output, or stop it. Starting and stopping use the chat's workspace approvals. Jobs have a one-hour lifetime by default and keep their last 16 KiB of output. Check the job ID for the exit code and whether the output was truncated. If a stop request is still pending, check the same ID for the final result. Restarting only the Pipal process leaves the job running. If the machine or its service manager terminates the job supervisor, Pipal reports the job as interrupted or lost and keeps the latest saved output. The supplied systemd unit stops its entire control group on a service restart. Disabling the local workspace blocks further job calls until it is enabled again. Use the account's service manager for services that need to survive a machine reboot. [systemd service shutdown](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html#KillMode=)

Project files are opt-in. Add `pipal.project-read` to `extensions.add`, put `pipal.coding` in `extensions.disabled` to avoid conflicting readers, and set `extensions.coding_root` to the host project you want Pipal to inspect. Choose a dedicated, visible directory for the files the model may read. Hidden entries are excluded except for `.gitignore`. `find` and `grep` require ripgrep on the server's PATH. Keep that directory under operator control. This extension reads the configured host directory. The host rejects enabling it alongside `pipal.coding`, because both define `read`.

The Docker workspace uses the default `pipal.coding` and `pipal.bash` extensions. Configure its backend without setting an extension list, then enable Docker in Settings. A strict `extensions.enabled` allowlist must include the project tools you want. Use a trusted Linux image on the selected engine with Node.js, `/bin/bash`, GNU `/usr/bin/timeout`, and the tools you plan to run. A plain local Docker volume writable by container UID/GID `1000:1000` provides a persistent workspace. It can be empty at setup. [Create a writable workspace and verify it from chat](deployment.md#configure-a-developer-workspace)

```toml
[extensions.project_shell]
image = "node:22-bookworm"
volume = "pipal-project"
allow_git_clone = true
```

Pipal runs the `docker` CLI as its service account, with the server's environment, so a variable such as `DOCKER_HOST` selects the engine. The account needs access to that engine, and on a rootful engine that access is equivalent to root: Pipal and every in-process host module could start a privileged container that controls the host. Use rootless Docker for the service account, or a dedicated engine or VM that holds only the project. [Docker rootless mode](https://docs.docker.com/engine/security/rootless/) · [Docker daemon attack surface](https://docs.docker.com/engine/security/#docker-daemon-attack-surface)

Restart after editing TOML. Enable **Docker** in Settings and select it in a new chat. Enabling the location checks the engine, volume and image. The first call cleans up containers from interrupted calls. If a probe fails, Settings shows the reason and lets you retry. Pipal pins the image ID and the volume’s identity. After rebuilding the image or recreating the volume, reopen the location and start a new chat.

The default extension list makes `pipal.bash` and `pipal.coding` available for opt-in. `extensions.disabled` can remove either capability before Settings grants access. If both are absent, Pipal ignores the Docker backend and logs a warning.

Each Docker shell command or file operation runs in a fresh container labeled `pipal.project=<volume>`, with a read-only root filesystem, no network, the project volume mounted at `/workspace`, at most 2 CPUs or the engine's CPU count if lower, 1 GiB of memory, 128 processes, and a 256 MiB `/tmp`. Calls for the project run one at a time across all conversations, in the order they arrive. A queued call waits for its turn, and **Stop response** cancels it.

| What you want to do | How to do it from Pipal |
| --- | --- |
| Find a package or read its documentation | Enable hosted search or the public-web tools. These return information to the chat. [Web access configuration](#configuration) |
| Check out a repository in `/workspace` | Enable `allow_git_clone` and ask Pipal to clone the repository URL into a new folder. |
| Install dependencies from a package registry | Start a **This machine** or **SSH machine** chat and check out the project there. To build in the Docker workspace, supply the dependencies in the image or project volume ahead of time. |

`allow_git_clone` defaults to `false`. Set it to `true` with `pipal.bash` to let Pipal clone a user-selected repository from chat. `git_clone` takes an HTTP(S) clone URL accessible without credentials and the name of a new folder under `/workspace`. It runs under the workspace approval policy. A separate networked Git process mounts only a fresh volume subdirectory. An offline operation publishes the finished checkout. Existing destinations are preserved. The image needs Git and the Docker CLI and engine need volume-subpath support (26 or newer). Changing the clone setting invalidates the previous workspace approval scope. [Deployment and chat verification](deployment.md#configure-a-developer-workspace)

Docker's local volume driver sets no size limit, so files that the project's commands write, such as dependencies, build output, or a runaway log, can grow until they fill the filesystem that holds the engine's data root. That is `/var/lib/docker` by default, or `~/.local/share/docker` for rootless Docker, and it is often the same disk as Pipal's data directory. On a full disk SQLite cannot commit, and a failed commit makes Pipal exit with a failure status. The supplied systemd unit restarts it. Free disk space before retrying. Set the engine's `data-root` to a dedicated filesystem, or give it a filesystem quota, and monitor its free space, for example with `df -h` and `docker system df -v`. [Docker daemon configuration](https://docs.docker.com/engine/daemon/)

`read` returns text, up to 2,000 lines or 50 KiB per call with a note on how to continue with `offset`, or a supported image. An offset past the end of the file is an error. `write` creates or replaces a UTF-8 text file. `edit` requires each match to occur exactly once in the original file. Overlapping changes, mixed line endings and standalone carriage returns fail the entire batch. Edits preserve the UTF-8 byte order mark and the file’s LF or CRLF line endings.

All three tools accept files up to 512 KiB and refuse paths inside `.git`, symbolic links, and files with several hard links. Bash also handles larger files and the project's normal build commands. A `working_dir` must already exist in the project, or the call fails with “No such project directory” and creates nothing. Errors from Docker or the file tools include the engine's or the container's message.

File publishing, edits, writes, Bash calls, clones, and stopping jobs wait for approval by default. `read` and `background_jobs` are available without approval. Review the proposed arguments in the transcript and choose **Approve** or **Deny**. Invisible and direction-changing characters in the arguments, such as bidirectional controls, zero-width characters, and non-ASCII spaces, appear as `\uXXXX` escapes, and the card warns when it shows any. A delegated specialist's request also appears in the parent chat, and the specialist's transcript row reads “waiting for approval”. A decision applies only to the request on the card you used. If the call has asked again since, for example after you approved a request made under an earlier project, Pipal refuses the decision with “This workspace request changed. Review the current request.” and the transcript shows the current request.

A request waits until you decide or cancel its owning run. The wait does not consume that conversation’s response budget. A top-level chat waiting for approval or a delegated result releases its ordinary run slot; an independent child retains its child-task slot until it settles. **Stop response** cancels a top-level request; use the task’s cancel control for a child. A request made under an earlier project, for example before a restart with a rebuilt image or a recreated volume, or for a tool that has since been disabled, stays visible with a note that it's out of date. Deny fails the call. Approve never runs it in the current project without a fresh approval: the call asks again for the current project, or fails if the tool is no longer enabled.

Enable **Start new chats in YOLO mode** in **Settings → Workspace** to approve these actions automatically in new chats with workspace access. **Runtime → Workspace approvals** lets you choose the approval mode for an individual chat. The composer shows a **YOLO** badge while it applies. Eligible specialists inherit the chat’s grant. Replacing its project, for example by rebuilding its Docker image or recreating its volume, requires a fresh opt-in.

The project shell streams combined stdout and stderr into the transcript and reports the exit code. Live output keeps the last 50 KiB or 2,000 lines, whichever limit is reached first. When Bash exits, the chat keeps the complete output if it fits. For larger logs the chat shows both ends, up to 4 KiB or 200 lines at the start and 12 KiB or 1,000 lines at the end, so the first error and final summary can both reach the model. Bash commands, including Git commands, default to a 60-second timeout and can request up to 3,600 seconds. The networked Git clone has a 3,600-second timeout and streams Git’s progress. While a command runs, it keeps its concurrency slot and uses its own time allowance. The affected conversation then continues with its remaining response time. Waiting in the project queue counts toward the response deadline. Pipal detects a timeout from the elapsed time, so a command that exits with code 124 on its own reports that exit code. **Stop response** interrupts the command and keeps its recorded output. Pi reports an interrupted command after a server restart, with any retained output.

If the response deadline arrives while Pipal is already streaming reply text, the run gets one finishing window equal to the configured response timeout, capped at 90 seconds. As a tool-using run approaches its turn limit, Pipal prompts the model to publish requested work while tools are still available and reserves a final reply for the outcome and remaining checks. After this reply, a turn-limit failure, a timeout, a provider failure with saved reply text, or **Stop response**, choose **Resume response** to continue in the same chat with a fresh budget. Pipal gives the model its previous tool results and the end of the interrupted reply. The existing workspace approval policy applies to any new command.

## MCP tools

Set `config = "mcp.json"` under `[mcp]` in `config.toml`. Pipal resolves the path relative to the TOML file. Put your Streamable HTTP endpoints in that JSON file.

```json
{
  "mcpServers": {
    "docs": {
      "url": "https://docs.example.com/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" },
      "protocol": "auto",
      "timeout": 30
    }
  }
}
```

Set `DOCS_TOKEN` in the host environment. Headers and timeout are optional. Use literal header values or environment references. Pipal rejects `!command` values and manages the MCP protocol and routing headers, including `Mcp-Method`, `Mcp-Name`, and `Mcp-Param-*`. Timeout is in seconds and defaults to 30, including connection setup. Add `"mcp.docs"` to `extensions.add`, then restart Pipal. Pipal receives enabled MCP tools automatically. MCP grants are off by default; defining `[mcp]` alone does not contact any servers. In strict mode, add the server to `extensions.enabled` instead.

Set `"protocol": "2026-07-28"` on a server entry to use only the stateless revision, starting with `server/discover`. With `"auto"` or the field omitted, Pipal starts with `initialize` and tries stateless discovery if the server rejects it in a way Pi recognizes. The setting applies at startup and to each fresh client used for a tool call. [Pi 1.10 MCP protocol versions](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/mcp.md#protocol-versions)

Pipal discovers the complete tool catalog of each selected server at startup. Discovery has a five-second deadline per server, shortened by a lower configured timeout, and accepts catalogs of up to 128 tools. If discovery fails, the host logs a warning and that server offers zero tools until the next restart. A server entry with `"enabled": false` is skipped.

With `exposure` omitted, Pipal offers small catalogs directly. At 24 KiB or more of serialized tool names, descriptions and parameter schemas per server, Pipal names the connector in the prompt and offers `tool_search`. Matching tools become available on the next model call and stay available in that conversation branch. Set `"exposure": "direct"` on a server to offer its tools immediately. Pipal also uses direct exposure if another enabled extension already provides `tool_search` or uses the extension name `tool-search`. Tool names retain their stable `mcp__` prefix.

Pipal rejects `toolExposure`, OAuth configuration, and stdio for selected servers. Each call opens a fresh client. A stateless client lists tools within the call deadline so Pi can generate routing headers from the server's `x-mcp-header` annotations. An interrupted call is never automatically replayed.

With `[mcp]` configured, the `mcp.` extension prefix is reserved for MCP servers.

## Custom tool extensions

A host extension adds tools that a model can call. Pipal already supplies a built-in UTC clock; use the [example UTC clock module](../examples/tools/clock.mjs) as a starting point. Its default export has a stable `name` and a `tools` array. Each tool supplies a name, description, JSON Schema `parameters`, and an async `execute(args, api, context)` function. Pi validates model arguments against the schema before calling the function. Return `{ output: [{ type: 'text', text: 'your result' }] }` for a text result. A module that stores data can default-export a function that receives its own directory under the data directory. [Give a host tool its own database](customization.md#give-a-host-tool-its-own-database)

1. Register the local module in your TOML file and select its name in `extensions.add`. This example disables the default `pipal.clock`, because the module supplies the same `current_time` tool.

   ```toml
   [extensions]
   add = ["example.clock"]
   disabled = ["pipal.clock"]

   [extensions.modules]
   "example.clock" = "./examples/tools/clock.mjs"
   ```

2. Pipal receives the enabled module automatically after restart.
3. Restart Pipal and use a new or existing conversation. Select a tool-capable model and ask for the current UTC time.

The host imports enabled modules at startup with the service user's privileges. Use operator-controlled paths. The TOML key must match the exported name. To disable a module, remove it from `extensions.add` (or your strict `extensions.enabled` list) and restart. Existing chats refresh offered tools on their next message.

## Routines

The browser sends its IANA timezone with each new message. The chat saves it as the default for local dates and times, including schedules such as “every morning at 9 AM”; an explicit timezone in the user’s request takes precedence. Each retry keeps the original timezone, and replaying an accepted request does not change the saved default. A later new message can update it after travel. Clients that omit it retain the chat’s saved default; without one, the agent asks when the timezone is unclear. Scheduled routines retain their own saved timezone.

The default `pipal.routines` extension lets the main chat manage its own routines. Delegated specialists cannot manage them. Include `pipal.routines` in an explicit `extensions.enabled` allowlist or use `extensions.disabled` to switch off the chat tools. Changes take effect for existing chats on their next message. With the tools off, Pipal offers a prompt and schedule for **Routines → New routine**. The web app and HTTP API still use the same scheduler. Jobs scheduled outside Pipal do not appear in Routines.

Use `create_routine` with a name, self-contained prompt and schedule. If an identical routine is already active in this chat with the same workspace and revision, the tool returns that routine. This includes routines you created manually. You can still create a separate copy in **Routines**.

Before changing a routine, take its ID and current revision from `list_routines`. Pass both to `update_routine`, `pause_routine` or `delete_routine`. The update tool accepts just the fields to change and keeps the rest. On hosts with service checks, set `condition` to `false` to remove a check. To resume a routine, call `pause_routine` with `paused` set to `false`.

The list tool returns up to eight routines at once. Tool results show a `promptPreview` for prompts longer than 256 characters. To read the stored text, call `list_routines` with `readPrompt` containing the routine’s ID and revision. If either operation returns `next`, use that object as the arguments for the next call. An edit between prompt pages invalidates the old revision. The web app and HTTP API still receive the full definitions.

Tool results include the next run in local time with its UTC offset and time zone (`nextRunLocal`), or `null` when no run is scheduled. Mutations record their result atomically with the routine and alarm, so recovering an interrupted tool call cannot create a duplicate or reapply a change.

A scheduled prompt keeps its original location and project, including when you later edit the schedule. After a workspace switch, these runs require manual approval for edits and commands. Approval cards identify the destination. If that workspace is unavailable, the run fails instead of using the new location. To move a schedule, pause it and create a replacement in the desired workspace.

A routine sends a named text prompt to an existing top-level conversation. For example, post the following definition to `/api/v1/conversations/:id/routines` to run a weekday report at 9 AM in Kolkata.

```json
{
  "name": "Morning system report",
  "prompt": "Summarize disk and memory usage.",
  "schedule": { "kind": "cron", "expression": "0 9 * * 1-5", "timezone": "Asia/Kolkata" }
}
```

For a one-off, use a schedule such as `{"kind":"once","localTime":"2027-06-04T09:00","timezone":"Europe/London"}`. The local time must be in the future and identify one instant in the named timezone. The preview flags a local time skipped by a clock change. If the time occurs twice, the preview shows both UTC instants so you can switch the timezone to UTC and choose one. Cron schedules use five numeric fields in minute, hour, day-of-month, month, day-of-week order. They support wildcards, nonoverlapping lists, ranges and steps. Sunday is 0 or 7. When you specify both a day of the month and a weekday, either can match. The timezone must be an IANA name such as `Asia/Kolkata` or `UTC`. An ID outside the IANA database, such as `BST`, gets HTTP 400. Calendar calculations use the routine's timezone on the server. A name takes 1–160 characters and a prompt up to 32,768. An expression or timezone takes up to 128. A chat holds up to 50 routines.

When clocks go back, a daily or weekly routine runs once at the first matching time. Schedules that cover every hour can run in both copies of a repeated hour. When clocks go forward, the first missing time in a restricted hour shifts by the size of the gap if it still falls on the same day before the next match. Check the preview for the next three runs.

Pi Durable wakes a background task when a routine is due. The host checks the wall clock at least once a minute, so a prompt that came due while the host machine slept runs soon after it wakes. If the host was offline or the chat was busy for several occurrences, it sends the most recent due prompt once. A routine that comes due while its chat runs waits for that run to end. One that finds the host at its concurrent-run limit tries again every 5 seconds. A run that waits for a workspace approval keeps its chat busy until the decision. A dispatched prompt has the same model, enabled tools, workspace approval gate and deadline as a manual message. **Stop response** applies to the current reply. Pause or delete a routine to cancel future occurrences. Archiving pauses all active routines in that chat. A restored chat needs an explicit resume. A paused one-off whose time has passed cannot resume, so edit its time instead.

The response gives the routine's `revision`, `state`, `nextRunAt` in Unix milliseconds, and `lastRun`. A one-off becomes `finished` when dispatched or when admission fails permanently. Its last run reports `running`, `waiting`, `completed`, `stopped`, or `failed`, with a transcript message ID when available. `waiting` means that the run waits for a workspace approval, in the chat or in a specialist it delegated to. Pipal reads it from the chat's live state each time it lists the routine, so it returns to `running` after the decision. **Stop response** reports `stopped`. A run that reaches its time limit reports `failed` with the reason `time limit reached`, as the chat's status does. Otherwise `reason` holds Pi's code for a run that ended without an answer, such as `model_error`, or a sentence for an occurrence that Pipal could not send. If the server cannot calculate the next run, it pauses the routine. The transcript keeps each scheduled prompt's routine name even after a rename or deletion.

`revision` is 1 when the routine is created. It increases when the routine is replaced, paused, or resumed, and when the scheduler finishes it or pauses it after an error. Updates to `nextRunAt`, `lastRun`, and `lastCheck` keep the revision. Send the revision you read in the PUT or PATCH body, or as `?revision=…` on DELETE, to guard against concurrent edits. A mismatch returns HTTP 409 with `code: "routine_revision_conflict"`. Omitting it applies the action to the current version. The web app and chat tools always send the revision. On a conflict the editor keeps your draft and offers to reload. Pause, resume and delete refresh the list for review.

### Service-change routines

The **On service state change** option uses `pipal.system-diagnostics` on Linux with systemd or macOS with launchd. Choose one service on the Pipal host and the **System** or **User** scope. System is the default. Send a `condition` with `create_routine`, `update_routine`, or the routine API. The existing cron schedule sets how often to check. This example checks every five minutes.

```json
{
  "name": "Watch Caddy",
  "prompt": "Tell me whether Caddy went down or recovered.",
  "schedule": { "kind": "cron", "expression": "*/5 * * * *", "timezone": "UTC" },
  "condition": { "kind": "service", "name": "caddy", "scope": "system" }
}
```

The service manager reports whether the service is active. The first stable reading establishes a baseline. Unchanged and unavailable readings use no model calls. An unavailable reading leaves the baseline intact. When a check finds a change, Pipal includes the old and new states and the observation time with the prompt in the existing chat. The usual routine limits and approvals apply to that run. A restart preserves the baseline and any observed change waiting for its chat. Only changes observed at a check can trigger a run.

For a conditional routine, `nextRunAt` is the next check. `lastCheck` gives its `checkedAt` timestamp and `status` (`active`, `inactive`, or `unavailable`). `lastRun` describes the last prompt sent or a scheduling failure. Replacing the service name or scope establishes a fresh baseline on the next check. Include the `condition` on a PUT to keep it, or omit it to run the prompt at each scheduled time.

### Telegram routine notifications

To publish the outcome of every routine that runs on this host, create a bot through BotFather and add it to the destination channel as an administrator with **Post Messages**. Set `PIPAL_TELEGRAM_BOT_TOKEN` in the server environment. With the bundled systemd service, put the variable in `/etc/pipal/environment`. Add the following to the active Pipal TOML and restart the server. [Telegram bot setup](https://core.telegram.org/bots/faq#how-do-i-create-a-bot)

```toml
[telegram]
routine_channel = "@my_channel"
```

A private channel can use its quoted numeric ID, such as `"-1001234567890"`. Omit `routine_channel` to keep routine posts off. The server uses outbound HTTPS and Node's built-in `fetch`.

When a run completes, fails, or stops, the bot posts its name, scheduled time, actual start (if it ran), and end time in the routine's timezone. A completed run includes its final answer up to Telegram’s message limit. A failed run includes its reason. An approval wait keeps the run open. When Pipal catches up after an outage, the occurrence it actually runs generates the notification.

Pipal saves delivery alongside each dispatch, so a restart or a later edit to the routine preserves the pending outcome. A pending post goes out only if the configured destination still matches at delivery time. A connection failure before sending, a confirmed rate limit, or an explicit temporary Telegram rejection gets up to six retries, honoring Telegram's retry delay. If a send may already have reached Telegram, Pipal records an unconfirmed delivery in the server log and skips resending it to avoid a duplicate. Delivery failures leave the routine's result and next run intact. [Telegram Bot API](https://core.telegram.org/bots/api#sendmessage)

### Telegram direct messages

Set `PIPAL_TELEGRAM_BOT_TOKEN` in the server environment and add your personal numeric Telegram user ID to the active Pipal TOML. If you already use the bot for routine posts, add `dm_user_id` to the existing `[telegram]` section. Each feature can be enabled independently.

```toml
[telegram]
dm_user_id = 123456789
```

To find your ID on a bot with no incoming receiver, send it `/start` in a private chat. From the repository root, with `PIPAL_TELEGRAM_BOT_TOKEN` exported, run `node scripts/telegram-id.mjs`. Match the UTC time of your message before copying the `dm_user_id` line. If unsure, send `/start` again and check for the same ID at the new time. The lookup leaves updates pending and grants no access.

If another receiver is active, skip the command and read `message.from.id` on your private `/start` there. Pipal needs sole use of the bot’s incoming updates. Stop the previous poller or remove its webhook before enabling DMs. A conflict stops the DM receiver and logs `telegram_dm_poll_stopped`. [Telegram update delivery](https://core.telegram.org/bots/api#getupdates)

Restart Pipal, open the bot’s private chat, and send a text question. Only the configured account can use the bot this way. Send `/help` for a quick reminder without calling the model. The bot replies to the original message. If a response is already running, it asks you to send your question again when the response finishes.

In the web sidebar, open **Telegram** to see your questions and full answers, choose a model, or approve a workspace action. The chat keeps its history after a rename or restart. If you archive it, your next new DM (including `/start`) restores it. Refresh the page if the chat is missing from an open sidebar. Messages you send from the web receive their answers there.

## HTTP interface

`GET /healthz` returns `{"ok":true}`. The following routes use the prefix `/api/v1`. When the build uses a base like `/ai/`, prepend `/ai` to both paths. Send the exact configured `Origin` on every mutation. JSON payloads require `Content-Type: application/json`.

| Method | Route | Request or response |
| --- | --- | --- |
| GET | `/access` | Public sign-in mode and passkey setup or recovery availability |
| POST | `/session` | Exchange `{token}` for a session cookie in token mode |
| POST | `/session/passkey/options`, `/session/passkey/verify` | Begin sign-in with `{}` and verify a WebAuthn assertion in passkey mode |
| POST | `/session/passkey/enroll/options`, `/session/passkey/enroll/verify` | Begin setup or recovery with `{code,name}` and verify the new passkey |
| DELETE | `/session` | End the current session |
| GET | `/passkeys` | List enrolled key IDs and names for the current session |
| POST | `/passkeys/change/options`, `/passkeys/change/verify` | Request a fresh assertion for addition with `{name}` or removal with `{remove}`. Verification completes removal or returns registration options |
| POST | `/passkeys/add/verify` | Complete passkey addition for the current session |
| GET | `/providers/openai/status` | Provider connection and pending sign-in state for the current session |
| POST | `/providers/openai/login` | Start with `{}` for the most recent connection, `{"profile":1}` for a saved connection or `{"profile":null}` for a new one. Poll status for the authorization link |
| POST | `/providers/openai/login/:id/callback` | Submit `{callback}` with the complete redirect URL for a pending sign-in |
| DELETE | `/providers/openai/login/:id` | Cancel the current session’s pending sign-in |
| DELETE | `/providers/openai/profiles/:id` | Forget a saved registration while disconnected |
| DELETE | `/providers/openai/connection` | Remove saved tokens and request sign-out at OpenAI. A response with `revoked: false` means OpenAI didn’t confirm sign-out. |
| GET | `/providers/opencode-go/usage` | Check the configured Go plan’s five-hour, weekly and monthly limits on demand. Returns percentages used and reset times in Unix milliseconds. |
| GET | `/models`, `/agent` | Model catalog and resolved single-agent defaults. Models list `supportsImages` and `thinkingLevels`. Agent metadata includes workspace availability, `locations`, `defaultLocation`, and `defaultYolo` when enabled. Each location reports projects, creation support, or temporary unavailability. |
| GET | `/extensions` | Enabled server extension names. Project extension names appear when a configured location is ready. |
| GET, POST, PATCH, DELETE | `/extensions/shade/notes`, `/extensions/shade/notes/:id`, `/extensions/shade/notes/:id/restore` | List, search, create, read, edit, delete and restore [Shade notes](../packages/server/src/extensions/shade/notes.mjs) when enabled. |
| GET | `/settings/workspace` | Return the revision, enabled locations, default location, `defaultYolo` and connection details for this signed-in installation. |
| PUT | `/settings/workspace` | Save `{revision, enabled, defaultLocation}` with an optional boolean `defaultYolo`. Omitting `defaultYolo` keeps its saved value. The default location belongs to the enabled list, or is `null` when empty. A stale revision returns HTTP 409. A failed probe preserves the saved preferences. |
| POST | `/uploads` | Upload original bytes with their `Content-Type` and a percent-encoded `X-Filename`. Returns HTTP 201 with `id`, `name`, `mimeType`, and byte `size` |
| GET | `/uploads/:id` | Open an original image or PDF with a signed-in session |
| GET | `/conversations` | Top-level conversation summaries, including archived conversations. A summary carries `yolo: true` while the chat's YOLO grant matches the configured project |
| GET | `/conversations/search?q=<terms>&archived=false` | Search titles and saved messages in top-level conversations. Returns `{results}` with the conversation summary and `snippet` per result. An excerpt includes its public `messageId`. A title-only match has a null snippet. The query accepts 1–256 characters. Set `archived=true` to search the archive |
| POST | `/conversations` | [Send the first message](#first-message) or create an empty chat. Accepts optional `title`, `autoTitle`, `model`, `location`, `project`, `thinkingLevel`, `yolo` and UUID `requestId`. Set `autoTitle: true` to allow automatic titles after the first and fifth successful interactive replies. A title PATCH permanently disables them. The location can be `local`, `ssh`, `docker` or `none`. An omitted location uses the current default for the agent. An agent with `canCreateProjects` opens or creates the requested project, defaulting to `pipal-scratch`. Retrying the same ID and settings returns the original conversation’s current snapshot. Conflicting reuse returns HTTP 409. Omitting `yolo` uses the saved default when the chat has workspace access. Send `yolo: false` to require approval. Explicit `yolo: true` requires workspace access. |
| GET | `/conversations/awaiting-approval` | Summaries of top-level chats with a pending workspace decision, including requests from their specialists. |
| GET | `/conversations/:id` | Authoritative recent history and current live view |
| GET | `/routines` | List routines grouped by owning chat, including paused and finished routines in archived chats |
| POST | `/routines/preview` | Preview a schedule object. Returns `{nextRunAt}` in Unix milliseconds. For cron, `following` lists the next two times in order. Invalid or past schedules get HTTP 400 with the reason |
| GET, POST | `/conversations/:id/routines` | List routines or create one with `{name,prompt,schedule,condition?,id?,expectedModel?,workspaceRevision?}`. Pass the displayed model and workspace revision to detect changes during editing. A stale model returns HTTP 409 with `code: "submission_conflict"`. A stale workspace revision returns HTTP 409 with `code: "workspace_revision_conflict"` for a new routine. Creation returns HTTP 201 and the routine. Supply a stable UUID to retry creation. An identical retry returns the same routine, whatever the UUID's letter case. Reusing an ID for a different routine, an archived chat, a delegated child, or a chat with 50 routines returns HTTP 409. A delegated child lists no routines |
| PUT | `/conversations/:id/routines/:routine` | Replace the name, prompt and schedule with `{name,prompt,schedule,revision?}`. A `revision` other than the routine's current one returns HTTP 409 with `code: "routine_revision_conflict"` and a human-readable `error` message. A `revision` that is not a positive integer returns HTTP 400. An unknown routine returns HTTP 404, as it does for PATCH and DELETE |
| PATCH | `/conversations/:id/routines/:routine` | Pause or resume with `{paused,revision?}`. Resuming in an archived chat, or resuming a one-off whose time has passed, returns HTTP 409 |
| DELETE | `/conversations/:id/routines/:routine` | Remove the definition and its future schedule. Pass `?revision=…` to guard against concurrent changes. Returns `{ok:true}` |
| GET | `/conversations/:id/session-info` | Conversation ID, SQLite file, message and tool counts, durations, per-model usage, cost and estimated cache re-billing. Chats with delegated work also return `specialists` with their combined `count`, `tokens` and `cost`. |
| PATCH | `/conversations/:id` | Update `title`, `pinned`, `archived`, `model`, `thinkingLevel` or `yolo`. For model and thinking changes, include the displayed `provider/model` as `expectedModel` to reject stale changes with HTTP 409. Wait for delegated tasks to finish or cancel them before switching models. Returns a snapshot or, with `?summary=1`, just the updated chat summary. Pinning sets `pinnedAt` in Unix milliseconds. Unpinning removes it. `yolo: true` follows the same rule as creation. To switch an idle, unarchived chat, send a separate patch with `location` (`docker`, `local`, `ssh` or `none`), optional destination `project` and the current `workspaceRevision` (initially 0). The revision increases on each switch. A stale revision, running task or unavailable destination returns HTTP 409. You can also send the revision with approval mode changes. Changing just the project within a location requires a new chat |
| GET | `/conversations/:id/history?before=<cursor>` | Read older messages. Add `&around=<entryId>` to open a link or `&from=<entryId>` to read forward. |
| GET | `/conversations/:id/artifacts/:artifactId/preview` | Artifact HTML under the preview policy, for a same-origin iframe request. Other signed-in requests get HTTP 403. An artifact outside the conversation's delegation tree gets HTTP 404 |
| GET | `/conversations/:id/artifacts/:artifactId/download` | Published project file bytes with the saved filename, or original web artifact source as a `text/plain` attachment with an `.html` name from its title. Downloads use RFC 5987 `filename*` with an ASCII `filename` fallback. The same HTTP 404 rule applies |
| POST | `/conversations/:id/messages` | Submit `{text,requestId,attachments?,timezone?,expectedModel?,workspaceRevision?,steerId?}`. Pass the displayed `provider/model` as `expectedModel` (required for OpenCode Go). A stale model or workspace revision rejects a fresh send with HTTP 409. A confirmed retry still returns the original receipt. The optional timezone is an IANA name. Text may be empty when files are present. Returns HTTP 202 and a durable receipt `{id, requestId, messageId?}`. For an ordinary send, `messageId` identifies the committed user message in the transcript. Steer receipts omit it. |
| DELETE | `/conversations/:id/steering/:submission` | Use the `id` of a `{id,text}` item in `steering.queued` to withdraw just that message. Returns `{ok:true}` on removal or HTTP 409 if the message is no longer queued in this chat. |
| POST | `/conversations/:id/workspace-approvals/:task` | Approve or deny a waiting workspace action with `{allow,park}`. Use `approval.taskId` from `liveTools` as `:task`, in the conversation whose snapshot lists it, and `approval.park` as `park`. Returns `{ok:true}`. A missing or invalid `park` returns HTTP 400. The first request has `park: 1`. A malformed task ID returns 404, and a task that is not waiting for a decision in that conversation returns 409, “This workspace action is no longer awaiting approval.” A task that now waits on a different park returns 409, “This workspace request changed. Review the current request.” |
| POST | `/conversations/:id/resume` | Send `{runId,expectedModel?}` using the same model check as a message and the snapshot’s `resumableRunId` after a turn or output limit, timeout, stop, or provider failure with saved reply text. Returns 202 with the new submission receipt. Retrying the same run ID returns that receipt. A stale request for a different interruption returns 409. |
| POST | `/conversations/:id/stop` | Pass the running snapshot’s `?runId=<id>` to cancel that parent run; independent child tasks continue. A delayed request for an earlier run has no effect. Omitting the ID cancels the active conversation as before. A user stop yields `stopped`. A deadline yields `failed` with `time limit reached`. |
| POST | `/conversations/:id/delegations/:child/cancel` | Send `{assignmentId: string}` from this parent’s latest snapshot. Returns `{ok:true}` for that assignment, including repeats. Missing or malformed IDs return 400. If the child has a new assignment, the request returns 409 and leaves it running. |
| GET | `/conversations/:id/events` | Same-origin authenticated SSE |

<a id="first-message"></a>
To **send the first message** with the chat settings, include `firstMessage: {text, timezone?}` in `POST /conversations`. Supply a UUID `requestId`, `model`, `thinkingLevel` (which can be `null`) and `yolo`. HTTP 201 returns `{id, requestId, messageId?, snapshot}`. Use `snapshot.id` for the chat and `id` for the submission. The returned request ID uses lowercase. The snapshot precedes admission. Open the chat’s event stream to see the reply.

Creation and submission commit separately. A rejected send can leave an empty chat. Retry the original body with the same UUID to recover the chat and its receipt. A fresh first send returns 409 if the chat has since run or its workspace, model, effort or approval mode has changed. For attachments, create the chat first and use its `/messages` route.

Chat search returns up to 50 conversations. Title substring matches come first, followed by conversations ranked on their best matching message. After a host restart, the first search of recent or archived chats indexes their saved messages in memory using SQLite FTS5. Subsequent searches pick up new entries. Search includes user and assistant text and attached text files. Model-only PDF inputs, tool outputs and specialist transcripts are outside its scope.

History returns `messages` in chronological order from up to 24 entries. Use the snapshot’s `before` cursor as the inclusive upper bound. A plain request reads backward. The optional response field `before` is the cursor for the next older page.

For a link such as `#message-45.2`, add `&around=45` to read the entries surrounding entry 45. Check for the full message ID in the response. To fill the interval toward the live transcript, pass `&from=<next>` with the same upper bound. Both modes return `next`, the first unread newer entry ID, or `null` when the interval is complete. Some entries have no visible messages, so follow the cursor even on an empty page. Supply at most one of `around` and `from`. Each bound must be a positive safe integer no greater than the upper bound.

A parent snapshot’s `delegations` array lists its child tasks with `conversationId`, `assignmentId`, `title`, `status`, optional `approvals`, and optional `artifacts`. A follow-up keeps the child ID and history and replaces the assignment ID and title. If the parent has switched models, the child picks up the new model and its thinking level. Otherwise the child keeps its own effort setting. During cancellation the status can be `stopping`. Review the new assignment before retrying a stale cancellation. Refresh older web clients after upgrading the server. Use the child ID with the snapshot, events, and history routes. Direct input, PATCH, stop, and routine changes on a child return HTTP 409. Use the parent’s cancellation endpoint or delegation tools to manage it.

A workspace call waiting for a decision appears in `liveTools` with `status: "sleeping"` and an `approval` object. When present, `location` and `workspaceName` describe where the action would run. A routine can still use its original workspace after the chat switches. The approval’s `taskId` is the Pi task ID of the waiting call, and `arguments` is the call's arguments as indented JSON with invisible and direction-changing characters written as `\uXXXX` escapes. `hiddenCharacters: true` means that something was escaped, and `stale: true` marks a request made under an earlier project or grant. `park` is the sequence number of the park that the call sleeps on, which grows each time the same call asks again. Send it back with the decision, so the route decides only the request that the user saw. A specialist's request appears in the specialist's own snapshot and in the parent's, where its task in `delegations` lists it in `approvals` as `{name, approval}`, with the specialist's tool name and the same `park`. The parent's stream sends a new snapshot when those requests change, so a client can show them without following the specialist. Post the decision to the specialist's conversation, `delegation.conversationId`. Unlike input, patches and stops, approvals work on a delegated child's ID.

Model and thinking settings are durable per conversation and can change between runs. Each generation request tells the assistant the configured provider, model ID and thinking setting (including Auto). The provider may resolve that ID differently. This context stays out of the transcript. Use a level from the selected model’s `thinkingLevels`, or send JSON `null` for Auto. Switching models keeps a compatible level and resets an unsupported one to Auto. An explicitly requested unsupported level returns HTTP 400. Requests to change runtime settings during a run return HTTP 409.

The snapshot’s `contextWindow` describes the selected model’s capacity and the tokens in the current committed context. Pi’s latest applicable response supplies the token count. New messages after that response and context changes such as compaction can require an estimate.

During model backoff, `retry` contains the failed `attempt` (starting at 1), Unix times in milliseconds for when the wait was scheduled (`from`) and when the next try is due (`at`), and a public `reason` such as `rate_limit`. Active `compactions` list each summary task’s `taskId`, `trigger`, `blocking`, `attempt`, and optional `retry: {from, at, reason}`. A blocking task holds the response. A background summary can continue after the reply is complete, so use `status` for the conversation’s run state. A fresh connection receives the current schedules and tasks in its baseline. Subsequent deltas remove a retry when its wait ends and remove a task when it settles.

`lastCompactionFailure` records the failed task’s ID, trigger, and public reason until a summary succeeds. The context-window panel shows it as a past failure. A run ending with `error: "model error"` also includes `failureReason`. These reasons come from a fixed vocabulary, with `unknown` for unrecognized diagnostics.

Session info covers the conversation’s recorded history, including entries outside the current context. The `tokens` and `cost` totals include the usage recorded in `models` and, when present, `tools` for this chat. Both totals exclude automatic title generation. For a chat with specialists, the browser shows their usage separately and includes it in the displayed total. Input includes fresh tokens, cache reads and cache writes. The model breakdown lists these separately. Cost uses the provider’s reported cost when available and Pi’s pricing estimate otherwise. The estimated cache re-billed amount is part of that cost. Model and tool times sum recorded message durations. A missing duration makes that role’s time unavailable.

When a snapshot includes `steering`, send its `steering.inputId` as `steerId` with text and a fresh request ID to guide that response. Pending text appears in `steering.queued` until Pi finishes the tool round or starts a follow-up after the answer. Stop or failure discards pending text. Keep the same target on retries. A stale target returns 409.

Generate a unique request ID for each new message, such as a UUID. Send `attachments` in selection order. Each item is an upload UUID string or an inline text file with `name` and `text` strings. The prompt and formatted text files share the message limit. The host adds quoted names and file boundaries for the model only. Those extra characters do not count against the limit. Retry with the same ID, text and ordered attachments.

HTTP errors carry `{error,code?}`. A busy conversation returns 409. The concurrent run limit returns 429. If a reply was lost, keep the original ID through temporary rejections. A 409 with `submission_conflict` or `workspace_revision_conflict` means the original request can no longer be used. Review the chat and workspace before sending with a new ID.

JSON requests allow 128 KiB, with up to 32,768 characters of message text. Raw upload requests allow 10 MiB. A message can reference up to four originals totaling 20 MiB. The host checks the file signature against its declared type and accepts PNG, JPEG, GIF, WebP, and PDF. Images are limited to 32 megapixels. The model receives a still image up to 2,000 pixels on each side and 2 MiB after base64 encoding. The transcript shows when Pipal turns an image upright, takes a still frame, resizes it, or changes its encoding. The attachment link opens the original.

PDF processing runs locally. Pipal extracts text in page order and, for image-capable models, renders each page at 1,536 pixels on its longer edge. Each PDF is limited to 12 pages and 32,768 selectable characters. Rendered images allow 3 MiB of encoded data per page and 6 MiB per PDF. A message can carry up to 12 MiB of prepared attachment content. Oversize or password-protected documents produce an error before model submission. For a scan with no selectable text, choose an image-capable model. The transcript records whether the model received text, page images, or both. When only some pages have selectable text, it shows how many. The original is retained in the private `uploads/` directory, including when a subsequent message submission fails.

On every SSE connection the server sends a `snapshot` event containing `{version:1,snapshot}`. By default, each later event replaces the displayed window. With `?compact=1`, an unchanged committed window produces an `update` event with the same envelope and all snapshot fields except `messages`. Reuse the messages from the latest full snapshot on this connection.

With `?delta=1`, subsequent changes send a `delta` event containing `{version:1,revision,edits}`. Delta mode takes precedence if both flags are set. Each revision advances by one from the full snapshot at revision zero. The edits apply in order to the previous public JSON snapshot. A revision is sent only when the snapshot changes.

| Edit | Effect |
| --- | --- |
| `["set",path,value]` | Set an object property or replace an existing array element |
| `["delete",path]` | Remove an object property |
| `["slice",path,start,end,tail]` | Keep the range from `start` (inclusive) to `end` (exclusive), then concatenate `tail` of the same type. Strings use UTF-16 code units. Arrays use element indices |

A path is an array of object keys and array indices from the snapshot root. Apply a delta only to the same connection's replica with the expected revision. On invalid data or `resync` with `{version:1}`, discard the replica and open a new connection for a full snapshot. Revisions are local to a connection.

The upstream watch captures the initial view and subsequent changes together. The adapter coalesces updates for slow consumers. Event streams set `Cache-Control: no-store, no-transform` and `X-Accel-Buffering: no` to discourage buffering and recompression by proxies. Every 15 seconds a delta stream sends a `ping` event with `{}` as its data. Other streams send a heartbeat comment. Partial text, live tools and live searches (`liveSearches`) are transient fields, while `messages` contains committed entries. A disconnected client can open a new stream for a fresh snapshot. The server closes the stream after sending `resync`. Disconnecting leaves the run active. Identity SSE avoids mixing attacker-influenced text and private chat in a compression window.

## Trust boundary

Run Pipal under a dedicated unprivileged user with private local storage. On Unix, an existing data directory must have owner-only permissions (0700). Keep the token file, passkey store, and setup or recovery codes owner-only. Session cookies expire after 12 hours, are host-only, HttpOnly and SameSite=Strict, and carry Secure on the configured HTTPS origin. The host retains up to 32 sessions in memory. Signing out revokes a session. A process restart requires signing in again. To rotate the token in token mode, stop the server, move the old token to a private location, then start Pipal to generate a fresh token.

A signed-in session has the full privileges of this single-user UI. An in-process extension runs with the OS privileges of the service user. With the Docker project tools enabled, those privileges include the service user's access to the Docker engine, which is root-equivalent on a rootful engine, as [Project tools and shells](#project-tools-and-shells) describes. Enable only trusted extensions at startup and enable only the tools you need. Configure `pipal.workspace` with a dedicated, operator-controlled directory of shareable text files. Keep secret files out of that directory and prevent untrusted local users from changing its layout. The reader rejects traversal, dotfiles and symlink escapes but canonical path checks depend on trusted parent directories.

The store contains conversations and tool outputs in plaintext. Protect filesystem access and backups. Remote model providers receive the context submitted to their models. The local echo can exercise the UI and runtime without a network model call.

When introducing a connector that can write to an external service, account for web and document content in the conversation that requests the write. A specialist can receive that content through its parent’s assignment. The connector design should carry this provenance across delegation and restart, and enforce its write policy when the tool executes.

## Quiesced backup and restore

Pi Durable 1.10.0 opens an existing `durable.sqlite` at schema v3 and migrates an older store on first open. Take a quiesced backup before upgrading and use that backup if you need to return to the previous release.

Use a clean shutdown and copy the entire data directory, including SQLite sidecars, the workspace token or passkey store, and the ChatGPT connection. Protect backups with the same permissions as the live store. A connected backup contains refresh credentials. A restored older copy may require a new ChatGPT sign-in if the provider has rotated the refresh token. The restore procedure uses a new private directory and preserves the original. [Backup and restore instructions](backup.md)

Pipal takes an exclusive SQLite transaction in a separate `owner.sqlite` file before opening the durable store. The OS releases the lock on process exit. Keep the file in place while Pipal runs and use a local filesystem with SQLite-compatible locking. The host test opens a quiesced copy independently and verifies conversation content, settings, the submission receipt and token. Run `pnpm exec vitest run packages/server` to repeat the host tests.
