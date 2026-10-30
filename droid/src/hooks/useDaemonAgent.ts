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

import { DroidEvent } from '@factory/daemon-sdk';
import { SessionStateEvent } from '@factory/daemon-sdk/session';
import {
  DaemonSpecificNotificationType,
  SessionLoadState,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  DroidWorkingState,
  QueuePlacement,
  SessionNotificationType,
  ToolConfirmationOutcome,
  type PickOptionsResult,
  type ToolConfirmationInfo,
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
import {
  buildSubagentSessionTitle,
  getPermissionToolInputForDisplay,
  hasSubagentSessionTag,
  resolveSubagentSessionTitle as resolveSubagentSessionTitleShared,
} from '@factory/utils/session';

import type {
  PendingToolExecutionSource,
  TokenLimitChoice,
} from '@/core/types';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { convertAttachmentsToPlaceholderBase64Images } from '@/exec/imageAttachments';
import { MessageSubmissionOutcome, MessageType } from '@/hooks/enums';
import { usePermissionQueue } from '@/hooks/permissionQueue';
import { useMountEffect } from '@/hooks/useMountEffect';
import { getI18n } from '@/i18n';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import {
  clearDaemonAskUserRequests,
  registerDaemonAskUserRequest,
  registerDaemonPickerRequest,
  getPendingAskUserRequests,
  rejectAskUserAnswers,
} from '@/services/AskUserAnswerStore';
import { getResumablePendingToolItems } from '@/services/ConversationStateManager';
import {
  getMessageSendErrorMessage,
  getSessionCreationErrorMessage,
} from '@/services/daemon/daemonErrorMessages';
import { FailedSendState } from '@/services/daemon/enums';
import {
  getCurrentSessionSettingsSnapshot,
  getSettingsSnapshotFromStore,
} from '@/services/daemon/session-settings/store';
import {
  getTuiDaemonAdapter,
  type TuiDaemonAdapter,
} from '@/services/daemon/TuiDaemonAdapter';
import { TokenLimitAction } from '@/services/enums';
import type { McpAuthRequiredInfo } from '@/services/mcp/types';
import { getSessionService } from '@/services/SessionService';
import {
  getTaskInvocationByChildSessionId,
  getUnfinishedTaskInvocationsForParent,
} from '@/services/task-invocations/taskInvocationStore';
import {
  fetchTokenLimits,
  handleTokenLimitAction,
} from '@/services/TokenLimitService';
import type { DroidSession } from '@/services/types';
import type {
  ImageAttachment,
  BatchToolConfirmationDetails,
  SubmittedDraft,
} from '@/types/types';
import { resolveQueuePlacement } from '@/utils/messageUtils';

import type { MissionModelSettings } from '@factory/common/settings';
import type {
  PendingAskUserRequest as DaemonPendingAskUserRequest,
  PendingPermission,
  PendingPickOptionsRequest as DaemonPendingPickOptionsRequest,
} from '@factory/daemon-sdk';
import type { DaemonSessionNotificationParams } from '@factory/droid-sdk-core/protocol/daemon';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/**
 * Resolves the relayed subagent permission title from live session state,
 * falling back to durable Task invocation metadata.
 */
function resolveSubagentSessionTitle(
  permission: PendingPermission,
  mainSessionId: string | null
): string | undefined {
  const titleForSession = (sessionId: string): string | undefined => {
    const liveTitle = getTuiDaemonAdapter()
      .getSessionStateManager()
      .getSessionManager(sessionId)
      ?.getStore()
      .getTitle();
    if (liveTitle) return liveTitle;

    const invocation = getTaskInvocationByChildSessionId(sessionId);
    if (!invocation?.subagentType) return undefined;
    return buildSubagentSessionTitle({
      subagentType: invocation.subagentType,
      taskTitle: invocation.description,
    });
  };

  return resolveSubagentSessionTitleShared({
    permissionSessionId: permission.sessionId,
    associatedSessionIds: permission.associatedSessionIds,
    mainSessionId,
    getTitleForSession: titleForSession,
    getActiveForegroundChildSessionId: (parentSessionId) => {
      const activeForeground = getUnfinishedTaskInvocationsForParent(
        parentSessionId
      )
        .filter((invocation) => !invocation.runInBackground)
        .sort((a, b) => a.updatedAt - b.updatedAt);
      return activeForeground[activeForeground.length - 1]?.childSessionId;
    },
  });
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
  activeSessionId: string | null;
  /** Called after a failed send removes its already-rendered user message. */
  onUnsentMessageRemoved: () => void;
  setChatInputText?: (
    text: string,
    options?: {
      fromQueuedDiscard?: boolean;
      requestId?: string;
      sessionId?: string;
    }
  ) => void;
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

  if (mutated) {
    store.notify(SessionStateEvent.SettingsUpdated);
  }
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
  activeSessionId,
  onUnsentMessageRemoved,
  setChatInputText,
}: UseDaemonAgentProps) {
  // ── React state ──
  const [isCancelling, setIsCancelling] = useState(false);
  const [isSubmissionPending, setIsSubmissionPending] = useState(false);
  /** Each cancel returns whether it took back a message already on screen. */
  const pendingSubmissionsRef = useRef(new Set<() => boolean>());
  const cancelPendingSubmissions = useCallback(() => {
    const hadPendingSubmissions = pendingSubmissionsRef.current.size > 0;
    let withdrewShownMessage = false;
    for (const cancel of pendingSubmissionsRef.current) {
      withdrewShownMessage = cancel() || withdrewShownMessage;
    }
    // Replace the owner as well as cancelling its sends. Shared loads can
    // finish, but their old owner must not post a notice into the next chat.
    pendingSubmissionsRef.current = new Set();
    if (hadPendingSubmissions) setIsSubmissionPending(false);
    return { hadPendingSubmissions, withdrewShownMessage };
  }, []);
  const {
    pendingConfirmation,
    pendingPermissionCount,
    pendingPermissionTotal,
    removePermissionFromQueue,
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
  const pendingSettingsPatchesRef = useRef(
    new Map<string | null, SessionSettingsUpdate>()
  );
  const takePendingSettingsPatch = useCallback((sessionId: string | null) => {
    const patch = pendingSettingsPatchesRef.current.get(sessionId) ?? {};
    pendingSettingsPatchesRef.current.delete(sessionId);
    return patch;
  }, []);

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
    setChatInputText,
  });
  callbacksRef.current = {
    addMessage,
    loadConversationHistory,
    onSessionLoaded,
    onInteractivePromptPending,
    setChatInputText,
  };

  /**
   * Close the previously-active daemon session stashed in
   * pendingCloseDaemonSessionIdRef, if any. Called after the next session
   * has been successfully loaded/initialized so its child droid process
   * (and SSM state) is torn down only once its replacement is ready.
   */
  const closePendingPreviousSession = useCallback(
    (newSessionId: string | null): void => {
      const prev = pendingCloseDaemonSessionIdRef.current;
      if (!prev) return;
      pendingCloseDaemonSessionIdRef.current = null;
      if (prev === newSessionId) return;
      const adapter = getTuiDaemonAdapter();
      // Droids and mission participants keep running in the background after
      // the user switches away. A session on another machine is never closed
      // from here.
      if (adapter.keepsSessionOpen(prev)) return;
      void adapter.closeSession(prev).catch((err) => {
        logWarn('[Daemon] Failed to close previous daemon session after load', {
          cause: err,
          sessionId: prev,
        });
      });
    },
    [clearResolvedPermission]
  );

  // ── Notification handler ──
  // Most notification types are now handled by SSM + useSyncExternalStore hooks
  // (useSessionMessages for messages, useSessionWorkingState for status).
  // This handler only processes notifications that require React state changes:
  // ERROR (system message display) and PERMISSION_RESOLVED (clear UI state).
  const handleNotification = useCallback(
    (notification: DaemonSessionNotificationParams['notification']) => {
      const cb = callbacksRef.current;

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
          const sessionId = subscribedSessionIdRef.current;
          if (sessionId) {
            if (daemonSessionIdRef.current === sessionId) {
              daemonSessionIdRef.current = null;
            }
            pendingDaemonLoadSessionIdRef.current = sessionId;
            ensureDaemonSessionPromiseRef.current = null;
            resumedSessionIdsRef.current.add(sessionId);
          }
          break;
        }

        case SessionNotificationType.SETTINGS_UPDATED:
          try {
            getSessionService().syncSettingsFromDaemon(notification.settings);
          } catch (err) {
            logWarn(
              '[Daemon] Failed to sync daemon settings into SessionService',
              { cause: err }
            );
          }
          break;

        // ── Informational — handled by other hooks ──
        case SessionNotificationType.SESSION_TITLE_UPDATED:
        case SessionNotificationType.MCP_STATUS_CHANGED:
        case SessionNotificationType.SESSION_TOKEN_USAGE_CHANGED:
          // Handled by useAgentSession, useMcp, etc.
          break;

        case SessionNotificationType.QUEUED_MESSAGES_DISCARDED: {
          const setText = cb.setChatInputText;
          const discardedSessionId = subscribedSessionIdRef.current;
          // Stopping a droid from the Droids view discards its queue on
          // purpose; the text must not land in the conversation's input.
          if (
            discardedSessionId &&
            (getTuiDaemonAdapter().isDroidStopping(discardedSessionId) ||
              !getTuiDaemonAdapter().shouldRestoreDiscardedQueue(
                discardedSessionId
              ))
          ) {
            break;
          }
          if (setText && (notification.text || notification.requestId)) {
            setText(notification.text, {
              fromQueuedDiscard: true,
              requestId: notification.requestId,
              sessionId: subscribedSessionIdRef.current ?? undefined,
            });
          }
          break;
        }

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
      // Convert PendingPermission to BatchToolConfirmationDetails
      const tools: ToolConfirmationInfo[] = permission.toolUses.map((tu) => {
        const toolInfo: ToolConfirmationInfo = {
          toolUseId: tu.toolUse.id,
          toolName: tu.toolUse.name,
          toolInput: tu.toolUse.input,
          confirmationType: tu.confirmationType,
          details: tu.details,
        };

        return {
          ...toolInfo,
          toolInput: getPermissionToolInputForDisplay(toolInfo),
        };
      });

      // A relayed subagent permission carries the subagent's own session id,
      // which differs from the session this TUI is attached to. Surface the
      // subagent session's title so the user knows which agent is asking; the
      // main session renders no such label.
      const mainSessionId = subscribedSessionIdRef.current;
      const subagentSessionTitle = resolveSubagentSessionTitle(
        permission,
        mainSessionId
      );

      const confirmationDetails: BatchToolConfirmationDetails = {
        tools,
        // Render the options the daemon emitted with the request: the daemon
        // already applied org policy and validates the response against this
        // list, so re-deriving locally could offer choices it would reject.
        options: permission.options,
        ...(subagentSessionTitle !== undefined && { subagentSessionTitle }),
        onConfirm: async (
          outcome: ToolConfirmationOutcome,
          _approvedToolIds?: string[],
          comment?: string,
          editedSpecContent?: string
        ) => {
          try {
            const adapter = getTuiDaemonAdapter();
            await adapter.respondToPermission({
              permissionId: permission.requestId,
              selectedOption: outcome,
              sessionId: permission.sessionId,
              ...(comment !== undefined && { comment }),
              ...(editedSpecContent !== undefined && { editedSpecContent }),
            });
            removePermissionFromQueue(permission.requestId);
          } catch (permErr) {
            // Responding to an already-deleted permission needs no handling
            // here: the owning controller emits PermissionResolved before
            // throwing PermissionNotFoundError, and that event reaches
            // clearResolvedPermission via the adapter's resolution dispatch.
            logWarn('[Daemon] Failed to respond to permission', {
              cause: permErr,
            });
          }
        },
      };

      const entry = {
        requestId: permission.requestId,
        sessionId: permission.sessionId,
        details: confirmationDetails,
      };

      callbacksRef.current.onInteractivePromptPending();
      enqueuePermission(entry);
    },
    [enqueuePermission, removePermissionFromQueue]
  );

  // ── AskUser request handler ──
  const handleAskUserRequest = useCallback(
    (request: DaemonPendingAskUserRequest) => {
      logInfo('[Daemon] AskUser request received', {
        requestId: request.requestId,
        toolCallId: request.toolCallId,
        count: request.questions.length,
      });

      const adapter = getTuiDaemonAdapter();
      const sessionId = request.sessionId;

      // Consume the one-shot duplicate-sound suppression flag.
      const isResumeReplay = resumedSessionIdsRef.current.delete(sessionId);

      // Register the request in AskUserAnswerStore so usePendingAskUser picks it up.
      // The resolve/reject callbacks route through the daemon adapter.
      callbacksRef.current.onInteractivePromptPending();
      registerDaemonAskUserRequest(
        request.toolCallId,
        request.questions,
        (answers) => {
          void adapter
            .respondToAskUser({
              requestId: request.requestId,
              sessionId,
              result: { answers },
            })
            .catch((askErr) => {
              logWarn('[Daemon] Failed to respond to AskUser', {
                cause: askErr,
              });
            });
        },
        () => {
          void adapter
            .respondToAskUser({
              requestId: request.requestId,
              sessionId,
              result: { cancelled: true, answers: [] },
            })
            .catch((cancelErr) => {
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
      const unsubPermissionResolved = (): void => {
        controllerEvents.off(
          DroidEvent.PermissionResolved,
          handlePermissionResolved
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
        unsubPermissionResolved();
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

  // Cleanup on unmount
  useMountEffect(() => () => {
    cancelPendingSubmissions();
    if (unsubscribeRef.current) {
      unsubscribeRef.current();
      unsubscribeRef.current = null;
    }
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
        try {
          // Defer closing the previous daemon session until the new one is
          // successfully initialized below. This prevents tearing down the
          // prior session (and its SSM state) if initialization fails.
          const prevSessionId = daemonSessionIdRef.current;
          if (prevSessionId && prevSessionId !== sessionId) {
            pendingCloseDaemonSessionIdRef.current = prevSessionId;
          }

          await adapter.loadSession({ sessionId });
          daemonSessionIdRef.current = sessionId;

          pendingSettingsPatchesRef.current.delete(sessionId);

          agentEventBus.emit(AgentEvent.SessionCreated, {
            sessionId,
          });

          subscribeToSession(sessionId);

          // Session was successfully initialized — tear down the previous
          // session's daemon process and clean up its SSM state.
          closePendingPreviousSession(sessionId);
          return sessionId;
        } catch (err) {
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
    [subscribeToSession, closePendingPreviousSession]
  );

  /**
   * Ensure a daemon session exists, creating one if needed.
   * Returns the session ID or null if creation failed.
   */
  const ensureDaemonSession = useCallback(async (): Promise<string | null> => {
    // A resume can arrive while eager creation is in flight. Creation alone
    // does not restore history, even when it returns the same session ID.
    while (ensureDaemonSessionPromiseRef.current) {
      const initializedSessionId = await ensureDaemonSessionPromiseRef.current;
      if (
        !pendingDaemonLoadSessionIdRef.current &&
        !ensureDaemonSessionPromiseRef.current
      ) {
        return initializedSessionId;
      }
    }

    // If a session was resumed but the daemon load was deferred, do it now.
    const pendingLoadId = pendingDaemonLoadSessionIdRef.current;
    if (pendingLoadId) {
      const noticeOwner = pendingSubmissionsRef.current;
      const remoteMachineId =
        getTuiDaemonAdapter().getRemoteDroidMachineId(pendingLoadId);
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
          explicitPendingPatch = takePendingSettingsPatch(pendingLoadId);
          await adapter.loadSession({
            sessionId: pendingLoadId,
            beforeDispatch,
          });
          // Keep failed loads retryable, but do not replace a newer session.
          if (pendingDaemonLoadSessionIdRef.current !== pendingLoadId)
            return null;
          pendingDaemonLoadSessionIdRef.current = null;
          daemonSessionIdRef.current = pendingLoadId;

          const pendingSettingsPatchAfterLoad =
            takePendingSettingsPatch(pendingLoadId);
          const settingsPatch = {
            ...explicitPendingPatch,
            ...pendingSettingsPatchAfterLoad,
          };
          if (hasSettingsPatch(settingsPatch)) {
            try {
              await adapter.updateSessionSettings({
                sessionId: pendingLoadId,
                ...settingsPatch,
              });
            } catch (settingsErr) {
              logWarn('[Daemon] Failed to sync pending session settings', {
                cause: settingsErr,
              });
            }
          }

          // An earlier initialization may have replaced the resumed session's
          // React state and subscriptions while this load was waiting.
          agentEventBus.emit(AgentEvent.SessionCreated, {
            sessionId: pendingLoadId,
          });
          subscribeToSession(pendingLoadId);

          // Session was successfully loaded — tear down the previous
          // session's daemon process and clean up its SSM state.
          closePendingPreviousSession(pendingLoadId);

          return pendingLoadId;
        } catch (e) {
          if (
            explicitPendingPatch &&
            pendingDaemonLoadSessionIdRef.current === pendingLoadId
          ) {
            pendingSettingsPatchesRef.current.set(pendingLoadId, {
              ...explicitPendingPatch,
              ...pendingSettingsPatchesRef.current.get(pendingLoadId),
            });
          }
          logWarn(
            '[Daemon] Failed to load session in daemon on deferred resume',
            { cause: e }
          );
          if (pendingDaemonLoadSessionIdRef.current === pendingLoadId) {
            // Remote history must never fall back to a local daemon. Local
            // sessions retain their existing continuation path after a notice.
            if (
              !remoteMachineId &&
              pendingSubmissionsRef.current === noticeOwner
            ) {
              pendingDaemonLoadSessionIdRef.current = null;
              daemonSessionIdRef.current = null;
            }
            if (pendingSubmissionsRef.current === noticeOwner) {
              addMessage(
                remoteMachineId
                  ? getSessionCreationErrorMessage(e)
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
        return await loadPromise;
      } finally {
        if (ensureDaemonSessionPromiseRef.current === loadPromise) {
          ensureDaemonSessionPromiseRef.current = null;
        }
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
        // Reuse the pre-created session ID from SessionService so the daemon
        // doesn't create a second session file on disk.
        const preCreatedSessionId = svc.getCurrentSessionId() ?? undefined;
        settingsSessionId = preCreatedSessionId ?? null;
        const initialSettings =
          preCreatedSessionId !== undefined
            ? getCurrentSessionSettingsSnapshot()
            : undefined;
        const initialTags = svc.getCurrentSessionTags();
        const initialCwd = getAgentWorkingDirectory();
        await adapter.ensureConnectedAndGetController();
        settingsPatchConsumedForInitialize =
          takePendingSettingsPatch(settingsSessionId);
        const defaultSettings = getSettingsSnapshotFromStore(
          adapter.getSessionStateManager().getDefaultSettingsStore()
        );
        const currentSettings = initialSettings ?? defaultSettings;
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
        });
        const sessionId = result.sessionId;
        daemonSessionIdRef.current = sessionId;

        const pendingSettingsPatchAfterInitialize = {
          ...(settingsPatch.enabledToolIds !== undefined
            ? { enabledToolIds: settingsPatch.enabledToolIds }
            : {}),
          ...takePendingSettingsPatch(settingsSessionId),
        };
        settingsPatchConsumedForInitialize = null;

        if (hasSettingsPatch(pendingSettingsPatchAfterInitialize)) {
          const sessionStore = adapter
            .getSessionStateManager()
            .getSessionManager(sessionId)
            ?.getStore();
          if (sessionStore) {
            applySettingsPatchToStore(
              sessionStore,
              pendingSettingsPatchAfterInitialize
            );
          }
          try {
            await adapter.updateSessionSettings({
              sessionId,
              ...pendingSettingsPatchAfterInitialize,
            });
          } catch (settingsErr) {
            logWarn(
              '[Daemon] Failed to apply pending settings after session initialization',
              { cause: settingsErr }
            );
          }
        }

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

        return sessionId;
      } catch (createErr) {
        if (settingsPatchConsumedForInitialize) {
          pendingSettingsPatchesRef.current.set(settingsSessionId, {
            ...settingsPatchConsumedForInitialize,
            ...pendingSettingsPatchesRef.current.get(settingsSessionId),
          });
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
    takePendingSettingsPatch,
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
      const submittedSessionId = getSessionService().getCurrentSessionId();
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
      const withdrawOptimisticRow = () => {
        const withdrew = optimisticRow?.isConfirmed() === false;
        optimisticRow?.remove();
        return withdrew;
      };
      const cancellation = Promise.withResolvers<null>();
      const cancel = () => {
        cancelled = true;
        cancellation.resolve(null);
        return withdrawOptimisticRow();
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
        const withdrew = withdrawOptimisticRow();
        // Escape replaces the submission owner without leaving the session,
        // so compare the session itself.
        if (getSessionService().getCurrentSessionId() !== submittedSessionId) {
          return FailedSendState.Unconfirmed;
        }
        if (withdrew) onUnsentMessageRemoved();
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
        let currentSessionId =
          optimisticSessionId ??
          (await waitForReadiness(ensureDaemonSession()));
        if (cancelled) return MessageSubmissionOutcome.RejectedWithNotice;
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
          const optimisticContent = buildUserMessageContentBlocks({
            text: fullMessage,
            images: convertAttachmentsToPlaceholderBase64Images(params.images),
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
        if (skippedDelivered && withdrawOptimisticRow()) {
          onUnsentMessageRemoved();
        }
        return MessageSubmissionOutcome.Accepted;
      } catch (sendError) {
        if (cancelled) return MessageSubmissionOutcome.RejectedWithNotice;
        // A skip at the session-load gate surfaces as a cancelled load.
        if (skippedDelivered) {
          if (withdrawOptimisticRow()) onUnsentMessageRemoved();
          return MessageSubmissionOutcome.Accepted;
        }
        logException(sendError, '[Daemon] Failed to send message');
        addMessage(getMessageSendErrorMessage(sendError, settleFailedSend()), {
          messageType: MessageType.Text,
          visibility: MessageVisibility.UserOnly,
        });
        return MessageSubmissionOutcome.RejectedWithNotice;
      } finally {
        stopWatchingConfirmation?.();
        finishPendingSubmission();
      }
    },
    [addMessage, ensureDaemonSession, onUnsentMessageRemoved]
  );

  const stopAgent = useCallback((): Promise<void> => {
    const { hadPendingSubmissions, withdrewShownMessage } =
      cancelPendingSubmissions();
    // Ink's <Static> has usually printed a withdrawn message already, and
    // removing it from the session does not unprint it.
    if (withdrewShownMessage) onUnsentMessageRemoved();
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
  }, [addMessage, cancelPendingSubmissions, onUnsentMessageRemoved]);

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
      pendingSettingsPatchesRef.current.delete(sessionId);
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

  const isAgentRunning = useCallback((): boolean => {
    if (pendingSubmissionsRef.current.size > 0) return true;
    // Check if the focused session's working state is non-idle via SSM.
    // This is a best-effort check; callers in app.tsx should prefer
    // sessionStatus from useSessionWorkingState for rendering decisions.
    const currentSessionId = daemonSessionIdRef.current;
    if (!currentSessionId) return false;
    try {
      const adapter = getTuiDaemonAdapter();
      const ssm = adapter.getSessionStateManager();
      const mgr = ssm.getSessionManager(currentSessionId);
      if (!mgr) return false;
      return mgr.getDroidWorkingState() !== DroidWorkingState.Idle;
    } catch {
      return false;
    }
  }, []);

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
  // SSM so the next initialize/load call can send it to the daemon.
  const updateSettings = useCallback(
    async (settings: SessionSettingsUpdate): Promise<void> => {
      const adapter = getTuiDaemonAdapter();
      let currentSessionId = daemonSessionIdRef.current;

      if (
        !currentSessionId &&
        pendingDaemonLoadSessionIdRef.current &&
        !ensureDaemonSessionPromiseRef.current
      ) {
        currentSessionId = await ensureDaemonSession();
      }

      if (!currentSessionId) {
        const ssm = adapter.getSessionStateManager();
        const patch = createSettingsPatch(settings);
        const pendingSessionId =
          pendingDaemonLoadSessionIdRef.current ??
          getSessionService().getCurrentSessionId();
        pendingSettingsPatchesRef.current.set(pendingSessionId, {
          ...pendingSettingsPatchesRef.current.get(pendingSessionId),
          ...patch,
        });

        applySettingsPatchToStore(ssm.getPendingStore(), patch);
        const pendingSessionStore = pendingSessionId
          ? ssm.getSessionManager(pendingSessionId)?.getStore()
          : null;
        if (pendingSessionStore) {
          applySettingsPatchToStore(pendingSessionStore, patch);
        }
        return;
      }

      const patch = createSettingsPatch(settings);
      if (hasSettingsPatch(patch)) {
        const sessionStore = adapter
          .getSessionStateManager()
          .getSessionManager(currentSessionId)
          ?.getStore();
        if (sessionStore) {
          applySettingsPatchToStore(sessionStore, patch);
        }
      }

      try {
        await adapter.updateSessionSettings({
          sessionId: currentSessionId,
          ...settings,
        });
      } catch (settingsErr) {
        logWarn('[Daemon] Failed to update session settings', {
          cause: settingsErr,
        });
      }
    },
    [ensureDaemonSession]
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
    stopAgent,
    stopAgentWithTimeout,
    isCancelling,
    isSubmissionPending,
    loadConversationHistory: loadConversationHistoryFromSession,
    pendingConfirmation,
    pendingPermissionCount,
    pendingPermissionTotal,
    mcpAuthPending,
    prepareMessagesWithCaching,
    isAgentRunning,
    tokenLimitChoice,
    handleTokenLimitChoice,
    dismissTokenLimitChoice,
    showTokenLimitChoice,
    // Expose session subscription for external callers (e.g., session resume)
    subscribeToSession,
    attachDroidSession,
    // Expose settings propagation for UI handlers
    updateSettings,
    // Eagerly initialize a daemon session (e.g., after compaction)
    initializeDaemonSession,
    // Eagerly ensure a daemon session exists (creates one if needed)
    ensureDaemonSession,
    // Fork current session via daemon RPC (the current session stays active)
    forkDaemonSession,
  };
}
