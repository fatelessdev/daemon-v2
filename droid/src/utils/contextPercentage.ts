import { ContextCategoryColorKey } from '@factory/droid-sdk-core/protocol/droid';
import { logException } from '@factory/logging';
import { approxTokensFromChars } from '@factory/utils/llm';

import { loadLastSummaryMetas } from '@/hooks/compaction/summaryMeta';
import { categoriesFromMap, measureConversation } from '@/services/contextMap';
import { getConversationStateManager } from '@/services/ConversationStateManager';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';

const MIN_CONTEXT_SAVINGS_PERCENT = 1;

/**
 * Compute the real context savings percentage for a spec handoff to a new session.
 *
 * Only the *messages* bucket actually disappears when handing off to a new
 * session. The system prompt, tools, MCP tools, AGENTS.md / user-info reminders,
 * custom droids, skills, and the spec plan itself are all regenerated and
 * re-sent in the new session, so none of them count as "savings".
 *
 *   realSavings    = messagesTokens - specPlanTokens
 *   savingsPercent = round(realSavings / compactionTokenLimit * 100)
 *
 * The denominator is the model's auto-compaction limit (the same scale as the
 * compaction trigger and footer timer), so the percentage reflects
 * how much of the compaction budget will be reclaimed by handing off.
 */
export async function getContextSavingsPercentage(
  lastTokenUsage: number | null | undefined,
  specPlanText: string
): Promise<number> {
  if (
    lastTokenUsage === null ||
    lastTokenUsage === undefined ||
    lastTokenUsage === 0
  ) {
    return MIN_CONTEXT_SAVINGS_PERCENT;
  }

  try {
    const sessionService = getSessionService();
    const modelId = sessionService.getModel();
    const compactionLimit =
      getSettingsService().getCompactionTokenLimitForModel(modelId);

    if (!Number.isFinite(compactionLimit) || compactionLimit <= 0) {
      return MIN_CONTEXT_SAVINGS_PERCENT;
    }

    const { history, summary } = getConversationStateManager().requestSource(
      (await loadLastSummaryMetas(sessionService)).latest
    );
    const { blocks } = measureConversation({ history, latest: summary });
    const messagesTokens =
      categoriesFromMap(blocks).find(
        (category) => category.colorKey === ContextCategoryColorKey.Messages
      )?.tokens ?? 0;
    const specPlanTokens = approxTokensFromChars(specPlanText.length);
    const realSavings = messagesTokens - specPlanTokens;

    const percent = Math.min(
      100,
      Math.max(
        MIN_CONTEXT_SAVINGS_PERCENT,
        Math.round((realSavings / compactionLimit) * 100)
      )
    );

    return percent;
  } catch (error) {
    logException(
      error,
      '[contextPercentage] Failed to measure spec handoff savings'
    );
    return MIN_CONTEXT_SAVINGS_PERCENT;
  }
}
