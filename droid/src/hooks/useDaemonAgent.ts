/**
 * useDaemonAgent — React hook that delegates agent logic to the daemon via TuiDaemonAdapter.
 *
 * Message rendering and working state are handled by useSyncExternalStore hooks
 * (useSessionMessages and useSessionWorkingState) that read directly from the
 * daemon's SessionStateManager. This hook handles session creation, message
 * sending, permission/AskUser/disconnect flows, and error display.
 */
import { useState, useCallback, useRef, useEffect } from 'react';
import { v4 as uuidv4 } from 'uuid';

import { DroidEvent, getMissingSessionCwd } from '@factory/daemon-sdk';
import { SessionStateEvent } from '@factory/daemon-sdk/session';
import {
  DaemonSpecificNotificationType,
  SessionLoadState,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  DroidWorkingState,
  QueuePlacement,
  SessionNotificationType,
  type DiscardedQueuedMessage,
  type PickOptionsResult,
} from '@factory/droid-sdk-core/protocol/droid';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import {
  DocumentSource,
  FactoryDroidMessage,
  MessageRole as ProtocolMessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logException, logInfo, logWarn } from '@factory/logging';
import { clearMcpAuthPendingForServer } from '@factory/utils/mcp';
import { buildUserMessageContentBlocks } from '@factory/utils/messages';
import { hasSubagentSessionTag } from '@factory/utils/session';

import type {
  PendingToolExecutionSource,
  TokenLimitChoice,
} from '@/core/types';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { convertAttachmentsToBase64Images } from '@/exec/imageAttachments';
import { MessageSubmissionOutcome, MessageType } from '@/hooks/enums';
import { usePermissionQueue } from '@/hooks/permissionQueue';
import { useMountEffect } from '@/hooks/useMountEffect';
import { getI18n } from '@/i18n';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import type { QueuedAskUserPrompt } from '@/services/askUser/types';
import {
  clearAskUserAnswersByRequestId,
  clearDaemonAskUserRequests,
  forgetQueuedAskUserAnswers,
  registerDaemonAskUserRequest,
  registerDaemonPickerRequest,
  getPendingAskUserRequests,
  rejectAskUserAnswers,
} from '@/services/AskUserAnswerStore';
import { getResumablePendingToolItems } from '@/services/ConversationStateManager';
import {
  getAuthenticationFailureMessage,
  getMessageSendErrorMessage,
  getSessionCreationErrorMessage,
  getSettingsUpdateErrorMessage,
  isDaemonRefusal,
} from '@/services/daemon/daemonErrorMessages';
import {
  answerDaemonAskUser,
  cancelDaemonAskUser,
  toDaemonPermissionConfirmation,
} from '@/services/daemon/daemonPrompts';
import { FailedSendState } from '@/services/daemon/enums';
import { getCurrentSessionSettingsSnapshot } from '@/services/daemon/session-settings/store';
import {
  getTuiDaemonAdapter,
  type TuiDaemonAdapter,
} from '@/services/daemon/TuiDaemonAdapter';
import { TokenLimitAction } from '@/services/enums';
import type { McpAuthRequiredInfo } from '@/services/mcp/types';
import { getSessionService } from '@/services/SessionService';
import {
  fetchTokenLimits,
  handleTokenLimitAction,
} from '@/services/TokenLimitService';
import type { DroidSession } from '@/services/types';
import type { ImageAttachment, SubmittedDraft } from '@/types/types';
import { resolveQueuePlacement } from '@/utils/messageUtils';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type { MissionModelSettings } from '@factory/common/settings';
import type {
  AggregatedControllerEvents,
  PendingAskUserRequest as DaemonPendingAskUserRequest,
  PendingPermission,
  PendingPickOptionsRequest as DaemonPendingPickOptionsRequest,
} from '@factory/daemon-sdk';
import type { DaemonSessionNotificationParams } from '@factory/droid-sdk-core/protocol/daemon';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/**
 * Send the session's answered non-blocking (async) AskUser sets, each through
 * the response to its own request, in order; a set with no answers is
 * dismissed. A set answered while a blocking (sync) AskUser is open is sent at
 * once too: the session holds its record until that tool call has its result.
 * A set leaves the form once its response is sent; one whose response cannot
 * be sent comes back unanswered for the user to answer or dismiss again, and
 * one the session cannot record comes back asked again.
 */
async function submitAnsweredQueuedAskUserSets(
  sessionId: string,
  prompts: readonly QueuedAskUserPrompt[]
): Promise<void> {
  for (const { requestId, answers } of prompts) {
    try {
      await (answers?.length
        ? answerDaemonAskUser({ requestId, sessionId }, answers)
        : cancelDaemonAskUser({ requestId, sessionId }));
    } catch (error) {
      logWarn('[Daemon] Failed to send a queued AskUser response', {
        cause: error,
        sessionId,
        requestId,
      });
      forgetQueuedAskUserAnswers(requestId);
      continue;
    }
    clearAskUserAnswersByRequestId(requestId);
  }
}

interface UseDaemonAgentProps {
  addMessage: (
    content: string,
    options?: {
      messageType?: MessageType;
      visibility?: MessageVisibility;
      images?: ImageAttachment[];
      parentId?: string;
    }
  ) => void;
  /**
   * Replace the local conversation with the given messages and return the
   * pending-tool source that was hydrated, so callers can classify resumable
   * tools against exactly what was loaded rather than a hidden global.
   */
  loadConversationHistory: (
    messages: FactoryDroidMessage[]
  ) => PendingToolExecutionSource;
  onSessionLoaded?: (
    sessionId: string,
    messages: FactoryDroidMessage[]
  ) => void;
  onInteractivePromptPending: () => void;
  /**
   * Does for a saved session's folder what opening the session does: asks
   * about the folder, then moves this TUI into it when it can be entered.
   * Resolves false when the user declines the folder.
   */
  askAndEnterSessionFolder: (sessionId: string) => Promise<boolean>;
  activeSessionId: string | null;
  /**
   * Called when the current session withdraws an optimistic user message,
   * which the transcript has usually printed already.
   */
  onOptimisticMessageWithdrawn: () => void;
  /**
   * Restores the prompts a discard notice hands back into the composer. A
   * notice for a session other than the chat's restores only what a
   * Workstream tab's draft routed (`inChat` false).
   */
  restoreDiscardedQueuedMessages?: (params: {
    messages: DiscardedQueuedMessage[];
    sessionId?: string;
    inChat?: boolean;
  }) => void;
}

type SessionSettingsUpdate = {
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  interactionMode?: DroidInteractionMode;
  autonomyLevel?: AutonomyLevel;
  specModeModelId?: string | null;
  specModeReasoningEffort?: ReasoningEffort | null;
  missionSettings?: MissionModelSettings;
  tags?: SessionTag[];
  enabledToolIds?: string[];
  compactionThresholdCheckEnabled?: boolean;
  fusion?: boolean;
};

type SettingsStore = {
  getModelId: () => string | null;
  setModelId: (modelId: string) => void;
  getReasoningEffort: () => string | null;
  setReasoningEffort: (reasoningEffort: string) => void;
  getInteractionMode: () => DroidInteractionMode | null;
  setInteractionMode: (interactionMode: DroidInteractionMode) => void;
  getAutonomyLevel: () => AutonomyLevel | null;
  setAutonomyLevel: (autonomyLevel: AutonomyLevel) => void;
  getSpecModeModelId: () => string | null;
  setSpecModeModelId: (specModeModelId: string | null) => void;
  getSpecModeReasoningEffort: () => string | null;
  setSpecModeReasoningEffort: (specModeReasoningEffort: string | null) => void;
  getMissionSettings: () => MissionModelSettings | null;
  setMissionSettings: (missionSettings: MissionModelSettings | null) => void;
  getCompactionThresholdCheckEnabled: () => boolean | null;
  setCompactionThresholdCheckEnabled: (enabled: boolean) => void;
  setFusion: (fusion: boolean | undefined) => void;
  notify: (event: SessionStateEvent) => void;
};

function createSettingsPatch(
  settings: SessionSettingsUpdate
): SessionSettingsUpdate {
  return {
    ...(settings.tags !== undefined ? { tags: settings.tags } : {}),
    ...(settings.enabledToolIds !== undefined
      ? { enabledToolIds: settings.enabledToolIds }
      : {}),
    ...(settings.modelId !== undefined ? { modelId: settings.modelId } : {}),
    ...(settings.reasoningEffort !== undefined
      ? { reasoningEffort: settings.reasoningEffort }
      : {}),
    ...(settings.interactionMode !== undefined
      ? { interactionMode: settings.interactionMode }
      : {}),
    ...(settings.autonomyLevel !== undefined
      ? { autonomyLevel: settings.autonomyLevel }
      : {}),
    ...(settings.specModeModelId !== undefined
      ? { specModeModelId: settings.specModeModelId }
      : {}),
    ...(settings.specModeReasoningEffort !== undefined
      ? { specModeReasoningEffort: settings.specModeReasoningEffort }
      : {}),
    ...(settings.missionSettings !== undefined
      ? { missionSettings: settings.missionSettings }
      : {}),
    ...(settings.compactionThresholdCheckEnabled !== undefined
      ? {
          compactionThresholdCheckEnabled:
            settings.compactionThresholdCheckEnabled,
        }
      : {}),
    ...(settings.fusion !== undefined ? { fusion: settings.fusion } : {}),
  };
}

