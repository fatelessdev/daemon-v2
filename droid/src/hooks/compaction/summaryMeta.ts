import { logWarn } from '@factory/logging';

import { getAdvertisableSkills } from '@/agent/tools';
import { CompactionSummaryKind } from '@/hooks/compaction/enums';
import type { LastSummaryMeta } from '@/hooks/compaction/types';
import { resolveMessageReactionsToldThrough } from '@/services/messageReactionNote';
import type { CompactionStateEvent } from '@/services/types';
import { formatAvailableSkillsReminder } from '@/skills/availableSkillsReminder';
import { skillReminderPriority } from '@/skills/skillListingRenderer';
import { forgetSessionPersonalInstructions } from '@/utils/systemInfo';

import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

type SessionService = ReturnType<
  typeof import('@/services/SessionService').getSessionService
>;

export function toLastSummaryMeta(
  event: CompactionStateEvent
): LastSummaryMeta {
  return {
    id: event.id,
    text: event.summaryText,
    anchorId: event.anchorMessage?.id,
    anchorIndex: event.anchorMessage?.index ?? -1,
    tokens: event.summaryTokens,
    removedCount: event.removedCount ?? 0,
    systemInfo: event.systemInfo,
    systemInfoText: event.systemInfoText,
    skillsListingText: event.skillsListingText,
    messageReactionsToldThrough: event.messageReactionsToldThrough,
    summaryKind: event.summaryKind ?? CompactionSummaryKind.LlmSummary,
    createdAt: event.timestamp,
    retainedSkills: event.retainedSkills,
    retainedImages: event.retainedImages,
    retainedSpec: event.retainedSpec,
  };
}

export async function loadLastSummaryMetas(
  sessionService: SessionService,
  sessionId?: string
): Promise<{
  latest?: LastSummaryMeta;
  latestLlm?: LastSummaryMeta;
}> {
  const latestEvent =
    await sessionService.loadLatestCompactionSummary(sessionId);
  if (!latestEvent) {
    return { latest: undefined, latestLlm: undefined };
  }

  const latest = toLastSummaryMeta(latestEvent);
  if (
    (latest.summaryKind ?? CompactionSummaryKind.LlmSummary) ===
    CompactionSummaryKind.LlmSummary
  ) {
    return { latest, latestLlm: latest };
  }

  // If the latest is a provider-switch serialization, check for a more recent
  // LLM summary. If none exists, use the provider-switch serialization as the
  // delta baseline so subsequent compactions don't straddle the boundary
  // (even after session restart).
  const latestLlmEvent =
    await sessionService.loadLatestLlmCompactionSummary(sessionId);
  const latestLlm = latestLlmEvent
    ? toLastSummaryMeta(latestLlmEvent)
    : undefined;
  // If no LLM summary exists after the non-LLM compaction event, use the
  // latest as the delta baseline so compactions don't straddle the boundary.
  return { latest, latestLlm: latestLlm ?? latest };
}

/**
 * Saves a prepared summary and returns its meta, read from the saved event.
 * Synchronous, so a writer's last abort check precedes the save. The summary
 * goes to the session it was prepared for unless it names another one.
 */
type CommitCompactionSummary = (
  summary: Omit<
    Parameters<SessionService['saveCompactionSummary']>[0],
    'skillsListingText' | 'messageReactionsToldThrough'
  >
) => LastSummaryMeta;

/**
 * Renders the skills listing persisted with a summary of `sessionId`'s
 * history, so the listing stays byte-identical for the summary's lifetime,
 * across process restarts included. It lists the skills session start loads
 * from the configured folders, the ones every process resolves; a discovered
 * skill is announced again when discovery finds it again. Preparation
 * changes no state: a stop between it and the commit leaves the session as
 * it was. Every summary writer prepares before its last abort check and
 * saves through the returned commit, which also drops the session's kept
 * personal instructions, so its next request reads edits to them.
 */
export async function prepareCompactionSummary(params: {
  sessionService: SessionService;
  sessionId: string;
  workingTokenLimit: number;
  /** The history the summary replaces, rows the model does not see included. */
  history: readonly FactoryDroidMessage[];
  /** The summary `history` was loaded from, if any. */
  previousSummary: LastSummaryMeta | undefined;
}): Promise<CommitCompactionSummary> {
  const { sessionService, sessionId } = params;
  let skillsListingText: string | undefined;
  try {
    skillsListingText = formatAvailableSkillsReminder(
      await getAdvertisableSkills({ sessionId }),
      {
        workingTokenLimit: params.workingTokenLimit,
        priority: skillReminderPriority,
      }
    );
  } catch (error) {
    logWarn('[Compaction] Failed to build the summary skills listing', {
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
  // A history loaded from a summary's anchor holds none of the notes before
  // it, so the summary carries what they told on.
  const messageReactionsToldThrough = resolveMessageReactionsToldThrough(
    params.history,
    params.previousSummary
  );
  // Without an id the service saves to its current session, which another
  // session may have replaced while the writer awaited.
  return (summary) => {
    const saved = sessionService.saveCompactionSummary({
      sessionId,
      ...summary,
      skillsListingText,
      messageReactionsToldThrough,
    });
    forgetSessionPersonalInstructions(summary.sessionId ?? sessionId);
    return toLastSummaryMeta(saved);
  };
}
