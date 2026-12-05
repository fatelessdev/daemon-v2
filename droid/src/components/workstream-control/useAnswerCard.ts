import {
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import { QUEUED_ASK_USER_TYPING_GUARD_MS } from '@factory/utils/askUser';

import {
  NEW_ASK_USER_FORM,
  transitionAskUserForm,
} from '@/components/askUser/state';
import { COLORS } from '@/components/chat/themedColors';
import type { MouseTarget } from '@/components/common/types';
import { safeDroidText, safeErrorText } from '@/components/droids-view/utils';
import { createOptionsPickerState } from '@/components/OptionsPicker';
import {
  AnswerCardHostedKind,
  AnswerCardKind,
  AnswerCardSendKind,
} from '@/components/workstream-control/enums';
import type {
  AnswerCardController,
  AnswerCardHeldPaste,
  AnswerCardHosted,
  AnswerCardKeptPrompt,
  AnswerCardOptions,
  AnswerCardRequestState,
  AnswerCardTitlePart,
  AnswerCardView,
} from '@/components/workstream-control/types';
import { useSessionPendingPrompts } from '@/components/workstream-control/useSessionPendingPrompts';
import {
  getWorkstreamControlChord,
  isQueuedAskUserRequest,
} from '@/components/workstream-control/utils';
import {
  usePromptAnswered,
  usePromptOpened,
} from '@/contexts/KeypressProvider';
import { useAskUserTypingGuard } from '@/hooks/useAskUserTypingGuard';
import { getI18n } from '@/i18n';
import type { KeyEvent } from '@/keyboard/types';
import {
  getAskUserChangeVersion,
  getRecordedQueuedAskUserAnswerIds,
  recordQueuedAskUserAnswers,
  subscribeToAskUserChanges,
} from '@/services/AskUserAnswerStore';
import {
  answerDaemonAskUser,
  cancelDaemonAskUser,
  toDaemonPermissionConfirmation,
} from '@/services/daemon/daemonPrompts';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { isDroidPromptPending } from '@/services/droids-view/droidState';
import { PendingDroidPromptKind } from '@/services/droids-view/enums';
import type { PendingDroidPrompt } from '@/services/droids-view/types';
import type { BatchToolConfirmationDetails } from '@/types/types';

import type { PickOptionsResult } from '@factory/droid-sdk-core/protocol/droid';

const NO_REQUESTS: ReadonlyMap<string, AnswerCardRequestState> = new Map();
const NO_KEPT: ReadonlyMap<string, AnswerCardKeptPrompt['hosted']> = new Map();
const IDLE: AnswerCardRequestState['send'] = { kind: AnswerCardSendKind.Idle };
const NEW_REQUEST: AnswerCardRequestState = {
  form: undefined,
  picker: undefined,
  send: IDLE,
  failedSends: 0,
};
const NO_IDS: ReadonlySet<string> = new Set();
/** Keys the main chat's queued AskUser form among the prompts' request ids. */
const QUEUED_ASK_USER_KEY = 'queued-ask-user';
/** Keys a tab's own queued AskUser form among the prompts' request ids. */
function queuedSetsKey(sessionId: string): string {
  return `queued-sets:${sessionId}`;
}

/** A question set the agent goes on without. */
function isQueuedQuestion(
  prompt: PendingDroidPrompt
): prompt is Extract<
  PendingDroidPrompt,
  { kind: PendingDroidPromptKind.AskUser }
> & { request: { blocking: false } } {
  return (
    prompt.kind === PendingDroidPromptKind.AskUser &&
    isQueuedAskUserRequest(prompt.request)
  );
}

function toSafeTitle(title: string | null | undefined): string | undefined {
  return title ? safeDroidText(title) || undefined : undefined;
}

/**
 * The subagent asking a question or picking, when the tab's session isn't
 * the one asking.
 */
function getAskingSubagent(
  askingSessionId: string,
  sessionId: string,
  waitingFrom: string | null
): string | undefined {
  return askingSessionId === sessionId ? undefined : toSafeTitle(waitingFrom);
}

/** One line from its parts, a muted dot between each. */
function joinTitleParts(
  parts: readonly AnswerCardTitlePart[]
): AnswerCardTitlePart[] {
  return parts.flatMap((part, index) =>
    index === 0 ? [part] : [{ text: ' · ', color: COLORS.text.muted }, part]
  );
}

/** `map` without the keys `isGone` picks; the same map when it picks none. */
function withoutGone<T>(
  map: ReadonlyMap<string, T>,
  isGone: (key: string) => boolean
): ReadonlyMap<string, T> {
  const gone = [...map.keys()].filter(isGone);
  if (gone.length === 0) return map;
  const next = new Map(map);
  for (const key of gone) next.delete(key);
  return next;
}

/** `ids` without `id`; the same set when it hasn't it. */
function withoutId(ids: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (!ids.has(id)) return ids;
  const next = new Set(ids);
  next.delete(id);
  return next;
}

/**
 * `requests` with one request's state updated, made first when `create`;
 * the same map when nothing changed.
 */
function withRequest(
  requests: ReadonlyMap<string, AnswerCardRequestState>,
  requestId: string,
  update: (previous: AnswerCardRequestState) => Partial<AnswerCardRequestState>,
  create = true
): ReadonlyMap<string, AnswerCardRequestState> {
  const previous = requests.get(requestId);
  if (!previous && !create) return requests;
  const base = previous ?? NEW_REQUEST;
  return new Map(requests).set(requestId, { ...base, ...update(base) });
}

/**
 * The first prompt the left pane's tab waits on, from the session state
 * manager, answered in its composer's place with the main chat's own
 * component for it: the confirmation for a permission, the AskUser form for
 * questions and the picker for a picker. While none waits, queued question
 * sets show in the composer's place in the queued AskUser form: the main
 * chat's for the session on screen's own sets, and otherwise the tab's own,
 * which answers or skips (Ctrl+X) each set in the session that asked it. A
 * set being sent leaves the tab's form, and one that fails to send comes
 * back saying so. Esc hides either form behind a line over the composer,
 * which shows it again on Enter and skips that set on Ctrl+X; a set
 * asked under a new tool call also shows the tab's form again. The answers
 * being made and the AskUser and picker drafts are kept per prompt until the
 * daemon no longer holds it, apart from the session on screen's own question
 * and an approval the main chat holds, which keep the main chat's drafts.
 * Each hosted component gets the same props until its prompt or its answer
 * changes.
 */
export function useAnswerCard({
  node,
  maxRows,
  onScreen,
  confirmationDraftFor,
  queueTakesCtrlX,
}: AnswerCardOptions): AnswerCardController {
  const t = getI18n().t;
  const { sessionId } = node.droid;
  const waitingSessionId = node.prompt?.sessionId;
  const waitingFrom = node.promptFrom;
  const [requests, setRequests] = useState(NO_REQUESTS);
  const [kept, setKept] = useState(NO_KEPT);
  const heldPasteRef = useRef<AnswerCardHeldPaste>(undefined);
  const [mouseTargets] = useState(() => new Set<MouseTarget>());
  // Measured rows of the hosted component, by the prompt it answers.
  const [hostedRows, setHostedRowsState] = useState<{
    key: string;
    rows: number;
  }>();
  // Prompts answered until the daemon resolves them, or the answer fails to
  // send. Kept in a ref, since a burst of keys runs before a redraw.
  const answeredRef = useRef(new Set<string>());
  // The session the tab's row waits on goes first, so the pane shows the
  // prompt the row names. A subagent's question waits in its own session;
  // its permissions also list its parent's.
  const pending = useSessionPendingPrompts(
    waitingSessionId !== undefined && waitingSessionId !== sessionId
      ? [waitingSessionId, sessionId]
      : [sessionId],
    (isGone) => {
      for (const requestId of answeredRef.current) {
        if (isGone(requestId)) answeredRef.current.delete(requestId);
      }
      setRequests((current) => withoutGone(current, isGone));
      setKept((current) => withoutGone(current, isGone));
    }
  );
  const { prompts, queued } = useMemo(
    () => ({
      prompts: pending.filter((prompt) => !isQueuedQuestion(prompt)),
      queued: pending.filter(isQueuedQuestion).map(({ request }) => request),
    }),
    [pending]
  );
  // The sessions whose queued form the user hid.
  const [queuedHidden, setQueuedHidden] = useState(NO_IDS);
  // The set to show while it is pending, otherwise the first.
  const [selectedSetKey, setSelectedSetKey] = useState<string>();
  // The first second of each question the card shows, by request id. The
  // person brings a set up only by asking for it: showing the form from its
  // line or stepping to it. The set the card moves on to after an answer or
  // a skip shows on its own and keeps its first second.
  const typingGuards = useAskUserTypingGuard(sessionId);
  const selectSet = (key: string | undefined) => {
    setSelectedSetKey(key);
    if (key !== undefined) typingGuards.bringUp(key);
  };
  // The tool calls of the queued sets shown; a set asked again keeps its
  // tool call.
  const [seenSetToolCallIds, setSeenSetToolCallIds] = useState(NO_IDS);
  const queuedAskUser = onScreen?.queuedAskUser;
  const prompt = prompts[0];
  const promptId = prompt?.request.requestId;
  const request = promptId === undefined ? undefined : requests.get(promptId);
  const send = request?.send ?? IDLE;
  // The session on screen's own queued sets are the main chat's queued
  // form's; the tab's own form takes the rest. A set being sent leaves it.
  const tabOnScreen = onScreen !== undefined;
  const paneSets = useMemo(
    () =>
      queued.filter(
        (set) =>
          !(tabOnScreen && set.sessionId === sessionId) &&
          requests.get(set.requestId)?.send.kind !== AnswerCardSendKind.Sending
      ),
    [queued, tabOnScreen, sessionId, requests]
  );
  const paneHidden = queuedHidden.has(sessionId);
  const unseenSets = paneSets.filter(
    ({ toolCallId }) => !seenSetToolCallIds.has(toolCallId)
  );
  if (unseenSets.length > 0) {
    setSeenSetToolCallIds(
      new Set([
        ...seenSetToolCallIds,
        ...unseenSets.map(({ toolCallId }) => toolCallId),
      ])
    );
    const [arrival] = unseenSets;
    if (arrival && paneHidden) {
      setQueuedHidden(withoutId(queuedHidden, sessionId));
      setSelectedSetKey(arrival.requestId);
    }
  }
  const setIndex = Math.max(
    0,
    paneSets.findIndex(({ requestId }) => requestId === selectedSetKey)
  );
  // The tab's queued form shows only while no other prompt waits.
  const shownSet =
    !prompt && !queuedAskUser && !paneHidden ? paneSets[setIndex] : undefined;
  const shownSetState = shownSet ? requests.get(shownSet.requestId) : undefined;
  const typingGuard = typingGuards.guardFor(
    prompt?.kind === PendingDroidPromptKind.AskUser
      ? promptId
      : shownSet?.requestId
  );

  // A prompt takes one answer: it stays sending until the daemon resolves
  // the prompt, and only a failed send can be answered again.
  const promptOpened = usePromptOpened();
  const promptAnswered = usePromptAnswered();
  const sendAnswer = useCallback(
    (requestId: string, respond: () => Promise<void>) => {
      if (answeredRef.current.has(requestId)) return;
      answeredRef.current.add(requestId);
      setRequests((current) =>
        withRequest(current, requestId, () => ({
          send: { kind: AnswerCardSendKind.Sending },
        }))
      );
      respond().catch((error: unknown) => {
        answeredRef.current.delete(requestId);
        setRequests((current) =>
          withRequest(
            current,
            requestId,
            (previous) => ({
              send: {
                kind: AnswerCardSendKind.Failed,
                error: safeErrorText(error),
              },
              failedSends: previous.failedSends + 1,
            }),
            false
          )
        );
      });
    },
    []
  );

  const defaultAutonomyLevel = onScreen?.defaultAutonomyLevel;
  const pickerState = request?.picker;
  const formState = request?.form;
  // The session on screen's own question keeps the main chat's draft, by
  // its tool call. The main chat makes its updater anew each render, so it
  // is read at call time.
  const mainChatDraftKey =
    onScreen &&
    prompt?.kind === PendingDroidPromptKind.AskUser &&
    prompt.request.sessionId === sessionId
      ? prompt.request.toolCallId
      : undefined;
  const mainChatDraft =
    mainChatDraftKey === undefined
      ? undefined
      : onScreen?.askUserFormStateFor(mainChatDraftKey);
  const updateMainChatDraftRef = useRef(onScreen?.updateAskUserFormStateFor);
  updateMainChatDraftRef.current = onScreen?.updateAskUserFormStateFor;
  // An approval the main chat also holds keeps its draft on any tab, so the
  // option it highlighted is the one Enter answers with here.
  const confirmationDraft =
    prompt?.kind === PendingDroidPromptKind.Permission
      ? confirmationDraftFor(prompt.request.requestId)
      : undefined;
  // The component answering the prompt, and the subagent asking, when the
  // tab's session isn't.
  const answering = useMemo(():
    | { hosted: AnswerCardHosted; from: string | undefined }
    | undefined => {
    if (!prompt) return undefined;
    if (prompt.kind === PendingDroidPromptKind.Picker) {
      const { request: picker } = prompt;
      const respond = (result: PickOptionsResult) => {
        sendAnswer(picker.requestId, () =>
          getTuiDaemonAdapter().respondToPickOptions({
            requestId: picker.requestId,
            sessionId: picker.sessionId,
            result,
          })
        );
      };
      return {
        from: getAskingSubagent(picker.sessionId, sessionId, waitingFrom),
        hosted: {
          kind: AnswerCardHostedKind.Picker,
          request: picker,
          state: pickerState ?? createOptionsPickerState(picker),
          onStateChange: (action) => {
            setRequests((current) =>
              withRequest(current, picker.requestId, (previous) => {
                const state =
                  previous.picker ?? createOptionsPickerState(picker);
                return {
                  picker: typeof action === 'function' ? action(state) : action,
                };
              })
            );
          },
          onComplete: respond,
          onCancel: () => respond({ cancelled: true, selectedIds: [] }),
        },
      };
    }
    if (prompt.kind === PendingDroidPromptKind.AskUser) {
      const { request: question } = prompt;
      return {
        from: getAskingSubagent(question.sessionId, sessionId, waitingFrom),
        hosted: {
          kind: AnswerCardHostedKind.AskUser,
          request: question,
          state: mainChatDraft ?? formState ?? NEW_ASK_USER_FORM,
          typingGuard,
          onStateChange: (form) => {
            if (mainChatDraftKey !== undefined) {
              updateMainChatDraftRef.current?.(mainChatDraftKey, form);
              return;
            }
            setRequests((current) =>
              withRequest(current, question.requestId, () => ({ form }))
            );
          },
          onComplete: (answers) => {
            sendAnswer(question.requestId, () =>
              answerDaemonAskUser(question, answers)
            );
          },
          onCancel: () => {
            sendAnswer(question.requestId, () => cancelDaemonAskUser(question));
          },
        },
      };
    }
    const { request: permission } = prompt;
    const built = toDaemonPermissionConfirmation(
      permission,
      sessionId,
      (respond) => {
        sendAnswer(permission.requestId, respond);
      }
    );
    const relayed =
      permission.sessionId !== sessionId ||
      permission.associatedSessionIds.some((id) => id !== sessionId);
    // The header names the subagent, so the details leave its title out.
    const details: BatchToolConfirmationDetails = {
      tools: built.tools,
      options: built.options,
      onConfirm: built.onConfirm,
    };
    return {
      from: toSafeTitle(
        built.subagentSessionTitle ?? (relayed ? waitingFrom : undefined)
      ),
      hosted: {
        kind: AnswerCardHostedKind.Confirmation,
        details,
        draft: confirmationDraft,
        defaultAutonomyLevel,
      },
    };
  }, [
    prompt,
    sessionId,
    waitingFrom,
    defaultAutonomyLevel,
    sendAnswer,
    pickerState,
    formState,
    mainChatDraftKey,
    mainChatDraft,
    confirmationDraft,
    typingGuard,
  ]);

  // A confirmation or picker shown is kept as shown last, its tab's or not,
  // until the daemon no longer holds it. The one the tab shows is stored
  // only once another takes its place, so each answer to it, as a picker's
  // keys, redraws the pane once.
  const shownHosted = answering?.hosted;
  const shownKept =
    promptId !== undefined &&
    (shownHosted?.kind === AnswerCardHostedKind.Confirmation ||
      shownHosted?.kind === AnswerCardHostedKind.Picker)
      ? { requestId: promptId, hosted: shownHosted }
      : undefined;
  const lastShownKeptRef = useRef(shownKept);
  const lastShownKept = lastShownKeptRef.current;
  lastShownKeptRef.current = shownKept;
  if (
    lastShownKept &&
    lastShownKept.requestId !== promptId &&
    kept.get(lastShownKept.requestId) !== lastShownKept.hosted &&
    isDroidPromptPending(
      getTuiDaemonAdapter().getSessionStateManager(),
      lastShownKept.requestId
    )
  ) {
    setKept(new Map(kept).set(lastShownKept.requestId, lastShownKept.hosted));
  }

  const queuedAskUserHosted = useMemo(
    (): AnswerCardHosted | undefined =>
      queuedAskUser && {
        kind: AnswerCardHostedKind.QueuedAskUser,
        ...queuedAskUser,
      },
    [queuedAskUser]
  );

  const shownSetForm = shownSetState?.form;
  const queuedSetsHosted = useMemo((): AnswerCardHosted | undefined => {
    if (!shownSet) return undefined;
    const set = shownSet;
    // Moves past a set leaving the form, to the next one or the first.
    const showSetAfter = () => {
      const after = [
        ...paneSets.slice(setIndex + 1),
        ...paneSets.slice(0, setIndex),
      ];
      setSelectedSetKey(after[0]?.requestId);
    };
    // A set that fails to send comes back shown, saying so.
    const sendSet = (respond: () => Promise<void>) => {
      showSetAfter();
      sendAnswer(set.requestId, () =>
        respond().catch((error: unknown) => {
          setSelectedSetKey(set.requestId);
          throw error;
        })
      );
    };
    return {
      kind: AnswerCardHostedKind.QueuedSets,
      set,
      position: setIndex + 1,
      count: paneSets.length,
      state: shownSetForm ?? NEW_ASK_USER_FORM,
      onStateChange: (form) => {
        setRequests((current) =>
          withRequest(current, set.requestId, () => ({ form }))
        );
      },
      onComplete: (answers) => {
        sendSet(() => answerDaemonAskUser(set, answers));
      },
      onDismiss: () => {
        sendSet(() => cancelDaemonAskUser(set));
      },
      onNavigatePastEdge: (direction) => {
        const target = paneSets[setIndex + direction];
        if (!target) return;
        selectSet(target.requestId);
        // Stepping back lands on the previous set's last question, like
        // moving left through one questionnaire.
        if (direction === -1) {
          setRequests((current) =>
            withRequest(current, target.requestId, (previous) => ({
              form: transitionAskUserForm(
                previous.form ?? NEW_ASK_USER_FORM,
                target.questions,
                {
                  type: 'navigate',
                  questionIndex: Math.max(0, target.questions.length - 1),
                }
              ).state,
            }))
          );
        }
      },
      onClose: () => {
        setQueuedHidden((current) => new Set(current).add(sessionId));
      },
      typingGuard,
    };
  }, [
    shownSet,
    shownSetForm,
    paneSets,
    setIndex,
    sessionId,
    typingGuard,
    sendAnswer,
  ]);

  // Who asks, the prompt's place among those waiting and how sending went.
  // The queued form counts its sets itself.
  const from = shownSet
    ? getAskingSubagent(shownSet.sessionId, sessionId, waitingFrom)
    : answering?.from;
  const shownSend = shownSet ? (shownSetState?.send ?? IDLE) : send;
  const headerParts = [
    ...(from
      ? [
          {
            text: t('common:workstreamControl.answerCard.from', {
              name: from,
            }),
            color: COLORS.warning,
            bold: true,
          },
        ]
      : []),
    ...(prompt && prompts.length > 1
      ? [
          {
            text: t('common:workstreamControl.answerCard.position', {
              current: 1,
              total: prompts.length,
            }),
            color: COLORS.text.muted,
          },
        ]
      : []),
    ...(shownSend.kind === AnswerCardSendKind.Sending
      ? [
          {
            text: t('common:workstreamControl.answerCard.sending'),
            color: COLORS.text.muted,
          },
        ]
      : shownSend.kind === AnswerCardSendKind.Failed
        ? [
            {
              text: t('common:workstreamControl.sendFailed', {
                error: shownSend.error,
              }),
              color: COLORS.error,
            },
          ]
        : []),
  ];
  const hostedMaxRows = Math.max(1, maxRows - (headerParts.length > 0 ? 1 : 0));
  const promptView = (
    requestId: string,
    hosted: AnswerCardHosted,
    failedSends: number,
    rounds?: { round: string; rounds: readonly string[] }
  ): AnswerCardView => {
    // A hosted component's rows once laid out; until then all it may take.
    const laidOut =
      hostedRows?.key === requestId ? hostedRows.rows : hostedMaxRows;
    // Taller than its rows, it loses its top ones, and the header says where
    // all of it shows. Its rows leave that line out: taking one for it could
    // change how the component lays out, and so whether the line shows.
    const header = joinTitleParts([
      ...headerParts,
      ...(laidOut > hostedMaxRows
        ? [
            {
              text: tabOnScreen
                ? t('common:workstreamControl.answerCard.cutShort', {
                    chord: getWorkstreamControlChord().label,
                  })
                : t('common:workstreamControl.answerCard.cutShortResize'),
              color: COLORS.warning,
            },
          ]
        : []),
    ]);
    const headerRows = header.length > 0 ? 1 : 0;
    return {
      kind: AnswerCardKind.Prompt,
      requestId,
      header,
      rows: headerRows + Math.min(Math.max(1, maxRows - headerRows), laidOut),
      failedSends,
      hosted,
      ...rounds,
    };
  };

  // The main chat's answers and skips to the session on screen's own sets
  // are on their way, so its line leaves them out.
  useSyncExternalStore(subscribeToAskUserChanges, getAskUserChangeVersion);
  // When the line last skipped a set: the set it moves on to keeps its first
  // second, as a form's does, so a repeated Ctrl+X can't skip it unseen.
  const lineSkippedAtRef = useRef(Number.NEGATIVE_INFINITY);
  // A Ctrl+X meant to clear the last queued message can land just after the
  // agent took it, so the line's skip waits out the same second from then.
  const queueTookCtrlXRef = useRef(queueTakesCtrlX);
  if (queueTookCtrlXRef.current !== queueTakesCtrlX) {
    queueTookCtrlXRef.current = queueTakesCtrlX;
    if (!queueTakesCtrlX) lineSkippedAtRef.current = Date.now();
  }

  const showQueued = () => {
    setQueuedHidden((current) => withoutId(current, sessionId));
    selectSet(paneSets[0]?.requestId);
  };

  const view = ((): AnswerCardView | undefined => {
    if (prompt) {
      return answering
        ? promptView(
            prompt.request.requestId,
            answering.hosted,
            request?.failedSends ?? 0
          )
        : undefined;
    }
    if (queuedAskUser && queuedAskUserHosted) {
      return promptView(QUEUED_ASK_USER_KEY, queuedAskUserHosted, 0, {
        round: queuedAskUser.set.requestId,
        rounds: queuedAskUser.requests,
      });
    }
    if (shownSet && queuedSetsHosted) {
      return promptView(queuedSetsKey(sessionId), queuedSetsHosted, 0, {
        round: shownSet.requestId,
        rounds: paneSets.map(({ requestId }) => requestId),
      });
    }
    // The queued sets whose form is hidden, the main chat's and the tab's.
    const recorded = getRecordedQueuedAskUserAnswerIds();
    const lineSets = queued.filter(
      (set) =>
        (tabOnScreen &&
          set.sessionId === sessionId &&
          !recorded.has(set.requestId)) ||
        paneSets.includes(set)
    );
    const first = lineSets[0];
    if (!first) {
      // The roster can say the agent waits before its session lists the
      // prompt, or while its computer can't be reached.
      return node.prompt
        ? {
            kind: AnswerCardKind.Loading,
            title: [
              {
                text: t('common:workstreamControl.answerCard.loading'),
                color: COLORS.text.muted,
              },
            ],
            rows: 1,
          }
        : undefined;
    }
    const queuedFrom = getAskingSubagent(
      first.sessionId,
      sessionId,
      waitingFrom
    );
    const question = first.questions[0]?.question;
    // The session on screen's own sets are the main chat's form's.
    const mainChat = paneSets.length === 0 ? onScreen : undefined;
    // A skip from the line that failed to send says so there.
    const lineSend = paneSets[0] && requests.get(paneSets[0].requestId)?.send;
    return {
      kind: AnswerCardKind.Queued,
      title: joinTitleParts([
        {
          text: t('common:workstreamControl.answerCard.queued', {
            count: lineSets.reduce(
              (total, set) => total + set.questions.length,
              0
            ),
          }),
          color: COLORS.warning,
          bold: true,
        },
        ...(queuedFrom
          ? [
              {
                text: t('common:workstreamControl.answerCard.from', {
                  name: queuedFrom,
                }),
                color: COLORS.warning,
              },
            ]
          : []),
        ...(lineSend?.kind === AnswerCardSendKind.Failed
          ? [
              {
                text: t('common:workstreamControl.sendFailed', {
                  error: lineSend.error,
                }),
                color: COLORS.error,
              },
            ]
          : []),
        ...(question
          ? [{ text: safeDroidText(question), color: COLORS.text.muted }]
          : []),
      ]),
      rows: 1,
      onOpen: () => {
        promptOpened(
          sessionId,
          (mainChat ? lineSets : paneSets).map(({ requestId }) => requestId)
        );
        if (mainChat) mainChat.openQueuedAskUser();
        else showQueued();
      },
      // Skips the set Enter would show first. The main chat's form sends the
      // skip recorded for its set, as for its own Ctrl+X.
      onSkip: () => {
        const now = Date.now();
        if (now - lineSkippedAtRef.current < QUEUED_ASK_USER_TYPING_GUARD_MS) {
          return;
        }
        lineSkippedAtRef.current = now;
        if (mainChat) {
          recordQueuedAskUserAnswers(first.requestId, []);
          promptAnswered(sessionId);
          return;
        }
        const [set] = paneSets;
        if (set) sendAnswer(set.requestId, () => cancelDaemonAskUser(set));
      },
    };
  })();

  const hostedKey =
    view?.kind === AnswerCardKind.Prompt ? view.requestId : undefined;
  const setHostedRows = useCallback(
    (rows: number) => {
      if (hostedKey === undefined) return;
      setHostedRowsState((current) =>
        current?.key === hostedKey && current.rows === rows
          ? current
          : { key: hostedKey, rows }
      );
    },
    [hostedKey]
  );

  const holdPaste = useCallback((requestId: string, paste: KeyEvent) => {
    heldPasteRef.current = { requestId, paste };
  }, []);
  const takeHeldPaste = useCallback((requestId: string) => {
    const held = heldPasteRef.current;
    heldPasteRef.current = undefined;
    return held?.requestId === requestId ? held.paste : undefined;
  }, []);

  const waitingToolIds = useMemo(
    () =>
      new Set(
        prompts.flatMap((waiting) =>
          waiting.kind === PendingDroidPromptKind.Permission
            ? waiting.request.toolUses.map(({ toolUse }) => toolUse.id)
            : [waiting.request.toolCallId]
        )
      ),
    [prompts]
  );

  return {
    place: sessionId,
    view,
    kept: [...kept].map(([requestId, hosted]) => ({
      requestId,
      hosted,
      failedSends: requests.get(requestId)?.failedSends ?? 0,
    })),
    hostedMaxRows,
    setHostedRows,
    holdPaste,
    takeHeldPaste,
    waitingToolIds,
    mouseTargets,
  };
}