function applySettingsPatchToStore(
  store: SettingsStore,
  settings: SessionSettingsUpdate
): void {
  let mutated = false;

  if (settings.modelId !== undefined) {
    store.setModelId(settings.modelId);
    mutated = true;
  }
  if (settings.reasoningEffort !== undefined) {
    store.setReasoningEffort(settings.reasoningEffort);
    mutated = true;
  }
  if (settings.interactionMode !== undefined) {
    store.setInteractionMode(settings.interactionMode);
    mutated = true;
  }
  if (settings.autonomyLevel !== undefined) {
    store.setAutonomyLevel(settings.autonomyLevel);
    mutated = true;
  }
  if (settings.specModeModelId !== undefined) {
    store.setSpecModeModelId(settings.specModeModelId);
    mutated = true;
  }
  if (settings.specModeReasoningEffort !== undefined) {
    store.setSpecModeReasoningEffort(settings.specModeReasoningEffort);
    mutated = true;
  }
  if (settings.missionSettings !== undefined) {
    store.setMissionSettings(settings.missionSettings);
    mutated = true;
  }
  if (settings.compactionThresholdCheckEnabled !== undefined) {
    store.setCompactionThresholdCheckEnabled(
      settings.compactionThresholdCheckEnabled
    );
    mutated = true;
  }
  if (settings.fusion !== undefined) {
    store.setFusion(settings.fusion);
    mutated = true;
  }

  if (mutated) {
    store.notify(SessionStateEvent.SettingsUpdated);
  }
}

/**
 * A Fusion choice made before the daemon session existed is sent when the
 * session goes live, after which the daemon reports it; a stale pending value
 * would otherwise show for the next session that has no daemon session yet.
 */
function clearPendingFusion(): void {
  getTuiDaemonAdapter()
    .getSessionStateManager()
    .getPendingStore()
    .setFusion(undefined);
}

function hasSettingsPatch(settings: SessionSettingsUpdate): boolean {
  return Object.keys(settings).length > 0;
}

/**
 * React hook that delegates all agent logic to the daemon via TuiDaemonAdapter.
 *
 * Message rendering and working state are handled by useSyncExternalStore hooks
 * (useSessionMessages and useSessionWorkingState) that read directly from the
 * SessionStateManager. This hook handles:
 * - Session creation and message sending
 * - Permission, AskUser, and disconnect flows
 * - ERROR notifications (adding system messages)
 * - Settings propagation to daemon
 */
