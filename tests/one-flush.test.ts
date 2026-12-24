import { afterEach, describe, expect, it } from 'vitest';
import { CONNECTION_ID, FakeEdge } from './support/fake-edge';
import { edit, sent, startPlugin, turns, type Running } from './support/plugin';

// Obsidian calls `flush` every 5 seconds and does not wait for the earlier call. These tests hold
// back one answer of Edge, so that a second trigger arrives meanwhile.

const CHANGES = 'POST /v1/notes/connections/{id}/changes';
const MANIFEST = 'POST /v1/notes/connections/{id}/manifest';

let running: Running | undefined;

afterEach(() => {
  running?.vault.remove();
  running = undefined;
});

async function start(edge: FakeEdge): Promise<Running> {
  running = await startPlugin(edge);
  return running;
}

describe('one flush at a time', () => {
  it('a trigger during a flush does not send the same changes again', async () => {
    const edge = new FakeEdge();
    const plugin = await start(edge);
    await edit(plugin, { path: 'A.md', at: 1_000 });
    const release = edge.hold(CHANGES);

    const first = plugin.core.flush(5_000);
    await turns();
    const second = plugin.core.flush(10_000);
    await turns();

    expect(sent(edge)).toEqual([[1, 'A.md']]);
    release();
    await Promise.all([first, second]);
    expect(sent(edge)).toEqual([[1, 'A.md']]);
    expect(plugin.core.status).toMatch(/Up to date/);
  });

  it('a change that became ready during a flush goes out after it, in one more flush', async () => {
    const edge = new FakeEdge();
    const plugin = await start(edge);
    await edit(plugin, { path: 'A.md', at: 1_000 });
    const release = edge.hold(CHANGES);
    const triggers = [plugin.core.flush(5_000)];
    await turns();

    await edit(plugin, { path: 'B.md', at: 6_000 });
    triggers.push(plugin.core.flush(10_000), plugin.core.flush(15_000));
    // A `create` waits 3 seconds for its `delete`, so only the clock of the last trigger releases it.
    plugin.vault.write('C.md', 'c\n');
    await plugin.core.accept({ name: 'create', path: 'C.md', isFolder: false, at: 16_000 });
    triggers.push(plugin.core.flush(20_000));
    await turns();
    release();
    await Promise.all(triggers);

    // The three triggers became one flush: one batch with both changes.
    expect(sent(edge)).toEqual([[1, 'A.md'], [2, 'B.md', 3, 'C.md']]);
  });

  it('a change during the manifest is not lost', async () => {
    const edge = new FakeEdge();
    const plugin = await start(edge);
    const core = await plugin.reopen();
    const release = edge.hold(MANIFEST);
    const first = core.flush(1_000);
    await turns();

    plugin.vault.write('A.md', 'a\n');
    await core.accept({ name: 'modify', path: 'A.md', isFolder: false, at: 2_000 });
    const second = core.flush(6_000);
    await turns();
    release();
    await Promise.all([first, second]);

    expect(sent(edge)).toEqual([[1, 'A.md']]);
  });

  it('a file that could not be read during the manifest asks for another manifest', async () => {
    const edge = new FakeEdge();
    const plugin = await start(edge);
    const core = await plugin.reopen();
    const release = edge.hold(MANIFEST);
    const first = core.flush(1_000);
    await turns();
    const manifests = edge.sent(`/v1/notes/connections/${CONNECTION_ID}/manifest`).length;

    await core.accept({ name: 'modify', path: 'Locked.md', isFolder: false, at: 2_000 });
    release();
    await first;
    await core.flush(6_000);

    expect(edge.sent(`/v1/notes/connections/${CONNECTION_ID}/manifest`)).toHaveLength(manifests + 1);
  });

  it('a flush that fails does not stop the next one', async () => {
    const edge = new FakeEdge();
    const plugin = await start(edge);
    await edit(plugin, { path: 'A.md', at: 1_000 });
    const save = plugin.vault.saveData.bind(plugin.vault);
    plugin.vault.saveData = () => Promise.reject(new Error('the disk is full'));
    await expect(plugin.core.flush(5_000)).rejects.toThrow(/disk/);
    plugin.vault.saveData = save;

    await edit(plugin, { path: 'B.md', at: 6_000 });
    await plugin.core.flush(10_000);

    expect(sent(edge)).toEqual([[1, 'A.md'], [2, 'B.md']]);
  });

  it('a request that ends in its time limit does not block the next flush, which sends the same batch', async () => {
    const edge = new FakeEdge();
    const plugin = await start(edge);
    const answer = edge.routes.get(CHANGES);
    edge.routes.set(CHANGES, () => {
      throw new Error('Edge did not answer in time');
    });
    await edit(plugin, { path: 'A.md', at: 1_000 });
    await plugin.core.flush(5_000);
    expect(plugin.core.status).toMatch(/1 changes wait.*in time/);
    edge.routes.set(CHANGES, answer ?? (() => ({ status: 500, body: null })));

    await plugin.core.flush(10_000);

    expect(sent(edge)).toEqual([[1, 'A.md'], [1, 'A.md']]);
    expect(plugin.core.status).toBe('Connected. Up to date.');
  });
});
