import { countImagesInMessage } from '@factory/droid-core/llms/client/image-limits';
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
  resolveModelId,
  usesNeutralTranscriptSerialization,
} from '@factory/utils/llm';
import { shouldBeVisibleToLLM } from '@factory/utils/messages';
import {
  buildCustomModelId,
  findCustomModel,
  resolveEffectiveModelId,
} from '@factory/utils/models';

import { isMcpAuthReminder } from '@/exec/mcpAuthReminder';
import {
  attachExistingSummary,
  attachedSummaryMessage,
  isInjectedSummaryMessage,
  resolveSummarySuffixStart,
  summaryAnchorIndices,
} from '@/hooks/compaction/CompactionManager';
import { CompactionSummaryKind } from '@/hooks/compaction/enums';
import {
  prepareRetainedLists,
  stripLegacySkillsBlocks,
} from '@/hooks/compaction/retention';
import {
  prepareCompactionSummary,
  toLastSummaryMeta,
} from '@/hooks/compaction/summaryMeta';
import type { LastSummaryMeta } from '@/hooks/compaction/types';
import { modelSupportsImages } from '@/models/config';
import { getEffectiveToolExecutionMode } from '@/repl/settings';
import { projectScriptRunsAsDirectToolCalls } from '@/repl/toolExecutionMode';
import {
  anchorSummaryInRequestHistory,
  findRequestAnchor,
  isSentInRequest,
  projectRequestHistory,
} from '@/services/requestHistory';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { markPendingCompactionRosterAnnouncement } from '@/services/task-invocations/compactionContext';
import { isConnectivityReminder } from '@/tools/executors/client/connectors/format';
import { sanitizeSystemRemindersForCompaction } from '@/utils/dynamicContextReminderSanitizer';
import { resolveActiveModel } from '@/utils/modelUtils';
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
 * Whether the latest compaction summary already covers every row the next
 * request would send for `messages`, i.e. its anchor is
 * {@link findRequestAnchor}'s. Resolved through `anchorId`, not the stored
 * index: callers pass collapsed/filtered views, so a stale `anchorIndex`
 * reads "anchored" too early — skipping a provider-switch serialization that
 * should have run. A different anchor id returns false (serializing again is
 * redundant, skipping is not); the index fallback only serves legacy
 * summaries persisted before anchor ids existed. `toolExecutionMode` must be
 * the mode of the serialization this check guards: the request history, and
 * so the anchor, differs between modes.
 */
export function isAnchoredAtLastMessage(
  lastSummary: LastSummaryMeta | undefined,
  messages: readonly FactoryDroidMessage[],
  toolExecutionMode: ToolExecutionMode
): boolean {
  if (!lastSummary) return false;
  if (messages.length === 0) return false;
  if (lastSummary.anchorId) {
    return (
      findRequestAnchor(messages, toolExecutionMode)?.id ===
      lastSummary.anchorId
    );
  }
  return lastSummary.anchorIndex >= messages.length - 1;
}

/** The tool execution mode `destinationModelId` will run with in this session. */
export function resolveDestinationToolExecutionMode(
  destinationModelId: string
): ToolExecutionMode {
  return getEffectiveToolExecutionMode(
    getSessionService().resolveToolExecutionModeForModel(destinationModelId)
  );
}

/**
 * Whether moving from `writerId` (the history's writer; unknown when none)
 * to `modelId` loses an image the history after `lastSummary` would send:
 * the writer reads images and `modelId` cannot. What it is sent: a DirectOnly
 * request also carries images a Script run kept in its hidden nested rows,
 * and a summary anchored on a row the projection drops moves to one it keeps.
 */
export function hasUnreadableRetainedImages(
  messages: readonly FactoryDroidMessage[],
  lastSummary: LastSummaryMeta | undefined,
  writerId: string | undefined,
  modelId: string
): boolean {
  if (
    writerId === modelId ||
    (writerId !== undefined && !modelSupportsImages(writerId)) ||
    modelSupportsImages(modelId) ||
    !messages.some((message) => countImagesInMessage(message) > 0)
  ) {
    return false;
  }
  const mode = resolveDestinationToolExecutionMode(modelId);
  const request = projectRequestHistory(messages, mode);
  const summary =
    lastSummary &&
    anchorSummaryInRequestHistory(lastSummary, messages, mode, request);
  return request
    .slice(resolveSummarySuffixStart(request, summary))
    .some((message) => countImagesInMessage(message) > 0);
}

/** Stands in for a reply's model that no longer resolves; it matches no API. */
const UNRESOLVED_REPLY_MODEL = 'unknown';

/**
 * The model whose format the history after `lastSummary` is in: the one that
 * wrote the newest reply past it that requests carry (an alias reads as its current
 * id; replies that record no model are skipped). One that no longer resolves
 * (a custom id no configured model carries, an unknown id) reads as `'unknown'`,
 * which matches no API and keeps its raw id out of logs.
 */
