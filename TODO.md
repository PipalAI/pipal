# TODO

## Waiting on upstream

- [ ] **Delete chats permanently.** Add a confirmed **Delete chat…** action in both Recent and Archived. Keep **Archive** for chats the user may want to restore. Deletion should remove the conversation, its specialist transcripts, artifacts, and routines while preserving project files and uploads shared with other chats.

  **Blocked as of 2026-12-02.** Pipal stores multiple chats in one SQLite database. The pinned Pi Durable 1.7.0 has no public API to erase one conversation. Hiding Pipal’s chat metadata leaves the transcript on disk, and deleting rows directly would tie Pipal to Pi’s private schema.

  **Revisit when** Pi Durable publishes a release with conversation deletion for its SQLite backend. The open PR proposes `harness.deleteConversations(ids, context)` and covers owned conversations and background work. After upgrading, wire the released API into Pipal and verify that deletion survives restart, scheduled routines stay gone, and another chat can still open a shared upload. [Upstream issue #11026](https://github.com/earendil-works/pi/issues/11026) · [Implementation PR #12562](https://github.com/earendil-works/pi/pull/12562)
