/**
 * Shared math for the compaction meter shown in the built-in TUI footer,
 * `/context`, and the stdin payload handed to custom status line commands.
 *
 * Keeping a single implementation prevents the two indicators from drifting,
 * which was one of the failure modes described in FAC-18839.
 */

import { SYSTEM_PROMPT_TOKENS } from '@/utils/constants';
import type {
  ContextPercentageInput,
  ContextPercentageResult,
  LastCallCompactionTokensInput,
} from '@/utils/types';

const LESS_THAN_ONE_PERCENT = '<1%';

/**
 * Totals the latest provider-reported usage components used by threshold
 * compaction and the user-facing compaction meter.
 */
export function computeLastCallCompactionTokens(
  usage: LastCallCompactionTokensInput
): number {
  return usage.inputTokens + (usage.outputTokens ?? 0) + usage.cacheReadTokens;
}

/**
 * Context size of a call whose token counts the Factory proxy withheld: the
 * prompt is the larger of the proxy's whole percent of the model's input
 * window and the local prompt estimate, so neither the percent rounding down
 * nor a low estimate delays compaction. The proxy's percent covers only the
 * prompt, so the response estimate is added on top, as visible counts add
 * output. It stands in for counts the viewer may not see, so it is never
 * shown to them as a count.
 */
export function computeWithheldContextTokens({
  contextPercent,
  maxInputTokens,
  promptEstimate,
  responseEstimate,
}: {
  contextPercent: number | undefined;
  maxInputTokens: number;
  promptEstimate: number;
  responseEstimate: number;
}): number {
  const reportedPromptTokens =
    contextPercent === undefined
      ? 0
      : Math.round((contextPercent / 100) * maxInputTokens);
  return Math.max(reportedPromptTokens, promptEstimate) + responseEstimate;
}

/**
 * The compaction meter's percent and label from a ratio sent in place of
 * hidden token counts.
 */
export function contextPercentageFromRatio(
  contextUsageRatio: number
): Pick<ContextPercentageResult, 'percentage' | 'display'> {
  const percentage = Math.round(contextUsageRatio * 100);
  return {
    percentage,
    display: percentage === 0 ? LESS_THAN_ONE_PERCENT : `${percentage}%`,
  };
}

export function computeContextPercentage(
  input: ContextPercentageInput
): ContextPercentageResult {
  const { lastTokenUsage, tokenLimit, systemPromptTokens } = input;

  const adjustedUsage = Math.max(0, lastTokenUsage - systemPromptTokens);
  const adjustedLimit = Math.max(1, tokenLimit - systemPromptTokens);

  const percentage = Math.min(
    100,
    Math.round((adjustedUsage / adjustedLimit) * 100)
  );

  const display =
    lastTokenUsage > 0 && percentage === 0
      ? LESS_THAN_ONE_PERCENT
      : `${percentage}%`;

  return { adjustedUsage, adjustedLimit, percentage, display };
}

/**
 * The compaction meter's whole percent as a 0-1 ratio, so a client that only
 * gets the ratio shows what the TUI footer shows. A whole percent times a
 * known window does not recover the call's token count. Undefined until a
 * call has reported usage; 0 then means under 1%.
 */
export function computeContextUsageRatio(
  compactionTokens: number,
  tokenLimit: number
): number | undefined {
  if (!(compactionTokens > 0) || !(tokenLimit > 0)) return undefined;
  const { percentage } = computeContextPercentage({
    lastTokenUsage: compactionTokens,
    tokenLimit,
    systemPromptTokens: SYSTEM_PROMPT_TOKENS,
  });
  return percentage / 100;
}
