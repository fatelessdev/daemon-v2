import { useEffect, useRef, useState } from 'react';

import type { PendingUserInputPrompt } from '@/hooks/types';
import type { PendingUserInputRequest } from '@/services/askUser/types';
import {
  getPendingAskUserRequestForSession,
  subscribeToAskUserChanges,
} from '@/services/AskUserAnswerStore';

function toPrompt(first: PendingUserInputRequest): PendingUserInputPrompt {
  const asked = {
    toolCallId: first.toolCallId,
    ...(first.requestId !== undefined && { requestId: first.requestId }),
  };
  return first.kind === 'picker'
    ? { ...asked, picker: first.picker }
    : { ...asked, questions: first.questions };
}

/**
 * Hook to track pending AskUser questionnaires and picker requests.
 * Returns the first pending request (if any) for UI rendering. When a session
 * id is given, daemon requests from other sessions are ignored.
 */
export function usePendingAskUser(
  sessionId?: string
): PendingUserInputPrompt | null {
  const initial = getPendingAskUserRequestForSession(sessionId) ?? null;
  const [pendingRequest, setPendingRequest] =
    useState<PendingUserInputPrompt | null>(() =>
      initial ? toPrompt(initial) : null
    );

  // Track the store entry itself: a picker refresh replaces the entry for the
  // same tool call with new rows, which a toolCallId comparison would miss.
  const currentEntryRef = useRef<PendingUserInputRequest | null>(initial);

  useEffect(() => {
    const sync = () => {
      const next = getPendingAskUserRequestForSession(sessionId) ?? null;
      if (currentEntryRef.current === next) return;
      currentEntryRef.current = next;
      setPendingRequest(next ? toPrompt(next) : null);
    };

    // Subscribe to any changes (add/remove) in pending requests
    const unsubscribe = subscribeToAskUserChanges(sync);
    // Check for existing requests on mount or session change
    sync();
    return unsubscribe;
  }, [sessionId]);

  return pendingRequest;
}
