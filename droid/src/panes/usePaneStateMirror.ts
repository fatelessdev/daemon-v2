import { useEffect } from 'react';

import type { PaneKind } from '@/panes/enums';
import type { PaneController, PanePayloadByKind } from '@/panes/types';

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
 */
export function usePaneStateMirror<K extends PaneKind>({
  paneControllerRef,
  kind,
  isOpen,
  getPayload,
  deps,
}: {
  paneControllerRef: MutableRefObject<PaneController>;
  kind: K;
  isOpen: boolean;
  getPayload?: () => PanePayloadByKind[K];
  deps: DependencyList;
}): void {
  useEffect(() => {
    const active = paneControllerRef.current.activePane;
    if (isOpen) {
      if (active?.kind !== kind) {
        paneControllerRef.current.openPane(
          getPayload ? { kind, payload: getPayload() } : { kind }
        );
      }
    } else if (active?.kind === kind) {
      paneControllerRef.current.closePane();
    }
  }, deps);
}
