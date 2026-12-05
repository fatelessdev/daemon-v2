import { MetaError } from '@factory/logging/errors';

/**
 * An undo log for a fold that takes one input per step and resumes from an
 * earlier step instead of starting over. Every mutation of the fold's state
 * goes through the journal, which records how to reverse it; rolling back to
 * a step undoes everything recorded since that step began, restoring the
 * state exactly as it was there. The journal keeps only what returning to
 * its last steps needs ({@link keepSteps}). With recording off the methods
 * only mutate, so a one-shot fold pays nothing for being resumable.
 *
 * An undone `Map` delete re-inserts the key last, so a fold whose result
 * depends on map iteration order must not delete through the journal.
 */
export class UndoJournal {
  private undos: Array<() => void> = [];

  // How many undos the journal recorded and has forgotten since.
  private forgotten = 0;

  // Where each step the journal can still return to began, as a count of
  // undos recorded before it; the first of them is step `firstStep`.
  private readonly stepStarts: number[] = [];

  private firstStep = 0;

  recording = true;

  /** How many steps the fold has taken. */
  get steps(): number {
    return this.firstStep + this.stepStarts.length;
  }

  /** Starts the fold's next step. */
  beginStep(): void {
    this.stepStarts.push(this.position);
  }

  /** Counts `count` more steps as taken, with no way back into them. */
  skipSteps(count: number): void {
    this.forget(this.position);
    this.firstStep = this.steps + count;
    this.stepStarts.length = 0;
  }

  /** Whether {@link rollbackToStep} can return to the start of `step`. */
  reachesStep(step: number): boolean {
    if (step === this.steps) return true;
    const start =
      step >= this.firstStep
        ? this.stepStarts[step - this.firstStep]
        : undefined;
    return start !== undefined && start >= this.forgotten;
  }

  /** Restores the state from before `step`; the steps from it on are undone. */
  rollbackToStep(step: number): void {
    if (step === this.steps) return;
    const start = this.stepStarts[step - this.firstStep];
    if (start === undefined || start < this.forgotten) {
      throw new MetaError('The journal no longer reaches this step', {
        value: {
          requestedStep: step,
          firstRetainedStep: this.firstStep,
          stepCount: this.steps,
        },
      });
    }
    const keep = start - this.forgotten;
    for (let index = this.undos.length - 1; index >= keep; index--) {
      this.undos[index]?.();
    }
    this.undos.length = keep;
    this.stepStarts.length = step - this.firstStep;
  }

  /** Forgets what returning to any but the last `count` steps needs. */
  keepSteps(count: number): void {
    const dropped = this.stepStarts.length - count;
    if (dropped <= 0) return;
    this.forget(this.stepStarts[dropped] as number);
    this.stepStarts.splice(0, dropped);
    this.firstStep += dropped;
  }

  private get position(): number {
    return this.forgotten + this.undos.length;
  }

  // Drops the undos recorded before `position`.
  private forget(position: number): void {
    const count = position - this.forgotten;
    if (count <= 0) return;
    this.undos.splice(0, count);
    this.forgotten += count;
  }

  record(undo: () => void): void {
    if (this.recording) this.undos.push(undo);
  }

  assign<T extends object, K extends keyof T>(
    target: T,
    key: K,
    value: T[K]
  ): void {
    const previous = target[key];
    if (Object.is(previous, value)) return;
    target[key] = value;
    if (this.recording) {
      this.undos.push(() => {
        target[key] = previous;
      });
    }
  }

  mapSet<K, V>(map: Map<K, V>, key: K, value: V): void {
    if (this.recording) {
      if (map.has(key)) {
        const previous = map.get(key) as V;
        this.undos.push(() => map.set(key, previous));
      } else {
        this.undos.push(() => map.delete(key));
      }
    }
    map.set(key, value);
  }

  mapDelete<K, V>(map: Map<K, V>, key: K): void {
    if (!map.has(key)) return;
    const previous = map.get(key) as V;
    map.delete(key);
    if (this.recording) this.undos.push(() => map.set(key, previous));
  }

  weakMapSet<K extends object, V>(map: WeakMap<K, V>, key: K, value: V): void {
    if (this.recording) {
      if (map.has(key)) {
        const previous = map.get(key) as V;
        this.undos.push(() => map.set(key, previous));
      } else {
        this.undos.push(() => map.delete(key));
      }
    }
    map.set(key, value);
  }

  setAdd<T>(set: Set<T>, value: T): void {
    if (set.has(value)) return;
    set.add(value);
    if (this.recording) this.undos.push(() => set.delete(value));
  }

  weakSetAdd<T extends object>(set: WeakSet<T>, value: T): void {
    if (set.has(value)) return;
    set.add(value);
    if (this.recording) this.undos.push(() => set.delete(value));
  }

  push<T>(array: T[], value: T): void {
    array.push(value);
    if (this.recording) {
      this.undos.push(() => {
        array.pop();
      });
    }
  }

  shift<T>(array: T[]): T | undefined {
    if (array.length === 0) return undefined;
    const value = array.shift() as T;
    if (this.recording) {
      this.undos.push(() => {
        array.unshift(value);
      });
    }
    return value;
  }

  pop<T>(array: T[]): T | undefined {
    if (array.length === 0) return undefined;
    const value = array.pop() as T;
    if (this.recording) {
      this.undos.push(() => {
        array.push(value);
      });
    }
    return value;
  }

  removeAt<T>(array: T[], index: number): T | undefined {
    if (index < 0 || index >= array.length) return undefined;
    const [value] = array.splice(index, 1) as [T];
    if (this.recording) {
      this.undos.push(() => {
        array.splice(index, 0, value);
      });
    }
    return value;
  }
}
