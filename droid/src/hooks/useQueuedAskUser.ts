import {
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import { NEW_ASK_USER_FORM } from '@/components/askUser/state';
import type { AskUserFormState } from '@/components/askUser/types';
import { usePromptAnswered } from '@/contexts/KeypressProvider';
import { useAskUserTypingGuard } from '@/hooks/useAskUserTypingGuard';
import { useMountEffect } from '@/hooks/useMountEffect';
import type {
  AskUserCollectedAnswer,
  QueuedAskUserPrompt,
} from '@/services/askUser/types';
import {
  getAnsweredQueuedAskUserPrompts,
  getAskUserChangeVersion,
  getQueuedAskUserPromptsForSession,
  getRecordedQueuedAskUserAnswerIds,
  recordQueuedAskUserAnswers,
  subscribeToAskUserChanges,
} from '@/services/AskUserAnswerStore';

/**
 * Non-blocking (async) AskUser sets for the TUI, shown one round at a time
 * in the queued AskUser form. Each set is sent through `submitAnsweredSets`
 * as soon as it is answered or skipped, a skipped set with no answers; either
 * way it leaves the form at once, and one whose response cannot be sent
 * comes back unanswered. The form shows while sets are pending unless
 * the user hid it for the session in this TUI: closing it or finishing the
 * last round hides it, and `open` shows it again. A hidden form stays hidden
 * across session switches, and a set that comes back unsent only grows the
 * count; a set asked under a tool call this TUI has not shown shows it again
 * on that set. A set that arrives while the form is shown only grows the
 * count. Answering or skipping a round is an answer given in the session on
 * screen.
 */
export function useQueuedAskUser({
  sessionId,
  submitAnsweredSets,
}: {
  sessionId: string | undefined;
  submitAnsweredSets: (
    targetSessionId: string,
    prompts: readonly QueuedAskUserPrompt[]
  ) => Promise<void>;
}) {
  // The store changes in place; cache one snapshot per store version so
  // useSyncExternalStore sees a stable value between changes.
  const getSnapshot = useMemo(() => {
    let cached: { version: number; sets: QueuedAskUserPrompt[] } | undefined;
    return () => {
      const version = getAskUserChangeVersion();
      if (cached?.version !== version) {
        cached = {
          version,
          sets: getQueuedAskUserPromptsForSession(sessionId),
        };
      }
      return cached.sets;
    };
  }, [sessionId]);
  const storeSets = useSyncExternalStore(
    subscribeToAskUserChanges,
    getSnapshot
  );

  // An answered or skipped set is on its way to the session, so the form
  // does not offer it again.
  const rounds = useMemo(
    () => storeSets.filter(({ answers }) => !answers),
    [storeSets]
  );

  const promptAnswered = usePromptAnswered();
  // The set to show while it is pending, otherwise the oldest.
  const [selectedKey, setSelectedKey] = useState<string>();
  // The first second of each form the main chat shows, by its tool call.
  // The person brings a set up only by asking for it: opening the form on it
  // or stepping to it. The set the form moves on to after an answer or a skip
  // shows on its own and keeps its first second, so a key repeated from the
  // set before cannot answer or skip it unseen.
  const typingGuards = useAskUserTypingGuard(sessionId);
  const select = ({ requestId, toolCallId }: QueuedAskUserPrompt) => {
    setSelectedKey(requestId);
    typingGuards.bringUp(toolCallId);
  };
  const [formStates, setFormStates] = useState<
    Readonly<Record<string, AskUserFormState>>
  >({});
  // The sessions whose form the user hid in this TUI.
  const [hiddenSessionIds, setHiddenSessionIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const isHidden = sessionId !== undefined && hiddenSessionIds.has(sessionId);
  const setHidden = (hidden: boolean) => {
    if (sessionId === undefined || hidden === isHidden) return;
    setHiddenSessionIds((previous) => {
      const next = new Set(previous);
      if (hidden) next.add(sessionId);
      else next.delete(sessionId);
      return next;
    });
  };

  // Kept here rather than in the form on screen: the form unmounts while
  // Droid waits on a call, and that call's own form keeps its draft here
  // too, by tool call, where Workstream Control's card reads it.
  const formStateFor = (key: string) => formStates[key] ?? NEW_ASK_USER_FORM;
  const updateFormStateFor = (key: string, state: AskUserFormState) => {
    setFormStates((previous) => ({ ...previous, [key]: state }));
  };

  // The round the user selected while it is pending, otherwise the oldest.
  const currentIndex = Math.max(
    0,
    rounds.findIndex(({ requestId }) => requestId === selectedKey)
  );
  const current = rounds[currentIndex];
  const formState = current
    ? formStateFor(current.requestId)
    : NEW_ASK_USER_FORM;
  const isActive = rounds.length > 0;
  const isShown = isActive && !isHidden;

  // The tool calls of every round this TUI has shown; a set asked again keeps
  // its tool call, so one sent back after its answer failed, or replayed on
  // subscribe, does not bring back a form the user hid.
  const [seenToolCallIds, setSeenToolCallIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const unseen = rounds.filter(
    ({ toolCallId }) => !seenToolCallIds.has(toolCallId)
  );
  if (unseen.length > 0) {
    setSeenToolCallIds(
      new Set([
        ...seenToolCallIds,
        ...unseen.map(({ toolCallId }) => toolCallId),
      ])
    );
    const [arrival] = unseen;
    if (arrival && isHidden) {
      setSelectedKey(arrival.requestId);
      setHidden(false);
    }
  }

  // An answered or skipped set is sent from the store's changes rather than
  // from `completeSet` alone: a set can also be recorded before this window
  // mounted, and a set whose send failed is recorded again when answered
  // again.
  //
  // The store notifies inside every write, including the one that clears each
  // set as `submitAnsweredSets` responds to it, so the send remembers which
  // sets it sent: a later change cannot send one twice. A set whose answers
  // are no longer recorded is forgotten, so it is sent again once answered,
  // whichever session was on screen when its failure landed.
  //
  // Only the session on screen is served, because the daemon may no longer
  // be attached to a session the user switched away from; a set recorded for
  // it waits for the user to come back.
  const sentKeysRef = useRef<Set<string>>(new Set());
  // Read at call time: the subscription is mounted once, so a captured
  // `sessionId` would keep serving the session the user has switched away from.
  const currentSessionIdRef = useRef(sessionId);
  currentSessionIdRef.current = sessionId;
  const sendAnswered = (target: string | undefined) => {
    // Prune against the whole store, not this session's rounds: a send can
    // fail while another session is on screen, and that set's answers are then
    // gone from a snapshot this session never sees. Left marked, it would
    // never send again.
    const recorded = getRecordedQueuedAskUserAnswerIds();
    for (const key of sentKeysRef.current) {
      if (!recorded.has(key)) sentKeysRef.current.delete(key);
    }
    if (target === undefined) return;
    const unsent = getAnsweredQueuedAskUserPrompts(target).filter(
      ({ requestId }) => !sentKeysRef.current.has(requestId)
    );
    if (unsent.length === 0) return;
    for (const { requestId } of unsent) sentKeysRef.current.add(requestId);
    void submitAnsweredSets(target, unsent);
  };
  const sendAnsweredRef = useRef(sendAnswered);
  sendAnsweredRef.current = sendAnswered;
  useMountEffect(() => {
    // Sets answered before this window mounted have no store change to wait for.
    sendAnsweredRef.current(currentSessionIdRef.current);
    return subscribeToAskUserChanges(() =>
      sendAnsweredRef.current(currentSessionIdRef.current)
    );
  });

  /** Shows the form at the oldest pending round; false when none is pending. */
  const open = (): boolean => {
    const [oldest] = rounds;
    if (!oldest || sessionId === undefined) return false;
    select(oldest);
    setHidden(false);
    return true;
  };

  const close = () => {
    setHidden(true);
  };

  const showAdjacentSet = (direction: -1 | 1) => {
    const target = rounds[currentIndex + direction];
    if (!target) return;
    select(target);
    // Stepping back lands on the previous round's last question, like
    // moving left through one questionnaire.
    if (direction === -1) {
      const previous = formStates[target.requestId] ?? NEW_ASK_USER_FORM;
      setFormStates((states) => ({
        ...states,
        [target.requestId]: {
          ...previous,
          questionIndex: Math.max(0, target.questions.length - 1),
        },
      }));
    }
  };

  const updateFormState = (state: AskUserFormState) => {
    if (current) updateFormStateFor(current.requestId, state);
  };

  /** Moves past a round that is leaving the form, or hides the last one. */
  const showNextAfter = (key: string) => {
    const index = rounds.findIndex(({ requestId }) => requestId === key);
    const next = [...rounds.slice(index + 1), ...rounds.slice(0, index)][0];
    if (next) setSelectedKey(next.requestId);
    else close();
  };

  const completeSet = (answers: AskUserCollectedAnswer[]) => {
    if (!current) return;
    recordQueuedAskUserAnswers(current.requestId, answers);
    showNextAfter(current.requestId);
    promptAnswered(sessionId);
  };

  /** Skips the set on screen, leaving the other rounds pending. */
  const dismiss = () => completeSet([]);

  const { bringUpIn } = typingGuards;
  /**
   * Wraps `openDroid`, which opens a droid by its session, to answer the form
   * named `key` there: once the droid opens, that form takes keys at once
   * when it shows, even when the person stopped picking meanwhile, as with
   * Esc, since the droid ends up on screen all the same.
   */
  const answerWith = useCallback(
    <Args extends [sessionId: string, ...rest: unknown[]]>(
      openDroid: (...args: Args) => Promise<boolean>,
      key: string
    ) =>
      async (...args: Args): Promise<boolean> => {
        const opened = await openDroid(...args);
        if (opened) bringUpIn(args[0], key);
        return opened;
      },
    [bringUpIn]
  );

  return {
    isShown,
    pendingSetCount: rounds.length,
    current,
    /** The request of every round, which the form's frame shows. */
    requests: rounds.map(({ requestId }) => requestId),
    formState,
    round: currentIndex + 1,
    showAdjacentSet,
    updateFormState,
    /** A round's draft by request id; a waiting call's by its tool call. */
    formStateFor,
    updateFormStateFor,
    /** The first second of the form shown, by its tool call. */
    typingGuardFor: typingGuards.guardFor,
    bringUpIn,
    answerWith,
    completeSet,
    open,
    close,
    dismiss,
  };
}
