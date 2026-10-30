import { resolveSignatureRecoveryRawAnchorIndex } from '@factory/droid-core/llms/client/message-preparation';
import {
  FactoryDroidMessage,
  MessageContentBlockType,
  MessageRole,
  serializeConversation,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import { logException, logInfo } from '@factory/logging';
import {
  approxTokensFromChars,
  usesNeutralTranscriptSerialization,
} from '@factory/utils/llm';

import { isMcpAuthReminder } from '@/exec/mcpStatusHandler';
import {
  attachExistingSummary,
  injectedSummary,
  isInjectedSummaryMessage,
} from '@/hooks/compaction/CompactionManager';
import { CompactionSummaryKind } from '@/hooks/compaction/enums';
import {
  prepareRetainedLists,
  stripLegacySkillsBlocks,
} from '@/hooks/compaction/retention';
import { toLastSummaryMeta } from '@/hooks/compaction/summaryMeta';
import type { LastSummaryMeta } from '@/hooks/compaction/types';
import { getEffectiveToolExecutionMode } from '@/repl/settings';
import { projectScriptRunsAsDirectToolCalls } from '@/repl/toolExecutionMode';
import { getSessionService } from '@/services/SessionService';
import { markPendingCompactionRosterAnnouncement } from '@/services/task-invocations/compactionContext';
import { isConnectivityReminder } from '@/tools/executors/client/connectors/format';
import { sanitizeSystemRemindersForCompaction } from '@/utils/dynamicContextReminderSanitizer';
import { getSystemInfo, isSupersedableReminder } from '@/utils/systemInfo';
import { SystemInfo } from '@/utils/types';

type SessionService = ReturnType<
  typeof import('@/services/SessionService').getSessionService
>;

// Returns last summary meta. If there is no anchor message, returns anchorIndex = -1 (inject at start at load time).
export async function getLatestSummaryMetaFromSession(
  sessionService: SessionService,
  sessionId?: string
): Promise<LastSummaryMeta | undefined> {
  const latest = await sessionService.loadLatestCompactionSummary(sessionId);
  if (!latest) return undefined;
  return toLastSummaryMeta(latest);
}

/**
 * Whether the latest compaction summary already covers all of `messages`,
 * i.e. its anchor is the final entry. Resolved through `anchorId`, not the
 * stored index: callers pass collapsed/filtered views, so a stale
 * `anchorIndex` reads "anchored" too early — skipping a provider-switch
 * serialization that should have run. An anchor id absent from `messages`
 * returns false (serializing again is redundant, skipping is not); the index
 * fallback only serves legacy summaries persisted before anchor ids existed.
 */
export function isAnchoredAtLastMessage(
  lastSummary: LastSummaryMeta | undefined,
  messages: readonly Pick<FactoryDroidMessage, 'id'>[]
): boolean {
  if (!lastSummary) return false;
  if (messages.length === 0) return false;
  if (lastSummary.anchorId) {
    return messages[messages.length - 1]?.id === lastSummary.anchorId;
  }
  return lastSummary.anchorIndex >= messages.length - 1;
}

export function splitProviderSwitchHistoryForActiveTurn(
  messages: FactoryDroidMessage[]
): {
  serializablePrefix: FactoryDroidMessage[];
  liveSuffix: FactoryDroidMessage[];
} {
  let suffixStart = messages.length;
  while (
    suffixStart > 0 &&
    messages[suffixStart - 1]?.role === MessageRole.User
  ) {
    suffixStart--;
  }

  return {
    serializablePrefix: messages.slice(0, suffixStart),
    liveSuffix: messages.slice(suffixStart),
  };
}

/**
 * Remove per-turn live-state reminder blocks (connector connectivity, MCP
 * auth status) before serializing a provider-switch summary. These reminders
 * are re-injected fresh every turn; once baked into the summary string they
 * would outlive the state they describe, unreachable by the request-assembly
 * prune.
 */
function stripPerTurnStatusReminderBlocks(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  const result: FactoryDroidMessage[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) {
      result.push(message);
      continue;
    }
    const filtered = message.content.filter(
      (block) =>
        !(
          block.type === MessageContentBlockType.Text &&
          (isConnectivityReminder(block.text) || isMcpAuthReminder(block.text))
        )
    );
    if (filtered.length === message.content.length) {
      result.push(message);
    } else if (filtered.length > 0) {
      result.push({ ...message, content: filtered });
    }
  }
  return result;
}

