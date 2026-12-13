# ADR 002 · Persistent development workspaces

## Decision

The signed-in owner can enable persistent development locations once in **Settings → Workspace**. **This machine** runs commands directly as the Pipal service user, matching Terry’s single-user deployment. **SSH machine** runs commands under a configured development login. Either can download dependencies and start detached services on its own machine. A new installation starts with execution off. An upgrade keeps an explicitly configured SSH or Docker project. [Local and SSH comparison](development-workspace-comparison.md)

On this machine the project is an ordinary directory under `<storage.data_dir>/projects`. Bash has the service account’s access to files, including its chat database and saved model login. For SSH, the operator sets up a key, verified host and writable projects directory. Each machine provides its own toolchains, dependency caches and Docker engine. The working directory establishes where commands start. The OS account determines what they can access.

## What belongs to a chat

A new chat suggests `pipal-scratch` on first use and remembers the last selected project for each location in that browser. Before sending, the user can type a name or select an existing project. The first send creates the directory if needed and pins the chat to its identity. A delegated developer inherits that binding. Pipal refuses a replacement directory or account under the existing binding. A new chat or an explicit switch to another location establishes a fresh binding. Existing approvals apply only to the workspace identity and chat in which they were granted. Changing the default affects future chats. Disabling a location revokes workspace calls there and cancels pending approvals. Re-enabling it restores access for chats whose directory identity still matches. Selecting a project and granting automatic approval are separate decisions.

An idle chat can change its location by explicit confirmation. Every switch advances the chat’s workspace revision and clears automatic approvals. A prior task cannot resume or accept follow-up work across that change. Existing routines retain the original binding and require manual approval for commands and edits. Project files remain in place.

## What keeps running

Each shell call has a working directory, an exit status and a foreground timeout. Docker or a user service manager owns long-lived processes. Starting a detached service, closing the chat and checking the service from a second chat is an ordinary workflow. The service's own restart policy determines what happens after a machine reboot. A loopback URL is local to the development machine. Publishing a browser route is a separate operation.

Long builds also require a way for the assistant to stay involved. A developer worker should have a durable handle, its own bounded execution budget and a link to its transcript. Its parent can inspect progress, wait again after a short wait expires, or stop it explicitly. Completion wakes a waiting parent. A worker can finish while a service it started continues running. The transcript shows the purpose of each tool call and its observed result so that a quiet download, a failed check and a completed setup are distinguishable.

## Acceptance

From a chat, obtain Discourse and its dependencies, migrate the development database and start the app on the development machine's loopback interface. Close that chat. From a new chat on the same project, verify a successful HTTP response from the setup page and a frontend asset. Stop the service, confirm it stops responding, then restart it and repeat the checks. Record the checkout, start and stop instructions, and the addresses the user can actually reach.
