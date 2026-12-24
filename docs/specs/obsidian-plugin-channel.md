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

## One step at a time

Four steps change the connection, the device sequence and the outbox: the flush, **Connect**, **Pair** and **Unpair**. At most one of them runs, in the order in which they were asked for.

- **Flush.** A flush sends a manifest when one is necessary, then the outbox, and then applies the device queue. The plugin asks for one at its start and every 5 seconds, and does not wait for the earlier one. While a flush runs, all further triggers become one flush, which runs after it with the clock of the last trigger. So a change is never in two flushes, and a change that became ready during a flush goes out in the next one.
- **Connect** waits for the running flush. It never stops it, because the connection can stay the same: a batch that was cut off could still commit its sequences after the new manifest named the one to continue from.
- **Pair and Unpair** stop a flush and a Connect that run or wait. A stopped step gives up its request at once, and nothing reads the late answer. It saves nothing. Only after its end does the Pair or the Unpair change the state, so an answer for an earlier connection commits no sequence, clears no outbox and saves no state of a later one. A write from Ratatoskr that the plugin already applies to a file is finished first, and its result is kept.
- **A pairing is never stopped,** because its code works once. An Unpair during a pairing waits for its answer and then forgets the new credential.
- **A pairing that fails** keeps the connection. The next flush sends the stopped batch again with the same sequences.
- **The end of the plugin** stops the flush in the same way, because the next start opens the same `data.json`. The answer of that flush is not needed: the next start sends a manifest.
- A vault event waits for no step. When its file cannot be read while a manifest is on its way, the next flush sends another manifest.

Each request has a time limit, so a request without an answer fails its flush, and the next flush sends the same changes again with the same sequences. On desktop the limits are 60 seconds in total and 30 seconds without data. On mobile the limit is 60 seconds in total. Mobile cannot stop the request itself, so the plugin drops its late answer. The limit is for one request: a flush with many uploads can take longer. The local calls of the vault API have no time limit.

Tests: `tests/one-flush.test.ts`, `tests/owner-steps.test.ts`, `tests/transport-limits.test.ts`, `tests/request-url.test.ts`.

## Credential

The device credential and the refresh token never enter the vault folder, `data.json` included. The plugin uses the first store that the app has:

1. `app.secretStorage`;
2. `remote.safeStorage`, with the ciphertext in the local storage of the app profile;
3. memory, so the owner pairs again after a restart.

Tests: `tests/credential.test.ts`.

## Status only

When the connect answers `notes.connection.vault_already_connected` with `channel = sync` or `channel = cli`, the plugin sends no batch, applies no write and shows its status only. With `channel = plugin` it uses the existing connection.

Tests: `tests/sync.test.ts`.
