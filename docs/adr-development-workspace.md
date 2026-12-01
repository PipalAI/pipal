# ADR 002 · Persistent development workspaces

## Decision

Give the operator a choice of execution environments. The existing offline project container suits bounded edits and commands. For software development, the operator can opt into a dedicated Linux account on a persistent machine. All Developer chats that select the same project work in the same checkout, with the same dependency caches and services. The working directory is a convenience for navigation. The account is the isolation boundary.

The operator configures an SSH destination and a parent directory for projects. Users can name a project from the composer and reuse it across chats. The operator can also bind names to specific existing directories. Pipal connects with a dedicated key and verifies the host key. The development account owns its home, toolchains and rootless Docker daemon. The Pipal service account owns the chat database and provider credentials. The development account needs ordinary outbound network access for Git, image registries and package managers.

## What belongs to a chat

A new chat suggests `pipal-scratch` on first use and remembers the last selected project in that browser. Before sending, the user can type a name or select an existing project. The first send creates the directory if needed and pins the chat to its identity. A delegated developer inherits that binding. A replacement directory or account requires a new chat. Existing approvals apply only to the workspace identity and chat in which they were granted. Selecting a project and granting automatic approval are separate decisions.

## What keeps running

Each shell call has a working directory, an exit status and a foreground timeout. Docker or a user service manager owns long-lived processes. Starting a detached service, closing the chat and checking the service from a second chat is an ordinary workflow. The service's own restart policy determines what happens after a machine reboot. A loopback URL is local to the development machine. Publishing a browser route is a separate operation.

Long builds also require a way for the assistant to stay involved. A developer worker should have a durable handle, its own bounded execution budget and a link to its transcript. Its parent can inspect progress, wait again after a short wait expires, or stop it explicitly. Completion wakes a waiting parent. A worker can finish while a service it started continues running. The transcript shows the purpose of each tool call and its observed result so that a quiet download, a failed check and a completed setup are distinguishable.

## Acceptance

From a Developer chat, obtain Discourse and its dependencies, migrate the development database and start the app on the development machine's loopback interface. Close that chat. From a new chat on the same project, verify a successful HTTP response from the setup page and a frontend asset. Stop the service, confirm it stops responding, then restart it and repeat the checks. Record the checkout, start and stop instructions, and the addresses the user can actually reach.
