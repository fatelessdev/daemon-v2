import { useCallback, useRef, useState } from 'react';

import { QUEUED_ASK_USER_TYPING_GUARD_MS } from '@factory/utils/askUser';

import type { AskUserTypingGuard } from '@/components/askUser/types';

type Kept =
  /** The form named `key`, and what is left of its first second. */
  | { key: string; left: number }
  /**
   * The form named `key`, brought up once it shows while `sessionId` is on
   * screen; `landed` once that session is on screen.
   */
  | { key: string; sessionId: string; landed: boolean };

interface AskUserTypingGuards {
  /**
   * The guard of the form a surface shows, named by `key`. Call it once per
   * render, with the form on screen or none.
   */
  guardFor: (key: string | undefined) => AskUserTypingGuard;
  /** The person brought up the form named `key`: it takes keys at once. */
  bringUp: (key: string) => void;
  /**
   * The person opened `sessionId` to answer the form named `key`: it takes
   * keys at once when it shows there, unless another form shows first or
   * the person leaves the session.
   */
  bringUpIn: (sessionId: string, key: string) => void;
}

/**
 * The first second of the AskUser form a surface shows, the one record of
 * how that form got on screen: a form the person brought up by asking for it
 * has none of it left, and one a surface moves on to after an answer or a
 * skip shows on its own. What is left is kept while the form leaves the
 * screen and comes back, from the reader, a pane or the external editor, and
 * forgotten once the surface shows another form or none, so a form that
 * shows again on its own, as on a return to its session, has its whole
 * second again.
 */
export function useAskUserTypingGuard(
  sessionId: string | undefined
): AskUserTypingGuards {
  const [kept, setKept] = useState<Kept>();
  // One `keep` per form, so the form's unmount runs only when it leaves.
  const keepRef = useRef<{
    key: string | undefined;
    keep: (left: number) => void;
  }>(undefined);
  const guardRef = useRef<AskUserTypingGuard>(undefined);

  const guardFor = (key: string | undefined): AskUserTypingGuard => {
    let next = kept;
    if (next && 'sessionId' in next) {
      if (next.sessionId !== sessionId) {
        if (next.landed) next = undefined;
      } else if (key === undefined) {
        if (!next.landed) next = { ...next, landed: true };
      } else {
        next = key === next.key ? { key, left: 0 } : undefined;
      }
    } else if (next && next.key !== key) {
      next = undefined;
    }
    if (next !== kept) setKept(next);
    const left =
      next && 'left' in next && next.key === key
        ? next.left
        : QUEUED_ASK_USER_TYPING_GUARD_MS;
    let keeper = keepRef.current;
    if (keeper === undefined || keeper.key !== key) {
      keeper = {
        key,
        keep: (rest) => {
          if (key === undefined) return;
          // A form that unmounts as another is brought up leaves that one be.
          setKept((current) =>
            current === undefined || ('left' in current && current.key === key)
              ? { key, left: rest }
              : current
          );
        },
      };
      keepRef.current = keeper;
    }
    const { keep } = keeper;
    if (guardRef.current?.left !== left || guardRef.current.keep !== keep) {
      guardRef.current = { left, keep };
    }
    return guardRef.current;
  };

  const bringUp = useCallback((key: string) => {
    setKept({ key, left: 0 });
  }, []);
  const bringUpIn = useCallback((target: string, key: string) => {
    setKept({ key, sessionId: target, landed: false });
  }, []);
  return { guardFor, bringUp, bringUpIn };
}
