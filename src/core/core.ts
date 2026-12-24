import { EdgeClient } from '../api/edge';
import type { Transport } from '../api/http';
import { Channel, StaleBytesError } from './channel';
import { connectVault, isConnectionGone, stopReason } from './connect';
import { chooseCredentialStore } from './credential-store';
import type { CoreOptions } from './options';
import { Outbox } from './outbox';
import { DeviceSession } from './session';
import { loadState, type PluginState } from './state';
import { statusText } from './status';
import { Steps } from './steps';
import type { VaultEvent, VaultReader } from './types';

export type { CoreOptions } from './options';
export type { VaultReader } from './types';

/** The plugin without Obsidian: pairing, connect, manifest, uploads, change batches and the writes of Ratatoskr. */
export class RatatoskrCore {
  readonly #options: CoreOptions;
  readonly #edge: EdgeClient;
  readonly #session: DeviceSession;
  readonly #state: PluginState;
  readonly #outbox: Outbox;
  /** `flush`, `connect`, `pair` and `unpair`: at most one of them runs. */
  readonly #steps = new Steps();
  /** The vault for a manifest. A stopped step does not hash the rest of it. */
  readonly #vault: VaultReader;
  #channel: Channel | null = null;
  #error: string | null = null;
  /** The flush that waits for its turn. Every trigger until then joins it, with its later clock. */
  #waitingFlush: Promise<void> | null = null;
  #flushAt = 0;