export function findHistoryWriter(
  messages: readonly FactoryDroidMessage[],
  lastSummary: LastSummaryMeta | null | undefined
): string | undefined {
  const start = resolveSummarySuffixStart(messages, lastSummary);
  let modelId: string | undefined;
  for (let i = messages.length - 1; i >= start && !modelId; i--) {
    const message = messages[i]!;
    if (message.role === MessageRole.Assistant && isSentInRequest(message))
      modelId = message.modelId;
  }
  if (modelId === undefined) return undefined;
  // Only the same model, under its id or its former position id; never a
  // sibling found by display or model name.
  const custom = findCustomModel(
    modelId,
    getSettingsService().getCustomModels()
  );
  return custom &&
    (custom.id === modelId ||
      buildCustomModelId(custom.displayName, custom.index) === modelId)
    ? modelId
    : (resolveModelId(modelId) ?? UNRESOLVED_REPLY_MODEL);
}

/** The writer for the next request; `'unknown'` (converts) when history
 * another model wrote, or no reply yet, holds an image the active model
 * cannot read. */
export function findRequestWriter(
  messages: readonly FactoryDroidMessage[],
  lastSummary: LastSummaryMeta | undefined
): string | undefined {
  const writer = findHistoryWriter(messages, lastSummary);
  // A reply that records no model (older transcripts) is not a lost writer:
  // its history stays, as before replies recorded their model.
  if (
    writer === undefined &&
    messages
      .slice(resolveSummarySuffixStart(messages, lastSummary))
      .some(
        (message) =>
          message.role === MessageRole.Assistant && isSentInRequest(message)
      )
  ) {
    return undefined;
  }
  const target = resolveActiveModel(getSessionService());
  return hasUnreadableRetainedImages(messages, lastSummary, writer, target)
    ? UNRESOLVED_REPLY_MODEL
    : writer;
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
    retainedSpec: undefined,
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
     * Tool execution mode the destination model runs with. Defaults to
     * {@link resolveDestinationToolExecutionMode}; a switch inside a turn
     * passes the turn's mode, which stays fixed until the turn ends.
     */
    toolExecutionMode?: ToolExecutionMode;
  }
): Promise<LastSummaryMeta | undefined> {
  const { sessionId, messages, destinationModelId, unfilteredMessages } =
    params;
  // The serialized transcript is frozen, so show Script runs the way the
  // destination model will see live history.
  const toolExecutionMode =
    params.toolExecutionMode ??
    resolveDestinationToolExecutionMode(destinationModelId);
  const anchor = findRequestAnchor(messages, toolExecutionMode);
  if (!anchor) return undefined;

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
  const stored = latestEvent ? toLastSummaryMeta(latestEvent) : undefined;

  // The first user message usually carries the environment and workspace-state
  // snapshots that we also reinject after the serialized transcript; strip
  // those initial snapshots to avoid duplication.
  const sanitizedMessages = systemInfo
    ? stripInitialUserSnapshotRemindersFromMessages(messages)
    : messages;

  // Cut at the previous boundary in the view the destination model sees, as
  // request assembly does: a Script batch the stored rows place before that
  // boundary can be shown after it.
  const modelView =
    toolExecutionMode === ToolExecutionMode.DirectOnly
      ? [
          ...projectScriptRunsAsDirectToolCalls(sanitizedMessages, {
            omitNestedSourceRows: true,
          }),
        ]
      : sanitizedMessages;
  // That view can lack a stored anchor the transcript holds.
  const latest =
    stored && !modelView.some((message) => message.id === stored.anchorId)
      ? anchorSummaryInRequestHistory(
          stored,
          unfilteredMessages ?? messages,
          toolExecutionMode
        )
      : stored;

  const messagesWithSummary = latest
    ? attachExistingSummary({
        messages: modelView,
        lastSummary: {
          ...summaryForTranscript(latest),
          // Do not include system info from prior summary either to avoid
          // duplication. Both forms must be cleared: the rendered text wins
          // over the raw snapshot in injectedSummary.
          systemInfo: undefined,
          systemInfoText: undefined,
        },
      })
    : modelView;

  const retainedLists = await prepareRetainedLists({
    sessionService,
    sessionId,
    messages: unfilteredMessages ?? messages,
  });

  // Strip transient connectivity reminders after the summary boundary is
  // attached so a stale snapshot is never baked into the summary
  const messagesToSerialize = sanitizeSystemRemindersForCompaction(
    stripPerTurnStatusReminderBlocks(messagesWithSummary),
    unfilteredMessages
  )
    // Text only the user sees is never sent to a model, so it is not
    // written for one. A user-only row that holds a tool call or a result
    // stays: a Script run's nested rows are stored that way, and so is the
    // record of a call settled without running, which a request sends as
    // that call's result.
    .filter(
      (message) =>
        shouldBeVisibleToLLM(message) ||
        message.content.some(
          (block) =>
            block.type === MessageContentBlockType.ToolUse ||
            block.type === MessageContentBlockType.ToolResult
        )
    );

  // This serialization becomes the first context the destination provider
  // sees, so its transcript dialect must be safe for that provider's
  // classifiers.
  const serializedText = serializeConversation(messagesToSerialize, {
    neutralLabels: usesNeutralTranscriptSerialization(
      resolveEffectiveModelId(
        destinationModelId,
        getSettingsService().getCustomModels()
      )
    ),
  });
  const serializedTokens = approxTokensFromChars(serializedText.length);

  const { id: anchorId, index: anchorIndex } = anchor;

  // Save as a compaction summary
  const commitSummary = await prepareCompactionSummary({
    sessionService,
    sessionId,
    workingTokenLimit:
      getSettingsService().getCompactionTokenLimitForModel(destinationModelId),
    history: unfilteredMessages ?? messages,
    previousSummary: stored,
  });
  const saved = commitSummary({
    summaryText: serializedText,
    summaryTokens: serializedTokens,
    summaryKind: CompactionSummaryKind.ProviderSwitchSerialization,
    anchorMessage: {
      id: anchorId,
      index: anchorIndex,
    },
    removedCount: anchor.sentCount,
    systemInfo,
    retainedLists,
  });

  // Reminder sanitization replaces the active-subagents roster with the
  // omission placeholder inside the serialized text, and the anchor leaves no
  // suffix holding the original, so the boundary owes a fresh announcement.
  markPendingCompactionRosterAnnouncement(sessionId, saved.id);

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

  return saved;
}

