# Requirements

The requirements come from the workspace changes `add-notes-vault-connections` (spec
`notes-device-channels`, design D5) and `add-notes-write-back` (spec `notes-write-delivery`, design D5
and D6). This file lists the part that this repository owns.

1. The plugin pairs through Platform device pairing as a registered device of kind
   `obsidian_plugin`.
2. The plugin keeps its credential outside the vault folder: `app.secretStorage` where the app
   has it, `remote.safeStorage` as the fallback, and memory only where neither exists. It never writes the
   credential into `data.json`.
3. The plugin connects the vault with `channel = plugin` and its vault key.
4. A change batch holds at most 256 changes. Each change names the NFC path, the kind, the SHA-256
   and the byte length of the new bytes (not for `deleted`), and the device sequence.
5. Bytes that Ratatoskr does not hold are uploaded through the transfer contract before the batch
   that names them.
6. After a gap that the plugin cannot prove it observed, it sends a manifest of every path and hash.
7. In a vault that already has a `sync` or a `cli` connection, the plugin sends no change and applies
   no write.
8. For `notes.channel_mismatch`, the plugin shows a message that points the owner to Obsidian Sync.
9. The plugin reads the device queue of the connection in order and applies each write through the
   vault API, only when the path is safe and the local file has the base hash of the write.
10. The plugin reports the result of each write, in queue order. On a base difference it changes
    nothing, reports `base_mismatch`, and sends the local file as a change.
