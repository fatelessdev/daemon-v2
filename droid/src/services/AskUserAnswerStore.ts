import { MetaError, ToolAbortError } from '@factory/logging/errors';

import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { PromptCancelledError } from '@/services/askUser/errors';
import type {
  AskUserCollectedAnswer,
  PendingPickerRequest,
  PendingQuestionnaireRequest,
  PendingUserInputRequest,
  QueuedAskUserPrompt,
  QueuedAskUserSet,
} from '@/services/askUser/types';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { holdIdlePromptCachePrefix } from '@/services/promptCacheLifetime';
import { playAwaitingInputSound } from '@/services/soundCallbacks';
import { withAgentWait } from '@/telemetry/agent/AgentTelemetry';
import {
  AgentWaitKind,
  AgentWaitLifecycleOutcome,
} from '@/telemetry/agent/enums';
import type { AskUserParsedQuestion } from '@/utils/askUser/types';
import { formatToolRoundtripFailure } from '@/utils/toolRoundtripFailure';
import type { ToolRoundtripFailure } from '@/utils/toolRoundtripFailure/types';
import { generateUUID } from '@/utils/uuid';

import type {
  PickOptionsRequestParams,
  PickOptionsResult,
} from '@factory/droid-sdk-core/protocol/droid';
import type { MessageAuthor } from '@factory/droid-sdk-core/protocol/sessionV2';
import type { QueuedAskUserSet as TranscriptQueuedAskUserSet } from '@factory/utils/askUser';

// Pending user-input requests (questionnaires and pickers) - the AskUser
// executor and the automation tools' Slack channel choice wait on these.
const pendingRequests = new Map<string, PendingUserInputRequest>();

// Daemon requests (questionnaires and pickers) that already played the
// sound. The daemon replays a session's pending requests on every subscribe,
// including after the foreground session changed, until it reports them
// resolved.
const notifiedDaemonRequestIds = new Set<string>();

// Answers to queued question sets the user gave but has not submitted, keyed
// by request id. They outlive the pending entry while the session is in the
// background: the daemon replays the same request ids when it is subscribed
// again.
const queuedAskUserAnswers = new Map<string, AskUserCollectedAnswer[]>();

/**
 * Records that a daemon request is now shown and reports whether it had
 * already been shown, so replays neither re-play the sound nor count as new.
 */
function markDaemonRequestNotified(requestId: string | undefined): boolean {
  if (requestId === undefined) return false;
  const isReplay = notifiedDaemonRequestIds.has(requestId);
  notifiedDaemonRequestIds.add(requestId);
  return isReplay;
}

// Subscribers that want to be notified when requests change (add/remove)
type AskUserChangeSubscriber = () => void;
const changeSubscribers = new Set<AskUserChangeSubscriber>();
let changeVersion = 0;

async function withAskUserWait<T>(
  sessionId: string | undefined,
  run: () => Promise<T>
): Promise<T> {
  return await withAgentWait({
    sessionId,
    kind: AgentWaitKind.AskUser,
    run,
    successOutcome: AgentWaitLifecycleOutcome.Answered,
  });
}

function notifyChangeSubscribers(): void {
  changeVersion++;
  changeSubscribers.forEach((subscriber) => subscriber());
}

/**
 * Park a request in the pending map until the TUI resolves or rejects it.
 * `build` receives resolve/reject wrappers that detach the abort listener.
 */
function awaitLocalRequest<T>(
  toolCallId: string,
  abortSignal: AbortSignal | undefined,
  build: (
    resolve: (value: T) => void,
    reject: (error: Error) => void
  ) => PendingUserInputRequest
): Promise<T> {
  // An already-aborted signal never fires 'abort', so a request parked now
  // would render a prompt for a turn the user has cancelled (the picker
  // executor fetches the directory before it gets here).
  if (abortSignal?.aborted) {
    return Promise.reject(new ToolAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    // Handler for abort signal - needs to be captured for cleanup
    let onAbort: (() => void) | undefined;

    // Wrapper to clean up abort listener before resolving/rejecting
    const cleanup = () => {
      if (abortSignal && onAbort) {
        abortSignal.removeEventListener('abort', onAbort);
      }
    };

    const request = build(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      }
    );
    pendingRequests.set(toolCallId, request);

    // Play awaiting input sound when showing the prompt.
    // No-op in daemon mode (no callback registered).
    playAwaitingInputSound();

    // Handle abort
    if (abortSignal) {
      onAbort = () => {
        pendingRequests.delete(toolCallId);
        notifyChangeSubscribers();
        reject(new ToolAbortError());
      };
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    // Notify subscribers
    notifyChangeSubscribers();
  });
}

