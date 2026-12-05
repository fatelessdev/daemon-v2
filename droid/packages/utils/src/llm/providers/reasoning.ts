import {
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';

import { RANKABLE_REASONING_EFFORTS } from '../../models/constants';

/**
 * The `reasoning.effort` values OpenAI accepts, at the top level and in a
 * `configuration_update` input item.
 */
const OPENAI_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

type OpenAIEffort = (typeof OPENAI_EFFORTS)[number];

const CLAUDE_REASONING_BUDGET: Record<ReasoningEffort, number> = {
  [ReasoningEffort.Low]: 4096,
  [ReasoningEffort.Medium]: 4096 * 3,
  [ReasoningEffort.High]: 4096 * 6,
  [ReasoningEffort.ExtraHigh]: 4096 * 6,
  [ReasoningEffort.Max]: 0,
  [ReasoningEffort.Off]: 0,
  [ReasoningEffort.None]: 0,
  [ReasoningEffort.Dynamic]: 0,
  [ReasoningEffort.Minimal]: 0,
};

export function getClaudeReasoningTokens(effort: ReasoningEffort): number {
  return CLAUDE_REASONING_BUDGET[effort];
}

/**
 * Reconcile an enabled-thinking budget with the requested output cap so a
 * provider's `maxTokens > budgetTokens` invariant holds within the model
 * ceiling. No-op when the cap is within the ceiling and clears the budget.
 * When the budget alone meets/exceeds the ceiling, lower it just under the
 * ceiling rather than overshooting the cap. Shared by the
 * Anthropic, Chat Completions, and Bedrock Converse request builders.
 */
export function clampMaxTokensAboveThinkingBudget({
  budgetTokens,
  requestedMaxTokens: requested,
  ceiling,
}: {
  budgetTokens: number;
  requestedMaxTokens: number;
  ceiling: number | undefined;
}): { budgetTokens: number; maxTokens: number } {
  const requestedMaxTokens = Math.min(
    requested,
    ceiling ?? Number.POSITIVE_INFINITY
  );
  if (budgetTokens <= 0 || requestedMaxTokens > budgetTokens) {
    return { budgetTokens, maxTokens: requestedMaxTokens };
  }
  let budget = budgetTokens;
  if (ceiling !== undefined && budget >= ceiling) {
    budget = Math.max(ceiling - 1, 1);
  }
  const raised = budget + requestedMaxTokens;
  const maxTokens = ceiling !== undefined ? Math.min(raised, ceiling) : raised;
  return { budgetTokens: budget, maxTokens };
}

/** Whether OpenAI has a `reasoning.effort` value for this effort. */
export function isOpenAIEffort(
  effort: ReasoningEffort | undefined
): effort is ReasoningEffort {
  return (
    effort !== undefined &&
    (OPENAI_EFFORTS as readonly string[]).includes(effort)
  );
}

export function mapToOpenAIEffort(effort: ReasoningEffort): OpenAIEffort {
  return effort.toLowerCase() as OpenAIEffort;
}

/**
 * The effort a custom model is sent at. BYOK `generic-chat-completion-api`
 * endpoints are held to High: some OpenAI-compatible servers reject the
 * higher levels a built-in model offers. A `configured` level above High
 * raises the ceiling to it, since the user set it for their endpoint. A
 * level above the ceiling is sent at the highest of the model's `supported`
 * levels up to the ceiling, or at the ceiling when they are unknown.
 * `extraArgs` can still set a higher level for an endpoint that accepts it.
 */
export function resolveCustomModelReasoningEffort({
  provider,
  reasoningEffort,
  supported,
  configured,
}: {
  provider: ModelProvider | undefined;
  reasoningEffort: ReasoningEffort;
  supported?: readonly ReasoningEffort[];
  configured?: ReasoningEffort;
}): ReasoningEffort {
  const rank = (effort: ReasoningEffort | undefined): number =>
    effort === undefined ? -1 : RANKABLE_REASONING_EFFORTS.indexOf(effort);
  const ceiling = Math.max(rank(ReasoningEffort.High), rank(configured));
  if (
    provider !== ModelProvider.GENERIC_CHAT_COMPLETION_API ||
    rank(reasoningEffort) <= ceiling
  ) {
    return reasoningEffort;
  }
  const levels = RANKABLE_REASONING_EFFORTS.slice(0, ceiling + 1);
  return (
    levels.findLast((effort) => supported?.includes(effort) ?? false) ??
    levels[ceiling] ??
    ReasoningEffort.High
  );
}