function stripInitialUserSnapshotRemindersFromMessages(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  // The snapshots do not necessarily live in messages[0]: SessionStart /
  // UserPromptSubmit hook context messages are enqueued ahead of the
  // session-start context message, so scan the whole leading pre-assistant
  // run. Within a message they are not necessarily the leading blocks
  // either — turn-start assembly pushes the date and skills reminders into
  // the same context message ahead of them. Every supersedable family
  // (environment block, workspace state) is stripped because the frozen
  // summary snapshot re-renders all of them inline.
  const leading: FactoryDroidMessage[] = [];
  let suffixStart = 0;
  for (; suffixStart < messages.length; suffixStart++) {
    const message = messages[suffixStart];
    if (message.role !== MessageRole.User) break;
    if (!Array.isArray(message.content)) {
      leading.push(message);
      continue;
    }
    const nextContent = message.content.filter(
      (block) =>
        !(
          block.type === MessageContentBlockType.Text &&
          isSupersedableReminder(block.text)
        )
    );
    if (nextContent.length === message.content.length) {
      leading.push(message);
    } else if (nextContent.length > 0) {
      leading.push({ ...message, content: nextContent });
    }
    // A message emptied by the strip is dropped entirely.
  }
  return [...leading, ...messages.slice(suffixStart)];
}

/**
 * The previous summary as a serialized transcript should carry it: without
 * its code-built lists or a legacy skills block in its text, because the new
 * boundary renders its own lists after the transcript.
 */
function summaryForTranscript(summary: LastSummaryMeta): LastSummaryMeta {
  return {
    ...summary,
    text: stripLegacySkillsBlocks(summary.text),
    retainedSkills: undefined,
    retainedImages: undefined,
  };
}

/**
 * Creates a serialized context for provider switch without calling an LLM.
 * This instantly converts the conversation to a text summary that can be
 * injected as context for the new provider. Natural compaction will handle
 * any context limit issues after the switch.
 */
