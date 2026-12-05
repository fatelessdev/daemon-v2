import { extractEmptyResponseTelemetry } from '@factory/droid-core/llms/errors';
import {
  FactoryDroidMessage,
  MessageContentBlockType,
  MessageRole,
  systemNoticeMarker,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { hasMissionV2SessionTag } from '@factory/utils/session';

import { CompactionReason } from '@/core/enums';
import { restartSessionCompressAccrual } from '@/core/sessionCompress';
import { compactAnchoredAtLastMessage } from '@/hooks/compaction/CompactionManager';
import { CompactionSummaryKind } from '@/hooks/compaction/enums';
import {
  prepareCompactionSummary,
  toLastSummaryMeta,
} from '@/hooks/compaction/summaryMeta';
import type {
  CompactResult,
  SharedCopyCompactionState,
} from '@/hooks/compaction/types';
import { getDiskAdmission } from '@/runtime/agent/DiskAdmission';
import { getConversationStateManager } from '@/services/ConversationStateManager';
import { getLocalSignalsService } from '@/services/LocalSignalsService';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { markPendingCompactionRosterAnnouncement } from '@/services/task-invocations/compactionContext';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import {
  buildCompactionNotice,
  persistCompactionSessionStartContext,
} from '@/utils/messages/persistSystem';
import type { SystemInfo } from '@/utils/types';
import { deriveUiRenderCutoffMessageId } from '@/utils/uiRenderCutoff';
import { generateUUID } from '@/utils/uuid';

type SummarizeFn = ReturnType<typeof import('./Summarizer').createSummarizer>;

type ManualCompactionParams = {
  sessionId: string;
  messages: FactoryDroidMessage[];
  summarize: SummarizeFn;
  systemInfo?: SystemInfo;
  signal?: AbortSignal;
  customInstructions?: string;
  /** Throws to refuse a handoff before its successor is written. */
  beforePersist?: () => void;
};

type ManualCompactionResult = {
  newSessionId: string;
  compactionSummaryId: string;
  removedCount: number;
  hiddenThroughMessageId: string | null;
};

type ManualSummary<Prepared> = {
  result: CompactResult & { newSummaryText: string };
  prepared: Prepared;
  latest: ReturnType<typeof toLastSummaryMeta> | undefined;
  logSucceeded: (removedCount: number) => void;
};

/**
 * Summarizes `messages` the way `/compress` (`current`) and `/handoff`
 * (`handoff`) do, persisting nothing; `refused` when a PreCompact hook
 * refused it, null when the model produced no usable summary. `prepare`
 * runs only for a usable summary, before the last abort check, so a caller's
 * commit after this returns needs no await, and a Stop beats a refusal.
 */
async function summarizeManually<Prepared>(
  params: ManualCompactionParams,
  destination: 'current' | 'handoff',
  prepare: (
    latest: ReturnType<typeof toLastSummaryMeta> | undefined
  ) => Promise<Prepared>
): Promise<ManualSummary<Prepared> | 'refused' | null> {
  const {
    sessionId,
    messages,
    summarize,
    systemInfo,
    signal,
    customInstructions,
  } = params;
  const sessionService = getSessionService();
  const latestEvent =
    await sessionService.loadLatestLlmCompactionSummary(sessionId);
  const latest = latestEvent ? toLastSummaryMeta(latestEvent) : undefined;

  const modelId = sessionService.getModel();
  const isByok = modelId ? modelId.startsWith('custom:').toString() : 'false';

  const startTime = performance.now();
  logInfo('[Compaction] Start (manual)', {
    type: 'compaction',
    state: 'start',
    reason: CompactionReason.Manual,
    source: 'jsonrpc',
    modelId,
    isByok,
  });

  let summarized:
    | Omit<ManualSummary<Prepared>, 'latest' | 'logSucceeded'>
    | 'refused'
    | null = null;
  try {
    const result = await compactAnchoredAtLastMessage({
      messages,
      sessionId,
      summarize,
      trigger: 'manual',
      lastSummary: latest,
      signal,
      systemInfo,
      customInstructions,
    });
    if (result === 'refused') {
      summarized = result;
    } else if (
      result.newSummaryText &&
      (destination === 'handoff' ||
        typeof result.newSummaryAnchorIndex === 'number')
    ) {
      const prepared = await prepare(latest);
      summarized = {
        result: { ...result, newSummaryText: result.newSummaryText },
        prepared,
      };
    }
    // A stop that lands after the summarizer returns still wins: nothing
    // has been persisted yet, so the user's cancel is honored.
    signal?.throwIfAborted();
  } catch (error) {
    // Closes the lifecycle pair only; the request boundary reports the
    // fault. Classified by the signal: an owner-loss reason is not an
    // AbortError, yet it is still a cancellation.
    const aborted = signal?.aborted === true;
    logInfo(
      aborted
        ? '[Compaction] End (manual aborted)'
        : '[Compaction] End (manual error)',
      {
        type: 'compaction',
        state: 'end',
        reason: 'manual',
        source: 'jsonrpc',
        succeeded: false,
        durationMs: performance.now() - startTime,
        modelId,
        isByok,
        ...(aborted
          ? { closedReason: 'user_interrupt' }
          : (extractEmptyResponseTelemetry(error) ?? {})),
      }
    );
    throw error;
  }

  if (summarized === 'refused' || !summarized) {
    const compactionDurationMs = performance.now() - startTime;
    logInfo('[Compaction] End (manual no summary)', {
      type: 'compaction',
      state: 'end',
      reason: 'manual',
      source: 'jsonrpc',
      succeeded: false,
      durationMs: compactionDurationMs,
      modelId,
      isByok,
      ...(summarized === 'refused' && { closedReason: 'hook_refused' }),
    });
    return summarized;
  }

  const { result } = summarized;
  return {
    ...summarized,
    latest,
    logSucceeded: (removedCount) => {
      const compactionDurationMs = performance.now() - startTime;
      logInfo('[Compaction] End (manual succeeded)', {
        type: 'compaction',
        state: 'end',
        reason: 'manual',
        source: 'jsonrpc',
        succeeded: true,
        durationMs: compactionDurationMs,
        numMessagesRemoved: removedCount,
        summaryOutputTokens: result.newSummaryTokens ?? 0,
        modelId,
        isByok,
      });
    },
  };
}

async function compactSession(
  params: ManualCompactionParams,
  destination: 'current' | 'handoff'
): Promise<ManualCompactionResult | 'refused'> {
  const { sessionId, messages, systemInfo, signal, beforePersist } = params;
  if (
    destination === 'handoff' &&
    hasMissionV2SessionTag(getSessionService().getCurrentSessionTags())
  ) {
    throw new MetaError(
      'Manual compaction into a new session is unavailable for Workstreams because the owner session is the workstream identity.'
    );
  }

  await getDiskAdmission().assertCanStartWork();

  // Dispatch the LocalSignals pass on the pre-compaction
  // snapshot BEFORE compaction mutates the message list. Fire-and-forget;
  // never awaited, fully isolated from the chat thread.
  getLocalSignalsService().trigger({
    sessionId,
    messages,
    triggerReason: 'compaction',
  });

  const sessionService = getSessionService();
  const telemetryClient = CliTelemetryClient.getInstance();
  // Tag logs for user-requested compaction (/compress or /handoff).
  telemetryClient.setCompactionReason(CompactionReason.Manual);
  try {
    // A handoff child's summary replaces this session's history, so it
    // lists the skills this session was shown.
    const summary = await summarizeManually(params, destination, (latest) =>
      prepareCompactionSummary({
        sessionService,
        sessionId,
        workingTokenLimit: getSettingsService().getCompactionTokenLimitForModel(
          sessionService.getModel()
        ),
        history: params.messages,
        previousSummary: latest,
      })
    );
    if (summary === 'refused') return summary;
    if (!summary) {
      throw new MetaError('Failed to generate summary for compaction.');
    }
    const { result, latest, prepared: commitSummary } = summary;

    const { removedCount } = result;
    let newSessionId = sessionId;
    let hiddenThroughMessageId: string | null = null;
    if (destination === 'handoff') {
      const currentCwd = sessionService.getCurrentSessionCwd();
      const currentTokenUsage = sessionService.getTokenUsage();
      newSessionId = await sessionService.createInactiveSessionWithId({
        sessionId: generateUUID(),
        parentSessionId: sessionId,
        source: 'compact',
        cwd: currentCwd,
        inheritTokenUsage: currentTokenUsage,
        initialSettings: sessionService.getCompactionHandoffSettings(),
        tags: sessionService.getCurrentSessionTags(),
        // A handoff keeps the source's restricting tool lists, so a tool the
        // source turned off stays off.
        ...sessionService.getToolRestrictions(sessionId),
        beforePersist: () => {
          signal?.throwIfAborted();
          beforePersist?.();
        },
      });
    } else {
      hiddenThroughMessageId = deriveUiRenderCutoffMessageId(
        messages,
        latest?.anchorId
      );
    }

    const { id: compactionSummaryId } = commitSummary({
      sessionId: newSessionId,
      ...(destination === 'handoff'
        ? {
            cwd: sessionService.getCurrentSessionCwd(),
          }
        : {
            anchorMessage: {
              id: result.newSummaryAnchorId,
              index: result.newSummaryAnchorIndex,
            },
          }),
      summaryText: result.newSummaryText,
      summaryTokens: result.newSummaryTokens ?? 0,
      summaryKind: CompactionSummaryKind.LlmSummary,
      removedCount,
      systemInfo,
      retainedLists: result.retainedLists,
    });
    if (destination === 'handoff') {
      // The child starts with the loads this session's file records, as a
      // load record in its own file.
      sessionService.copyDeferredToolLoads(sessionId, newSessionId);
    }
    if (destination === 'current') {
      restartSessionCompressAccrual(sessionId);
      // A handoff child is not entered here; it runs its own SessionStart
      // hooks, with source `compact`, when it is.
      const sessionStartContext =
        await sessionService.executeCompactionSessionStartHooks({
          sessionId,
          signal,
        });
      if (sessionStartContext) {
        await persistCompactionSessionStartContext(
          (action) => getConversationStateManager().updateAction(action),
          sessionStartContext,
          { compactionSummaryId, sessionId }
        );
      }
      // The summary replaced the rows that showed running subagents. A
      // handoff child owes nothing: their results return to this session.
      markPendingCompactionRosterAnnouncement(sessionId, compactionSummaryId);
      if (sessionService.getCurrentSessionId() === sessionId) {
        // The live conversation is this session's, and keeps its display
        // boundary as it keeps the one the loop's own compactions set.
        getConversationStateManager().setUiRenderCutoff(hiddenThroughMessageId);
        sessionService.clearEffectiveFactoryRouterModel();
        const now = Date.now();
        const notice = buildCompactionNotice(
          compactionSummaryId,
          result.summaryInputTokens
        );
        await sessionService.appendMessage({
          id: notice.id,
          role: MessageRole.System,
          ...systemNoticeMarker(notice.visibility),
          content: [{ type: MessageContentBlockType.Text, text: notice.text }],
          visibility: notice.visibility,
          createdAt: now,
          updatedAt: now,
        });
      }
    }

    summary.logSucceeded(removedCount);

    return {
      newSessionId,
      compactionSummaryId,
      removedCount,
      hiddenThroughMessageId,
    };
  } finally {
    telemetryClient.clearCompactionReason();
  }
}

export function compactToNewSession(
  params: ManualCompactionParams
): Promise<ManualCompactionResult | 'refused'> {
  return compactSession(params, 'handoff');
}

/**
 * Summarizes the session in place. The caller takes the
 * `beginSessionCompression` / `endSessionCompression` bracket once no turn
 * can run and holds it until the compaction settles, so model compress
 * requests are refused while it reads the transcript and runs.
 */
export function compactCurrentSession(
  params: ManualCompactionParams
): Promise<ManualCompactionResult | 'refused'> {
  return compactSession(params, 'current');
}

/**
 * The `compaction_state` event `/handoff` would write for `messages`,
 * summarized the same way but written nowhere, keeping only the fields
 * another machine can use. Fields added to the event later stay out until
 * listed here. Null when the model produced no usable summary or a
 * PreCompact hook refused it.
 */
export async function summarizeForSharedCopy(
  params: Omit<ManualCompactionParams, 'customInstructions'>
): Promise<SharedCopyCompactionState | null> {
  const { sessionId, messages } = params;
  if (messages.length === 0) return null;
  const telemetryClient = CliTelemetryClient.getInstance();
  telemetryClient.setCompactionReason(CompactionReason.Manual);
  try {
    const summary = await summarizeManually(params, 'handoff', () =>
      Promise.resolve(undefined)
    );
    if (summary === 'refused' || !summary) return null;
    const { result } = summary;
    const event = getSessionService().buildCompactionStateEvent({
      sessionId,
      summaryText: result.newSummaryText,
      summaryTokens: result.newSummaryTokens ?? 0,
      summaryKind: CompactionSummaryKind.LlmSummary,
      removedCount: result.removedCount,
      retainedLists: result.retainedLists,
    });
    summary.logSucceeded(result.removedCount);
    return {
      type: event.type,
      id: event.id,
      timestamp: event.timestamp,
      summaryText: event.summaryText,
      summaryTokens: event.summaryTokens,
      removedCount: event.removedCount,
      ...(event.summaryKind !== undefined && {
        summaryKind: event.summaryKind,
      }),
      ...(event.retainedSkills !== undefined && {
        retainedSkills: event.retainedSkills,
      }),
    };
  } finally {
    telemetryClient.clearCompactionReason();
  }
}
