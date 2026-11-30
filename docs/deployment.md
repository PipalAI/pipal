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

Connect the workspace once from **Settings → Connect ChatGPT**. Approve access in the OpenAI tab. If that tab says **This site can’t be reached**, copy its entire address and paste it into **Return link** in the original Pipal tab. Once Pipal shows **Connected**, the saved connection works across devices. [Connect ChatGPT](server.md#connect-chatgpt)

## Add an isolated project

Developer's Docker project tools run the `docker` CLI as the `pipal` user, so that user needs access to a Docker engine. Adding `pipal` to the `docker` group of a rootful engine on the Droplet gives Pipal, and any host module or attacker in its process, root-equivalent control of the machine, which defeats the unit's `NoNewPrivileges` and `ProtectSystem` hardening. Run a rootless engine for the `pipal` user, or a dedicated engine in a separate VM, and set `DOCKER_HOST` for it in `/etc/pipal/environment`. The supplied unit's `ProtectHome=true` also hides `/run/user`, where a rootless engine usually puts its socket, so give the engine a socket elsewhere or override `ProtectHome` in a drop-in from `sudo systemctl edit pipal`. Prepare the image and volume on that engine and add the settings from [Project tools and shells](server.md#project-tools-and-shells). [Docker rootless mode](https://docs.docker.com/engine/security/rootless/)

Docker sets no size limit on the project volume, and the engine keeps it under its data root, `/var/lib/docker` for a rootful engine or `~/.local/share/docker` for a rootless one. On a Droplet that is usually the root disk that also holds `/var/lib/pipal`, and for a rootless engine run as the `pipal` user, whose home is `/var/lib/pipal`, it is inside Pipal's data directory. A project that fills the disk stops Pipal's store from committing. Attach a DigitalOcean Volume or another dedicated filesystem, or set a filesystem quota, point the engine's `data-root` at it, and monitor its free space. [Project tools and shells](server.md#project-tools-and-shells)

Start the engine before Pipal. If Pipal cannot reach the engine, the volume, or the image at startup, it serves without the project tools and logs a warning, which `sudo journalctl -u pipal -n 50` shows. Restart `pipal` once the engine is ready.

## Update and back up

To deploy a release, run `git fetch --tags` in the checkout, choose a published `vMAJOR.MINOR.PATCH` tag, and read its release notes with `git show --no-patch <tag>`. Use that tag as the revision in the update procedure below. After restarting, the `ready` event in `journalctl -u pipal` reports the server version. [Versioning](../README.md#versioning)

Stop Pipal with `sudo systemctl stop pipal` before backing up the whole `/var/lib/pipal` directory or replacing the running checkout. Save `/etc/pipal/` separately with the same private access as the store. To update, check out the intended revision in `/opt/pipal`, run `pnpm install --frozen-lockfile` and `pnpm build --base=/ai/`. Reinstall the supplied unit and run `sudo systemctl daemon-reload` if it changed. Start the service and repeat the health checks. Use the same data directory across updates and keep a single Pipal process on that store. [Backup and restore](backup.md)
