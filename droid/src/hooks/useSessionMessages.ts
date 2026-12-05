import { useEffect, useMemo, useRef } from 'react';

import { useSessionDisplayMessages } from '@factory/daemon-sdk/messages';
import {
  isHookExecutionData,
  type HookExecutionData,
} from '@factory/daemon-sdk/session';
import { MessageContentBlockType } from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  isPersistedHookMessage,
  shouldBeVisibleToUI,
} from '@factory/utils/messages';
import { isMissionV2OrchestratorSession } from '@factory/utils/session';

import {
  getToolHookPlacement,
  shownHookMessage,
} from '@/components/hookDisplayUtils';
import {
  HookEventName,
  HookExecutionStatus,
  MessageRole,
  MessageType,
} from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getSettingsService } from '@/services/SettingsService';
import { STREAMING_RENDER_INTERVAL_MS } from '@/utils/constants';
import {
  createHiddenHistoryIndicator,
  deriveCliMessages,
} from '@/utils/deriveCliMessages';
import { getHistoryMessageSourceId } from '@/utils/messageUtils';

import type {
  MessageVisibility,
  RuntimeContentBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';

const EMPTY_MESSAGES: HistoryMessage[] = [];

function hookExecutionToHistoryMessage(
  hook: HookExecutionData
): HistoryMessage | undefined {
  return shownHookMessage({
    id: hook.hookId,
    role: MessageRole.System,
    content: `Hook execution: ${hook.hookEventName}`,
    messageType: MessageType.HookExecution,
    visibility: 'user_only' as MessageVisibility,
    hookEventName: hook.hookEventName as HookEventName,
    hookMatcher: hook.hookMatcher,
    hookCommands: hook.hookCommands,
    hookStatus:
      hook.hookStatus === 'executing'
        ? HookExecutionStatus.Executing
        : hook.hookStatus === 'error'
          ? HookExecutionStatus.Error
          : HookExecutionStatus.Completed,
    hookResults: hook.hookResults,
    hiddenFromUserViews: hook.hiddenFromUserViews,
    isParallelExecution: hook.isParallelExecution,
    parallelGroupId: hook.parallelGroupId,
    hookToolCallId: hook.hookToolCallId,
    hookParentId: hook.hookParentId,
    hookOrder: hook.hookOrder,
    hookPreventedAction: hook.hookPreventedAction,
    // Liveness reconciliation leases executing hook rows on their start time.
    startTime: hook.createdAt,
  });
}

function getVisibleProtocolSourceIds(
  messages: readonly HistoryMessage[]
): Set<string> {
  const sourceIds = new Set<string>();

  for (const message of messages) {
    sourceIds.add(getHistoryMessageSourceId(message));
    if (message.toolCallId) {
      sourceIds.add(message.toolCallId);
    }
  }

  return sourceIds;
}

interface HookAssociation {
  hookEventName?: HookEventName | HookExecutionData['hookEventName'];
  hookToolCallId?: string;
  hookParentId?: string;
  hookStatus?: HookExecutionStatus | HookExecutionData['hookStatus'];
  hookPreventedAction?: boolean;
}

function isHookVisible(
  hook: HookAssociation,
  visibleProtocolSourceIds: ReadonlySet<string>,
  conversationMessageIds: ReadonlySet<string>
): boolean {
  if (!hook.hookToolCallId) {
    return (
      !hook.hookParentId ||
      visibleProtocolSourceIds.has(hook.hookParentId) ||
      (hook.hookEventName === HookEventName.UserPromptSubmit &&
        (hook.hookPreventedAction ||
          hook.hookStatus === HookExecutionStatus.Error) &&
        !conversationMessageIds.has(hook.hookParentId))
    );
  }

  return visibleProtocolSourceIds.has(hook.hookToolCallId);
}

interface StandaloneHookPlacement {
  sourceMessageId: string;
  position: 'before' | 'after';
}

function mergeHooksIntoProtocolOrder(
  protocolMessages: HistoryMessage[],
  hookMessages: HistoryMessage[],
  standaloneHookPlacements: ReadonlyMap<string, StandaloneHookPlacement>,
  getProtocolMessageTime: (message: HistoryMessage) => number | undefined
): HistoryMessage[] {
  const hooksBeforeTool = new Map<string, HistoryMessage[]>();
  const hooksAfterTool = new Map<string, HistoryMessage[]>();
  const standaloneHooksBeforeMessage = new Map<string, HistoryMessage[]>();
  const standaloneHooksAfterMessage = new Map<string, HistoryMessage[]>();
  const standaloneHooks: HistoryMessage[] = [];
  const standaloneHookIds = new Set<string>();
  const orderedHookMessages = [...hookMessages].sort(
    (a, b) =>
      (a.hookOrder ?? (a.startTime ?? 0) * 1000) -
        (b.hookOrder ?? (b.startTime ?? 0) * 1000) ||
      (a.startTime ?? 0) - (b.startTime ?? 0) ||
      a.id.localeCompare(b.id)
  );

  for (const hook of orderedHookMessages) {
    if (!hook.hookToolCallId) {
      standaloneHookIds.add(hook.id);
      const placement = standaloneHookPlacements.get(hook.id);
      if (!placement) {
        standaloneHooks.push(hook);
        continue;
      }
      const hooksByPlacement =
        placement.position === 'before'
          ? standaloneHooksBeforeMessage
          : standaloneHooksAfterMessage;
      const hooks = hooksByPlacement.get(placement.sourceMessageId) ?? [];
      hooks.push(hook);
      hooksByPlacement.set(placement.sourceMessageId, hooks);
      continue;
    }

    const hooksByPlacement =
      getToolHookPlacement(hook.hookEventName, 'after') === 'before'
        ? hooksBeforeTool
        : hooksAfterTool;
    const hooks = hooksByPlacement.get(hook.hookToolCallId) ?? [];
    hooks.push(hook);
    hooksByPlacement.set(hook.hookToolCallId, hooks);
  }

  const mergedMessages: HistoryMessage[] = [];
  const anchoredHookIds = new Set<string>();
  let standaloneHookIndex = 0;

  const appendStandaloneHooksBefore = (time: number): void => {
    while (
      standaloneHookIndex < standaloneHooks.length &&
      (standaloneHooks[standaloneHookIndex].startTime ?? Infinity) <= time
    ) {
      mergedMessages.push(standaloneHooks[standaloneHookIndex]);
      standaloneHookIndex++;
    }
  };

  for (const [index, message] of protocolMessages.entries()) {
    const messageTime = getProtocolMessageTime(message);
    if (messageTime !== undefined) {
      appendStandaloneHooksBefore(messageTime);
    }
    const sourceMessageId = getHistoryMessageSourceId(message);
    const previousSourceMessageId =
      index > 0
        ? getHistoryMessageSourceId(protocolMessages[index - 1])
        : undefined;
    if (sourceMessageId !== previousSourceMessageId) {
      const beforeMessageHooks =
        standaloneHooksBeforeMessage.get(sourceMessageId) ?? [];
      mergedMessages.push(...beforeMessageHooks);
      for (const hook of beforeMessageHooks) {
        anchoredHookIds.add(hook.id);
      }
    }

    const toolCallId =
      message.messageType === MessageType.ToolCall
        ? message.toolCallId
        : undefined;
    if (!toolCallId) {
      mergedMessages.push(message);
    } else {
      const beforeHooks = hooksBeforeTool.get(toolCallId) ?? [];
      const afterHooks = hooksAfterTool.get(toolCallId) ?? [];
      mergedMessages.push(...beforeHooks, message, ...afterHooks);
      for (const hook of beforeHooks) {
        anchoredHookIds.add(hook.id);
      }
      for (const hook of afterHooks) {
        anchoredHookIds.add(hook.id);
      }
    }

    const nextSourceMessageId =
      index + 1 < protocolMessages.length
        ? getHistoryMessageSourceId(protocolMessages[index + 1])
        : undefined;
    if (sourceMessageId !== nextSourceMessageId) {
      const afterMessageHooks =
        standaloneHooksAfterMessage.get(sourceMessageId) ?? [];
      mergedMessages.push(...afterMessageHooks);
      for (const hook of afterMessageHooks) {
        anchoredHookIds.add(hook.id);
      }
    }
  }

  // Hooks without a visible parent retain their chronological position as
  // standalone rows. Any hooks newer than the current protocol tail remain at
  // the tail until a later protocol message arrives, at which point their
  // timestamp keeps that message append-only instead of inserting it before
  // an already-printed hook.
  mergedMessages.push(
    ...standaloneHooks.slice(standaloneHookIndex),
    ...orderedHookMessages.filter(
      (hook) => !anchoredHookIds.has(hook.id) && !standaloneHookIds.has(hook.id)
    )
  );

  return mergedMessages;
}

/**
 * Hook that reads centralized protocol display messages from the active
 * session's SSM and derives HistoryMessage[] suitable for the CLI MessageList.
 *
 * @param sessionId - The active session ID, or null if no session is active.
 * @returns HistoryMessage[] — empty array when sessionId is null or session not found.
 */
export function useSessionMessages(sessionId: string | null): HistoryMessage[] {
  const adapter = getTuiDaemonAdapter();
  const ssm = adapter.getSessionStateManager();
  const streamResponses = getSettingsService().getStreamAssistantResponses();
  // Chunk-level wakes are throttled in the subscription so the transcript
  // re-derives at a steady cadence instead of once per delta.
  const protocolMessages = useSessionDisplayMessages({
    ssm,
    sessionId,
    updateMode: streamResponses ? 'store-streaming' : 'store',
    streamingThrottleMs: streamResponses ? STREAMING_RENDER_INTERVAL_MS : 0,
  });
  const placementCacheRef = useRef<{
    sessionId: string | null;
    placements: Map<string, StandaloneHookPlacement>;
  }>({ sessionId, placements: new Map() });
  const projection = useMemo(() => {
    if (!sessionId) {
      return {
        messages: EMPTY_MESSAGES,
        placements: new Map<string, StandaloneHookPlacement>(),
      };
    }
    const previousPlacements =
      placementCacheRef.current.sessionId === sessionId
        ? placementCacheRef.current.placements
        : new Map<string, StandaloneHookPlacement>();
    const nextPlacements = new Map<string, StandaloneHookPlacement>();

    const mgr = ssm.getSessionManager(sessionId);
    const store = mgr?.getStore();
    const persistedHookProtocolMessages = protocolMessages.filter(
      isPersistedHookMessage
    );
    const conversationProtocolMessages = protocolMessages.filter(
      (message) => !isPersistedHookMessage(message)
    );
    const conversationMessageIds = new Set(
      conversationProtocolMessages.map((message) => message.id)
    );
    // A prompt the TUI has sent but the daemon has not echoed is an optimistic
    // row the store does not hold yet, shown after every stored row. Rows the
    // daemon writes before echoing it (a prompt hook's notice) slot above it
    // by seq, so the prompt waits in Dynamic until its own row replaces it:
    // committed first, each such row would force a transcript replay.
    const unconfirmedUserMessageIds = new Set(
      store === undefined
        ? []
        : conversationProtocolMessages
            .filter(
              (message) =>
                message.role === 'user' &&
                store.getMessage(message.id) === undefined
            )
            .map((message) => message.id)
    );
    const conversationUiMessages = deriveCliMessages(
      conversationProtocolMessages,
      {
        renderStreamingBlocks: streamResponses,
        renameNoun: isMissionV2OrchestratorSession(
          store?.getTags() ?? undefined
        )
          ? 'workstream'
          : 'session',
      }
    ).map((message) =>
      unconfirmedUserMessageIds.has(getHistoryMessageSourceId(message))
        ? { ...message, awaitsEarlierRows: true }
        : message
    );
    // Compaction pruning drops the summarized rows from the store, so the
    // store's cutoff is the only sign that history is hidden.
    const hiddenThroughMessageId = store?.getHiddenThroughMessageId() ?? null;
    const protocolUiMessages =
      hiddenThroughMessageId === null
        ? conversationUiMessages
        : [
            createHiddenHistoryIndicator(hiddenThroughMessageId),
            ...conversationUiMessages,
          ];
    const visibleProtocolSourceIds =
      getVisibleProtocolSourceIds(protocolUiMessages);
    // A row still streaming may not exist yet (empty first chunk), so a hook
    // anchored during that window could land on the wrong row. Placements
    // resolved against a streaming message stay uncached until it settles so
    // the final order depends only on the conversation, not chunk timing.
    const streamingSourceIds = new Set(
      conversationProtocolMessages
        .filter(
          (message) =>
            message.role === 'assistant' &&
            Array.isArray(message.content) &&
            (message.content as RuntimeContentBlock[]).some(
              (block) =>
                (block.type === MessageContentBlockType.Thinking ||
                  block.type === MessageContentBlockType.Text) &&
                block.isStreaming === true
            )
        )
        .map((message) => message.id)
    );
    const protocolMessageTimes = new Map(
      conversationProtocolMessages.map((message) => [
        message.id,
        message.createdAt,
      ])
    );
    const visibleProtocolMessages = conversationProtocolMessages.filter(
      (message) => visibleProtocolSourceIds.has(message.id)
    );
    const visibleUserMessages = visibleProtocolMessages.filter(
      (message) =>
        message.role === 'user' &&
        shouldBeVisibleToUI(message) &&
        (message.visibility ?? 'both') !== 'user_only'
    );
    const visibleAssistantMessages = visibleProtocolMessages.filter(
      (message) => message.role === 'assistant'
    );
    const visibleUserMessageIds = new Set(
      visibleUserMessages.map((message) => message.id)
    );
    const visibleMessagesByTurnRootId = new Map<
      string,
      typeof visibleProtocolMessages
    >();
    let currentTurnMessages: typeof visibleProtocolMessages | undefined;
    for (const message of visibleProtocolMessages) {
      if (visibleUserMessageIds.has(message.id)) {
        currentTurnMessages = [];
        visibleMessagesByTurnRootId.set(message.id, currentTurnMessages);
      }
      currentTurnMessages?.push(message);
    }
    // Turn membership is computed over all conversation messages (not just
    // visible ones) because an empty streaming row is hidden from the
    // projection yet still marks its turn as unsettled. Each streaming turn
    // records when its earliest streaming message was created.
    const streamingSinceByTurnRootId = new Map<string, number>();
    const turnRootBySourceId = new Map<string, string>();
    let currentTurnRootId: string | undefined;
    for (const message of conversationProtocolMessages) {
      if (visibleUserMessageIds.has(message.id)) {
        currentTurnRootId = message.id;
      }
      if (currentTurnRootId === undefined) {
        continue;
      }
      turnRootBySourceId.set(message.id, currentTurnRootId);
      if (streamingSourceIds.has(message.id)) {
        const streamingSince =
          streamingSinceByTurnRootId.get(currentTurnRootId);
        if (
          streamingSince === undefined ||
          message.createdAt < streamingSince
        ) {
          streamingSinceByTurnRootId.set(currentTurnRootId, message.createdAt);
        }
      }
    }
    const standaloneHookPlacements = new Map<string, StandaloneHookPlacement>();
    const hooksAwaitingEarlierRows = new Set<string>();
    const hookMessages: HistoryMessage[] = [];
    const recordPlacement = (
      hook: { hookId: string; createdAt: number },
      placement: StandaloneHookPlacement
    ): void => {
      standaloneHookPlacements.set(hook.hookId, placement);
      const turnRootId = turnRootBySourceId.get(placement.sourceMessageId);
      const streamingSince =
        turnRootId === undefined
          ? undefined
          : streamingSinceByTurnRootId.get(turnRootId);
      if (streamingSince === undefined) {
        nextPlacements.set(hook.hookId, placement);
      } else if (streamingSince <= hook.createdAt) {
        // A hidden streaming row older than the hook will settle BEFORE it in
        // display order, so the hook must not commit to Static until then.
        hooksAwaitingEarlierRows.add(hook.hookId);
      }
    };
    const placeStandaloneHook = (params: {
      hookId: string;
      hookEventName: HookEventName;
      hookToolCallId?: string;
      hookParentId?: string;
      createdAt: number;
    }): void => {
      if (params.hookToolCallId) {
        return;
      }
      // A startup hook has no parent, so its row is placed before the first
      // visible message on every derivation and takes no cached anchor: a
      // prompt hook's notice sorts above the prompt the row was anchored to,
      // and would land above a startup row that is already printed.
      const cachedPlacement =
        params.hookEventName === HookEventName.SessionStart &&
        !params.hookParentId
          ? undefined
          : previousPlacements.get(params.hookId);
      if (
        cachedPlacement &&
        visibleProtocolSourceIds.has(cachedPlacement.sourceMessageId)
      ) {
        recordPlacement(params, cachedPlacement);
        return;
      }
      if (visibleProtocolMessages.length === 0) {
        return;
      }
      let candidateMessages =
        params.hookEventName === HookEventName.UserPromptSubmit
          ? visibleUserMessages
          : params.hookEventName === HookEventName.Stop
            ? visibleAssistantMessages
            : visibleProtocolMessages;
      const hookParentId = params.hookParentId;
      if (hookParentId) {
        const turnMessages = visibleMessagesByTurnRootId.get(hookParentId);
        if (turnMessages) {
          candidateMessages =
            params.hookEventName === HookEventName.UserPromptSubmit
              ? turnMessages.filter((message) =>
                  visibleUserMessageIds.has(message.id)
                )
              : params.hookEventName === HookEventName.Stop
                ? turnMessages.filter((message) => message.role === 'assistant')
                : turnMessages;
        } else if (visibleProtocolSourceIds.has(hookParentId)) {
          recordPlacement(params, {
            sourceMessageId: hookParentId,
            position: 'after',
          });
          return;
        }
      }
      const sourceMessage =
        params.hookEventName === HookEventName.SessionStart
          ? candidateMessages[0]
          : (candidateMessages.findLast(
              (message) => message.createdAt <= params.createdAt
            ) ?? candidateMessages[0]);
      if (sourceMessage) {
        recordPlacement(params, {
          sourceMessageId: sourceMessage.id,
          position:
            params.hookEventName === HookEventName.SessionStart
              ? 'before'
              : 'after',
        });
      }
    };

    const persistedHookMessages = deriveCliMessages(
      persistedHookProtocolMessages
    );
    const persistedHooksById = new Map(
      persistedHookProtocolMessages.map((message) => [message.id, message])
    );
    for (const hookMessage of persistedHookMessages) {
      const persistedHook = persistedHooksById.get(hookMessage.id);
      if (
        !persistedHook ||
        !isHookVisible(
          persistedHook,
          visibleProtocolSourceIds,
          conversationMessageIds
        )
      ) {
        continue;
      }
      hookMessages.push(hookMessage);
      placeStandaloneHook({
        hookId: hookMessage.id,
        hookEventName: persistedHook.hookEventName as HookEventName,
        hookToolCallId: hookMessage.hookToolCallId,
        hookParentId: persistedHook.hookParentId,
        createdAt: hookMessage.startTime ?? persistedHook.createdAt,
      });
    }

    const persistedHookIds = new Set(
      persistedHookProtocolMessages.map((message) => message.id)
    );
    for (const hook of store?.getHookExecutions() ?? []) {
      const hookMessage =
        !persistedHookIds.has(hook.hookId) &&
        isHookExecutionData(hook) &&
        isHookVisible(hook, visibleProtocolSourceIds, conversationMessageIds)
          ? hookExecutionToHistoryMessage(hook)
          : undefined;
      if (hookMessage) {
        hookMessages.push(hookMessage);
        placeStandaloneHook({
          hookId: hook.hookId,
          hookEventName: hook.hookEventName as HookEventName,
          hookToolCallId: hook.hookToolCallId,
          hookParentId: hook.hookParentId,
          createdAt: hook.createdAt,
        });
      }
    }
    const result = mergeHooksIntoProtocolOrder(
      protocolUiMessages,
      hookMessages.map((hook) =>
        hooksAwaitingEarlierRows.has(hook.id)
          ? { ...hook, awaitsEarlierRows: true }
          : hook
      ),
      standaloneHookPlacements,
      (message) => protocolMessageTimes.get(getHistoryMessageSourceId(message))
    );

    if (store) {
      for (const msg of result) {
        if (msg.messageType === MessageType.ToolCall && msg.toolCallId) {
          const updates = store.getUpdates(msg.toolCallId);
          if (updates.length > 0) {
            msg.progressUpdates = updates;
          }
          msg.toolExecutionPhase ??= store.getToolExecutionPhase(
            msg.toolCallId
          );
        }
      }
    }

    return {
      messages: result,
      placements: nextPlacements,
    };
  }, [protocolMessages, sessionId, ssm, streamResponses]);

  useEffect(() => {
    placementCacheRef.current = {
      sessionId,
      placements: projection.placements,
    };
  }, [projection.placements, sessionId]);

  return projection.messages;
}
