import { afterEach, describe, expect, it } from 'vitest';
import type { FileFacts, VaultReader } from '../src/core/types';
import { FakeEdge } from './support/fake-edge';
import { FIRST, onePage, operation, results, serveQueue, sha } from './support/device-queue';
import { FakeObsidian } from './support/fake-obsidian';
import { edit, sent, settle, startPlugin, stored, turns, type Running } from './support/plugin';
import type { TestVault } from './support/test-vault';

// Pair, Unpair and Connect, and the end of the plugin, while a flush waits for a held answer of Edge.

const CHANGES = 'POST /v1/notes/connections/{id}/changes';
const MANIFEST = 'POST /v1/notes/connections/{id}/manifest';
const CONNECT = 'POST /v1/notes/connections';
const PAIR = 'POST /v1/devices/pair';
const REFRESH = 'POST /v1/sessions/refresh';
const SECOND_ID = '0199a1b2-0000-7000-8000-0000000c0002';

let running: Running | undefined;

afterEach(() => {
  running?.vault.remove();
  running = undefined;
});

async function start(edge: FakeEdge, reader?: (vault: TestVault) => VaultReader): Promise<Running> {
  running = await startPlugin(edge, reader === undefined ? {} : { reader });
  return running;
}

describe('the steps of the owner during a flush', () => {
  it('Unpair does not wait for the held answer, and the answer changes nothing', async () => {
    const edge = new FakeEdge();
    const plugin = await start(edge);
    await edit(plugin, { path: 'A.md', at: 1_000 });
    const release = edge.hold(CHANGES);
    const flush = plugin.core.flush(5_000);
    await turns();

    // The answer is still held: a wait for it would end in the time limit of the test.
    await plugin.core.unpair();
    const unpaired = await stored(plugin);
    release();
    await flush;

    expect(await stored(plugin)).toEqual(unpaired);
    expect(unpaired).toMatchObject({ connectionId: null, committedSequence: 0, outbox: [] });
    expect(plugin.core.status).toMatch(/^Not paired\.[^.]*\.$/);
  });

  it('an old answer commits nothing for the next connection', async () => {
    const edge = new FakeEdge();
    const plugin = await start(edge);
    for (const [index, path] of ['A.md', 'B.md', 'C.md'].entries()) {
      await edit(plugin, { path, at: 1_000 + index });
    }
    const release = edge.hold(CHANGES);
    const old = plugin.core.flush(5_000);
    await turns();

    await plugin.core.unpair();
    await plugin.core.pair('PAIR-0002');
    edge.answer(CONNECT, { status: 202, body: { connection_id: SECOND_ID, channel: 'plugin', state: 'connecting' } });
    await plugin.core.connect();
    await edit(plugin, { path: 'D.md', at: 6_000 });
    const releaseNew = edge.hold(CHANGES);
    const next = plugin.core.flush(10_000);
    await turns();
    // The old batch committed 1 to 3 on the first connection. The new connection has only 1, and no answer yet.
    release();
    await old;
    await turns();

    expect(plugin.core.status).toMatch(/1 changes wait/);
    releaseNew();
    await next;
    expect(await stored(plugin)).toMatchObject({ connectionId: SECOND_ID, committedSequence: 1, nextSequence: 2, outbox: [] });
  });

  it('a new pairing stops the flush of the earlier device', async () => {
    const edge = new FakeEdge();
    const plugin = await start(edge);
    await edit(plugin, { path: 'A.md', at: 1_000 });
    const release = edge.hold(CHANGES);
    const flush = plugin.core.flush(5_000);
    await turns();

    await plugin.core.pair('PAIR-0002');
    release();
    await flush;

    expect(await stored(plugin)).toMatchObject({ connectionId: null, committedSequence: 0, outbox: [] });
  });

  it('a pairing that fails keeps the connection, and the next flush sends the stopped batch with its sequence', async () => {
    const edge = new FakeEdge();
    const plugin = await start(edge);
    await edit(plugin, { path: 'A.md', at: 1_000 });
    edge.hold(CHANGES);
    const flush = plugin.core.flush(5_000);
    await turns();
    edge.answer(PAIR, { status: 404, body: { code: 'edge.pairing.unknown_code', message: 'No.', retryable: false } });

    await expect(plugin.core.pair('PAIR-0002')).rejects.toThrow(/404/);
    await flush;
    await plugin.core.flush(10_000);

    expect(sent(edge)).toEqual([[1, 'A.md'], [1, 'A.md']]);
    expect(plugin.core.status).toBe('Connected. Up to date.');
  });

  it('a late renewal of the session stores no credential after Unpair', async () => {
    const edge = new FakeEdge();
    const plugin = await start(edge);
    edge.answer(CHANGES, { status: 401, body: { code: 'edge.unauthenticated', message: 'No.', retryable: false } });
    edge.answer(REFRESH, { status: 200, body: { credential: 'cred_late', refresh_token: 'rft_late' } });
    const release = edge.hold(REFRESH);
    await edit(plugin, { path: 'A.md', at: 1_000 });
    const flush = plugin.core.flush(5_000);
    await turns();
    expect(edge.sent('/v1/sessions/refresh')).toHaveLength(1);

    await plugin.core.unpair();
    release();
    await flush;
    await turns();

    expect(plugin.core.status).toMatch(/^Not paired/);
    expect((await plugin.reopen()).status).toMatch(/^Not paired/);
  });

  it('Unpair waits for a pairing, because its code works once, and wins', async () => {
    const edge = new FakeEdge();
    const plugin = await start(edge);
    const release = edge.hold(PAIR);
    const pair = plugin.core.pair('PAIR-0002');
    await turns();

    const unpair = plugin.core.unpair();
    await turns();
    release();
    await Promise.all([pair, unpair]);

    expect(plugin.core.status).toMatch(/^Not paired/);
  });
});

