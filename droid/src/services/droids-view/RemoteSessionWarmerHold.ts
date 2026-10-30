import { getPausedMachines } from '@/services/droids-view/droidState';
import type { RemoteSessionWarmer } from '@/services/droids-view/RemoteSessionWarmer';
import type {
  RemoteSessionWarmerDeps,
  WarmCandidate,
  WarmOptions,
} from '@/services/droids-view/types';
import { isKnownStopped } from '@/services/machines/utils';

interface WarmMachine {
  active: boolean;
  /** One of its droids is likely to be opened next. */
  wake: boolean;
  priority: boolean;
  /** One of its droids started working or waiting since the last warm. */
  started: boolean;
  changed: boolean;
  lastActivityAt: number;
}

/**
 * One view's hold on the warmer, from when it opens until it closes. A
 * machine is dialed once per hold, and again when one of its droids starts
 * working or waiting, changes, or is selected. A computer a dial found or
 * its provider reports paused is woken once per hold when one of its droids
 * is likely to be opened next.
 */
export class RemoteSessionWarmerHold {
  private readonly deps: RemoteSessionWarmerDeps;

  private readonly warmer: RemoteSessionWarmer;

  private readonly dialed = new Set<string>();

  private readonly woken = new Set<string>();

  /** Sessions that worked or waited at the last warm. */
  private active = new Set<string>();

  private priorityMachineId: string | undefined;

  private released = false;

  constructor(deps: RemoteSessionWarmerDeps, warmer: RemoteSessionWarmer) {
    this.deps = deps;
    this.warmer = warmer;
  }

  /**
   * Dials the machines of `candidates` that aren't connected: the selected
   * droid's first, then those of droids that work or wait, then the rest,
   * newest droid first. Wakes the paused ones with a droid to wake for, and
   * skips the others whose provider reports them stopped.
   */
  warm(
    candidates: readonly WarmCandidate[],
    { isConnected, priority, changed }: WarmOptions
  ): void {
    if (this.released) return;
    const machines = new Map<string, WarmMachine>();
    const machineFor = (machineId: string): WarmMachine => {
      let machine = machines.get(machineId);
      if (!machine) {
        machine = {
          active: false,
          wake: false,
          priority: false,
          started: false,
          changed: false,
          lastActivityAt: 0,
        };
        machines.set(machineId, machine);
      }
      return machine;
    };
    const active = new Set<string>();
    let priorityMachineId: string | undefined;
    for (const candidate of candidates) {
      const machine = machineFor(candidate.machineId);
      if (candidate.active) {
        active.add(candidate.sessionId);
        machine.active = true;
        if (!this.active.has(candidate.sessionId)) machine.started = true;
      }
      if (candidate.wake) machine.wake = true;
      if (candidate.sessionId === priority) {
        machine.priority = true;
        priorityMachineId = candidate.machineId;
      }
      machine.lastActivityAt = Math.max(
        machine.lastActivityAt,
        candidate.lastActivityAt
      );
    }
    for (const machineId of changed ?? []) machineFor(machineId).changed = true;
    this.active = active;
    const newlySelected =
      priorityMachineId === this.priorityMachineId
        ? undefined
        : priorityMachineId;
    this.priorityMachineId = priorityMachineId;
    const ordered = [...machines].sort(
      ([, left], [, right]) =>
        Number(right.priority) - Number(left.priority) ||
        Number(right.active) - Number(left.active) ||
        right.lastActivityAt - left.lastActivityAt
    );
    let paused: ReadonlySet<string> | undefined;
    const isPaused = (machineId: string): boolean => {
      paused ??= getPausedMachines(this.deps.getMachines());
      return paused.has(machineId);
    };
    let stoppedIds: ReadonlySet<string> | undefined;
    const isStopped = (machineId: string): boolean => {
      stoppedIds ??= new Set(
        this.deps
          .getMachines()
          .filter(({ computer }) => computer && isKnownStopped(computer))
          .map(({ id }) => id)
      );
      return stoppedIds.has(machineId);
    };
    const machineIds: string[] = [];
    const retry = new Set<string>();
    for (const [machineId, machine] of ordered) {
      if (isConnected(machineId)) continue;
      if (machine.wake && isPaused(machineId)) {
        if (!this.woken.has(machineId)) {
          this.woken.add(machineId);
          this.deps.wakeMachine(machineId);
        }
        continue;
      }
      // A dial can't reach a computer its provider reports stopped, unless
      // one of its droids changing since says it started.
      const stopped = isStopped(machineId);
      if (!machine.changed && stopped) continue;
      if (
        this.dialed.has(machineId) &&
        !machine.started &&
        !machine.changed &&
        machineId !== newlySelected
      ) {
        continue;
      }
      // A selected droid's machine skips the hold-off of a recent failure,
      // but not one that found it paused: only a wake reaches that.
      const retries =
        (machine.active ||
          machine.changed ||
          (machine.priority && !isPaused(machineId))) &&
        this.warmer.claimRetry(machineId);
      // The inventory dials a computer reported stopped only on a retry;
      // counting it dialed otherwise would skip it until it changes again.
      if (stopped && !retries) continue;
      this.dialed.add(machineId);
      machineIds.push(machineId);
      if (retries) retry.add(machineId);
    }
    this.dial(machineIds, retry);
  }

  release(): void {
    this.released = true;
  }

  /**
   * One call, so the inventory's discovery concurrency limit and this order
   * hold across retried and ordinary dials.
   */
  private dial(
    machineIds: readonly string[],
    retry: ReadonlySet<string>
  ): void {
    if (machineIds.length > 0)
      this.deps.discoverMachines(machineIds, { retry });
  }
}
