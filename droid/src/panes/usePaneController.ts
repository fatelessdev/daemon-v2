import { useCallback, useMemo, useRef, useState } from 'react';

import { getI18n } from '@/i18n';
import { PaneCloseReason, PanePriority, type PaneKind } from '@/panes/enums';
import { getPaneCommandLabel } from '@/panes/preemption';
import { PANE_REGISTRY } from '@/panes/registry';
import type {
  PaneController,
  PaneOpenOutcome,
  PaneRequest,
  UsePaneControllerOptions,
} from '@/panes/types';

function defaultResolvePriority(kind: PaneKind): PanePriority {
  return PANE_REGISTRY[kind]?.priority ?? PanePriority.Command;
}

function defaultReplacementReceipt(previous: PaneRequest): string {
  return getI18n().t('common:panes.replacementReceipt', {
    label: getPaneCommandLabel(previous.kind),
  });
}

/**
 * Owns the single active pane. Enforces single occupancy and the reserved >
 * command priority rule, emits receipts on replacement/preemption, and never
 * restores a preempted pane (decided §3.1). This is the pane analog of
 * `useCliScreenController` and replaces both hand-maintained overlay block-lists
 * once surfaces are migrated (its `activePane !== null` is the successor query).
 */
export function usePaneController(
  options: UsePaneControllerOptions = {}
): PaneController {
  const [activePane, setActivePane] = useState<PaneRequest | null>(null);

  // A ref mirror so openPane can reason about the current pane synchronously
  // (before the state re-render lands) and stay correct across rapid calls.
  const activePaneRef = useRef<PaneRequest | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const setActive = useCallback((next: PaneRequest | null) => {
    activePaneRef.current = next;
    setActivePane(next);
  }, []);

  // Live read of the pane in the slot, straight from the ref, so a decision made
  // in the same tick as an open/close (before React re-renders) sees the current
  // pane rather than last-render `activePane` state.
  const getActivePane = useCallback(() => activePaneRef.current, []);

  const resolvePriority = useCallback(
    (kind: PaneKind): PanePriority =>
      (optionsRef.current.resolvePriority ?? defaultResolvePriority)(kind),
    []
  );

  const openPane = useCallback(
    (request: PaneRequest): PaneOpenOutcome => {
      const current = activePaneRef.current;

      if (!current) {
        setActive(request);
        return {
          opened: true,
          replaced: null,
          preempted: false,
          blockedByReserved: false,
        };
      }

      // Re-opening the same pane kind swaps the payload in place — do NOT run the
      // replacement path (receipt + onPaneClose). For ConfirmInterrupt, onPaneClose
      // calls confirmInterrupt.cancel(), which would clear the pending action set by
      // the second request() call and leave an inert dialog (Enter no-ops).
      if (current.kind === request.kind) {
        setActive(request);
        return {
          opened: true,
          replaced: null,
          preempted: false,
          blockedByReserved: false,
        };
      }

      const currentPriority = resolvePriority(current.kind);
      const incomingPriority = resolvePriority(request.kind);

      // A reserved pane owns the slot; a command pane cannot displace it.
      if (
        currentPriority === PanePriority.Reserved &&
        incomingPriority === PanePriority.Command
      ) {
        return {
          opened: false,
          replaced: null,
          preempted: false,
          blockedByReserved: true,
        };
      }

      const isPreemption =
        incomingPriority === PanePriority.Reserved &&
        currentPriority === PanePriority.Command;
      const receipt = isPreemption
        ? (
            optionsRef.current.formatPreemptionReceipt ??
            defaultReplacementReceipt
          )(current, request)
        : (
            optionsRef.current.formatReplacementReceipt ??
            defaultReplacementReceipt
          )(current, request);
      optionsRef.current.emitReceipt?.(receipt);
      // Reverse-sync: tell the caller the displaced pane left the slot so it can
      // clear the hook-owned state that mirrored it open, otherwise a one-way
      // `hook.show -> openPane` effect would resurrect it on the next render.
      optionsRef.current.onPaneClose?.(
        current,
        isPreemption ? PaneCloseReason.Preempted : PaneCloseReason.Replaced
      );

      // No stash: the displaced pane is not restored when the new pane closes.
      setActive(request);
      return {
        opened: true,
        replaced: current,
        preempted: isPreemption,
        blockedByReserved: false,
      };
    },
    [resolvePriority, setActive]
  );

  const closePane = useCallback(
    (reason: PaneCloseReason = PaneCloseReason.User) => {
      const previous = activePaneRef.current;
      setActive(null);
      if (previous) {
        optionsRef.current.onPaneClose?.(previous, reason);
      }
    },
    [setActive]
  );

  return useMemo(
    () => ({ activePane, getActivePane, openPane, closePane }),
    [activePane, getActivePane, openPane, closePane]
  );
}