/**
 * Request answers from the user. Called by AskUser executor.
 * Returns a promise that resolves when the user completes the questionnaire.
 */
export function requestAskUserAnswers(
  toolCallId: string,
  questions: AskUserParsedQuestion[],
  abortSignal?: AbortSignal,
  sessionId?: string,
  onRespondedBy?: (respondedBy: MessageAuthor) => void
): Promise<AskUserCollectedAnswer[]> {
  const isJsonRpcMode = getDroidRuntimeService().isJsonRpcMode();

  // In JSON-RPC mode (daemon/web), ask-user needs to roundtrip through stdout/stdin.
  if (isJsonRpcMode) {
    if (!sessionId) {
      throw new Error(
        '[AskUserAnswerStore] sessionId is required in JSON-RPC mode for proper routing'
      );
    }
    if (abortSignal?.aborted) {
      return Promise.reject(new ToolAbortError());
    }

    const requestId = generateUUID();
    holdIdlePromptCachePrefix(sessionId);

    return withAskUserWait(
      sessionId,
      () =>
        new Promise<AskUserCollectedAnswer[]>((resolve, reject) => {
          let onAbort: (() => void) | undefined;
          let onAskUserResponse: (payload: {
            requestId: string;
            result: {
              cancelled?: boolean;
              answers: AskUserCollectedAnswer[];
              respondedBy?: MessageAuthor;
            };
            sessionId: string;
            failure?: ToolRoundtripFailure;
          }) => void;

          const cleanup = () => {
            agentEventBus.off(AgentEvent.AskUserResponse, onAskUserResponse);
            if (abortSignal && onAbort) {
              abortSignal.removeEventListener('abort', onAbort);
            }
          };

          onAskUserResponse = (payload) => {
            if (
              payload.requestId !== requestId ||
              payload.sessionId !== sessionId
            )
              return;
            cleanup();

            if (payload.failure) {
              const failureReason = formatToolRoundtripFailure(payload.failure);
              reject(new MetaError('AskUser failed', { failureReason }));
              return;
            }

            if (payload.result.respondedBy) {
              onRespondedBy?.(payload.result.respondedBy);
            }

            if (payload.result.cancelled === true) {
              // Treat a genuine user cancellation as an interrupt so the agent
              // loop stops instead of receiving a recoverable error result.
              reject(new PromptCancelledError());
              return;
            }

            resolve(payload.result.answers);
          };

          // Handle abort - emit a cancelled response so the adapter can clean
          // up its pendingAskUserRequests Map (prevents zombie entries in loadSession)
          if (abortSignal) {
            onAbort = () => {
              cleanup();
              agentEventBus.emit(AgentEvent.AskUserResponse, {
                requestId,
                result: { cancelled: true, answers: [] },
                sessionId: sessionId!,
              });
              reject(new ToolAbortError());
            };
            abortSignal.addEventListener('abort', onAbort, { once: true });
          }

          agentEventBus.on(AgentEvent.AskUserResponse, onAskUserResponse);

          agentEventBus.emit(AgentEvent.AskUserRequest, {
            sessionId,
            requestId,
            toolCallId,
            questions,
          });
        })
    );
  }

  return withAskUserWait(sessionId, () =>
    awaitLocalRequest<AskUserCollectedAnswer[]>(
      toolCallId,
      abortSignal,
      (resolve, reject) => ({
        kind: 'questionnaire',
        toolCallId,
        questions,
        resolve,
        reject,
      })
    )
  );
}

