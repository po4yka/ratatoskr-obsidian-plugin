/** The owner paired or unpaired, or the plugin ended, while a step waited. The step ends there. */
export class StoppedError extends Error {
  override readonly name = 'StoppedError';
}

/**
 * The steps that change the state of the plugin. They run one after the other, so no step ever sees
 * the connection, the sequence or the outbox change under it.
 *
 * `stop` keeps that order short. A stoppable step that waits in `wait` gives up at once, and its
 * late answer reaches nobody. Only then does the step behind it start.
 */
export class Steps {
  #last: Promise<void> = Promise.resolve();
  readonly #stoppable = new Set<AbortController>();
  #current: AbortSignal | null = null;

  /** Runs `step` after every earlier one. A step that was stopped resolves, whatever it failed with. */
  add(step: () => Promise<void>, kind: 'stoppable' | 'whole'): Promise<void> {
    const controller = new AbortController();
    if (kind === 'stoppable') {
      this.#stoppable.add(controller);
    }
    const done = this.#last.then(async () => {
      this.#current = controller.signal;
      try {
        await step();
      } catch (error) {
        if (!controller.signal.aborted) {
          throw error;
        }
      } finally {
        this.#stoppable.delete(controller);
      }
    });
    // A failure belongs to the caller of the step, not to the next step.
    this.#last = done.catch(() => undefined);
    return done;
  }

  /** Stops every stoppable step that runs or waits for its turn. */
  stop(): void {
    for (const controller of this.#stoppable) {
      controller.abort();
    }
  }

  /** The running step was stopped. It must write nothing any more. */
  get stopped(): boolean {
    return this.#current?.aborted === true;
  }

  /** Starts `work` for the running step and waits for it, at most until the step is stopped. */
  wait<T>(work: () => Promise<T>): Promise<T> {
    const signal = this.#current;
    return new Promise<T>((resolve, reject) => {
      const stop = (): void => reject(new StoppedError('the step was stopped'));
      if (signal?.aborted === true) {
        stop();
        return;
      }
      signal?.addEventListener('abort', stop, { once: true });
      // The listener goes with the answer: one flush can wait for thousands of requests.
      work()
        .then(resolve, reject)
        .finally(() => signal?.removeEventListener('abort', stop));
    });
  }
}