export async function serializeAndPersistForProviderSwitch(
  sessionService: SessionService,
  params: {
    sessionId: string;
    messages: FactoryDroidMessage[];
    /** Raw transcript retaining visibility for pre-prefix reminder ids. */
    unfilteredMessages?: FactoryDroidMessage[];
    /**
     * Model the session is switching TO. Must be passed explicitly: on the
     * `/model` switch path the session still reports the OLD model while
     * this serialization runs, and the serialized transcript is consumed by
     * the destination model's provider (and its refusal classifiers).
     */
    destinationModelId: string;
    /**
     * Tool execution mode the destination model runs with. Defaults to the
     * mode the session resolves for `destinationModelId`; a switch inside a
     * turn passes the turn's mode, which stays fixed until the turn ends.
     */
    toolExecutionMode?: ToolExecutionMode;
  }
): Promise<LastSummaryMeta | undefined> {
  const { sessionId, messages, destinationModelId, unfilteredMessages } =
    params;
  if (messages.length === 0) return undefined;

  // `modelId` = destination (consumer of the serialized transcript);
  // `previousModelId` = the session's model when serialization ran. On the
  // `/model` switch path the session still reports the old model here.
  const currentModelId = getSessionService().getModel();
  const isByok = destinationModelId.startsWith('custom:').toString();

  const startTime = performance.now();
  logInfo('[Compaction] Serializing conversation for provider switch', {
    type: 'provider_switch',
    state: 'start',
    source: 'providerSwitchUtils',
    count: messages.length,
    modelId: destinationModelId,
    previousModelId: currentModelId,
    isByok,
    sessionId,
  });

  // Capture system info
  let systemInfo: SystemInfo | undefined;
  try {
    systemInfo = await getSystemInfo();
  } catch (e) {
    logException(e, '[Compaction] Provider switch failed to fetch system info');
  }

  // Serialize the conversation without calling the LLM.
  // To match how we build main LLM calls, we only serialize:
  //   (latest compaction summary) + (messages after that summary's anchor).
  // We respect ANY compaction boundary (LLM summary or prior provider-switch
  // serialization) to avoid re-serializing the entire history.
  const latestEvent =
    await sessionService.loadLatestCompactionSummary(sessionId);
  const latest = latestEvent ? toLastSummaryMeta(latestEvent) : undefined;

  // The first user message usually carries the environment and workspace-state
  // snapshots that we also reinject after the serialized transcript; strip
  // those initial snapshots to avoid duplication.
  const sanitizedMessages = systemInfo
    ? stripInitialUserSnapshotRemindersFromMessages(messages)
    : messages;

  const messagesWithSummary = latest
    ? attachExistingSummary({
        messages: sanitizedMessages,
        lastSummary: {
          ...summaryForTranscript(latest),
          // Do not include system info from prior summary either to avoid
          // duplication. Both forms must be cleared: the rendered text wins
          // over the raw snapshot in injectedSummary.
          systemInfo: undefined,
          systemInfoText: undefined,
        },
      })
    : sanitizedMessages;

  const retainedLists = await prepareRetainedLists({
    sessionService,
    sessionId,
    messages: unfilteredMessages ?? messages,
  });

  // The serialized transcript is frozen, so show Script runs the way the
  // destination model will see live history.
  const toolExecutionMode =
    params.toolExecutionMode ??
    getEffectiveToolExecutionMode(
      getSessionService().resolveToolExecutionModeForModel(destinationModelId)
    );
  const messagesForDestination =
    toolExecutionMode === ToolExecutionMode.DirectOnly
      ? [
          ...projectScriptRunsAsDirectToolCalls(messagesWithSummary, {
            omitNestedSourceRows: true,
          }),
        ]
      : messagesWithSummary;

  // Strip transient connectivity reminders after the summary boundary is
  // attached so a stale snapshot is never baked into the summary
  const messagesToSerialize = sanitizeSystemRemindersForCompaction(
    stripPerTurnStatusReminderBlocks(messagesForDestination),
    unfilteredMessages
  );

  // This serialization becomes the first context the destination provider
  // sees, so its transcript dialect must be safe for that provider's
  // classifiers.
  const serializedText = serializeConversation(messagesToSerialize, {
    neutralLabels: usesNeutralTranscriptSerialization(destinationModelId),
  });
  const serializedTokens = approxTokensFromChars(serializedText.length);

  // Anchor at the last message
  const anchorIndex = messages.length - 1;
  const anchorId = messages[anchorIndex]?.id;

  // Save as a compaction summary
  const { id, systemInfoText } = sessionService.saveCompactionSummary({
    summaryText: serializedText,
    summaryTokens: serializedTokens,
    summaryKind: CompactionSummaryKind.ProviderSwitchSerialization,
    anchorMessage: {
      id: anchorId,
      index: anchorIndex,
    },
    removedCount: messages.length,
    systemInfo,
    retainedLists,
  });

  // Reminder sanitization replaces the active-subagents roster with the
  // omission placeholder inside the serialized text, and the anchor leaves no
  // suffix holding the original, so the boundary owes a fresh announcement.
  markPendingCompactionRosterAnnouncement(sessionId, id);

  const durationMs = performance.now() - startTime;
  logInfo('[Compaction] Provider switch serialization complete', {
    type: 'provider_switch',
    state: 'end',
    source: 'providerSwitchUtils',
    succeeded: true,
    durationMs,
    count: messages.length,
    serializedTokens,
    modelId: destinationModelId,
    previousModelId: currentModelId,
    isByok,
  });

  return {
    id,
    text: serializedText,
    anchorId,
    anchorIndex,
    tokens: serializedTokens,
    removedCount: messages.length,
    systemInfo,
    systemInfoText,
    summaryKind: CompactionSummaryKind.ProviderSwitchSerialization,
    ...retainedLists,
  };
}

/**
 * Persists a recovery serialization boundary after a successful thinking
 * signature retry. The cleaned view (with bad signatures already stripped)
 * is serialized and saved as a compaction summary so subsequent turns
 * load the clean boundary instead of the corrupted JSONL history.
 *
 * Takes the already-cleaned historyWithSummary (which has any prior
 * compaction summary attached and head-truncated) rather than re-loading
 * and re-attaching summaries internally.
 */