// The queued sets this agent asked and no record resolves yet, by tool call
// id: a cache of what its loaded transcript says is pending. Agents hosted in
// one process keep their own.
const queuedAskUserSetsDescriptor = createAgentServiceDescriptor({
  name: 'QueuedAskUserSets',
  lifecycle: 'agent',
  create: () => new Map<string, QueuedAskUserSet>(),
});

let processQueuedAskUserSets: Map<string, QueuedAskUserSet> | undefined;

function getQueuedAskUserSets(): Map<string, QueuedAskUserSet> {
  const scoped = getAgentScopedService(queuedAskUserSetsDescriptor);
  if (scoped) return scoped;
  processQueuedAskUserSets ??= new Map();
  return processQueuedAskUserSets;
}

/**
 * Ask a queued (non-blocking) question set over JSON-RPC without waiting for
 * the answers, under a new request id: when the executor queues it, when a
 * loaded transcript shows it pending, and when its record could not be
 * written.
 */
export function emitQueuedAskUserRequest(
  sessionId: string,
  set: TranscriptQueuedAskUserSet
): void {
  const requestId = generateUUID();
  // Built field by field: a set asked again arrives as the store's entry,
  // whose submitted mark must not carry over to the new request.
  getQueuedAskUserSets().set(set.toolCallId, {
    toolCallId: set.toolCallId,
    questions: set.questions,
    askedAt: set.askedAt ?? Date.now(),
    sessionId,
    requestId,
  });
  agentEventBus.emit(AgentEvent.AskUserRequest, {
    sessionId,
    requestId,
    toolCallId: set.toolCallId,
    questions: set.questions,
    blocking: false,
  });
}

export function getPendingQueuedAskUserSet(
  toolCallId: string
): QueuedAskUserSet | undefined {
  return getQueuedAskUserSets().get(toolCallId);
}

/** The session's queued sets no record resolves yet, oldest first. */
export function getPendingQueuedAskUserSets(
  sessionId: string
): QueuedAskUserSet[] {
  return [...getQueuedAskUserSets().values()].filter(
    (set) => set.sessionId === sessionId
  );
}

/**
 * The session's pending sets the user has not submitted, oldest first: the
 * ones the agent is told still wait for the user.
 */
export function getQueuedAskUserSetsAwaitingUser(
  sessionId: string
): QueuedAskUserSet[] {
  return getPendingQueuedAskUserSets(sessionId).filter(
    ({ submitted }) => !submitted
  );
}

/**
 * Marks a set the user answered or dismissed. It stays pending until its
 * record resolves it; asking it again under a new request clears the mark.
 */
export function markQueuedAskUserSetSubmitted(toolCallId: string): void {
  const sets = getQueuedAskUserSets();
  const set = sets.get(toolCallId);
  if (set) sets.set(toolCallId, { ...set, submitted: true });
}

/**
 * Forgets the request a set was asked under once the daemon failed it: no
 * client can answer the set until the session's next load asks it again.
 */
export function releaseQueuedAskUserRequest(
  toolCallId: string,
  requestId: string
): void {
  const sets = getQueuedAskUserSets();
  const set = sets.get(toolCallId);
  if (set?.requestId !== requestId) return;
  const { requestId: _released, ...released } = set;
  sets.set(toolCallId, released);
}

/** Drops a set its record resolved; returns it when it was pending. */
export function closeQueuedAskUserSet(
  toolCallId: string
): QueuedAskUserSet | undefined {
  const sets = getQueuedAskUserSets();
  const set = sets.get(toolCallId);
  sets.delete(toolCallId);
  return set;
}

/**
 * Forgets other sessions' sets: an agent serves one session at a time, and
 * loading that session again re-asks them from its transcript.
 */
export function retainQueuedAskUserSession(sessionId: string): void {
  const sets = getQueuedAskUserSets();
  for (const [toolCallId, set] of sets) {
    if (set.sessionId !== sessionId) sets.delete(toolCallId);
  }
}

