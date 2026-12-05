import { useEffect } from 'react';

import { PaneCloseReason } from '@/panes/enums';
import {
  recordsEvictionReceipt,
  resolvePanePreemption,
} from '@/panes/preemption';
import { PANE_REGISTRY } from '@/panes/registry';
import type {
  PaneController,
  PaneRequest,
  ReservedSurfaceState,
} from '@/panes/types';

import type { MutableRefObject } from 'react';

/**
 * System-initiated preemption of command panes (architecture §4, invariant
 * reserved > command). When a reserved surface needs the input slot while a
 * command pane is open, the command pane is evicted and NOT restored (manual
 * reopen only), with a receipt unless its state outlives it (see
 * `recordsEvictionReceipt`). The reserved surfaces render via the app
 * fallback ternary or their own panes once the slot is free; this only evicts a
 * command pane that would otherwise hide them.
 *
 * Re-evaluates whenever a reserved trigger flips OR the active pane changes
 * (`activePane` in the deps): a reserved surface that becomes pending during the
 * async gap before a command pane opens (e.g. `/sessions` sets its state one
 * tick before the pane mirror opens the pane) is still caught when the pane
 * lands, instead of rendering over the reserved surface. No render loop: the
 * eviction sets `activePane` to null, and a null active pane resolves to no
 * preemption on the follow-up run.
 */
export function usePanePreemption({
  paneControllerRef,
  activePane,
  reserved,
  emitReceipt,
}: {
  paneControllerRef: MutableRefObject<PaneController>;
  activePane: PaneRequest | null;
  reserved: ReservedSurfaceState;
  emitReceipt: (receipt: string) => void;
}): void {
  useEffect(() => {
    const preemption = resolvePanePreemption({
      activePane: activePane
        ? {
            kind: activePane.kind,
            priority: PANE_REGISTRY[activePane.kind].priority,
          }
        : null,
      reserved,
    });
    if (!preemption) {
      return;
    }
    if (recordsEvictionReceipt(preemption.closedKind)) {
      emitReceipt(preemption.receipt);
    }
    paneControllerRef.current.closePane(PaneCloseReason.Preempted);
  }, [paneControllerRef, activePane, reserved, emitReceipt]);
}
