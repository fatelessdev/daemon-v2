import { useCallback, useMemo, useRef, useState } from 'react';

import type { ApprovalDraft, PermissionQueueEntry } from '@/hooks/types';
import type { BatchToolConfirmationDetails } from '@/types/types';

type Entries = readonly PermissionQueueEntry[];

interface PermissionQueue {
  entries: Entries;
  /** Most entries waiting at once since none was: M in "Approval N of M". */
  total: number;
  /**
   * Answers sent so far. A form drawn before an answer was sent has taken
   * it, so the shown form starts afresh after each: one shown again after a
   * failed send, even one that failed before the queue was drawn, and one
   * the daemon asked again under another request.
   */
  sends: number;
}

/** Identifies the form that draws `details`; a new key starts it afresh. */
export function approvalFormKey(details: BatchToolConfirmationDetails): string {
  return details.tools.map((tool) => tool.toolUseId).join('\u0000');
}

/**
 * One field of an approval's draft as state of the form drawn from it: read
 * when the form mounts, written with each change and with each draw. A draw
 * gives it to the entry of a request the daemon asked again while the form
 * was on screen. A write draws the form and not the app, which holds the
 * entry.
 */
export function useDraft<Field extends keyof ApprovalDraft>(
  draft: ApprovalDraft | undefined,
  field: Field
): [ApprovalDraft[Field], (value: ApprovalDraft[Field]) => void] {
  const [value, setValue] = useState(draft?.[field]);
  if (draft) {
    draft[field] = value;
  }
  const write = useCallback(
    (next: ApprovalDraft[Field]) => {
      if (draft) {
        draft[field] = next;
      }
      setValue(next);
    },
    [draft, field]
  );
  return [value, write];
}

/**
 * Maintains the FIFO queue of daemon permission prompts shown by the TUI. An
 * answered entry stays, sent, until the daemon takes the answer, and is not
 * shown or counted meanwhile; its draft stays with it.
 */
export function usePermissionQueue() {
  // A send settles between renders and must read the queue it settles in.
  const queueRef = useRef<PermissionQueue>({
    entries: [],
    total: 0,
    sends: 0,
  });
  const [queue, setQueue] = useState(queueRef.current);
  const update = useCallback(
    (change: (entries: Entries) => Entries, sending = false) => {
      const entries = change(queueRef.current.entries);
      const waiting = entries.filter((entry) => !entry.sent).length;
      queueRef.current = {
        entries,
        total: waiting === 0 ? 0 : Math.max(queueRef.current.total, waiting),
        sends: queueRef.current.sends + (sending ? 1 : 0),
      };
      setQueue(queueRef.current);
    },
    []
  );
  const waiting = queue.entries.filter((entry) => !entry.sent);
  const waitingToolIds = useMemo<ReadonlySet<string>>(
    () =>
      new Set(
        queue.entries.flatMap((entry) =>
          entry.sent ? [] : entry.details.tools.map((tool) => tool.toolUseId)
        )
      ),
    [queue]
  );

  const clearPermissionQueue = useCallback(() => {
    update(() => []);
  }, [update]);

  const clearResolvedPermission = useCallback(
    (requestId: unknown) => {
      update((entries) =>
        typeof requestId === 'string'
          ? entries.filter((entry) => entry.requestId !== requestId)
          : []
      );
    },
    [update]
  );

  // A request announced again, as when the sessions it is associated with
  // grow, keeps its draft: a form drawn from it, such as one Workstream
  // Control keeps hidden, still holds that draft.
  const enqueuePermission = useCallback(
    (delivery: Omit<PermissionQueueEntry, 'sent' | 'draft'>) => {
      update((entries) => {
        const draft =
          entries.find((entry) => entry.requestId === delivery.requestId)
            ?.draft ?? {};
        return [
          ...entries.filter((entry) => entry.requestId !== delivery.requestId),
          { ...delivery, sent: false, draft },
        ];
      });
    },
    [update]
  );

  /**
   * Sends an answer a form gave, unless one to the request is on its way:
   * the form stays on screen until the next commit, where a second click of
   * the same read still reaches it. A rejected send returns the approval to
   * where it stands in the queue.
   */
  const answerPermission = useCallback(
    async (requestId: string, respond: () => Promise<void>) => {
      const mark = (sent: boolean) => {
        update(
          (entries) =>
            entries.map((entry) =>
              entry.requestId === requestId ? { ...entry, sent } : entry
            ),
          sent
        );
      };
      if (
        queueRef.current.entries.some(
          (entry) => entry.requestId === requestId && entry.sent
        )
      ) {
        return;
      }
      mark(true);
      try {
        await respond();
      } catch (error) {
        mark(false);
        throw error;
      }
      update((entries) =>
        entries.filter((entry) => entry.requestId !== requestId)
      );
    },
    [update]
  );

  /**
   * The draft of the approval asked under `requestId`, which every form
   * drawing that approval reads and writes, so a highlight moved in one shows
   * in the other.
   */
  const confirmationDraftFor = useCallback(
    (requestId: string | undefined): ApprovalDraft | undefined =>
      requestId === undefined
        ? undefined
        : queue.entries.find((entry) => entry.requestId === requestId)?.draft,
    [queue]
  );

  return {
    pendingConfirmation: waiting[0]?.details ?? null,
    /** The request the approval shown asks for. */
    pendingConfirmationRequestId: waiting[0]?.requestId,
    /** Identifies the form that draws the approval shown; see {@link approvalFormKey}. */
    pendingConfirmationFormKey: waiting[0]
      ? `${approvalFormKey(waiting[0].details)}\u0000${queue.sends}`
      : undefined,
    confirmationDraftFor,
    pendingPermissionCount: waiting.length,
    pendingPermissionTotal: queue.total,
    /** The calls every unanswered approval asks for, the one shown included. */
    waitingPermissionToolIds: waitingToolIds,
    answerPermission,
    clearPermissionQueue,
    clearResolvedPermission,
    enqueuePermission,
  };
}