/**
 * Request a selection from the user. Called by the automation tools' Slack
 * channel choice; resolves when the user confirms, cancels, or asks for a
 * refresh.
 *
 * Mirrors {@link requestAskUserAnswers}: daemon-backed sessions round-trip the
 * request to the attached client over JSON-RPC, the in-process TUI parks it
 * for the picker panel.
 */
export function requestPickerSelection(
  toolCallId: string,
  picker: PickOptionsRequestParams,
  abortSignal?: AbortSignal,
  sessionId?: string
): Promise<PickOptionsResult> {
  if (getDroidRuntimeService().isJsonRpcMode()) {
    if (!sessionId) {
      throw new MetaError(
        '[AskUserAnswerStore] sessionId is required in JSON-RPC mode for proper routing',
        { toolCallId }
      );
    }
    if (abortSignal?.aborted) {
      return Promise.reject(new ToolAbortError());
    }

    const requestId = generateUUID();
    holdIdlePromptCachePrefix(sessionId);

    return withAskUserWait(
      sessionId,
      () =>
        new Promise<PickOptionsResult>((resolve, reject) => {
          let onAbort: (() => void) | undefined;
          let onResponse: (payload: {
            requestId: string;
            result: PickOptionsResult;
            sessionId: string;
            failure?: ToolRoundtripFailure;
          }) => void;

          const cleanup = () => {
            agentEventBus.off(AgentEvent.PickOptionsResponse, onResponse);
            if (abortSignal && onAbort) {
              abortSignal.removeEventListener('abort', onAbort);
            }
          };

          onResponse = (payload) => {
            if (
              payload.requestId !== requestId ||
              payload.sessionId !== sessionId
            )
              return;
            cleanup();

            if (payload.failure) {
              const failureReason = formatToolRoundtripFailure(payload.failure);
              reject(new MetaError('Picker failed', { failureReason }));
              return;
            }

            if (payload.result.cancelled === true) {
              reject(new PromptCancelledError());
              return;
            }

            resolve(payload.result);
          };

          if (abortSignal) {
            onAbort = () => {
              cleanup();
              agentEventBus.emit(AgentEvent.PickOptionsResponse, {
                requestId,
                result: { cancelled: true, selectedIds: [] },
                sessionId,
              });
              reject(new ToolAbortError());
            };
            abortSignal.addEventListener('abort', onAbort, { once: true });
          }

          agentEventBus.on(AgentEvent.PickOptionsResponse, onResponse);

          agentEventBus.emit(AgentEvent.PickOptionsRequest, {
            sessionId,
            requestId,
            params: picker,
          });
        })
    );
  }
  return withAskUserWait(sessionId, () =>
    awaitLocalRequest<PickOptionsResult>(
      toolCallId,
      abortSignal,
      (resolve, reject) => ({
        kind: 'picker',
        toolCallId,
        picker,
        resolve,
        reject,
      })
    )
  );
}

/**
 * Get all pending user-input requests (questionnaires and pickers). Used by
 * the UI to render the active prompt.
 */
export function getPendingAskUserRequests(): PendingUserInputRequest[] {
  return Array.from(pendingRequests.values());
}

/**
 * Requests without a session (local executor) are visible everywhere; daemon
 * requests only in the session that asked, so a background droid's question
 * does not open over another conversation.
 */
function isVisibleInSession(
  request: PendingUserInputRequest,
  sessionId: string | undefined
): boolean {
  return (
    sessionId === undefined ||
    request.sessionId === undefined ||
    request.sessionId === sessionId
  );
}

function isQueuedRequest(
  request: PendingUserInputRequest
): request is PendingQuestionnaireRequest & {
  requestId: string;
  sessionId: string;
} {
  return (
    request.kind === 'questionnaire' &&
    request.blocking === false &&
    request.requestId !== undefined &&
    request.sessionId !== undefined
  );
}

/**
 * First pending request the agent waits on that the given session may show.
 * Queued question sets are excluded: the queued form shows them, see
 * `getQueuedAskUserPromptsForSession`.
 */
export function getPendingAskUserRequestForSession(
  sessionId: string | undefined
): PendingUserInputRequest | undefined {
  for (const request of pendingRequests.values()) {
    if (!isQueuedRequest(request) && isVisibleInSession(request, sessionId)) {
      return request;
    }
  }
  return undefined;
}