  private constructor(options: CoreOptions, state: PluginState) {
    this.#options = options;
    const transport = options.transport ?? refuseEveryRequest;
    this.#edge = new EdgeClient((request) => this.#steps.wait(() => transport(request)));
    const { vault } = options;
    this.#vault = {
      facts: (path) => this.#steps.wait(() => vault.facts(path)),
      read: (path) => vault.read(path),
      list: () => vault.list(),
    };
    this.#session = new DeviceSession({
      edge: this.#edge,
      store: chooseCredentialStore(options.credentials),
      currentOrigin: options.edgeOrigin,
    });
    this.#state = state;
    this.#outbox = new Outbox(state, vault);
  }

  /**
   * Opens the core at each start. The vault can have changed while the plugin was disabled, and no
   * event reports that, so a connected core sends a manifest before its next batch (design D5).
   */
  static async open(options: CoreOptions): Promise<RatatoskrCore> {
    const state = await loadState(options.host);
    state.needsManifest ||= state.connectionId !== null;
    return new RatatoskrCore(options, state);
  }

  get status(): string {
    const memoryOnly = this.#session.storeKind === 'memory';
    const paired = this.#session.paired;
    const olderCredential = paired && !this.#session.hasOrigin;
    const originChanged = paired && !olderCredential && !this.#session.originMatches;
    const facts = { paired, memoryOnly, olderCredential, originChanged, updateObsidian: this.#options.transport === null };
    return statusText({ ...facts, state: this.#state, error: this.#error });
  }

  /**
   * Pairs as a new device. A connection of an earlier device is not used again. No other step stops
   * a pairing, because its code works once and a lost answer would lose the credential.
   */
  pair(code: string): Promise<void> {
    this.#steps.stop();
    return this.#steps.add(async () => {
      await this.#session.pair({ code, deviceName: this.#options.deviceName });
      Object.assign(this.#state, { connectionId: null, blocked: null, outbox: [] });
      this.#channel = null;
      await this.#save();
    }, 'whole');
  }

  /** Forgets the device credential and the connection of this device. */
  unpair(): Promise<void> {
    this.#steps.stop();
    return this.#steps.add(async () => {
      this.#session.forget();
      Object.assign(this.#state, { connectionId: null, blocked: null, outbox: [], needsManifest: false });
      this.#channel = null;
      this.#error = null;
      await this.#save();
    }, 'whole');
  }

  /** Connects the vault with `channel = plugin`, or becomes status-only when another channel has it. */
  connect(): Promise<void> {
    return this.#steps.add(async () => {
      await this.#connectVault();
      await this.#save();
      await this.#run(() => this.#reconcileIfNeeded());
    }, 'stoppable');
  }

  /** Ends the core with the plugin. A new core can open on the same data, so this one writes nothing more. */
  close(): void {
    this.#steps.stop();
  }

  /** Queues one vault event behind the earlier ones. It never rejects. */
  accept(event: VaultEvent): Promise<void> {
    return this.#outbox.accept(event);
  }

  /**
   * Releases the ready changes, sends the outbox and applies the device queue. `now` is the injected
   * clock. The app does not wait for the earlier call, so at most one flush runs and one waits.
   */
  flush(now: number): Promise<void> {
    this.#flushAt = now;
    this.#waitingFlush ??= this.#steps.add(() => {
      this.#waitingFlush = null;
      return this.#flush(this.#flushAt);
    }, 'stoppable');
    return this.#waitingFlush;
  }

  async #flush(now: number): Promise<void> {
    await this.#steps.wait(() => this.#outbox.events);
    if (this.#state.blocked !== null) {
      return;
    }
    this.#outbox.release(now);
    await this.#run(async () => {
      try {
        await this.#reconcileIfNeeded();
        await this.#sendOutbox();
      } catch (error) {
        if (!isConnectionGone(error)) {
          throw error;
        }
        // Notes failed the connection. Connect again once, and describe the vault with a manifest.
        await this.#connectVault();
        await this.#reconcileIfNeeded();
        await this.#sendOutbox();
      }
      // After the changes: the echo of a write that the last pull applied acknowledges it first.
      if (this.#state.blocked === null) {
        await this.#currentChannel()?.pull(now);
      }
    });
  }

  async #connectVault(): Promise<void> {
    const body = { channel: 'plugin', vault_key: this.#options.vaultKey, vault_display_name: this.#options.vaultName } as const;
    const connected = await connectVault({ edge: this.#edge, session: this.#session }, body);
    if ('connectionId' in connected) {
      this.#adopt(connected.connectionId);
      return;
    }
    // Another device owns the connection (`channel_mismatch`), or another channel has the vault.
    Object.assign(this.#state, { blocked: connected.blocked, outbox: [] }, connected.blocked === 'channel_mismatch' ? {} : { connectionId: null });
  }

  #adopt(connectionId: string): void {
    if (connectionId !== this.#state.connectionId) {
      this.#outbox.restart();
    }
    Object.assign(this.#state, { connectionId, blocked: null, needsManifest: true });
    this.#channel = null;
  }

  #currentChannel(): Channel | null {
    const connectionId = this.#state.connectionId;
    // Checked before the reconcile lists and hashes the vault: a call that cannot be sent reads nothing.
    const canSend = this.#options.transport !== null && this.#session.paired && this.#session.originMatches;
    if (connectionId === null || !canSend) {
      return null;
    }
    const app = this.#options.app;
    const writes = app === undefined ? undefined : { app, changed: (event: VaultEvent) => this.#steps.wait(() => this.accept(event)), results: this.#state.results };
    this.#channel ??= new Channel({ edge: this.#edge, session: this.#session, vault: this.#vault, connectionId, writes });
    return this.#channel;
  }

  async #sendOutbox(): Promise<void> {
    const channel = this.#state.blocked === null ? this.#currentChannel() : null;
    if (channel !== null && (await this.#outbox.send(channel)) === 'mismatch') {
      this.#stop('channel_mismatch');
    }
  }

  async #reconcileIfNeeded(): Promise<void> {
    const channel = this.#state.blocked === null ? this.#currentChannel() : null;
    if (channel !== null) {
      await this.#outbox.reconcileIfNeeded(channel);
    }
  }

  /** A channel mismatch or a removal by the owner, on any route: stop sending until the owner acts. */
  #stop(blocked: 'channel_mismatch' | 'removed' | null): void {
    if (blocked !== null) {
      Object.assign(this.#state, { blocked, outbox: [] });
    }
  }

  /** Runs a part of a step, keeps its failure for the status line, and saves the state. A stopped step does neither. */
  async #run(step: () => Promise<void>): Promise<void> {
    try {
      await step();
      this.#error = null;
    } catch (error) {
      if (this.#steps.stopped) {
        return;
      }
      if (error instanceof StaleBytesError) {
        this.#state.needsManifest = true;
      }
      this.#stop(stopReason(error));
      this.#error = error instanceof Error ? error.message : String(error);
    } finally {
      await this.#save();
    }
  }

  async #save(): Promise<void> {
    if (this.#steps.stopped) {
      return;
    }
    this.#outbox.record();
    await this.#options.host.saveData(this.#state);
  }
}

/** The transport of an app that cannot send safely. It sends nothing. */
const refuseEveryRequest: Transport = () => Promise.reject(new Error('Update Obsidian. This version cannot send safely.'));
