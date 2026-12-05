import { useSyncExternalStore } from 'react';

import { logWarn } from '@factory/logging';

import { runOutsideAgentRuntimeScope } from '@/runtime/agent/AgentRuntimeScope';
import { STORE_REDRAW_INTERVAL_MS } from '@/utils/constants';
import { DeliveryPhase } from '@/utils/enums';
import type { ChangeSignal, StoreSubscribe } from '@/utils/types';

type Listener = () => void;

/**
 * Rounds one delivery makes for the notifications its own listeners raise,
 * so a chain of stores settles in one task. Listeners that keep notifying
 * each other leave the rest to a later task rather than holding the event
 * loop.
 */
const MAX_DELIVERY_ROUNDS = 16;

function runListener(listener: Listener, signal: string): void {
  try {
    listener();
  } catch (error) {
    logWarn('[ChangeSignal] A listener failed', { signal, cause: error });
  }
}

const deliveriesDue = new Set<Listener>();
let deliveryPhase = DeliveryPhase.Idle;

/**
 * Runs the due deliveries, settling at Idle, or at Deferred while listeners
 * keep notifying. Notifications made meanwhile join it, since its phase
 * isn't Idle. Deliveries never throw: every listener runs in
 * {@link runListener}.
 */
function deliver(): void {
  for (
    let round = 0;
    round < MAX_DELIVERY_ROUNDS && deliveriesDue.size > 0;
    round += 1
  ) {
    const deliveries = [...deliveriesDue];
    deliveriesDue.clear();
    for (const delivery of deliveries) delivery();
  }
  if (deliveriesDue.size === 0) {
    deliveryPhase = DeliveryPhase.Idle;
    return;
  }
  // Logged once per runaway, as it starts deferring.
  if (deliveryPhase !== DeliveryPhase.Deferred) {
    logWarn('[ChangeSignal] Listeners kept notifying; delivering later', {
      pendingCount: deliveriesDue.size,
    });
  }
  deliveryPhase = DeliveryPhase.Deferred;
  setTimeout(deliver, 0).unref?.();
}

/** Runs a queued delivery; a no-op once it has run. */
function deliverQueued(): void {
  if (deliveryPhase === DeliveryPhase.Queued) deliver();
}

function queueDelivery(): void {
  if (deliveryPhase !== DeliveryPhase.Idle) return;
  deliveryPhase = DeliveryPhase.Queued;
  // One microtask runs every store's listeners, which are the TUI's, so it
  // must not carry the scope of whichever agent's change queued it.
  runOutsideAgentRuntimeScope(() => queueMicrotask(deliverQueued));
}

/**
 * `name` labels a failing listener's log, so it must not hold user content.
 * `whileObserved` starts what the store needs while anyone subscribes, on
 * the first subscribe, and returns its stop, which runs when the last
 * subscriber leaves.
 *
 * Listeners run outside any agent runtime scope, whichever stack subscribed
 * or notified, so the scoped services they look up are the process owner's.
 * A listener that needs its agent's services is one bound with
 * `bindAgentRuntimeScope`.
 */
export function createChangeSignal(
  name: string,
  whileObserved?: () => () => void
): ChangeSignal {
  const listeners = new Set<Listener>();
  let stopObserving: (() => void) | undefined;
  const delivery = () => {
    for (const listener of listeners) runListener(listener, name);
  };
  const unobserve = () => {
    const stop = stopObserving;
    stopObserving = undefined;
    stop?.();
  };
  return {
    subscribe: (listener) => {
      const first = listeners.size === 0;
      listeners.add(listener);
      if (first) stopObserving = whileObserved?.();
      return () => {
        if (listeners.delete(listener) && listeners.size === 0) unobserve();
      };
    },
    notify: () => {
      if (listeners.size === 0) return;
      deliveriesDue.add(delivery);
      queueDelivery();
    },
    clear: () => {
      listeners.clear();
      unobserve();
    },
  };
}

const tasksDue = new Set<Listener>();
const redrawsDue = new Set<Listener>();
/** A redraw is scheduled or running, so a request joins it. */
let redrawPending = false;
let lastRedrawAt = Number.NEGATIVE_INFINITY;

function redraw(): void {
  lastRedrawAt = Date.now();
  const tasks = [...tasksDue];
  tasksDue.clear();
  for (const task of tasks) runListener(task, 'redraw task');
  // Delivered while this redraw is pending, so the redraws the tasks'
  // changes request join it instead of the next one.
  deliverQueued();
  const redraws = [...redrawsDue];
  redrawsDue.clear();
  // A task scheduled by a task keeps the clock pending for the next redraw.
  redrawPending = tasksDue.size > 0;
  // Armed bare: a redraw runs on the clock's own timer, outside any agent scope.
  if (redrawPending) setTimeout(redraw, STORE_REDRAW_INTERVAL_MS).unref?.();
  for (const onStoreChange of redraws) runListener(onStoreChange, 'redraw');
}

function scheduleRedraw(): void {
  if (redrawPending) return;
  redrawPending = true;
  // Bounded so a wall clock set back can't hold redraws.
  const wait = Math.min(
    STORE_REDRAW_INTERVAL_MS,
    Math.max(0, lastRedrawAt + STORE_REDRAW_INTERVAL_MS - Date.now())
  );
  // Redraw tasks and store redraws are the TUI's, so the timer must not carry
  // the scope of whichever agent's change starts the clock.
  runOutsideAgentRuntimeScope(() => setTimeout(redraw, wait)).unref?.();
}

function requestRedraw(onStoreChange: Listener): void {
  redrawsDue.add(onStoreChange);
  scheduleRedraw();
}

/**
 * Runs `task` on the redraw clock, just before the next redraw, which then
 * shows the changes it makes. A store that reads as its sources change reads
 * this way, so it reads at most once per redraw and adds no wait of its own.
 * Scheduling a task already due runs it once.
 *
 * The task runs outside any agent runtime scope, whichever stack scheduled
 * it. A task that needs its agent's services is one bound with
 * `bindAgentRuntimeScope`: bind it once and schedule that same function,
 * since a task already due is known by identity and each bind returns a new
 * function.
 */
export function onNextRedraw(task: () => void): void {
  tasksDue.add(task);
  scheduleRedraw();
}

// One paced subscribe per store subscribe, so React keeps its subscription.
const pacedSubscribes = new WeakMap<StoreSubscribe, StoreSubscribe>();

function pace(subscribe: StoreSubscribe): StoreSubscribe {
  let paced = pacedSubscribes.get(subscribe);
  if (!paced) {
    paced = (onStoreChange) => {
      const unsubscribe = subscribe(() => requestRedraw(onStoreChange));
      return () => {
        unsubscribe();
        redrawsDue.delete(onStoreChange);
      };
    };
    pacedSubscribes.set(subscribe, paced);
  }
  return paced;
}

/**
 * `useSyncExternalStore` for a store whose changes stream in. Every store
 * read this way redraws on one shared clock: the first change after a quiet
 * spell on the next task, then at most once per
 * {@link STORE_REDRAW_INTERVAL_MS}, every store at once. Each redraw is an
 * urgent React update, and React throws past 50 urgent commits in a row
 * while other work waits, so a burst of changes must be one commit.
 */
export function usePacedStore<Snapshot>(
  subscribe: StoreSubscribe,
  getSnapshot: () => Snapshot
): Snapshot {
  return useSyncExternalStore(pace(subscribe), getSnapshot);
}