/**
 * Persists a recovery serialization boundary for a thinking signature error.
 * Recovery saves it before the retry is sent, whenever stripping removed a
 * block, so it stays whether or not the retry succeeds. The cleaned view (with
 * every signed payload already stripped) is serialized and saved as a
 * compaction summary so subsequent turns load the clean boundary instead of
 * the corrupted JSONL history.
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
          ? attachedSummaryMessage(summaryForTranscript(lastSummary))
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
        resolveEffectiveModelId(
          sessionService.getModel(),
          getSettingsService().getCustomModels()
        )
      ),
    }
  );
  const serializedTokens = approxTokensFromChars(serializedText.length);
  const anchorIndex = rawHistoryLength - 1;

  const commitSummary = await prepareCompactionSummary({
    sessionService,
    sessionId,
    workingTokenLimit: getSettingsService().getCompactionTokenLimitForModel(
      sessionService.getModel()
    ),
    history: fullHistory,
    previousSummary: lastSummary,
  });
  const saved = commitSummary({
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
  markPendingCompactionRosterAnnouncement(sessionId, saved.id);

  logInfo('[Compaction] Persisted signature recovery serialization boundary', {
    type: 'signature_recovery',
    source: 'providerSwitchUtils',
    count: cleanedHistoryWithSummary.length,
    serializedTokens,
    adjustedIndex: anchorIndex,
  });

  return saved;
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
  // A stored result can be followed by synthetic Script batches. Close over
  // every result/synthetic run reattachment would skip, without changing the reader.
  let lastSerializedMessageIndex = lastStrippedMessageIndex;
  if (lastSerializedMessageIndex !== undefined) {
    while (true) {
      const next: number =
        resolveSummarySuffixStart(cleanedHistoryWithSummary, {
          anchorIndex: lastSerializedMessageIndex,
        }) - 1;
      if (next <= lastSerializedMessageIndex) break;
      lastSerializedMessageIndex = next;
    }
  }
  // Synthetic rows serialize with their preceding stored row, never as a raw anchor.
  const lastStoredMessageIndex =
    lastSerializedMessageIndex === undefined
      ? undefined
      : summaryAnchorIndices(cleanedHistoryWithSummary)[
          lastSerializedMessageIndex
        ];
  const rawAnchorIndex = resolveSignatureRecoveryRawAnchorIndex({
    rawHistory,
    cleanedHistoryWithSummary,
    lastStrippedMessageIndex: lastStoredMessageIndex,
    lastSummary,
  });
  const anchorIndex = rawAnchorIndex ?? rawHistory.length - 1;
  const lastMsg = rawHistory[anchorIndex];

  return serializeForSignatureRecovery(sessionService, {
    sessionId,
    cleanedHistoryWithSummary:
      lastSerializedMessageIndex !== undefined
        ? cleanedHistoryWithSummary.slice(0, lastSerializedMessageIndex + 1)
        : cleanedHistoryWithSummary,
    unfilteredMessages: rawHistory,
    fullHistory,
    lastSummary,
    rawHistoryLength: anchorIndex + 1,
    anchorId: lastMsg?.id,
  });
}
