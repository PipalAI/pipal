# Back up and restore a local Pipal store

Stop the Pipal host with Ctrl+C in its terminal or send SIGTERM to its process. Wait for the process to exit. Keep all hosts using the directory stopped for the entire backup. SQLite can store committed data in sidecar files.

From the project root, the following backs up the default data directory to a new private directory. Substitute your configured `storage.data_dir` if you changed it.

```sh
umask 077
mkdir -p "$HOME/pipal-backups"
backup_dir=$(mktemp -d "$HOME/pipal-backups/store.XXXXXX")
tar -czf "$backup_dir/data.tar.gz" -C ./data .
```

The archive contains conversations, original uploads, any access token and passkey store, any saved ChatGPT refresh credential and any data that host extensions keep under `extensions/`. Keep it private. Save the matching config, agent instruction file, workspace files and any Docker project volume separately as needed, and provision any provider credentials through your usual secret store. Record the Pipal commit (`git rev-parse HEAD`) with the backup.

The archive also includes the saved workspace settings and local projects under `projects/`. Stop any applications writing into those folders before taking a consistent snapshot. Back up local Docker volumes and databases from the service account’s Docker engine separately.

For an SSH workspace, back up `projects_root` and any separately mapped project directories on the development machine. Include uncommitted source, Compose files and the data in each application's Docker volumes or databases. Use database dumps or stop the relevant writers for a consistent copy. Stopping Pipal closes its connection while detached services can keep writing on the development machine. Keep the dedicated SSH identity and verified host key with the private deployment configuration. After a restore, open a new chat if the machine or project directory identity changed. [Persistent development accounts](deployment.md#use-a-persistent-development-account)

Restore into a new private directory. Use only backups from a trusted source.

```sh
restore_dir=$(mktemp -d "$HOME/pipal-restore.XXXXXX")
tar -xzf "$backup_dir/data.tar.gz" -C "$restore_dir"
```

Point `storage.data_dir` in a copy of your configuration to the restored directory, keeping paths to the agent instruction file and extension configuration valid. Start the host with `PIPAL_CONFIG=/absolute/path/to/restored-config.toml pnpm start`, sign in and open a known conversation to check its history and settings. Use the restored token in token mode or a passkey enrolled at the configured hostname in passkey mode. In-memory browser sessions expire on restart. [Passkey recovery and hostname changes](server.md#sign-in-with-a-passkey)

An unfinished run in a backup resumes when Pipal opens that copy, unless its deadline has passed. A run’s deadline is its admission time plus `runtime.run_timeout_ms`, 120 seconds by default, extended by any time it spent waiting for workspace approvals. Pipal stops an expired run at startup, and its chat reports that the time limit was reached, but a run that is waiting for an approval keeps waiting. Stop the original before activating a restored server, and account for outstanding external actions before enabling their extensions. Keep the original directory until you have verified the restore.
