import { MAX_BATCH_CHANGES } from '../api/notes';
import { Batcher, DeviceSequence } from './batcher';
import type { Channel } from './channel';
import type { PluginState } from './state';
import type { VaultEvent, VaultReader } from './types';

/**
 * The changes of the vault on their way to Ratatoskr: the events in order, the device sequence, the
 * outbox and the manifest. Only `accept` runs beside a step of the core. Everything else belongs to
 * the one step that runs.
 */
export class Outbox {
  readonly #state: PluginState;
  readonly #sequence: DeviceSequence;
  readonly #batcher: Batcher;
  /** The events run one after the other, in the order that the vault reported them. */
  #events: Promise<void> = Promise.resolve();

  constructor(state: PluginState, vault: VaultReader) {
    this.#state = state;
    this.#sequence = new DeviceSequence(state.nextSequence);
    const known = new Map(Object.entries(state.known));
    this.#batcher = new Batcher({ facts: (path) => vault.facts(path), sequence: this.#sequence, known });
  }

  /** Resolves when every event so far was read. */
  get events(): Promise<void> {
    return this.#events;
  }

  /** Queues one vault event behind the earlier ones. It never rejects. */
  accept(event: VaultEvent): Promise<void> {
    this.#events = this.#events.then(async () => {
      if (this.#state.blocked !== null) {
        return;
      }
      try {
        await this.#batcher.accept(event);
      } catch {
        // The file is gone or cannot be read. Only a manifest can describe the vault now.
        this.#state.needsManifest = true;
      }
    });
    return this.#events;
  }

  /** Moves the changes that are ready at `now` into the outbox. */
  release(now: number): void {
    this.#state.outbox.push(...this.#batcher.take(now));
  }

  /** Notes starts the device sequence of a new connection at 0. */
  restart(): void {
    this.#commit(0);
    this.#sequence.resume(0);
  }

  /** Sends the outbox in batches. A `mismatch` ends it: another device owns the connection. */
  async send(channel: Channel): Promise<'sent' | 'mismatch'> {
    while (this.#state.outbox.length > 0) {
      const outcome = await channel.send(this.#state.outbox.slice(0, MAX_BATCH_CHANGES));
      if (outcome.kind === 'mismatch') {
        return 'mismatch';
      }
      const waiting = this.#state.outbox.length;
      this.#commit(outcome.committed);
      // A gap, or a committed sequence that this device never gave: the plugin lost changes.
      if (outcome.kind === 'gap' || outcome.committed >= this.#sequence.next) {
        this.#state.needsManifest = true;
        await this.reconcileIfNeeded(channel);
      } else if (this.#state.outbox.length === waiting) {
        throw new Error('the notes service committed no change of the batch');
      }
    }
    return 'sent';
  }

  async reconcileIfNeeded(channel: Channel): Promise<void> {
    if (!this.#state.needsManifest) {
      return;
    }
    // Cleared first: an event that cannot be read during the manifest asks for another one.
    this.#state.needsManifest = false;
    const answer = await channel.reconcile().catch((error: unknown) => {
      this.#state.needsManifest = true;
      throw error;
    });
    this.#batcher.replaceKnown(answer.known);
    this.#commit(Math.max(this.#state.committedSequence, answer.committed ?? 0));
    // The manifest describes the vault now, so the changes that wait are already in it.
    this.#state.outbox = [];
    this.#sequence.resume(this.#state.committedSequence);
  }

  /** Writes the sequence and the known files into the state, before it is saved. */
  record(): void {
    this.#state.nextSequence = this.#sequence.next;
    this.#state.known = Object.fromEntries(this.#batcher.known);
  }

  #commit(committed: number): void {
    this.#state.committedSequence = committed;
    this.#state.outbox = this.#state.outbox.filter((change) => change.sequence > committed);
  }
}
