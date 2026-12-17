# Deploy Pipal on a Linux server

This guide uses a Debian or Ubuntu DigitalOcean Droplet and `https://home.example.com/ai/` as the example URL. Substitute a hostname you control throughout. Caddy handles HTTPS and forwards `/ai` and its descendants to Pipal on `127.0.0.1:8080`. systemd runs Pipal as the `pipal` user and keeps its SQLite store and uploads in `/var/lib/pipal`.

The unit uses a private systemd-managed compile cache in `/var/cache/pipal` with mode `0700`. To disable it, set `NODE_DISABLE_COMPILE_CACHE=1` in `/etc/pipal/environment` and restart the service.

## Prepare the Droplet

1. Point the `home.example.com` A record to the Droplet's public IPv4 address. Add an AAAA record if the Droplet also serves the site over IPv6. [DigitalOcean DNS records](https://docs.digitalocean.com/products/networking/dns/how-to/manage-records/)
2. Allow inbound TCP 80 and 443 for Caddy, and allow SSH from your administration network. Keep 8080 and the ChatGPT sign-in listener on 1455 private. Allow outbound DNS and HTTPS for certificate issuance and provider requests. [DigitalOcean Cloud Firewall rules](https://docs.digitalocean.com/products/networking/firewalls/how-to/configure-rules/)

Install Git and the prerequisites for the official Node.js Linux binary.

```sh
sudo apt-get update
sudo apt-get install -y ca-certificates curl git libatomic1 xz-utils
```

Install [Node.js 26.13.1](https://nodejs.org/en/download) system-wide, then run `sudo npm install --global pnpm@12.23.0`. The supplied unit uses `/usr/local/bin/node`. If you install Node elsewhere, set `ExecStart` to its absolute path on the server. Install [Caddy as a system service](https://caddyserver.com/docs/install#debian-ubuntu-raspbian).

## Build and configure Pipal

Run these commands from an account with sudo and read access to the revision you want to deploy. Use a new checkout at `/opt/pipal` and substitute your repository URL if you use a fork or SSH access.

```sh
sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 0755 /opt/pipal
git clone https://github.com/PipalAI/pipal.git /opt/pipal
cd /opt/pipal
pnpm install --frozen-lockfile
pnpm build --base=/ai/

sudo useradd --system --user-group --home-dir /var/lib/pipal --no-create-home --shell /usr/sbin/nologin pipal
sudo install -d -o root -g pipal -m 0750 /etc/pipal
sudo install -o root -g pipal -m 0640 deploy/linux/pipal.toml /etc/pipal/config.toml
sudo install -m 0644 deploy/linux/pipal.service /etc/systemd/system/pipal.service
sudo systemctl daemon-reload
```

The `--base=/ai/` option sets the path for both the browser build and server routes. Keep `server.origin` in `/etc/pipal/config.toml` as `https://home.example.com` for the browser's Origin header and passkey verification. If you choose another hostname, update the DNS, Caddy site address, and `server.origin`. If you choose another path, update the Caddy matcher and the build flag. Path segments can contain letters, digits, underscores and hyphens, as in `/tools/ai/`.

For API-key models, set the model in `/etc/pipal/config.toml` and put the matching environment variable in `/etc/pipal/environment`, owned by root with mode `0600`. The unit loads that file at startup. You can also connect ChatGPT from the browser after signing in. [Model and ChatGPT configuration](server.md#configuration)

## Enable HTTPS and sign in

On a fresh Caddy installation, install the supplied site configuration. If Caddy already serves `home.example.com`, add the `@pipal` matcher and its `handle` block to that site and keep the existing fallback. Serve only mutually trusted apps on the same origin. Browser code at other paths on `home.example.com` can make same-origin requests to Pipal.

```sh
sudo install -m 0644 deploy/linux/Caddyfile /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
sudo systemctl enable --now pipal
```

Once Pipal is listening and Caddy has obtained the certificate, check both URLs.

```sh
curl -fsS http://127.0.0.1:8080/ai/healthz
curl -fsS https://home.example.com/ai/healthz
```

Both health checks return `{"ok":true}`. Caddy obtains and renews the public certificate when DNS and the inbound ports are ready. Use `sudo journalctl -u caddy -u pipal -n 50` to check startup. [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https)

Open `https://home.example.com/ai/` and enroll your passkey with the code from `sudo cat /var/lib/pipal/passkeys/setup-code`. The setup code expires after ten minutes. Restart Pipal to issue a fresh code before enrollment. Add a backup passkey in Settings. For an initial browser check, send a message with **Local echo** and reload the chat URL after the reply arrives.

If you configure `auth = "token"` instead, read `/var/lib/pipal/access-token` on the host. To run passkey recovery under systemd, temporarily add `PIPAL_PASSKEY_RECOVERY=1` to `/etc/pipal/environment` and restart `pipal`. Follow the recovery flow with `/var/lib/pipal/passkeys/recovery-code`, then remove the setting and restart. [Sign-in and recovery](server.md#sign-in-with-a-passkey)

### Connect ChatGPT from your browser

Connect the workspace once from **Settings → Account → Connect ChatGPT**. Approve access in the OpenAI tab. If that tab says **This site can’t be reached**, copy its entire address and paste it into **Return link** in the original Pipal tab. Once Pipal shows **Connected**, the saved connection works across devices. [Connect ChatGPT](server.md#connect-chatgpt)

<a id="add-an-isolated-project"></a>

## Configure a Developer workspace

Open **Settings → Workspace** to choose the allowed locations and the default for new chats. A fresh installation starts with workspace execution off. On upgrade, an explicitly configured SSH or Docker workspace keeps its previous behavior.

### Run projects on the Pipal host

Sign in and enable **This machine**, then choose **Save changes**. Pipal starts Bash directly as its service account on Linux or macOS. The panel shows the actual user, host and projects directory. Approved commands, including package install scripts, have this account’s access to the chat database and saved model login. The bundled service writes local projects under `/var/lib/pipal/projects/`. With the default source checkout configuration the path is `data/projects/`. The default tools include `pipal.bash` and `pipal.coding`; if you use a strict `extensions.enabled` allowlist, include both there.

Pipal passes a limited set of service environment variables to both foreground commands and local background jobs. These include `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE`, `LC_MESSAGES`, `TZ`, `XDG_RUNTIME_DIR`, `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_TLS`, `DOCKER_TLS_VERIFY` and `DOCKER_CERT_PATH`. Keep credentials out of those values. Set other build variables in the project or command. This limits accidental sharing of provider and connector keys. Commands still have the service account’s file access. Use a separate development account for untrusted builds.

Start a new chat and select or name a project in **Runtime**. The first send creates the folder. Ask Pipal to run `pwd` to see exactly where it is working. Docker is optional for native tools. To start containers, give the service account access to its own rootless Docker engine and install the Docker CLI. Detached containers, images and named volumes live on that engine. The packaged systemd unit needs its rootless socket exposed as described below. [Connect the Docker engine](#connect-the-docker-engine)

### Use a persistent development account

For projects that download dependencies or run services between tool calls, choose `extensions.development_workspace`. The terminal, file tools and developer workers for a chat use the same Linux account and project directory. The account can access its other projects and network. Use a dedicated machine or account with its own Docker daemon, separate from Pipal's database, credentials and SSH key. On a shared host, give the development account ordinary user permissions and keep the Pipal account, sudo access and the host's rootful Docker socket outside its reach.

1. On the development machine, create an unprivileged account such as `pipal-dev` and a directory it owns, such as `/home/pipal-dev/projects`. Install Bash, Node.js 18 or newer, and the tools the projects need. For Docker workloads, install rootless Docker for that account, enable its systemd user manager with linger, and select its rootless Docker CLI context. In a fresh noninteractive login, `docker info --format '{{json .SecurityOptions}}'` should include `name=rootless`. [Docker rootless installation](https://docs.docker.com/engine/security/rootless/)
2. Install the OpenSSH client on the Pipal host and give the service account a dedicated key for that login. Install its public key in the development account's `authorized_keys`. Verify the server's host key through a trusted channel and add it to a known-hosts file readable by Pipal. A `development.ssh` next to Pipal's configuration can specify the destination and key files.

   ```sshconfig
   Host development
     HostName devbox.example.com
     IdentityFile /var/lib/pipal/ssh/development
     IdentitiesOnly yes
     UserKnownHostsFile /var/lib/pipal/ssh/known_hosts
   ```

   On the Pipal host, check the same noninteractive login its service will use. The packaged unit hides `/home` and `/run/user`, so keep the client key and pinned hosts file in a service-readable location such as the one above. For a workspace using Docker Compose, verify the account, project directory, Node, rootless engine and Compose in one login.

   ```sh
   sudo -u pipal -H ssh -T -F /etc/pipal/development.ssh \
     -o BatchMode=yes -o StrictHostKeyChecking=yes -o ClearAllForwardings=yes -l pipal-dev development \
     'set -e; id -un; cd /home/pipal-dev/projects; test -w .; node --version; docker info --format "{{json .SecurityOptions}}"; docker compose version'
   ```

3. Select the development backend in Pipal's configuration. On an installation using `[extensions.project_shell]`, save a copy of its configuration and replace that table. Those tables configure alternative operator-provided backends. Either can be used alongside **This machine**. The default tools include coding, Bash, and delegation. If you use a strict `extensions.enabled` allowlist, include `pipal.coding`, `pipal.bash`, and `pipal.delegate` there. The stanza below configures the backend; enable its location in Settings after restart.

   ```toml
   [extensions.development_workspace]
   host = "development"
   user = "pipal-dev"
   ssh_config = "./development.ssh"
   projects_root = "/home/pipal-dev/projects"
   ```

4. Restart Pipal to load the SSH configuration and open **Settings → Workspace**. Enable **SSH machine** and save. If SSH is your only enabled location, a new chat uses it automatically. To select SSH, click the workspace name in the composer for a new chat or beside the title for an existing idle chat. Keep `pipal-scratch`, type a project name, or select an existing project. The first send opens the folder on the remote account. Ask for `pwd` and `docker info` to verify the destination and its engine. After a connection failure, restore connectivity and use **Retry connection** in Settings to reconnect existing chats to their original projects.

Pipal lists direct project directories under `projects_root`. A name can contain up to 64 letters, numbers, internal spaces, hyphens or underscores and must start with a letter or number. Existing `[extensions.development_workspace.projects]` entries still map their names to their original directories. With only those entries configured, Pipal creates user-named directories under `.pipal-projects` inside the first configured directory.

When switching from a Docker volume, keep a backup of the volume. To carry work forward, copy the desired checkout, including uncommitted and untracked files, to a directory owned by the development account under `projects_root`. Select that project when you switch workspaces and review the first workspace approval. Chat history stays in Pipal's store. Switching leaves the old files and routines in place and resets automatic approvals.

A foreground Bash call accepts a timeout from 1 to 3600 seconds. Use `docker compose up -d`, a detached container or a systemd user service for a server that should survive a command, a closed chat and a Pipal restart. A published container port such as `127.0.0.1:3000:3000` is reachable on the development machine. A browser on another device needs its own route or tunnel. Use the service's restart policy to control behavior after a machine reboot.

Parallel delegation is enabled by default through `pipal.delegate`. Explicit extension lists must include it to offer delegation. A parent can start multiple independent tasks, continue its work, inspect progress, wait, send follow-ups, and cancel assignments. Research and writing tasks need no workspace; coding children inherit the parent’s selected project. Pending approvals and transcripts appear in the parent chat. Waiting or stopping the parent response leaves children running. Child assignments default to 100 tool rounds and 20 minutes of runtime budget, with Bash operations using their own bounded clock. Configure `runtime.worker_max_turns` and `runtime.worker_timeout_ms` to change these limits. The host allows up to `runtime.max_concurrent_runs` active children in addition to ordinary chat runs.

### Connect the Docker engine

Use rootless Docker under the `pipal` account or a dedicated engine in a separate VM. Access to a rootful Docker socket on the Pipal host gives the service and its host modules root-equivalent control. For the local setup below, install Docker Engine with its CLI and rootless extras, `uidmap`, and a systemd user session. Allocate at least 65,536 unused subordinate UIDs and GIDs to `pipal` in `/etc/subuid` and `/etc/subgid`. [Docker rootless installation](https://docs.docker.com/engine/security/rootless/)

For a dedicated engine, set its secured endpoint as `DOCKER_HOST` in `/etc/pipal/environment`. Skip the local socket setup and use the Docker CLI for that endpoint wherever the volume setup uses `as_pipal docker`.

A plain local volume can grow to fill the disk. The rootless data root for the packaged account defaults to `/var/lib/pipal/.local/share/docker`, on the chat database's disk. Before starting the engine, choose a dedicated filesystem or a quota. To select a separate directory, set `data-root` in `/var/lib/pipal/.config/docker/daemon.json` and give `pipal` write access there. Verify the directory reported below and monitor its free space. [Docker storage and Pipal](server.md#project-tools-and-shells)

In one administrator shell on the host, start the user manager, install the daemon as `pipal`, and check its identity. The security options should include `rootless`. Pipal's CPU, memory, and process limits use cgroup v2 with those controllers delegated to the user service. [Rootless resource limits](https://docs.docker.com/engine/security/rootless/tips/#limiting-resources)

```sh
pipal_uid=$(id -u pipal)
pipal_runtime=/run/user/$pipal_uid
sudo loginctl enable-linger pipal
sudo systemctl start "user@$pipal_uid.service"
as_pipal() {
  sudo -H -u pipal env XDG_RUNTIME_DIR="$pipal_runtime" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=$pipal_runtime/bus" \
    DOCKER_HOST="unix://$pipal_runtime/docker.sock" "$@"
}
as_pipal dockerd-rootless-setuptool.sh install
as_pipal docker info --format '{{.SecurityOptions}} {{.CgroupDriver}} {{.DockerRootDir}}'
cat "/sys/fs/cgroup/user.slice/user-$pipal_uid.slice/user@$pipal_uid.service/cgroup.controllers"
```

The packaged `pipal.service` hides `/run/user` with `ProtectHome=true`. Use a systemd drop-in to expose just the engine socket. The leading `-` allows ordinary chats to start if Docker is down. Add or update the printed `DOCKER_HOST` line in `/etc/pipal/environment` (root-owned, mode `0600`), preserving its other entries. [systemd filesystem isolation](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#ProtectHome=)

```sh
sudo install -d -m 0755 /etc/systemd/system/pipal.service.d
sudo tee /etc/systemd/system/pipal.service.d/project-socket.conf >/dev/null <<EOF
[Service]
ProtectHome=tmpfs
BindReadOnlyPaths=-$pipal_runtime/docker.sock
EOF
sudo systemctl daemon-reload
printf 'DOCKER_HOST=unix://%s/docker.sock\n' "$pipal_runtime"
```

### Create a writable workspace

Use a trusted Linux image with Node.js, `/bin/bash`, and GNU `/usr/bin/timeout` on the selected engine. The full `node:22-bookworm` image also includes Git. For a fresh workspace, create a plain local volume and set its ownership from inside a container. If reusing a volume, check that container UID/GID `1000:1000` can read and write it.

```sh
as_pipal docker pull node:22-bookworm
as_pipal docker volume create --driver local pipal-project
project_mount=type=volume,source=pipal-project,target=/workspace,volume-nocopy
as_pipal docker run --rm --network=none --user 0:0 --mount "$project_mount" \
  node:22-bookworm chown 1000:1000 /workspace
```

Pipal mounts the same volume on each tool call. Files created in one call are available on subsequent calls.

### Enable and verify the tools

Add the Docker backend to `/etc/pipal/config.toml`. Coding and Bash are default extensions, so no extension list is needed. This keeps web access, delegation, and future default capabilities available. If you use a strict `extensions.enabled` allowlist, retain `pipal.coding` and `pipal.bash` in it.

```toml
[extensions.project_shell]
image = "node:22-bookworm"
volume = "pipal-project"
allow_git_clone = true
```

1. After changing TOML, restart Pipal and open **Settings → Workspace**. Enable **Docker** if needed. Its probe checks the configured engine, image and volume.
2. Open a new chat, select **Docker** in Runtime, and ask it to run `pwd`. Approve the command. The result should be `/workspace`.
3. If the probe fails, check the error in Settings and the service journal. Restore the engine, image or volume, then retry in Settings. If the packaged unit’s socket bind mount points to an obsolete socket after Docker restarts, restart the Pipal service to refresh that mount.

When you want a repository, ask Pipal to clone the repository URL into a folder you name. With `allow_git_clone = true`, Pipal calls `git_clone` and the default approval card shows the URL and destination. Supply an HTTP(S) URL that the engine can reach without credentials. The tool returns `/workspace/<folder>` on success. Each checkout needs a new folder name. Only the Git fetch container gets network access and it mounts just a fresh staging directory. Bash and file tools remain offline. This requires Git in the image and Docker CLI and Engine 26 or newer for volume subpaths. [Docker volume subpaths](https://docs.docker.com/engine/storage/volumes/#mount-a-volume-subdirectory)

## Update and back up

To deploy a release, run `git fetch --tags` in the checkout, choose a published `vMAJOR.MINOR.PATCH` tag, and read its release notes with `git show --no-patch <tag>`. Use that tag as the revision in the update procedure below. After restarting, the `ready` event in `journalctl -u pipal` reports the server version. [Versioning](../README.md#versioning)

Stop Pipal with `sudo systemctl stop pipal` before backing up the whole `/var/lib/pipal` directory or replacing the running checkout. Save `/etc/pipal/` separately with the same private access as the store. To update, check out the intended revision in `/opt/pipal`, run `pnpm install --frozen-lockfile` and `pnpm build --base=/ai/`. Reinstall the supplied unit and run `sudo systemctl daemon-reload` if it changed. Start the service and repeat the health checks. Use the same data directory across updates and keep a single Pipal process on that store. [Backup and restore](backup.md)
