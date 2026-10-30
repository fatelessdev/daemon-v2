import { useCallback, useRef, useState } from 'react';

import { PaneKind } from '@/panes/enums';
import type { PaneController } from '@/panes/types';
import {
  readDroidsExitImpact,
  rememberDroidsExitImpact,
} from '@/services/droids-view/droidActions';
import type { DroidsExitImpact } from '@/services/droids-view/types';
import {
  cancelUnclaimedTemplateLaunches,
  rejectLaterTemplateLaunches,
  subscribeUnclaimedTemplateLaunches,
} from '@/services/machines/TemplateComputerLaunch';

import type { MutableRefObject } from 'react';

const NO_EXIT_IMPACT: DroidsExitImpact = {
  stopping: [],
  remote: [],
  starting: 0,
};

/**
 * The exit confirm the Droids view asks before an exit that would stop
 * droids working or waiting on this machine, or cancel droids whose template
 * computer is still being prepared.
 */
export function useDroidsExitConfirm(
  paneControllerRef: MutableRefObject<
    Pick<PaneController, 'openPane' | 'closePane'>
  >
) {
  const pendingRef = useRef<{
    exit: () => void;
    unsubscribe: () => void;
  } | null>(null);
  /** What the open exit confirm says exiting stops, cancels and keeps. */
  const [impact, setImpact] = useState<DroidsExitImpact>(NO_EXIT_IMPACT);
  /** The exit was confirmed and waits on launches to cancel. */
  const [exiting, setExiting] = useState(false);

  /**
   * Opens the exit confirm when exiting would stop or cancel droids; `exit`
   * runs once the user confirms. True when the exit can go ahead without
   * asking.
   */
  const confirmDroidsExit = useCallback(
    (exit: () => void): boolean => {
      const current = readDroidsExitImpact();
      if (
        !current ||
        (current.stopping.length === 0 && current.starting === 0)
      ) {
        // A submission still preparing its launch must not start once the
        // exit is underway.
        rejectLaterTemplateLaunches();
        rememberDroidsExitImpact(current);
        return true;
      }
      pendingRef.current?.unsubscribe();
      setImpact(current);
      // A starting droid can be claimed or finish starting while the confirm
      // is open; it then keeps running, so the confirm must stop counting it.
      const unsubscribe = subscribeUnclaimedTemplateLaunches(() => {
        setImpact(readDroidsExitImpact() ?? NO_EXIT_IMPACT);
      });
      pendingRef.current = { exit, unsubscribe };
      paneControllerRef.current.openPane({ kind: PaneKind.ExitConfirm });
      return false;
    },
    [paneControllerRef]
  );

  const onDroidsExitConfirm = useCallback(async () => {
    const pending = pendingRef.current;
    if (!pending) return;
    pendingRef.current = null;
    pending.unsubscribe();
    const confirmed = readDroidsExitImpact();
    setImpact(confirmed ?? NO_EXIT_IMPACT);
    setExiting(true);
    rememberDroidsExitImpact(confirmed);
    // The pane stays up while launches cancel, so no new droid can start in
    // the composer and outlive the exit.
    await cancelUnclaimedTemplateLaunches();
    paneControllerRef.current.closePane();
    pending.exit();
  }, [paneControllerRef]);

  const onDroidsExitCancel = useCallback(() => {
    // Nothing pending once confirmed: the exit can't be called off then.
    const pending = pendingRef.current;
    if (!pending) return;
    pendingRef.current = null;
    pending.unsubscribe();
    paneControllerRef.current.closePane();
  }, [paneControllerRef]);

  return {
    confirmDroidsExit,
    onDroidsExitConfirm,
    onDroidsExitCancel,
    droidsExitImpact: impact,
    droidsExiting: exiting,
  };
}
