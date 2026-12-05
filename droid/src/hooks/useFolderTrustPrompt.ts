import { useCallback, useRef, useState } from 'react';

import { FolderTrustPromptState } from '@/components/enums';
import { PaneCloseReason, PaneKind } from '@/panes/enums';
import type { PaneController } from '@/panes/types';
import { getFolderTrustService } from '@/services/FolderTrustService';

import type { MutableRefObject } from 'react';

interface FolderTrustRequest {
  path: string;
  resolve: (trusted: boolean) => void;
}

/** The prompt on screen: the folder it asks about and where it stands. */
interface ShownTrustPrompt {
  path: string;
  state: FolderTrustPromptState;
}

const promptFor = (path: string): ShownTrustPrompt => ({
  path,
  state: FolderTrustPromptState.TrustSelected,
});

/**
 * The mid-session folder trust prompt. A request resolves at once when its
 * folder needs no trust decision, otherwise once the user answers. Requests
 * are asked one at a time, oldest first, so the folder on screen never
 * changes under a keypress and an answer settles only the folder it was
 * about; a trust it grants also answers queued requests it covers. A
 * request stays asked even if its requester stops wanting the folder: the
 * prompt names the folder, so the answer is a decision about that folder.
 * An answer takes the trust pane out of the slot before its requests
 * resolve: a requester goes on ahead of the next render, and a pane it
 * opens then needs the slot. Where the prompt stands is kept here with its
 * folder, not in the pane: another pane can take the slot for a while, and
 * the prompt must come back as it was left, its cursor on the same choice
 * and a save in flight still taking no answer.
 */
export function useFolderTrustPrompt(
  paneControllerRef: MutableRefObject<
    Pick<PaneController, 'getActivePane' | 'closePane'>
  >
) {
  const [shown, setShown] = useState<ShownTrustPrompt | null>(null);
  const queueRef = useRef<FolderTrustRequest[]>([]);

  const requestFolderTrust = useCallback(
    (path: string): Promise<boolean> =>
      getFolderTrustService().needsTrustPromptForPath(path)
        ? new Promise<boolean>((resolve) => {
            queueRef.current.push({ path, resolve });
            setShown((prompt) => prompt ?? promptFor(path));
          })
        : Promise.resolve(true),
    []
  );

  const settleFolderTrust = useCallback(
    (path: string, trusted: boolean) => {
      if (queueRef.current[0]?.path !== path) return;
      const panes = paneControllerRef.current;
      if (panes.getActivePane()?.kind === PaneKind.FolderTrust) {
        panes.closePane(PaneCloseReason.Programmatic);
      }
      const pending = queueRef.current;
      queueRef.current = [];
      for (const request of pending) {
        if (request.path === path) request.resolve(trusted);
        else if (!getFolderTrustService().needsTrustPromptForPath(request.path))
          request.resolve(true);
        else queueRef.current.push(request);
      }
      const next = queueRef.current[0];
      setShown(next ? promptFor(next.path) : null);
    },
    [paneControllerRef]
  );

  const setTrustPromptState = useCallback(
    (state: FolderTrustPromptState) =>
      setShown((prompt) => prompt && { ...prompt, state }),
    []
  );

  return {
    trustPromptPath: shown?.path ?? null,
    trustPromptState: shown?.state ?? FolderTrustPromptState.TrustSelected,
    setTrustPromptState,
    requestFolderTrust,
    settleFolderTrust,
  };
}
