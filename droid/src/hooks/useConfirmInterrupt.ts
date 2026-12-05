import { useCallback, useMemo, useRef } from 'react';

import type {
  ConfirmInterruptController,
  ConfirmInterruptRequestOptions,
  PerformAction,
  UseConfirmInterruptOptions,
} from '@/hooks/types';

/**
 * Confirm-interrupt policy for run-abandoning actions (architecture §4.1, §4.2,
 * §6). The §4.2 in-pane callers (loading another session, switching/exiting a
 * mission, switching accounts, starting skill creation) and the §4.1 submit-time
 * conversation/session mutators (`/new`, `/clear`, `/compress`, ...) must not
 * silently discard an in-flight run. Idle, they run directly; mid-run, they wait
 * behind an explicit confirm carrying optional per-command copy. The stashed
 * action is consumed on the first accept, so a run ending underneath an open
 * dialog resolves safely (the stop is a harmless no-op, the action runs once);
 * decline runs the optional on-decline callback (e.g. restore the input draft).
 */
export function useConfirmInterrupt(
  options: UseConfirmInterruptOptions
): ConfirmInterruptController {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const pendingRef = useRef<PerformAction | null>(null);
  const onDeclineRef = useRef<(() => void) | null>(null);
  const canInterruptRef = useRef<(() => boolean) | undefined>(undefined);
  const interruptRef = useRef<(() => Promise<void>) | undefined>(undefined);

  const request = useCallback(
    (
      perform: PerformAction,
      requestOptions?: ConfirmInterruptRequestOptions
    ) => {
      if (!requestOptions?.interrupt && !optionsRef.current.isAgentRunning()) {
        void perform();
        return;
      }
      pendingRef.current = perform;
      onDeclineRef.current = requestOptions?.onDecline ?? null;
      canInterruptRef.current = requestOptions?.canInterrupt;
      interruptRef.current = requestOptions?.interrupt;
      optionsRef.current.openConfirm(requestOptions?.prompt);
    },
    []
  );

  const accept = useCallback(async () => {
    const perform = pendingRef.current;
    if (!perform) {
      return;
    }
    // Consume synchronously so a re-entrant accept can't double-run the action.
    const onDecline = onDeclineRef.current;
    pendingRef.current = null;
    onDeclineRef.current = null;
    const canInterrupt = canInterruptRef.current;
    canInterruptRef.current = undefined;
    const interrupt = interruptRef.current ?? optionsRef.current.interrupt;
    interruptRef.current = undefined;
    if (canInterrupt?.() === false) {
      // Refused, so nothing runs: hand the draft back exactly as a decline
      // does. A compression another client started must not swallow it.
      onDecline?.();
      optionsRef.current.closeConfirm();
      return;
    }
    try {
      await interrupt();
    } finally {
      // Close the dialog once the interrupt settles (or throws) and BEFORE the
      // action runs. A perform that opens its own pane (e.g. /rewind's picker)
      // is gated on the single pane slot being free; leaving this dialog in the
      // slot would make that open a no-op and the picker would never appear.
      optionsRef.current.closeConfirm();
    }
    await perform();
  }, []);

  const cancel = useCallback(() => {
    // Nothing pending means the dialog was already settled (accept/decline) or
    // never armed. A trailing cancel — e.g. the pane-close hook firing cancel()
    // again after accept/decline already closed the dialog — must be inert, or
    // it would re-close a pane that has since taken the slot (an on-decline
    // reopen) and re-run teardown.
    const perform = pendingRef.current;
    if (!perform) {
      return;
    }
    const onDecline = onDeclineRef.current;
    pendingRef.current = null;
    onDeclineRef.current = null;
    canInterruptRef.current = undefined;
    interruptRef.current = undefined;
    // Run the decline callback (e.g. restore the input draft) before closing so
    // the restored draft is present the moment the pane yields the input slot.
    onDecline?.();
    optionsRef.current.closeConfirm();
  }, []);

  return useMemo(
    () => ({ request, accept, cancel }),
    [request, accept, cancel]
  );
}