/**
 * Queued question sets the given session may show, in arrival order, with
 * any answers the user recorded but has not submitted.
 */
export function getQueuedAskUserPromptsForSession(
  sessionId: string | undefined
): QueuedAskUserPrompt[] {
  const prompts: QueuedAskUserPrompt[] = [];
  for (const request of pendingRequests.values()) {
    if (!isQueuedRequest(request) || !isVisibleInSession(request, sessionId)) {
      continue;
    }
    const answers = queuedAskUserAnswers.get(request.requestId);
    prompts.push({
      requestId: request.requestId,
      toolCallId: request.toolCallId,
      sessionId: request.sessionId,
      questions: request.questions,
      ...(answers ? { answers } : {}),
    });
  }
  return prompts;
}

/**
 * Record the user's answers to a non-blocking (async) AskUser set without
 * submitting them; none record that the user skipped it.
 */
export function recordQueuedAskUserAnswers(
  requestId: string,
  answers: AskUserCollectedAnswer[]
): void {
  queuedAskUserAnswers.set(requestId, answers);
  notifyChangeSubscribers();
}

/**
 * Forget the answers recorded for a queued set, which shows it unanswered
 * again: they could not be sent.
 */
export function forgetQueuedAskUserAnswers(requestId: string): void {
  if (queuedAskUserAnswers.delete(requestId)) notifyChangeSubscribers();
}

/**
 * Request ids whose queued answers are still recorded, across every session.
 * A failure can land while another session is on screen, so the send guard
 * reads this rather than the session's own rounds: a set it already sent is
 * only forgettable once its answers are gone from here.
 */
export function getRecordedQueuedAskUserAnswerIds(): ReadonlySet<string> {
  return new Set(queuedAskUserAnswers.keys());
}

/** The session's answered but unsubmitted queued sets, oldest set first. */
export function getAnsweredQueuedAskUserPrompts(
  sessionId: string
): QueuedAskUserPrompt[] {
  return getQueuedAskUserPromptsForSession(sessionId).filter(
    ({ answers }) => answers !== undefined
  );
}

/** Increments on every change; a snapshot key for `useSyncExternalStore`. */
export function getAskUserChangeVersion(): number {
  return changeVersion;
}

/**
 * Resolve a pending AskUser request with answers. Called by UI when user completes.
 */
export function resolveAskUserAnswers(
  toolCallId: string,
  answers: AskUserCollectedAnswer[]
): void {
  const pending = pendingRequests.get(toolCallId);
  if (pending?.kind === 'questionnaire') {
    pendingRequests.delete(toolCallId);
    pending.resolve(answers);
    notifyChangeSubscribers();
  }
}

/**
 * Resolve a pending picker request with the user's selection. Called by the
 * picker UI when the user confirms.
 */
export function resolvePickerSelection(
  toolCallId: string,
  result: PickOptionsResult
): void {
  const pending = pendingRequests.get(toolCallId);
  if (pending?.kind === 'picker') {
    pendingRequests.delete(toolCallId);
    pending.resolve(result);
    notifyChangeSubscribers();
  }
}

/**
 * Reject a pending AskUser or picker request. Called by UI when user cancels.
 */
export function rejectAskUserAnswers(toolCallId: string, error?: Error): void {
  const pending = pendingRequests.get(toolCallId);
  if (pending) {
    pendingRequests.delete(toolCallId);
    if (pending.requestId !== undefined) {
      queuedAskUserAnswers.delete(pending.requestId);
    }
    // Default to PromptCancelledError so a user cancellation interrupts the
    // agent loop. Callers that pass an explicit error (e.g. daemon
    // disconnect) keep their own semantics.
    pending.reject(error || new PromptCancelledError());
    notifyChangeSubscribers();
  }
}

function clearByRequestId(
  kind: PendingUserInputRequest['kind'],
  requestId: string
): boolean {
  notifiedDaemonRequestIds.delete(requestId);
  queuedAskUserAnswers.delete(requestId);
  for (const [toolCallId, pending] of pendingRequests.entries()) {
    if (pending.kind === kind && pending.requestId === requestId) {
      pendingRequests.delete(toolCallId);
      notifyChangeSubscribers();
      return true;
    }
  }
  return false;
}