export async function serializeForSignatureRecovery(
  sessionService: SessionService,
  params: {
    sessionId: string;
    cleanedHistoryWithSummary: FactoryDroidMessage[];
    unfilteredMessages?: FactoryDroidMessage[];
    /** Full history, including rows the model does not see. */
    fullHistory: FactoryDroidMessage[];
    /** The summary attached to `cleanedHistoryWithSummary`, if any. */
    lastSummary: LastSummaryMeta | undefined;
    rawHistoryLength: number;
    anchorId: string | undefined;
  }
): Promise<LastSummaryMeta | undefined> {
  const {
    sessionId,
    cleanedHistoryWithSummary,
    unfilteredMessages,
    fullHistory,
    lastSummary,
    rawHistoryLength,
    anchorId,
  } = params;
  if (cleanedHistoryWithSummary.length === 0) return undefined;

  const retainedLists = await prepareRetainedLists({
    sessionService,
    sessionId,
    messages: fullHistory,
    fallback: lastSummary,
  });

  // The attached summary is rebuilt from `lastSummary` rather than edited, so
  // the transcript cannot keep lists the new boundary renders after it.
  const history = lastSummary
    ? cleanedHistoryWithSummary.map((message) =>
        isInjectedSummaryMessage(message)
          ? injectedSummary(summaryForTranscript(lastSummary))
          : message
      )
    : cleanedHistoryWithSummary;

  // Recovery keeps the session on its current model, so that model is also
  // the consumer of this serialized boundary.
  const serializedText = serializeConversation(
    sanitizeSystemRemindersForCompaction(
      stripPerTurnStatusReminderBlocks(history),
      unfilteredMessages
    ),
    {
      neutralLabels: usesNeutralTranscriptSerialization(
        sessionService.getModel()
      ),
    }
  );
  const serializedTokens = approxTokensFromChars(serializedText.length);
  const anchorIndex = rawHistoryLength - 1;

  const { id } = sessionService.saveCompactionSummary({
    summaryText: serializedText,
    summaryTokens: serializedTokens,
    summaryKind: CompactionSummaryKind.ProviderSwitchSerialization,
    anchorMessage: {
      id: anchorId,
      index: anchorIndex,
    },
    removedCount: rawHistoryLength,
    retainedLists,
  });

  // Same sanitization as the provider-switch path: the roster this boundary
  // serializes away has to be announced again against the new summary.
  markPendingCompactionRosterAnnouncement(sessionId, id);

  logInfo('[Compaction] Persisted signature recovery serialization boundary', {
    type: 'signature_recovery',
    source: 'providerSwitchUtils',
    count: cleanedHistoryWithSummary.length,
    serializedTokens,
    adjustedIndex: anchorIndex,
  });

  return {
    id,
    text: serializedText,
    anchorId,
    anchorIndex,
    tokens: serializedTokens,
    removedCount: rawHistoryLength,
    summaryKind: CompactionSummaryKind.ProviderSwitchSerialization,
    ...retainedLists,
  };
}

export function persistSignatureRecoveryBoundary(
  sessionService: SessionService,
  params: {
    sessionId: string;
    rawHistory: FactoryDroidMessage[];
    /** Full history, including rows the model does not see. */
    fullHistory: FactoryDroidMessage[];
    cleanedHistoryWithSummary: FactoryDroidMessage[];
    lastStrippedMessageIndex: number | undefined;
    lastSummary: LastSummaryMeta | undefined;
  }
): Promise<LastSummaryMeta | undefined> {
  const {
    sessionId,
    rawHistory,
    fullHistory,
    cleanedHistoryWithSummary,
    lastStrippedMessageIndex,
    lastSummary,
  } = params;
  const rawAnchorIndex = resolveSignatureRecoveryRawAnchorIndex({
    rawHistory,
    cleanedHistoryWithSummary,
    lastStrippedMessageIndex,
    lastSummary,
  });
  const anchorIndex = rawAnchorIndex ?? rawHistory.length - 1;
  const lastMsg = rawHistory[anchorIndex];

  return serializeForSignatureRecovery(sessionService, {
    sessionId,
    cleanedHistoryWithSummary:
      lastStrippedMessageIndex !== undefined
        ? cleanedHistoryWithSummary.slice(0, lastStrippedMessageIndex + 1)
        : cleanedHistoryWithSummary,
    unfilteredMessages: rawHistory,
    fullHistory,
    lastSummary,
    rawHistoryLength: anchorIndex + 1,
    anchorId: lastMsg?.id,
  });
}
