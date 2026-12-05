import { useEffect } from 'react';

import type { PaneKind } from '@/panes/enums';
import type {
  PaneController,
  PanePayloadByKind,
  PaneRequest,
} from '@/panes/types';

import type { DependencyList, MutableRefObject } from 'react';

/**
 * Mirror a hook/data-owned open flag onto a single pane in the shared
 * `PaneController`. When `isOpen` flips true it opens `kind` (carrying
 * `getPayload()` when provided) unless that kind already owns the slot; when it
 * flips false it closes the pane only if `kind` still owns the slot. Acting
 * through `paneControllerRef` and depending only on the caller-supplied `deps`
 * keeps arbitrary `activePane` churn from resurrecting or double-opening the
 * pane, matching the hand-written mirror effects it replaces. `deps` drives
 * re-runs exactly like a hand-written effect dependency array.
 *
 * A reserved pane holding the slot refuses a command pane. `onRefused` then
 * gets the request to clear the state that asked for it, as the controller's
 * `onPaneClose` does for a pane that left the slot: the request is dropped,
 * not kept for when the slot frees, and state left open with no pane would
 * go on counting as an open surface that nothing can close.
 */
export function usePaneStateMirror<K extends PaneKind>({
  paneControllerRef,
  kind,
  isOpen,
  getPayload,
  onRefused,
  deps,
}: {
  paneControllerRef: MutableRefObject<PaneController>;
  kind: K;
  isOpen: boolean;
  getPayload?: () => PanePayloadByKind[K];
  onRefused?: (refused: PaneRequest<K>) => void;
  deps: DependencyList;
}): void {
  useEffect(() => {
    const active = paneControllerRef.current.activePane;
    if (isOpen) {
      if (active?.kind !== kind) {
        const request: PaneRequest<K> = getPayload
          ? { kind, payload: getPayload() }
          : { kind };
        if (paneControllerRef.current.openPane(request).blockedByReserved) {
          onRefused?.(request);
        }
      }
    } else if (active?.kind === kind) {
      paneControllerRef.current.closePane();
    }
  }, deps);
}