/**
 * Drop a daemon AskUser request without resolving it locally: one the daemon
 * auto-replayed an answer to, or a queued set that was submitted.
 */
export function clearAskUserAnswersByRequestId(requestId: string): boolean {
  return clearByRequestId('questionnaire', requestId);
}

/** Drop a daemon picker request the daemon already resolved. */
export function clearPickerByRequestId(requestId: string): boolean {
  return clearByRequestId('picker', requestId);
}

/**
 * Drop every daemon-registered request without answering it. The daemon still
 * holds them and replays a session's requests when it is subscribed again.
 */
export function clearDaemonAskUserRequests(): void {
  let changed = false;
  for (const [toolCallId, pending] of pendingRequests.entries()) {
    if (pending.sessionId !== undefined) {
      pendingRequests.delete(toolCallId);
      changed = true;
    }
  }
  if (changed) notifyChangeSubscribers();
}

/**
 * Register a daemon AskUser request in the pending requests store.
 * Used by daemon-backed sessions where the request comes from the
 * DaemonSessionController instead of a local executor.
 *
 * The resolve/reject callbacks route the user's response back to the
 * daemon via the TuiDaemonAdapter instead of resolving a local Promise.
 */
export function registerDaemonAskUserRequest(
  toolCallId: string,
  questions: AskUserParsedQuestion[],
  onResolve: (answers: AskUserCollectedAnswer[]) => void,
  onReject: () => void,
  requestId?: string,
  options?: {
    suppressSound?: boolean;
    sessionId?: string;
    /** False for a queued question set. */
    blocking?: false;
  }
): void {
  const isReplay = markDaemonRequestNotified(requestId);
  const isQueued = options?.blocking === false;
  const request: PendingQuestionnaireRequest = {
    kind: 'questionnaire',
    toolCallId,
    ...(requestId ? { requestId } : {}),
    ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
    ...(isQueued ? { blocking: false as const } : {}),
    questions,
    resolve: onResolve,
    reject: () => onReject(),
  };
  pendingRequests.set(toolCallId, request);

  // Avoid duplicate sounds for auto-resumed prompts. A queued set does not
  // wait on the user, so it never plays the awaiting-input sound.
  if (!options?.suppressSound && !isReplay && !isQueued) {
    try {
      playAwaitingInputSound();
    } catch {
      // Non-fatal: sound playback should not block the flow
    }
  }

  // Notify subscribers so usePendingAskUser picks up the new request
  notifyChangeSubscribers();
}

/**
 * Register a daemon picker request, the picker counterpart of
 * {@link registerDaemonAskUserRequest}. A refresh re-issues the request for
 * the same tool call, which replaces the entry in place.
 */
export function registerDaemonPickerRequest(
  toolCallId: string,
  picker: PickOptionsRequestParams,
  onResolve: (result: PickOptionsResult) => void,
  onReject: () => void,
  requestId?: string,
  options?: { suppressSound?: boolean; sessionId?: string }
): void {
  const isReplay = markDaemonRequestNotified(requestId);
  const request: PendingPickerRequest = {
    kind: 'picker',
    toolCallId,
    ...(requestId ? { requestId } : {}),
    ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
    picker,
    resolve: onResolve,
    reject: () => onReject(),
  };
  pendingRequests.set(toolCallId, request);

  // Avoid duplicate sounds for auto-resumed prompts.
  if (!options?.suppressSound && !isReplay) {
    try {
      playAwaitingInputSound();
    } catch {
      // Non-fatal: sound playback should not block the flow
    }
  }

  notifyChangeSubscribers();
}

/**
 * Subscribe to changes in pending requests (add/remove). Returns unsubscribe function.
 */
export function subscribeToAskUserChanges(
  callback: AskUserChangeSubscriber
): () => void {
  changeSubscribers.add(callback);
  return () => changeSubscribers.delete(callback);
}
