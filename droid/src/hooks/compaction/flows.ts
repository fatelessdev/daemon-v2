import { extractEmptyResponseTelemetry } from '@factory/droid-core/llms/errors';
import { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo, logException } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { isAbortError } from '@factory/utils/function';
import { hasMissionV2SessionTag } from '@factory/utils/session';

import { compactAnchoredAtLastMessage } from '@/hooks/compaction/CompactionManager';
import { CompactionSummaryKind } from '@/hooks/compaction/enums';
import { toLastSummaryMeta } from '@/hooks/compaction/summaryMeta';
import { getDeferredToolsService } from '@/services/deferredTools/DeferredToolsService';
import { getLocalSignalsService } from '@/services/LocalSignalsService';
import { getSessionService } from '@/services/SessionService';
import { markPendingCompactionRosterAnnouncement } from '@/services/task-invocations/compactionContext';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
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
};

type ManualCompactionResult = {
  newSessionId: string;
  compactionSummaryId: string;
  removedCount: number;
  visibleBoundaryMessageId: string | null;
};

async function compactSession(
  params: ManualCompactionParams,
  destination: 'current' | 'handoff'
): Promise<ManualCompactionResult | null> {
  const {
    sessionId,
    messages,
    summarize,
    systemInfo,
    signal,
    customInstructions,
  } = params;
  if (messages.length === 0) return null;
  if (
    destination === 'handoff' &&
    hasMissionV2SessionTag(getSessionService().getCurrentSessionTags())
  ) {
    throw new MetaError(
      'Manual compaction into a new session is unavailable for Workstreams because the owner session is the workstream identity.'
    );
  }

  // Dispatch the LocalSignals pass on the pre-compaction
  // snapshot BEFORE compaction mutates the message list. Fire-and-forget;
  // never awaited, fully isolated from the chat thread.
  getLocalSignalsService().trigger({
    sessionId,
    messages,
    triggerReason: 'compaction',
  });

  const sessionService = getSessionService();
  const latestEvent =
    await sessionService.loadLatestLlmCompactionSummary(sessionId);
  const latest = latestEvent ? toLastSummaryMeta(latestEvent) : undefined;

  const telemetryClient = CliTelemetryClient.getInstance();
  const modelId = getSessionService().getModel();
  const isByok = modelId ? modelId.startsWith('custom:').toString() : 'false';

  // Tag logs for user-requested compaction (/compress or /handoff).
  telemetryClient.setCompactionReason('manual');
  const startTime = performance.now();
  logInfo('[Compaction] Start (manual)', {
    type: 'compaction',
    state: 'start',
    reason: 'manual',
    source: 'jsonrpc',
    modelId,
    isByok,
  });

  try {
    let result;
    try {
      result = await compactAnchoredAtLastMessage({
        messages,
        sessionId,
        summarize,
        trigger: 'manual',
        lastSummary: latest,
        signal,
        systemInfo,
        customInstructions,
      });
    } catch (error) {
      const compactionDurationMs = performance.now() - startTime;
      if (isAbortError(error)) {
        logInfo('[Compaction] End (manual aborted)', {
          type: 'compaction',
          state: 'end',
          reason: 'manual',
          source: 'jsonrpc',
          succeeded: false,
          durationMs: compactionDurationMs,
          modelId,
          isByok,
          closedReason: 'user_interrupt',
        });
      } else {
        logException(error, '[Compaction] End (manual error)', {
          type: 'compaction',
          state: 'end',
          reason: 'manual',
          source: 'jsonrpc',
          succeeded: false,
          durationMs: compactionDurationMs,
          modelId,
          isByok,
          ...(extractEmptyResponseTelemetry(error) ?? {}),
        });
      }
      throw error;
    }

    if (
      !result.newSummaryText ||
      (destination === 'current' &&
        typeof result.newSummaryAnchorIndex !== 'number')
    ) {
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
      });
      return null;
    }

    const removedCount =
      destination === 'handoff'
        ? messages.length
        : (result.removedCount ?? messages.length);
    let newSessionId = sessionId;
    let visibleBoundaryMessageId: string | null = null;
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
      });
    } else {
      visibleBoundaryMessageId =
        deriveUiRenderCutoffMessageId(messages, {
          anchorMessageId: latest?.anchorId,
        }) ?? null;
    }

    const { id: compactionSummaryId } = sessionService.saveCompactionSummary({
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
      loadedDeferredToolNames: [
        ...getDeferredToolsService().getLoaded(sessionId),
      ],
      retainedLists: result.retainedLists,
    });
    if (destination === 'current') {
      // The summary replaced the rows that showed running subagents. A
      // handoff child owes nothing: their results return to this session.
      markPendingCompactionRosterAnnouncement(sessionId, compactionSummaryId);
      if (sessionService.getCurrentSessionId() === sessionId) {
        sessionService.clearEffectiveFactoryRouterModel();
      }
    }

    {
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
    }

    return {
      newSessionId,
      compactionSummaryId,
      removedCount,
      visibleBoundaryMessageId,
    };
  } finally {
    telemetryClient.clearCompactionReason();
  }
}

export function compactToNewSession(
  params: ManualCompactionParams
): Promise<ManualCompactionResult | null> {
  return compactSession(params, 'handoff');
}

export function compactCurrentSession(
  params: ManualCompactionParams
): Promise<ManualCompactionResult | null> {
  return compactSession(params, 'current');
}