export function useDaemonAgent({
  addMessage,
  loadConversationHistory,
  onSessionLoaded,
  onInteractivePromptPending,
  askAndEnterSessionFolder,
  activeSessionId,
  onOptimisticMessageWithdrawn,
  restoreDiscardedQueuedMessages,
}: UseDaemonAgentProps) {
  // ── React state ──
  const [isCancelling, setIsCancelling] = useState(false);
  const [isSubmissionPending, setIsSubmissionPending] = useState(false);
  const pendingSubmissionsRef = useRef(new Set<() => void>());
  const cancelPendingSubmissions = useCallback(() => {
    const hadPendingSubmissions = pendingSubmissionsRef.current.size > 0;
    for (const cancel of pendingSubmissionsRef.current) {
      cancel();
    }
    // Replace the owner as well as cancelling its sends. Shared loads can
    // finish, but their old owner must not post a notice into the next chat.
    pendingSubmissionsRef.current = new Set();
    if (hadPendingSubmissions) setIsSubmissionPending(false);
    return hadPendingSubmissions;
  }, []);
  const {
    pendingConfirmation,
    pendingConfirmationRequestId,
    pendingConfirmationFormKey,
    confirmationDraftFor,
    pendingPermissionCount,
    pendingPermissionTotal,
    waitingPermissionToolIds,
    answerPermission,
    clearPermissionQueue,
    clearResolvedPermission,
    enqueuePermission,
  } = usePermissionQueue();
  const [tokenLimitChoice, setTokenLimitChoice] =
    useState<TokenLimitChoice | null>(null);
  const [mcpAuthPending, setMcpAuthPending] =
    useState<McpAuthRequiredInfo | null>(null);

  // Track daemon-created session ID (set only after initializeTuiSession succeeds).
  // This is distinct from activeSessionId which may be a pre-created local session.
  const daemonSessionIdRef = useRef<string | null>(null);
  // Deduplicate concurrent ensureDaemonSession calls
  const ensureDaemonSessionPromiseRef = useRef<Promise<string | null> | null>(
    null
  );
  // Deferred load: when a session is resumed, we store its ID here so that
  // ensureDaemonSession can load it lazily (on first interaction) instead of
  // eagerly spawning a child process during the initial render.
  const pendingDaemonLoadSessionIdRef = useRef<string | null>(null);
  // The session whose deferred load the daemon refused because its folder no
  // longer exists. This TUI never entered that folder, so the load's next
  // attempt enters it first, as opening the session would.
  const missingFolderSessionIdRef = useRef<string | null>(null);
  // Track the previous daemon session ID that should be closed *after* the
  // next session is successfully loaded/initialized. This avoids tearing down
  // the prior session eagerly if the subsequent load fails, and keeps the
  // SSM state around until the new session is ready to take over.
  const pendingCloseDaemonSessionIdRef = useRef<string | null>(null);
  // Sessions whose next AskUser prompt should suppress duplicate sound.
  const resumedSessionIdsRef = useRef<Set<string>>(new Set());
  // Track the session ID we're subscribed to for notification routing
  const subscribedSessionIdRef = useRef<string | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const adapterRef = useRef<TuiDaemonAdapter | null>(null);
  const cancellationPromiseRef = useRef<Promise<void> | null>(null);
  // Settings the user changed before the daemon had a session to receive
  // them: one intent, owned by the conversation this hook is driving. A
  // change made before SessionService assigned an id belongs to the first id
  // the conversation receives; moving to another conversation ends it.
  const pendingSettingsIntentRef = useRef<{
    sessionId: string | null;
    patch: SessionSettingsUpdate;
  } | null>(null);
  const getConversationId = useCallback(
    () =>
      pendingDaemonLoadSessionIdRef.current ??
      getSessionService().getCurrentSessionId(),
    []
  );
  // Nothing owned the foreground when a creation began; a droid attached or
  // a session resumed since claimed it for another session.
  const isForegroundClaimedByAnother = useCallback((sessionId: string) => {
    const claimant =
      daemonSessionIdRef.current ?? pendingDaemonLoadSessionIdRef.current;
    return claimant !== null && claimant !== sessionId;
  }, []);
  // The conversation is now `sessionId`: a pre-id intent becomes its own and
  // another conversation's intent ends unapplied.
  const bindPendingSettings = useCallback((sessionId: string | null) => {
    const intent = pendingSettingsIntentRef.current;
    if (!sessionId || !intent || intent.sessionId === sessionId) return;
    pendingSettingsIntentRef.current =
      intent.sessionId === null ? { ...intent, sessionId } : null;
  }, []);
  // A pre-id intent stays pre-id: the id read here may be a resumed
  // session's, published before its history, so only creation binds it.
  const recordPendingSettings = useCallback(
    (sessionId: string | null, patch: SessionSettingsUpdate) => {
      const intent = pendingSettingsIntentRef.current;
      const owner = intent?.sessionId === null ? null : sessionId;
      pendingSettingsIntentRef.current = {
        sessionId: owner,
        patch:
          intent?.sessionId === owner ? { ...intent.patch, ...patch } : patch,
      };
    },
    []
  );
  const takePendingSettings = useCallback(
    (sessionId: string | null): SessionSettingsUpdate | null => {
      const intent = pendingSettingsIntentRef.current;
      if (!intent || intent.sessionId !== sessionId) return null;
      pendingSettingsIntentRef.current = null;
      return intent.patch;
    },
    []
  );
  // A failed initialize or load keeps its own intent for the retry, beneath
  // any change made since, unless the conversation has moved on.
  const restorePendingSettings = useCallback(
    (sessionId: string | null, patch: SessionSettingsUpdate) => {
      if (getConversationId() !== sessionId) return;
      const intent = pendingSettingsIntentRef.current;
      pendingSettingsIntentRef.current = {
        sessionId,
        patch: {
          ...patch,
          ...(intent?.sessionId === sessionId ? intent.patch : {}),
        },
      };
    },
    [getConversationId]
  );
  // The session's store keeps the daemon's value; the user hears why theirs
  // did not land.
  const reportSettingsUpdateFailure = useCallback(
    (error: unknown) => {
      logWarn('[Daemon] Failed to update session settings', { cause: error });
      addMessage(getSettingsUpdateErrorMessage(error), {
        messageType: MessageType.Text,
        visibility: MessageVisibility.UserOnly,
      });
    },
    [addMessage]
  );
  // A session's load hydrates the daemon's settings as of the load; an intent
  // recorded for it since is newer and goes to the daemon on top of `patch`.
  // Resolves false when the daemon refused it, after telling the user why.
  const syncPendingSettings = useCallback(
    async (
      adapter: TuiDaemonAdapter,
      sessionId: string,
      patch: SessionSettingsUpdate | null = null
    ): Promise<boolean> => {
      const settingsPatch = { ...patch, ...takePendingSettings(sessionId) };
      if (!hasSettingsPatch(settingsPatch)) return true;
      try {
        await adapter.updateSessionSettings({ sessionId, ...settingsPatch });
        return true;
      } catch (settingsErr) {
        reportSettingsUpdateFailure(settingsErr);
        return false;
      }
    },
    [reportSettingsUpdateFailure, takePendingSettings]
  );

  // Reset daemon session ID when activeSessionId changes (e.g., /new, /sessions).
  // This ensures the next message creates a fresh daemon session instead of
  // sending to the old one.
  const initializedRef = useRef(false);
  const prevActiveSessionIdRef = useRef<string | null>(activeSessionId);

  useEffect(() => {
    const isFirstInit = !initializedRef.current;
    const previousActiveSessionId = prevActiveSessionIdRef.current;
    initializedRef.current = true;
    prevActiveSessionIdRef.current = activeSessionId;
    const isNewActiveSession =
      !isFirstInit &&
      activeSessionId !== null &&
      activeSessionId !== previousActiveSessionId &&
      daemonSessionIdRef.current !== activeSessionId;
    // A published id ends another session's intent. It never claims a pre-id
    // intent: creation binds that to the conversation's own id, and a resume's
    // history handler ends it, even when React publishes the resumed id first.
    const intent = pendingSettingsIntentRef.current;
    if (
      activeSessionId !== null &&
      intent?.sessionId != null &&
      intent.sessionId !== activeSessionId
    ) {
      pendingSettingsIntentRef.current = null;
    }

    if (isNewActiveSession) {
      // The history handler already cancelled the old owner before it
      // started recovery for this session. React can publish that ID later.
      if (pendingDaemonLoadSessionIdRef.current !== activeSessionId) {
        cancelPendingSubmissions();
      }
      setMcpAuthPending(null);
      const prevDaemonSessionId = daemonSessionIdRef.current;
      daemonSessionIdRef.current = null;
      // Only clear pendingDaemonLoadSessionIdRef if it refers to the previous
      // session — preserve it when it was set for the newly selected session
      // (deferred resume load path).
      if (
        pendingDaemonLoadSessionIdRef.current &&
        pendingDaemonLoadSessionIdRef.current !== activeSessionId
      ) {
        pendingDaemonLoadSessionIdRef.current = null;
      }

      // Defer closing the previous daemon session until the next session has
      // been successfully loaded/initialized. This ensures we don't tear down
      // the previous child droid process (and its SSM state) until the new
      // session is ready to take over. See closePendingPreviousSession().
      if (prevDaemonSessionId) {
        pendingCloseDaemonSessionIdRef.current = prevDaemonSessionId;
      }
    }
  }, [activeSessionId, cancelPendingSubmissions]);

  // Keep callback refs current without triggering re-subscriptions
  const callbacksRef = useRef({
    addMessage,
    loadConversationHistory,
    onSessionLoaded,
    onInteractivePromptPending,
    askAndEnterSessionFolder,
    onOptimisticMessageWithdrawn,
    restoreDiscardedQueuedMessages,
  });
  callbacksRef.current = {
    addMessage,
    loadConversationHistory,
    onSessionLoaded,
    onInteractivePromptPending,
    askAndEnterSessionFolder,
    onOptimisticMessageWithdrawn,
    restoreDiscardedQueuedMessages,
  };

  /**
   * Close the previously-active daemon session stashed in
   * pendingCloseDaemonSessionIdRef, if any. Called after the next session
   * has been successfully loaded/initialized so its child droid process
   * (and SSM state) is torn down only once its replacement is ready.
   */
  // Droids and mission participants keep running in the background after
  // the user switches away. A session on another machine is never closed
  // from here.
  const closeLeftSession = useCallback((sessionId: string): void => {
    const adapter = getTuiDaemonAdapter();
    if (adapter.keepsSessionOpen(sessionId)) return;
    void adapter.closeSession(sessionId).catch((err) => {
      logWarn('[Daemon] Failed to close previous daemon session after load', {
        cause: err,
        sessionId,
      });
    });
  }, []);
  const closePendingPreviousSession = useCallback(
    (newSessionId: string | null): void => {
      const prev = pendingCloseDaemonSessionIdRef.current;
      if (!prev) return;
      pendingCloseDaemonSessionIdRef.current = null;
      if (prev === newSessionId) return;
      closeLeftSession(prev);
    },
    [closeLeftSession]
  );

  // ── Notification handler ──
  // Most notification types are now handled by SSM + useSyncExternalStore hooks
  // (useSessionMessages for messages, useSessionWorkingState for status).
  // This handler only processes notifications that require React state changes:
  // ERROR (system message display) and PERMISSION_RESOLVED (clear UI state).
  const handleNotification = useCallback(
    (notification: DaemonSessionNotificationParams['notification']) => {
      switch (notification.type) {
        // ── SSM handles these — no React state mutation needed ──
        case SessionNotificationType.ASSISTANT_TEXT_DELTA:
        case SessionNotificationType.THINKING_TEXT_DELTA:
        case SessionNotificationType.ASSISTANT_MESSAGE_RETRACTED:
        case SessionNotificationType.CREATE_MESSAGE:
        case SessionNotificationType.TOOL_PROGRESS_UPDATE:
        case SessionNotificationType.TOOL_EXECUTION_PHASE_CHANGED:
        case SessionNotificationType.DROID_WORKING_STATE_CHANGED:
        case SessionNotificationType.SESSION_COMPACTED:
        case SessionNotificationType.TOOL_RESULT:
          // Handled by SessionStateManager → SessionStore → useSyncExternalStore
          break;

        // ── Still need React state updates ──
        case SessionNotificationType.ERROR:
          // Ignore since the emitter of the error already logs
          break;

        case SessionNotificationType.PERMISSION_RESOLVED:
          // Permission was resolved server-side (auto-cancel, another client,
          // batch clear). Drop the matching queued entry; if no requestId is
          // provided, fall back to clearing the whole queue.
          clearResolvedPermission(notification.requestId);
          break;

        case SessionNotificationType.MCP_AUTH_REQUIRED:
          setMcpAuthPending({
            serverName: notification.serverName,
            authUrl: notification.authUrl,
            message: notification.message,
            state: notification.state,
          });
          break;

        case SessionNotificationType.MCP_AUTH_COMPLETED:
          setMcpAuthPending(
            (prev) =>
              clearMcpAuthPendingForServer(prev, notification.serverName) ??
              null
          );
          break;

        case DaemonSpecificNotificationType.SESSION_INACTIVITY:
        case DaemonSpecificNotificationType.SESSION_PROCESS_EXITED: {
          // The subscription outlives the session's foreground until its
          // replacement publishes, and a reload already claimed by an earlier
          // notice owns recovery: only the current daemon session's exit
          // routes the next send to a reload.
          const sessionId = subscribedSessionIdRef.current;
          if (sessionId && daemonSessionIdRef.current === sessionId) {
            daemonSessionIdRef.current = null;
            pendingDaemonLoadSessionIdRef.current = sessionId;
            ensureDaemonSessionPromiseRef.current = null;
            resumedSessionIdsRef.current.add(sessionId);
          }
          break;
        }

        // ── Informational — handled by other hooks ──
        // Settings reach SessionService through the controller's
        // SessionSettingsUpdated event (see subscribeToSession).
        case SessionNotificationType.SETTINGS_UPDATED:
        case SessionNotificationType.SESSION_TITLE_UPDATED:
        case SessionNotificationType.MCP_STATUS_CHANGED:
        case SessionNotificationType.SESSION_TOKEN_USAGE_CHANGED:
          // Handled by useAgentSession, useMcp, etc.
          break;

        default:
          // Mission notifications and others handled elsewhere
          break;
      }
    },
    []
  );

  // ── Permission request handler ──
  const handlePermissionRequest = useCallback(
    (permission: PendingPermission) => {
      logInfo('[Daemon] Permission request received', {
        requestId: permission.requestId,
        count: permission.toolUses.length,
      });
      const details = toDaemonPermissionConfirmation(
        permission,
        subscribedSessionIdRef.current,
        (respond) =>
          answerPermission(permission.requestId, respond).catch(
            (permErr: unknown) => {
              logWarn('[Daemon] Failed to respond to permission', {
                cause: permErr,
              });
            }
          )
      );

      callbacksRef.current.onInteractivePromptPending();
      enqueuePermission({ requestId: permission.requestId, details });
    },
    [answerPermission, enqueuePermission]
  );

  // ── AskUser request handler ──
  const handleAskUserRequest = useCallback(
    (request: DaemonPendingAskUserRequest) => {
      logInfo('[Daemon] AskUser request received', {
        requestId: request.requestId,
        toolCallId: request.toolCallId,
        count: request.questions.length,
      });

      const sessionId = request.sessionId;

      // Consume the one-shot duplicate-sound suppression flag.
      const isResumeReplay = resumedSessionIdsRef.current.delete(sessionId);

      if (request.blocking === false) {
        // A queued set does not close Mission Control, and the store never
        // resolves or rejects it: the TUI sends each set's answer or
        // dismissal itself (submitAnsweredQueuedAskUserSets).
        registerDaemonAskUserRequest(
          request.toolCallId,
          request.questions,
          () => {},
          () => {},
          request.requestId,
          {
            suppressSound: isResumeReplay,
            sessionId,
            blocking: false,
          }
        );
        return;
      }

      // Register the request in AskUserAnswerStore so usePendingAskUser picks it up.
      // The resolve/reject callbacks route through the daemon adapter.
      callbacksRef.current.onInteractivePromptPending();
      registerDaemonAskUserRequest(
        request.toolCallId,
        request.questions,
        (answers) => {
          void answerDaemonAskUser(request, answers).catch((askErr) => {
            logWarn('[Daemon] Failed to respond to AskUser', {
              cause: askErr,
            });
          });
        },
        () => {
          void cancelDaemonAskUser(request).catch((cancelErr) => {
            logWarn('[Daemon] Failed to cancel AskUser', {
              cause: cancelErr,
            });
          });
        },
        request.requestId,
        { suppressSound: isResumeReplay, sessionId }
      );
    },
    []
  );

  // ── Picker request handler ──
  const handlePickOptionsRequest = useCallback(
    (request: DaemonPendingPickOptionsRequest) => {
      logInfo('[Daemon] Pick-options request received', {
        requestId: request.requestId,
        toolCallId: request.toolCallId,
        count: request.rows.length,
      });

      const adapter = getTuiDaemonAdapter();
      const { requestId, sessionId } = request;

      // Consume the one-shot duplicate-sound suppression flag.
      const isResumeReplay = resumedSessionIdsRef.current.delete(sessionId);

      callbacksRef.current.onInteractivePromptPending();
      // The picker leaves the screen as soon as the user confirms, but the
      // daemon only learns of the answer if the transport accepts it. When
      // delivery fails while the controller still holds the request (a
      // reconnect in progress), put the same picker back so the user can
      // answer again once the connection returns; a restore of the same
      // request id does not re-emit the request, so nothing else would.
      const register = (options: { suppressSound: boolean }): void => {
        const deliver = (result: PickOptionsResult) => {
          void adapter
            .respondToPickOptions({ requestId, sessionId, result })
            .catch((error: unknown) => {
              logWarn('[Daemon] Failed to respond to pick-options', {
                cause: error,
                cancelled: result.cancelled === true,
              });
              const stillPending = adapter
                .getSessionStateManager()
                .pickOptionsRequests.getPendingPickOptionsRequest(requestId);
              if (stillPending) register({ suppressSound: true });
            });
        };
        registerDaemonPickerRequest(
          request.toolCallId,
          request,
          deliver,
          () => deliver({ cancelled: true, selectedIds: [] }),
          requestId,
          { ...options, sessionId }
        );
      };
      register({ suppressSound: isResumeReplay });
    },
    []
  );

  // ── Disconnect handler ──
  const handleDisconnect = useCallback(
    (code: number, reason: string) => {
      logWarn('[Daemon] Daemon disconnected', {
        code,
        reason,
      });
      callbacksRef.current.addMessage(
        getI18n().t('common:appMessages.daemonDisconnected', {
          defaultValue: `Daemon connection lost (code ${code}). The daemon may have crashed or been stopped.`,
        }),
        {
          messageType: MessageType.Text,
          visibility: MessageVisibility.UserOnly,
        }
      );
      // Clear any pending confirmations/AskUser since the daemon is gone
      clearPermissionQueue();

      // Reject any pending AskUser requests so they don't hang forever
      const pendingRequests = getPendingAskUserRequests();
      for (const request of pendingRequests) {
        rejectAskUserAnswers(
          request.toolCallId,
          new Error('Daemon disconnected')
        );
      }
    },
    [clearPermissionQueue]
  );

  // ── Subscribe to notifications when session ID changes ──
  const subscribeToSession = useCallback(
    (sessionId: string) => {
      // Clean up previous subscription
      if (unsubscribeRef.current) {
        unsubscribeRef.current();
        unsubscribeRef.current = null;
      }

      const adapter = getTuiDaemonAdapter();
      adapterRef.current = adapter;
      subscribedSessionIdRef.current = sessionId;

      // Subscribe to all event types for this session
      const unsubNotifications = adapter.subscribeToSessionNotifications(
        sessionId,
        handleNotification
      );
      const unsubPermissions = adapter.subscribeToPermissionRequests(
        sessionId,
        handlePermissionRequest
      );
      // Converge the queue when a permission is resolved out from under the
      // prompt (child session closed, answered on another surface): resolution
      // events are controller-wide, not per-session notifications, so the
      // per-session subscription above never sees them. Every controller's
      // resolutions reach the adapter's aggregator, whichever machine owns
      // the permission.
      const controllerEvents = adapter.getControllerEvents();
      const handlePermissionResolved = (
        _machineId: string,
        requestId: string
      ): void => {
        clearResolvedPermission(requestId);
      };
      controllerEvents.on(
        DroidEvent.PermissionResolved,
        handlePermissionResolved
      );
      // Emitted once the controller has applied the notice to the session
      // queue, so the restore finds the entries it left paused.
      const handleQueuedMessagesDiscarded = (
        _machineId: string,
        discarded: {
          sessionId: string;
          messages: DiscardedQueuedMessage[];
          interrupted: boolean;
        }
      ): void => {
        // Stopping a droid from the Droids view discards its queue on
        // purpose; the text must not land in the conversation's input. Only
        // a Stop can be another client's; a single hand-back always returns.
        // Another session's notice still reaches the Workstream tabs that
        // sent to it.
        if (
          adapter.stopDiscardsQueue(discarded.sessionId) ||
          (discarded.interrupted &&
            !adapter.shouldRestoreDiscardedQueue(discarded.sessionId))
        ) {
          return;
        }
        callbacksRef.current.restoreDiscardedQueuedMessages?.({
          ...discarded,
          inChat: discarded.sessionId === sessionId,
        });
      };
      controllerEvents.on(
        DroidEvent.QueuedMessagesDiscarded,
        handleQueuedMessagesDiscarded
      );
      // The controller publishes the settings its session state shows, on
      // the daemon's notifications and on the settlement of this client's
      // own commands; SessionService mirrors that one projection while the
      // session is its current one, which can end before this subscription.
      const handleSessionSettingsUpdated: AggregatedControllerEvents[DroidEvent.SessionSettingsUpdated] =
        (_machineId, update) => {
          if (
            update.sessionId !== sessionId ||
            getSessionService().getCurrentSessionId() !== sessionId
          ) {
            return;
          }
          try {
            getSessionService().syncSettingsFromDaemon(update.settings);
          } catch (err) {
            logWarn(
              '[Daemon] Failed to sync daemon settings into SessionService',
              { cause: err }
            );
          }
        };
      controllerEvents.on(
        DroidEvent.SessionSettingsUpdated,
        handleSessionSettingsUpdated
      );
      const unsubControllerEvents = (): void => {
        controllerEvents.off(
          DroidEvent.PermissionResolved,
          handlePermissionResolved
        );
        controllerEvents.off(
          DroidEvent.QueuedMessagesDiscarded,
          handleQueuedMessagesDiscarded
        );
        controllerEvents.off(
          DroidEvent.SessionSettingsUpdated,
          handleSessionSettingsUpdated
        );
      };
      const unsubAskUser = adapter.subscribeToAskUserRequests(
        sessionId,
        handleAskUserRequest
      );
      const unsubPickOptions = adapter.subscribeToPickOptionsRequests(
        sessionId,
        handlePickOptionsRequest
      );
      const unsubDisconnect = adapter.onDisconnect(handleDisconnect);

      // Combine all unsubscribe functions
      unsubscribeRef.current = () => {
        unsubNotifications();
        unsubPermissions();
        unsubControllerEvents();
        unsubAskUser();
        unsubPickOptions();
        unsubDisconnect();
      };

      logInfo('[Daemon] Subscribed to session notifications', {
        sessionId,
      });
    },
    [
      handleNotification,
      handlePermissionRequest,
      handleAskUserRequest,
      handlePickOptionsRequest,
      handleDisconnect,
      clearResolvedPermission,
    ]
  );

  // Ink's <Static> has usually printed an optimistic message by the time the
  // session withdraws it, and removing it from the session does not unprint
  // it. Only the session on screen repaints: one the user has left is replaced
  // by whatever they moved to.
  useMountEffect(() => {
    const stopRepaintingWithdrawals = getTuiDaemonAdapter()
      .getSessionStateManager()
      .subscribeToSessionEvent(
        SessionStateEvent.OptimisticMessageWithdrawn,
        ({ sessionId }) => {
          if (sessionId === getSessionService().getCurrentSessionId()) {
            callbacksRef.current.onOptimisticMessageWithdrawn();
          }
        }
      );
    return () => {
      // First, so the sends cancelled below do not repaint a closing screen.
      stopRepaintingWithdrawals();
      cancelPendingSubmissions();
      if (unsubscribeRef.current) {
        unsubscribeRef.current();
        unsubscribeRef.current = null;
      }
    };
  });

  /**
   * Eagerly load an existing daemon session for the given session ID.
   * Used after compaction/session handoff to ensure the daemon has a CLI
   * process ready before the user sends a message.
   */
  const initializeDaemonSession = useCallback(
    async (sessionId: string): Promise<boolean> => {
      // Serialize initialization. If the in-flight request targets another
      // session, wait for it to settle and then initialize this session.
      while (ensureDaemonSessionPromiseRef.current) {
        const initializedSessionId =
          await ensureDaemonSessionPromiseRef.current;
        if (initializedSessionId === sessionId) {
          return true;
        }
      }

      const promise = (async (): Promise<string | null> => {
        const adapter = getTuiDaemonAdapter();
        pendingDaemonLoadSessionIdRef.current = null;
        bindPendingSettings(sessionId);
        // The loaded session's daemon settings supersede a change queued for
        // it before the load; a load that fails supplies none.
        const supersededPatch = takePendingSettings(sessionId);
        try {
          // Defer closing the previous daemon session until the new one is
          // successfully initialized below. This prevents tearing down the
          // prior session (and its SSM state) if initialization fails.
          const prevSessionId = daemonSessionIdRef.current;
          if (prevSessionId && prevSessionId !== sessionId) {
            pendingCloseDaemonSessionIdRef.current = prevSessionId;
          }

          await adapter.loadSession({ sessionId });
          // The user left this conversation during the load (attached a
          // droid, resumed another session): its foreground is theirs, and
          // the session loaded here is treated like any session they left.
          if (getConversationId() !== sessionId) {
            closeLeftSession(sessionId);
            return null;
          }
          daemonSessionIdRef.current = sessionId;
          clearPendingFusion();

          agentEventBus.emit(AgentEvent.SessionCreated, {
            sessionId,
          });

          subscribeToSession(sessionId);

          // Session was successfully initialized — tear down the previous
          // session's daemon process and clean up its SSM state.
          closePendingPreviousSession(sessionId);
          // Last, so a droid attached meanwhile is not published over.
          await syncPendingSettings(adapter, sessionId);
          return sessionId;
        } catch (err) {
          if (supersededPatch) {
            restorePendingSettings(sessionId, supersededPatch);
          }
          logException(err, '[Daemon] Failed to initialize daemon session');
          return null;
        }
      })();
      ensureDaemonSessionPromiseRef.current = promise;
      try {
        return (await promise) !== null;
      } finally {
        if (ensureDaemonSessionPromiseRef.current === promise) {
          ensureDaemonSessionPromiseRef.current = null;
        }
      }
    },
    [
      subscribeToSession,
      closePendingPreviousSession,
      closeLeftSession,
      getConversationId,
      bindPendingSettings,
      takePendingSettings,
      restorePendingSettings,
      syncPendingSettings,
    ]
  );

  // Loads a resumed session the daemon has not loaded yet. The load's
  // settings sync is the only request that carries the pending intent, so it
  // alone can refuse it; a load that fails or never dispatches keeps the
  // intent for the retry and refuses nothing.
  const loadDeferredSession = useCallback(
    async (
      pendingLoadId: string
    ): Promise<{ sessionId: string | null; settingsRefused: boolean }> => {
      const noticeOwner = pendingSubmissionsRef.current;
      const remoteMachineId =
        getTuiDaemonAdapter().getRemoteDroidMachineId(pendingLoadId);
      let settingsRefused = false;
      const loadPromise = (async (): Promise<string | null> => {
        let explicitPendingPatch: SessionSettingsUpdate | null = null;
        try {
          const adapter = getTuiDaemonAdapter();
          const readiness = adapter.ensureRemoteSessionReady(pendingLoadId);
          if (readiness) await readiness;
          const beforeDispatch = () =>
            pendingSubmissionsRef.current === noticeOwner &&
            pendingDaemonLoadSessionIdRef.current === pendingLoadId;
          if (!beforeDispatch()) return null;
          if (
            !remoteMachineId &&
            missingFolderSessionIdRef.current === pendingLoadId
          ) {
            const entered =
              await callbacksRef.current.askAndEnterSessionFolder(
                pendingLoadId
              );
            if (!entered || !beforeDispatch()) return null;
          }
          explicitPendingPatch = takePendingSettings(pendingLoadId);
          await adapter.loadSession({
            sessionId: pendingLoadId,
            beforeDispatch,
          });
          // Keep failed loads retryable, but do not replace a newer session.
          if (pendingDaemonLoadSessionIdRef.current !== pendingLoadId)
            return null;
          pendingDaemonLoadSessionIdRef.current = null;
          missingFolderSessionIdRef.current = null;
          daemonSessionIdRef.current = pendingLoadId;
          clearPendingFusion();

          // An earlier initialization may have replaced the resumed session's
          // React state and subscriptions while this load was waiting.
          agentEventBus.emit(AgentEvent.SessionCreated, {
            sessionId: pendingLoadId,
          });
          subscribeToSession(pendingLoadId);

          // Session was successfully loaded — tear down the previous
          // session's daemon process and clean up its SSM state.
          closePendingPreviousSession(pendingLoadId);
          // Last, so a droid attached meanwhile is not published over.
          settingsRefused = !(await syncPendingSettings(
            adapter,
            pendingLoadId,
            explicitPendingPatch
          ));

          return pendingLoadId;
        } catch (e) {
          if (explicitPendingPatch) {
            restorePendingSettings(pendingLoadId, explicitPendingPatch);
          }
          logWarn(
            '[Daemon] Failed to load session in daemon on deferred resume',
            { cause: e }
          );
          const missingFolder = remoteMachineId
            ? undefined
            : getMissingSessionCwd(e);
          if (pendingDaemonLoadSessionIdRef.current === pendingLoadId) {
            const refused =
              isDaemonRefusal(e) || getAuthenticationFailureMessage(e) !== null;
            // Remote history must never fall back to a local daemon, and a
            // create for a stored session whose folder is missing can only
            // be refused: both stay pending, so the next attempt is this
            // load again. A local load the daemon refused, or one refused
            // over the credential, stays pending too, so the next send asks
            // again, since the refusal lasts only as long as its cause. Other
            // local failures retain their existing continuation path after a
            // notice.
            if (missingFolder !== undefined) {
              missingFolderSessionIdRef.current = pendingLoadId;
            } else if (
              !remoteMachineId &&
              !refused &&
              pendingSubmissionsRef.current === noticeOwner
            ) {
              pendingDaemonLoadSessionIdRef.current = null;
              daemonSessionIdRef.current = null;
            }
            if (pendingSubmissionsRef.current === noticeOwner) {
              addMessage(
                remoteMachineId || refused
                  ? getSessionCreationErrorMessage(e)
                  : missingFolder !== undefined
                    ? getI18n().t('common:appMessages.sessionFolderMissing', {
                        path: sanitizeTerminalDisplayText(missingFolder, {
                          stripSgr: true,
                        }),
                      })
                    : getI18n().t(
                        'common:appMessages.localSessionHistoryRestoreFailed'
                      ),
                {
                  messageType: MessageType.Text,
                  visibility: MessageVisibility.UserOnly,
                }
              );
            }
          }
          return null;
        }
      })();
      ensureDaemonSessionPromiseRef.current = loadPromise;
      try {
        return { sessionId: await loadPromise, settingsRefused };
      } finally {
        if (ensureDaemonSessionPromiseRef.current === loadPromise) {
          ensureDaemonSessionPromiseRef.current = null;
        }
      }
    },
    [
      subscribeToSession,
      addMessage,
      closePendingPreviousSession,
      takePendingSettings,
      restorePendingSettings,
      syncPendingSettings,
    ]
  );

  /**
   * Ensure a daemon session exists, creating one if needed.
   * Returns the session ID or null if creation failed.
   */
  const ensureDaemonSession = useCallback(async (): Promise<string | null> => {
    // A resume can arrive while eager creation is in flight. Creation alone
    // does not restore history, even when it returns the same session ID.
    while (ensureDaemonSessionPromiseRef.current) {
      await ensureDaemonSessionPromiseRef.current;
      if (
        !pendingDaemonLoadSessionIdRef.current &&
        !ensureDaemonSessionPromiseRef.current
      ) {
        // The foreground may have moved to an attached droid while the
        // operation ran; its own result is not this caller's session.
        return daemonSessionIdRef.current;
      }
    }

    const pendingLoadId = pendingDaemonLoadSessionIdRef.current;
    if (pendingLoadId) {
      // The caller that starts the load waits where its joiners wait, so a
      // session that loads resumes every caller in the order it called. A
      // load that fails resumes the starter through its own call, after its
      // joiners. When that leaves no session pending, their drafts are handed
      // back first, so the input shows the starter's, the one sent first.
      const started = loadDeferredSession(pendingLoadId);
      try {
        return (
          (await ensureDaemonSessionPromiseRef.current) ??
          (await started).sessionId
        );
      } catch {
        // `started` rejects with this error too.
        return (await started).sessionId;
      }
    }

    if (daemonSessionIdRef.current) return daemonSessionIdRef.current;

    const promise = (async (): Promise<string | null> => {
      const adapter = getTuiDaemonAdapter();
      let settingsSessionId: string | null = null;
      let settingsPatchConsumedForInitialize: SessionSettingsUpdate | null =
        null;
      try {
        const svc = getSessionService();
        // The conversation's one id is SessionService's. Joining its
        // precreation, instead of reading an id that may not exist yet,
        // keeps the daemon from minting a second session file and keeps a
        // setting changed meanwhile owned by the session created here.
        const preCreatedSessionId = await svc.ensureCurrentSession();
        // Superseded while waiting: the newer owner's intent is not ours to
        // bind or consume, and there is nothing of this creation to close.
        if (isForegroundClaimedByAnother(preCreatedSessionId)) return null;
        settingsSessionId = preCreatedSessionId;
        bindPendingSettings(settingsSessionId);
        const currentSettings = getCurrentSessionSettingsSnapshot();
        const initialTags = svc.getCurrentSessionTags();
        const initialCwd = getAgentWorkingDirectory();
        await adapter.ensureConnectedAndGetController();
        settingsPatchConsumedForInitialize =
          takePendingSettings(settingsSessionId);
        const settingsPatch = {
          ...(currentSettings.modelId !== undefined
            ? { modelId: currentSettings.modelId }
            : {}),
          ...(currentSettings.reasoningEffort !== undefined
            ? { reasoningEffort: currentSettings.reasoningEffort }
            : {}),
          ...(currentSettings.interactionMode !== undefined
            ? { interactionMode: currentSettings.interactionMode }
            : {}),
          ...(currentSettings.autonomyLevel !== undefined
            ? { autonomyLevel: currentSettings.autonomyLevel }
            : {}),
          ...(currentSettings.specModeModelId !== undefined
            ? { specModeModelId: currentSettings.specModeModelId }
            : {}),
          ...(currentSettings.specModeReasoningEffort !== undefined
            ? {
                specModeReasoningEffort:
                  currentSettings.specModeReasoningEffort,
              }
            : {}),
          ...(currentSettings.missionSettings
            ? { missionSettings: currentSettings.missionSettings }
            : {}),
          ...(currentSettings.compactionThresholdCheckEnabled !== undefined
            ? {
                compactionThresholdCheckEnabled:
                  currentSettings.compactionThresholdCheckEnabled,
              }
            : {}),
          ...settingsPatchConsumedForInitialize,
        };

        const result = await adapter.initializeTuiSession({
          cwd: initialCwd,
          sessionId: preCreatedSessionId,
          modelId: settingsPatch.modelId,
          reasoningEffort: settingsPatch.reasoningEffort,
          interactionMode: settingsPatch.interactionMode,
          autonomyLevel: settingsPatch.autonomyLevel,
          tags: settingsPatch.tags ?? initialTags,
          specModeModelId: settingsPatch.specModeModelId ?? undefined,
          specModeReasoningEffort:
            settingsPatch.specModeReasoningEffort ?? undefined,
          missionSettings: settingsPatch.missionSettings,
          compactionThresholdCheckEnabled:
            settingsPatch.compactionThresholdCheckEnabled,
          fusion: settingsPatch.fusion,
        });
        const sessionId = result.sessionId;
        // The session created here is treated like any session the user left.
        if (isForegroundClaimedByAnother(sessionId)) {
          closeLeftSession(sessionId);
          return null;
        }
        daemonSessionIdRef.current = sessionId;
        clearPendingFusion();

        // The precreated session file already exists, so the daemon loads it
        // and ignores the initialize settings; the user's explicit changes
        // reach it through the settings RPC, beneath any made since.
        const pendingSettingsPatchAfterInitialize = {
          ...settingsPatchConsumedForInitialize,
          ...takePendingSettings(settingsSessionId),
        };
        settingsPatchConsumedForInitialize = null;

        // Bridge the daemon session to React state by emitting SessionCreated.
        // This updates useAgentSession.activeSessionId which triggers the
        // registerSession effect in app.tsx, ensuring the multi-session tab bar
        // knows about this session and focusedSessionId is set.
        agentEventBus.emit(AgentEvent.SessionCreated, {
          sessionId,
        });

        subscribeToSession(sessionId);

        // Session was successfully initialized — tear down the previous
        // session's daemon process and clean up its SSM state.
        closePendingPreviousSession(sessionId);
        // Last, so a droid attached meanwhile is not published over.
        await syncPendingSettings(
          adapter,
          sessionId,
          pendingSettingsPatchAfterInitialize
        );

        return sessionId;
      } catch (createErr) {
        if (settingsPatchConsumedForInitialize) {
          restorePendingSettings(
            settingsSessionId,
            settingsPatchConsumedForInitialize
          );
        }
        logException(createErr, '[Daemon] Failed to create session');

        addMessage(getSessionCreationErrorMessage(createErr), {
          messageType: MessageType.Text,
          visibility: MessageVisibility.UserOnly,
        });
        return null;
      }
    })();

    ensureDaemonSessionPromiseRef.current = promise;
    try {
      return await promise;
    } finally {
      ensureDaemonSessionPromiseRef.current = null;
    }
  }, [
    subscribeToSession,
    addMessage,
    closePendingPreviousSession,
    closeLeftSession,
    isForegroundClaimedByAnother,
    bindPendingSettings,
    takePendingSettings,
    restorePendingSettings,
    syncPendingSettings,
  ]);

  /**
   * Fork the current daemon session:
   *  1. Ensure the current session is initialized in the daemon
   *  2. Send fork_session RPC to the daemon (creates new session on disk)
   *
   * The current session stays active: the daemon child forks with
   * `preserveCurrentSession`, so its process keeps running the source session
   * and this hook keeps tracking it. The fork lives on disk and can be resumed
   * separately with `droid --resume <newSessionId>`.
   *
   * Returns the new session ID.
   */
  const forkDaemonSession = useCallback(async (): Promise<string> => {
    const adapter = getTuiDaemonAdapter();

    // 1. Ensure the current session has a daemon process initialized
    const currentSessionId = await ensureDaemonSession();
    if (!currentSessionId) {
      throw new Error('Cannot fork: no daemon session initialized');
    }

    // 2. Fork via daemon RPC (the source session keeps running untouched)
    const { newSessionId } = await adapter.forkSession(currentSessionId);

    return newSessionId;
  }, [ensureDaemonSession]);

  // ── Public API (matches useAgent interface) ──
  const runAgent = useCallback(
    async (params: {
      message: string;
      images?: ImageAttachment[];
      files?: DocumentSource[];
      messageId?: string;
      requestId?: string;
      queuePlacement?: QueuePlacement;
      role?: ProtocolMessageRole;
      visibility?: MessageVisibility;
      draft?: SubmittedDraft;
    }): Promise<MessageSubmissionOutcome> => {
      const adapter = getTuiDaemonAdapter();
      let cancelled = false;
      let submittedSessionId = getSessionService().getCurrentSessionId();
      // Generate a requestId that flows through the entire chain:
      // useDaemonAgent → TuiDaemonAdapter → DaemonSessionController → daemon
      // This lets us add an optimistic user message to the SSM immediately
      // and remove it when the daemon confirms via CREATE_MESSAGE.
      const resentIds = params.draft?.unsentIds;
      const unsentIds =
        resentIds?.sessionId === submittedSessionId ? resentIds : undefined;
      const requestId = params.requestId ?? unsentIds?.requestId ?? uuidv4();
      // Use one canonical message ID for both the optimistic SSM message and
      // the persisted daemon message so append-only Static commits do not
      // retain a stale optimistic unit under a different ID. A resent draft
      // keeps its first send's ID, which the daemon admits only once.
      const messageId = params.messageId ?? unsentIds?.messageId ?? uuidv4();
      // Set once the user message is shown ahead of daemon confirmation.
      let optimisticRow:
        | { remove: () => void; isConfirmed: () => boolean }
        | undefined;
      // Busy sends have no optimistic row, so watch CREATE_MESSAGE directly.
      let daemonConfirmedMessage = false;
      let stopWatchingConfirmation: (() => void) | undefined;
      // A transcript reloaded after the drop can already hold the first send.
      // The daemon would ignore the resend, leaving nothing to confirm its row.
      let skippedDelivered = false;
      const cancellation = Promise.withResolvers<null>();
      const cancel = () => {
        cancelled = true;
        cancellation.resolve(null);
        optimisticRow?.remove();
      };
      const finishPendingSubmission = () => {
        if (pendingSubmissionsRef.current.delete(cancel)) {
          setIsSubmissionPending(pendingSubmissionsRef.current.size > 0);
        }
      };
      const settleFailedSend = (): FailedSendState => {
        // A message the daemon already confirmed stays: handing it back
        // would invite a duplicate resend.
        if (daemonConfirmedMessage || optimisticRow?.isConfirmed()) {
          return FailedSendState.Delivered;
        }
        optimisticRow?.remove();
        // Escape replaces the submission owner without leaving the session,
        // so compare the session itself.
        if (getSessionService().getCurrentSessionId() !== submittedSessionId) {
          return FailedSendState.Unconfirmed;
        }
        return params.draft?.restore({
          sessionId: submittedSessionId,
          messageId,
          requestId,
        })
          ? FailedSendState.BackInInput
          : FailedSendState.Unconfirmed;
      };
      const waitForReadiness = <T>(operation: Promise<T>) => {
        pendingSubmissionsRef.current.add(cancel);
        setIsSubmissionPending(true);
        // Recovery is shared with other foreground actions. Cancel this
        // submission, not the machine's discovery/wake or deferred load.
        return Promise.race([operation, cancellation.promise]);
      };
      // An archived session is restored by its next message, before the
      // session is loaded or sent to: the daemon refuses to load an archived
      // session, and its restore waits for the worker its archive asked to
      // unload. The session's machine is reached first, because the adapter
      // sends a restore only over a connection that is already up, and a
      // submission cancelled during that wait restores nothing. A restore
      // that fails fails the send.
      const restoreArchivedSession = () => {
        const sessionId = submittedSessionId;
        if (
          !sessionId ||
          getSessionService().getCurrentSessionArchivedAt() === undefined
        ) {
          return undefined;
        }
        return (async () => {
          const machineReady = adapter.ensureRemoteSessionReady(sessionId);
          if (machineReady) await waitForReadiness(machineReady);
          if (cancelled) return;
          await waitForReadiness(adapter.unarchiveSession(sessionId));
        })();
      };
      let currentSessionId: string | null = null;
      try {
        // Use the known session ID synchronously when available so the
        // optimistic message is added in the same tick as the caller.
        // This is critical for flows that call redrawSession() + runAgent()
        // together (e.g. spec handoff) — awaiting an already-resolved async
        // function still defers to the next microtask, causing Ink's <Static>
        // to commit before the optimistic message is added.
        const readySessionId =
          pendingDaemonLoadSessionIdRef.current ||
          ensureDaemonSessionPromiseRef.current
            ? null
            : daemonSessionIdRef.current;
        const optimisticSessionId =
          readySessionId ?? pendingDaemonLoadSessionIdRef.current;
        currentSessionId = optimisticSessionId;
        if (!currentSessionId) {
          // A first message belongs to the session its own setup creates.
          // Adopt it before daemon setup, which can fail after creation and
          // must still hand the draft back to this session.
          submittedSessionId ??= await waitForReadiness(
            getSessionService().ensureCurrentSession()
          );
          if (cancelled) return MessageSubmissionOutcome.RejectedWithNotice;
          // Setup can already be loading this session, so it is restored
          // before that load is joined or another is started.
          const restoreBeforeSetup = restoreArchivedSession();
          if (restoreBeforeSetup) {
            await restoreBeforeSetup;
            if (cancelled) return MessageSubmissionOutcome.RejectedWithNotice;
          }
          currentSessionId = await waitForReadiness(ensureDaemonSession());
        }
        if (cancelled) return MessageSubmissionOutcome.RejectedWithNotice;
        // A submission made before the conversation had an id belongs to the
        // first id it received, which creation may have minted just now,
        // whether or not that creation then finished.
        submittedSessionId ??= getSessionService().getCurrentSessionId();
        // Session setup already showed why it failed.
        if (!currentSessionId) {
          settleFailedSend();
          return MessageSubmissionOutcome.RejectedWithNotice;
        }

        const fullMessage = params.message;

        // Add optimistic user message directly to the SSM so it appears in
        // sessionMessages immediately. This avoids prepending to the local
        // messages array which causes index shifting in Ink's <Static>.
        const ssm = adapter.getSessionStateManager();
        const mgr = ssm.getSessionManager(currentSessionId);
        const isAlreadyDelivered = () =>
          unsentIds !== undefined &&
          currentSessionId !== null &&
          ssm.getSessionManager(currentSessionId)?.getMessage(messageId) !==
            undefined;
        if (isAlreadyDelivered()) return MessageSubmissionOutcome.Accepted;

        // When the droid is busy, skip optimistic message handling here.
        // DaemonSessionController.addUserMessage() will queue the message in
        // SSM for display and the daemon will drain it mid-loop. We only add
        // an optimistic message + start streaming when droid is idle (new turn).
        const isDroidIdle =
          mgr?.getDroidWorkingState() === DroidWorkingState.Idle;
        const queuePlacement = resolveQueuePlacement(params.queuePlacement);
        const shouldOptimisticallySubmit =
          isDroidIdle && queuePlacement === QueuePlacement.EndOfTurn;

        if (shouldOptimisticallySubmit) {
          // Real image bytes, not a placeholder: this row is what the user
          // sees until the daemon's copy replaces it (useSessionMessages
          // keeps it in the live region until then), and a hook veto hands
          // it back through the session manager, which restores only what
          // it holds.
          const optimisticContent = buildUserMessageContentBlocks({
            text: fullMessage,
            images: convertAttachmentsToBase64Images(params.images),
            files: params.files,
          });

          // Stamp the send-time interaction mode so the optimistic render
          // matches the persisted message the daemon will emit.
          const optimisticInteractionMode = mgr
            ?.getStore()
            .getInteractionMode();
          const optimisticMessage: FactoryDroidMessage = {
            id: messageId,
            role: params.role ?? ProtocolMessageRole.User,
            content: optimisticContent,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            ...(optimisticInteractionMode && {
              interactionMode: optimisticInteractionMode,
            }),
            ...(params.visibility && { visibility: params.visibility }),
          };

          if (mgr) {
            mgr.addOptimisticMessage(requestId, optimisticMessage);
            optimisticRow = {
              remove: () => mgr.removeOptimisticMessage(requestId),
              isConfirmed: () =>
                mgr.getOptimisticMessage(requestId) === undefined,
            };
          }
        }

        // A submission whose `optimisticSessionId` is set has its message
        // shown above first; one without was restored before its setup.
        const restoreBeforeSend = optimisticSessionId
          ? restoreArchivedSession()
          : undefined;
        if (restoreBeforeSend) {
          await restoreBeforeSend;
          if (cancelled) return MessageSubmissionOutcome.RejectedWithNotice;
        }

        // Wait only for remote recovery. Tool/plugin readiness remains owned
        // by its consumers in the daemon, so connected sends stay synchronous.
        //
        // Working state transitions are handled by SSM via
        // DROID_WORKING_STATE_CHANGED notifications → useSessionWorkingState.
        // When droid is busy, the daemon queues the message and drains it
        // mid-loop (between tool calls), enabling queued message interruption.
        if (!readySessionId && optimisticSessionId) {
          currentSessionId = await waitForReadiness(ensureDaemonSession());
          if (cancelled) return MessageSubmissionOutcome.RejectedWithNotice;
          if (!currentSessionId) {
            settleFailedSend();
            return MessageSubmissionOutcome.RejectedWithNotice;
          }
        }
        const readiness = adapter.ensureRemoteSessionReady(currentSessionId);
        if (readiness) await waitForReadiness(readiness);
        if (cancelled) return MessageSubmissionOutcome.RejectedWithNotice;
        stopWatchingConfirmation = adapter.subscribeToSessionNotifications(
          currentSessionId,
          (notification) => {
            if (
              notification.type === SessionNotificationType.CREATE_MESSAGE &&
              notification.requestId === requestId
            ) {
              daemonConfirmedMessage = true;
            }
          }
        );
        await waitForReadiness(
          adapter.sendTuiMessage({
            sessionId: currentSessionId,
            messageId,
            text: fullMessage,
            images: params.images,
            files: params.files,
            requestId,
            queuePlacement,
            userMessageSource: SessionOrigin.CliTui,
            beforeDispatch: () => {
              if (cancelled) return false;
              if (isAlreadyDelivered()) {
                skippedDelivered = true;
                return false;
              }
              // The daemon owns interruption only after the adapter finishes
              // recovery, session loading, and attachment preparation.
              finishPendingSubmission();
              return true;
            },
            ...(params.role && { role: params.role }),
            ...(params.visibility && { visibility: params.visibility }),
          })
        );

        if (cancelled) return MessageSubmissionOutcome.RejectedWithNotice;
        return MessageSubmissionOutcome.Accepted;
      } catch (sendError) {
        if (cancelled) return MessageSubmissionOutcome.RejectedWithNotice;
        // A skipped dispatch rejects the send, at whichever gate asked.
        if (skippedDelivered) {
          optimisticRow?.remove();
          return MessageSubmissionOutcome.Accepted;
        }
        logException(sendError, '[Daemon] Failed to send message');
        const settledState = settleFailedSend();
        // Daemon setup reports its own failures and resolves null, so a
        // rejection with no conversation id yet is the local session creation.
        addMessage(
          (currentSessionId ?? submittedSessionId)
            ? getMessageSendErrorMessage(sendError, settledState)
            : getSessionCreationErrorMessage(sendError),
          {
            messageType: MessageType.Text,
            visibility: MessageVisibility.UserOnly,
          }
        );
        return MessageSubmissionOutcome.RejectedWithNotice;
      } finally {
        stopWatchingConfirmation?.();
        finishPendingSubmission();
      }
    },
    [addMessage, ensureDaemonSession]
  );

  const stopAgent = useCallback((): Promise<void> => {
    const hadPendingSubmissions = cancelPendingSubmissions();
    if (cancellationPromiseRef.current) {
      return cancellationPromiseRef.current;
    }
    const currentSessionId =
      daemonSessionIdRef.current ?? pendingDaemonLoadSessionIdRef.current;
    const adapter = getTuiDaemonAdapter();
    const sessionManager = currentSessionId
      ? adapter.getSessionStateManager().getSessionManager(currentSessionId)
      : undefined;
    if (
      hadPendingSubmissions &&
      (!currentSessionId ||
        (sessionManager?.getDroidWorkingState() === DroidWorkingState.Idle &&
          sessionManager.getLoadState() !== SessionLoadState.Loading))
    ) {
      addMessage(getI18n().t('common:appMessages.requestCancelledByUser'), {
        messageType: MessageType.Text,
        visibility: MessageVisibility.UserOnly,
      });
      return Promise.resolve();
    }
    if (!currentSessionId) return Promise.resolve();

    const cancellationPromise = (async () => {
      setIsCancelling(true);
      try {
        await adapter.interruptSession(currentSessionId);
        const interruptedMessageId = adapter
          .getSessionStateManager()
          .getSessionManager(currentSessionId)
          ?.getStore()
          .getLastConversationMessage()?.id;

        addMessage(getI18n().t('common:appMessages.requestCancelledByUser'), {
          messageType: MessageType.Text,
          visibility: MessageVisibility.UserOnly,
          ...(interruptedMessageId ? { parentId: interruptedMessageId } : {}),
        });
      } catch (stopError) {
        logWarn('[Daemon] Failed to interrupt session', {
          cause: stopError,
        });
      }
    })();

    cancellationPromiseRef.current = cancellationPromise;

    void cancellationPromise.finally(() => {
      if (cancellationPromiseRef.current === cancellationPromise) {
        cancellationPromiseRef.current = null;
        setIsCancelling(false);
      }
    });

    return cancellationPromise;
  }, [addMessage, cancelPendingSubmissions]);

  const stopAgentWithTimeout = useCallback(
    async (timeoutMs = 5000): Promise<void> => {
      let timeoutId: ReturnType<typeof setTimeout> | null = null;
      const cancellation = stopAgent();

      // The timeout only stops this caller from awaiting indefinitely; it does
      // NOT declare the interrupt safe. The canonical cancellation promise and
      // `isCancelling` flag remain owned by `stopAgent`'s `.finally` and only
      // clear when `adapter.interruptSession()` has actually settled. Clearing
      // them here would let `app.tsx` treat a follow-up prompt as safe while the
      // daemon is still draining queued messages, which is the root cause of
      // the post-Esc duplicate-user-message bug.
      await Promise.race([
        cancellation.finally(() => {
          if (timeoutId !== null) {
            clearTimeout(timeoutId);
          }
        }),
        new Promise<void>((resolve) => {
          timeoutId = setTimeout(resolve, timeoutMs);
        }),
      ]);
    },
    [stopAgent]
  );

  /**
   * Add a user message to the conversation without starting the agent loop.
   * Used by bash mode to persist command output as a user message.
   */
  const addUserMessage = useCallback(
    async (text: string): Promise<void> => {
      const sessionId = await ensureDaemonSession();
      if (!sessionId) return;

      const adapter = getTuiDaemonAdapter();
      await adapter.sendTuiMessage({
        sessionId,
        text,
        skipAgentLoop: true,
      });
    },
    [ensureDaemonSession]
  );

  const loadConversationHistoryFromSession = useCallback(
    (
      session: Pick<DroidSession, 'id' | 'messages' | 'uiRenderCutoffMessageId'>
    ) => {
      cancelPendingSubmissions();
      // The loader returns the pending-tool source it hydrated into, so
      // resumability classification below reads exactly what was loaded
      // instead of relying on a void callback synchronously mutating the
      // global ConversationStateManager first.
      const pendingToolSource = callbacksRef.current.loadConversationHistory(
        session.messages ?? []
      );
      if (session.id) {
        subscribeToSession(session.id);

        // Populate the SSM with loaded messages so useSessionMessages can
        // render them. Without this, only user messages (from local state)
        // would be visible since the SSM store would be empty for resumed sessions.
        try {
          const adapter = getTuiDaemonAdapter();
          const hasResumablePendingTools =
            getResumablePendingToolItems(
              pendingToolSource,
              hasSubagentSessionTag(
                getSessionService().getCurrentSessionTags?.() ?? []
              )
            ).items.length > 0;
          adapter.hydrateLocalSessionState({
            sessionId: session.id,
            messages: session.messages ?? [],
            uiRenderCutoffMessageId: session.uiRenderCutoffMessageId ?? null,
            ...(hasResumablePendingTools
              ? { workingState: DroidWorkingState.ExecutingTool }
              : {}),
          });
          callbacksRef.current.onSessionLoaded?.(
            session.id,
            session.messages ?? []
          );
        } catch (e) {
          logWarn(
            '[Daemon] Failed to populate SSM with loaded session messages',
            { cause: e }
          );
        }

        // Stash the previous daemon session so ensureDaemonSession can tear
        // it down *after* the new session is successfully loaded below (via
        // the deferred load path). This keeps the previous session's child
        // process and SSM state alive until the replacement is ready.
        const prevSessionId = daemonSessionIdRef.current;
        if (prevSessionId && prevSessionId !== session.id) {
          pendingCloseDaemonSessionIdRef.current = prevSessionId;
          daemonSessionIdRef.current = null;
        }

        // Defer the daemon loadSession to the first interaction that actually
        // needs the child process (e.g., sendMessage, fork, compact). This
        // avoids spawning a child process during the initial resume render,
        // which can cause race conditions and CI flakiness.
        pendingDaemonLoadSessionIdRef.current = session.id;
        // The resumed session keeps its saved settings: a change queued for
        // the conversation the user is leaving, with or without an id yet,
        // ends unapplied.
        if (pendingSettingsIntentRef.current?.sessionId !== session.id) {
          pendingSettingsIntentRef.current = null;
        }
      }
    },
    [subscribeToSession, cancelPendingSubmissions]
  );

  /**
   * Makes a droid that is already running in the embedded daemon the
   * foreground session, without loading it again. The session the user
   * leaves keeps running if it is a listed droid.
   */
  const attachDroidSession = useCallback(
    (sessionId: string) => {
      cancelPendingSubmissions();
      const previousSessionId = daemonSessionIdRef.current;
      daemonSessionIdRef.current = sessionId;
      pendingDaemonLoadSessionIdRef.current = null;
      // The running droid's settings are current; any queued change was for
      // the conversation the user is leaving.
      pendingSettingsIntentRef.current = null;
      clearPendingFusion();
      if (previousSessionId && previousSessionId !== sessionId) {
        pendingCloseDaemonSessionIdRef.current = previousSessionId;
        closePendingPreviousSession(sessionId);
      }
      // Pending prompts belong to the session that asked; the new session's
      // own are replayed by the subscription below.
      clearPermissionQueue();
      clearDaemonAskUserRequests();
      agentEventBus.emit(AgentEvent.SessionCreated, { sessionId });
      subscribeToSession(sessionId);
    },
    [
      clearPermissionQueue,
      closePendingPreviousSession,
      subscribeToSession,
      cancelPendingSubmissions,
    ]
  );

  const getDroidWorkingState = useCallback((): DroidWorkingState => {
    // Check if the focused session's working state is non-idle via SSM.
    // This is a best-effort check; callers in app.tsx should prefer
    // sessionStatus from useSessionWorkingState for rendering decisions.
    const currentSessionId = daemonSessionIdRef.current;
    if (!currentSessionId) return DroidWorkingState.Idle;
    try {
      const adapter = getTuiDaemonAdapter();
      const ssm = adapter.getSessionStateManager();
      const mgr = ssm.getSessionManager(currentSessionId);
      return mgr?.getDroidWorkingState() ?? DroidWorkingState.Idle;
    } catch {
      return DroidWorkingState.Idle;
    }
  }, []);

  const isAgentRunning = useCallback((): boolean => {
    if (pendingSubmissionsRef.current.size > 0) return true;
    return getDroidWorkingState() !== DroidWorkingState.Idle;
  }, [getDroidWorkingState]);

  const dismissTokenLimitChoice = useCallback(() => {
    setTokenLimitChoice(null);
  }, []);

  const showTokenLimitChoice = useCallback(async () => {
    const result = await fetchTokenLimits();
    if (result.type === 'choice') {
      setTokenLimitChoice(result.choice);
    } else {
      addMessage(result.message);
    }
  }, [addMessage]);

  // ── Settings propagation ──
  // The daemon/daemon-client SSM is the canonical source for CLI-visible
  // settings. Before a daemon session exists, keep a session-level patch in
  // SSM so the next initialize/load call can send it to the daemon. On a
  // resumed session the daemon has not loaded, every change only records
  // intent, and the deferred load sends the newest intent once: a change sent
  // after it would land a value older than one already applied. The change
  // that starts the load resolves with that merged request's outcome; a
  // change recorded while a load is in flight, or with no load to start,
  // resolves true at once. Resolves false only when the daemon refused the
  // change, after telling the user why.
  const updateSettings = useCallback(
    async (settings: SessionSettingsUpdate): Promise<boolean> => {
      const adapter = getTuiDaemonAdapter();
      const currentSessionId = daemonSessionIdRef.current;

      if (!currentSessionId) {
        const ssm = adapter.getSessionStateManager();
        const patch = createSettingsPatch(settings);
        const pendingSessionId = getConversationId();
        recordPendingSettings(pendingSessionId, patch);

        applySettingsPatchToStore(ssm.getPendingStore(), patch);
        const pendingSessionStore = pendingSessionId
          ? ssm.getSessionManager(pendingSessionId)?.getStore()
          : null;
        if (pendingSessionStore) {
          applySettingsPatchToStore(pendingSessionStore, patch);
        }
        const pendingLoadId = pendingDaemonLoadSessionIdRef.current;
        if (!pendingLoadId || ensureDaemonSessionPromiseRef.current) {
          return true;
        }
        return !(await loadDeferredSession(pendingLoadId)).settingsRefused;
      }

      try {
        await adapter.updateSessionSettings({
          sessionId: currentSessionId,
          ...settings,
        });
        return true;
      } catch (settingsErr) {
        reportSettingsUpdateFailure(settingsErr);
        return false;
      }
    },
    [
      getConversationId,
      loadDeferredSession,
      recordPendingSettings,
      reportSettingsUpdateFailure,
    ]
  );

  const hasLiveDaemonSession = useCallback(
    () => daemonSessionIdRef.current !== null,
    []
  );

  const handleTokenLimitChoice = useCallback(
    async (action: TokenLimitAction) => {
      const recommendedModel = tokenLimitChoice?.recommendedCoreModel;
      const canManageOverage = tokenLimitChoice?.canManageOverage;
      setTokenLimitChoice(null);
      const message = await handleTokenLimitAction(action, {
        recommendedCoreModel: recommendedModel,
        canManageOverage,
        onMessage: addMessage,
      });
      addMessage(message);
      if (action === TokenLimitAction.DroidCore && recommendedModel) {
        void updateSettings({ modelId: recommendedModel });
      }
    },
    [tokenLimitChoice, addMessage, updateSettings]
  );

  // Prepare a no-op prepareMessagesWithCaching placeholder
  const prepareMessagesWithCaching = useCallback(
    () => ({ messages: [], systemMessage: '' }),
    []
  );

  return {
    runAgent,
    addUserMessage,
    submitAnsweredQueuedAskUserSets,
    stopAgent,
    stopAgentWithTimeout,
    isCancelling,
    isSubmissionPending,
    loadConversationHistory: loadConversationHistoryFromSession,
    pendingConfirmation,
    pendingConfirmationRequestId,
    pendingConfirmationFormKey,
    confirmationDraftFor,
    pendingPermissionCount,
    pendingPermissionTotal,
    waitingPermissionToolIds,
    mcpAuthPending,
    prepareMessagesWithCaching,
    isAgentRunning,
    getDroidWorkingState,
    tokenLimitChoice,
    handleTokenLimitChoice,
    dismissTokenLimitChoice,
    showTokenLimitChoice,
    // Expose session subscription for external callers (e.g., session resume)
    subscribeToSession,
    attachDroidSession,
    // Expose settings propagation for UI handlers
    updateSettings,
    hasLiveDaemonSession,
    // Eagerly initialize a daemon session (e.g., after compaction)
    initializeDaemonSession,
    // Eagerly ensure a daemon session exists (creates one if needed)
    ensureDaemonSession,
    // Fork current session via daemon RPC (the current session stays active)
    forkDaemonSession,
  };
}
