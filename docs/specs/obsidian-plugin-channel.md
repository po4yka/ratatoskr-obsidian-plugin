# Obsidian plugin channel

How the plugin sends the changes of a vault to Ratatoskr, applies the writes of Ratatoskr to the vault, and keeps its credential. The contracts with `ratatoskr-notes` are `docs/specs/notes-device-channels.md` and `docs/specs/notes-write-delivery.md` of `ratatoskr-workspace`.

## Changes from the vault

- A vault `rename` event of a file becomes one `renamed` change that names the old path. A `modify` event becomes an `updated` change. When Obsidian rewrites a link in another note, that note is an `updated` change.
- Each change carries the next device sequence.
- The `rename` event of a folder is skipped. The `rename` event of each file in it is sent, so each file moves once.
- A `create` and a `delete` with equal content hashes within 3 seconds, in either order, become one `renamed` change. This is how a rename outside Obsidian arrives. Two empty files pair only when they also have the same file name.
- Paths are sent in Unicode NFC.

Tests: `tests/batcher.test.ts`, `tests/sync-order.test.ts`.

## Writes from Ratatoskr

- The plugin reads the device queue page by page and sends the cursor back exactly as notes sent it. It applies and reports each operation before the next one.
- Before it applies an operation, it compares the hash of the local file with the base hash of the operation. When they differ, the local file does not change. The plugin reports `base_mismatch` with the local hash, and the local file goes to notes as an `updated` change, or as `deleted` when there is no file.
- The exception is a file that already has the result of the operation, because an earlier report was lost. The plugin reports `applied` and changes nothing.
- For a rename, each linking note that notes lists must have its base hash too. When one differs, nothing is renamed.
- A `rename` or a `move` calls `app.fileManager.renameFile` once, so that Obsidian updates the links on the device. The plugin reports `applied` with the hash of the file at its new path. Each file whose links changed reaches notes as an `updated` change.

Tests: `tests/apply-operation.test.ts`, `tests/apply-rewrites.test.ts`, `tests/apply-retry.test.ts`.

## Credential

The device credential and the refresh token never enter the vault folder, `data.json` included. The plugin uses the first store that the app has:

1. `app.secretStorage`;
2. `remote.safeStorage`, with the ciphertext in the local storage of the app profile;
3. memory, so the owner pairs again after a restart.

Tests: `tests/credential.test.ts`.

## Status only

When the connect answers `notes.connection.vault_already_connected` with `channel = sync` or `channel = cli`, the plugin sends no batch, applies no write and shows its status only. With `channel = plugin` it uses the existing connection.

Tests: `tests/sync.test.ts`.