describe('Connect, and the waits that Unpair stops', () => {
  it('Connect waits for the running flush', async () => {
    const edge = new FakeEdge();
    const plugin = await start(edge);
    await edit(plugin, { path: 'A.md', at: 1_000 });
    const release = edge.hold(CHANGES);
    const flush = plugin.core.flush(5_000);
    await turns();
    const before = edge.requests.length;

    const connect = plugin.core.connect();
    await turns();
    expect(edge.routesAfter(before)).toEqual([]);
    release();
    await Promise.all([flush, connect]);

    expect(edge.routesAfter(before)).toEqual([CONNECT, MANIFEST]);
  });

  it('Unpair stops a connect that waits for its manifest', async () => {
    const edge = new FakeEdge();
    const plugin = await start(edge);
    edge.hold(MANIFEST);
    const connect = plugin.core.connect();
    await turns();

    await plugin.core.unpair();
    await connect;

    expect(await stored(plugin)).toMatchObject({ connectionId: null, needsManifest: false });
  });

  it('Unpair does not wait for a slow read of the vault', async () => {
    const edge = new FakeEdge();
    let slow = false;
    const plugin = await start(edge, (vault) => ({
      facts: (path): Promise<FileFacts> => (slow ? new Promise(() => undefined) : vault.facts(path)),
      read: (path) => vault.read(path),
      list: () => vault.list(),
    }));
    slow = true;
    void plugin.core.accept({ name: 'modify', path: 'A.md', isFolder: false, at: 1_000 });
    const flush = plugin.core.flush(5_000);

    await plugin.core.unpair();
    await flush;

    expect(plugin.core.status).toMatch(/^Not paired/);
  });
});

describe('Unpair during the device queue', () => {
  it('does not wait for the event of a base mismatch', async () => {
    const edge = new FakeEdge();
    serveQueue(edge, { pages: onePage(operation({ operation_id: FIRST, kind: 'delete', path: 'A.md', base_hash: sha('old\n') })) });
    const app = new FakeObsidian({ 'A.md': 'new\n' });
    let slow = false;
    running = await startPlugin(edge, {
      app,
      reader: () => ({ read: app.read, list: app.list, facts: (path) => (slow ? new Promise(() => undefined) : app.facts(path)) }),
    });
    slow = true;
    const flush = running.core.flush(5_000);
    await turns();

    await running.core.unpair();
    await flush;

    expect(app.calls).toEqual([]);
    expect(results(edge)).toEqual([]);
    expect(running.core.status).toMatch(/^Not paired/);
  });
});

describe('the end of the plugin', () => {
  it('a closed core sends and saves nothing after the held answer', async () => {
    const edge = new FakeEdge();
    const plugin = await start(edge);
    await edit(plugin, { path: 'A.md', at: 1_000 });
    const release = edge.hold(CHANGES);
    const flush = plugin.core.flush(5_000);
    await turns();
    const before = { state: await stored(plugin), requests: edge.requests.length };

    plugin.core.close();
    release();
    await settle(flush);

    expect(await stored(plugin)).toEqual(before.state);
    expect(edge.requests).toHaveLength(before.requests);
  });
});
