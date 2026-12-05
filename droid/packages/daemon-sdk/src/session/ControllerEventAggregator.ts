import { EventEmitter } from 'eventemitter3';

import { DroidEvent } from './enums';

import type { DaemonConnectionManager } from './DaemonConnectionManager';
import type { DaemonSessionController } from './DaemonSessionController';
import type {
  AggregatableDroidEvent,
  AggregatedControllerEvents,
} from './types';

/**
 * Fans `DroidEvent` emissions from N {@link DaemonSessionController}s into
 * one machine-tagged emitter, so a consumer that holds no controller
 * references (a UI queue, an answer store) can converge on events from every
 * controller — locally constructed or manager-owned — through a single
 * subscription instead of per-controller bridge wiring.
 *
 * Registration is per-machine and takes an explicit event list because not
 * every event should aggregate uniformly: e.g. a local controller fans
 * permission *requests* out to per-session subscribers itself, so
 * registering `PermissionRequested` for it would double-deliver every local
 * prompt to an aggregating consumer.
 */
export class ControllerEventAggregator extends EventEmitter<AggregatedControllerEvents> {
  /** One live registration per machine; re-registering replaces the bridge. */
  private readonly registrations = new Map<string, () => void>();

  /**
   * Bridge `events` from `controller` into this emitter, tagged with
   * `machineId`. Returns an unregister function; registering the same
   * machine again tears down the previous bridge first.
   */
  register(
    machineId: string,
    controller: DaemonSessionController,
    events: readonly AggregatableDroidEvent[]
  ): () => void {
    this.unregister(machineId);

    const unbinders = events.map((event) =>
      this.bridge(machineId, controller, event)
    );
    const unregister = (): void => {
      if (this.registrations.get(machineId) !== unregister) {
        return;
      }
      this.registrations.delete(machineId);
      for (const unbind of unbinders) {
        unbind();
      }
    };
    this.registrations.set(machineId, unregister);
    return unregister;
  }

  /** Tear down the bridge for `machineId`, if one is registered. */
  unregister(machineId: string): void {
    this.registrations.get(machineId)?.();
  }

  /**
   * Register every controller a {@link DaemonConnectionManager} owns, now
   * and in the future, and unregister them when the manager removes their
   * machine. Returns a detach function that tears down all bridges created
   * through this attachment (external `register()` calls are untouched).
   */
  attachManager(
    manager: DaemonConnectionManager,
    events: readonly AggregatableDroidEvent[]
  ): () => void {
    // Ownership is the unregister handle, not the machine id: if a consumer
    // externally re-registers an attached machine, the stored handle goes
    // stale and no-ops, leaving the newer external bridge intact.
    const attachedRegistrations = new Map<string, () => void>();

    const registerMachine = (
      machineId: string,
      controller: DaemonSessionController
    ): void => {
      attachedRegistrations.set(
        machineId,
        this.register(machineId, controller, events)
      );
    };
    const unregisterMachine = (machineId: string): void => {
      const unregister = attachedRegistrations.get(machineId);
      attachedRegistrations.delete(machineId);
      unregister?.();
    };

    for (const [machineId, controller] of manager.getConnections()) {
      registerMachine(machineId, controller);
    }
    manager.on(DroidEvent.MachineAdded, registerMachine);
    manager.on(DroidEvent.MachineRemoved, unregisterMachine);

    return () => {
      manager.off(DroidEvent.MachineAdded, registerMachine);
      manager.off(DroidEvent.MachineRemoved, unregisterMachine);
      for (const machineId of [...attachedRegistrations.keys()]) {
        unregisterMachine(machineId);
      }
    };
  }

  private bridge(
    machineId: string,
    controller: DaemonSessionController,
    event: AggregatableDroidEvent
  ): () => void {
    // eventemitter3's ArgumentMap cannot relate an event name chosen at
    // runtime to its argument tuple, so the passthrough runs on emitters
    // without argument types; AggregatedControllerEvents guarantees the
    // runtime shape (machineId prefix + the controller event's own args) to
    // external subscribers.
    const source: EventEmitter = controller;
    const target: EventEmitter<AggregatableDroidEvent> = this;

    const handler = (...args: unknown[]): void => {
      target.emit(event, machineId, ...args);
    };
    source.on(event, handler);
    return () => {
      source.off(event, handler);
    };
  }
}
