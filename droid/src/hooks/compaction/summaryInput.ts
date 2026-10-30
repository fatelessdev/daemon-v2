import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  ANTHROPIC_MAX_INPUT_TOKENS_WITHOUT_LONG_CONTEXT,
  estimateTextTokens,
  truncateTextToTokenBudget,
} from '@factory/utils/llm';

import { fitMessagesToTokenBudget } from '@/hooks/compaction/transcriptBudget';
import type { SummaryInput } from '@/hooks/compaction/types';

import type { ModelInputWindow } from '@factory/utils/llm';

/**
 * Tokens set aside for the summarization system prompt and the user-content
 * scaffolding around the transcript (fences, instructions, custom notes).
 */
const SUMMARIZER_PROMPT_RESERVE_TOKENS = 4000;

/** Custom instructions may take at most this share of the input limit. */
const CUSTOM_INSTRUCTIONS_INPUT_SHARE = 0.25;

/**
 * Fraction shaved off the registry compaction default when it becomes a
 * retry limit. Sessions on the model routinely send requests of that size
 * before compacting, so the provider is known to accept it, but the token
 * estimate the retry is fitted with is approximate.
 */
const COMPACTION_DEFAULT_HEADROOM_RATIO = 0.1;

/**
 * Share of a refused request a later attempt sends when no ladder rung is
 * below it. Providers that refused such requests in production counted about
 * a third more tokens than the estimate.
 */
const UNRUNGED_REFUSAL_RETRY_RATIO = 0.75;

/**
 * Share sent instead once the same model has already refused a request in
 * this summarization, since the undercount is larger than the previous step
 * allowed for. Anthropic counted base64 text at 3.6 times the estimate, which
 * steps of a quarter reach only after more refusals than there are attempts.
 */
const REPEATED_REFUSAL_RETRY_RATIO = 0.5;

type ResolveModelInputWindow = (
  modelId: string,
  reasoningEffort: ReasoningEffort
) => ModelInputWindow;

/**
 * Input limits to try for one model, largest first:
 *   1. the model's full window, so entitled deployments keep their history;
 *   2. the registry compaction default minus headroom, a size sessions on
 *      that model already send before compacting;
 *   3. the largest input Anthropic accepts without long-context entitlement,
 *      which the provider only reveals by refusing the request. It is the
 *      absolute floor for every model and disappears when the window is
 *      already smaller.
 */
export function inputLimitLadder(window: ModelInputWindow): number[] {
  const rungs = [window.maxInputTokens];
  if (window.defaultCompactionLimit !== undefined) {
    rungs.push(
      Math.floor(
        window.defaultCompactionLimit * (1 - COMPACTION_DEFAULT_HEADROOM_RATIO)
      )
    );
  }
  rungs.push(
    Math.min(
      window.maxInputTokens,
      ANTHROPIC_MAX_INPUT_TOKENS_WITHOUT_LONG_CONTEXT
    )
  );
  return [...new Set(rungs.filter((rung) => rung > 0))].sort((a, b) => b - a);
}

/**
 * Per-model input limits for one summarization. A model starts at its full
 * window and steps down the ladder each time the provider refuses a request
 * that fit the previous limit.
 */
export class SummaryInputLimits {
  private readonly ceilings = new Map<string, number>();

  private readonly refusedModelIds = new Set<string>();

  private readonly resolveWindow: ResolveModelInputWindow;

  constructor(resolveWindow: ResolveModelInputWindow) {
    this.resolveWindow = resolveWindow;
  }

  /** Input limit for the next request to `modelId` at `reasoningEffort`. */
  limitFor(modelId: string, reasoningEffort: ReasoningEffort): number {
    return Math.min(
      this.resolveWindow(modelId, reasoningEffort).maxInputTokens,
      this.ceilings.get(modelId) ?? Infinity
    );
  }

  /**
   * Step `modelId` down to the largest rung below a refused request. Returns
   * false when there is none, so the caller escalates to its next attempt
   * rather than resending this one. A first refusal near the lowest rung
   * means the provider counts more tokens than the estimate, so the model's
   * later attempts send a fraction of the request; one far below it may have
   * another cause, such as the output reservation, and keeps the limit. Any
   * later refusal by the same model, at any reasoning effort, sends a smaller
   * fraction.
   */
  shrinkBelow(
    modelId: string,
    reasoningEffort: ReasoningEffort,
    refusedInputTokens: number
  ): boolean {
    const refusedBefore = this.refusedModelIds.has(modelId);
    this.refusedModelIds.add(modelId);
    const ladder = inputLimitLadder(
      this.resolveWindow(modelId, reasoningEffort)
    );
    const nextRung = ladder.find((rung) => rung < refusedInputTokens);
    if (nextRung !== undefined) {
      this.ceilings.set(modelId, nextRung);
      return true;
    }
    let retryRatio: number | undefined;
    if (refusedBefore) {
      retryRatio = REPEATED_REFUSAL_RETRY_RATIO;
    } else if (refusedInputTokens * 2 >= (ladder.at(-1) ?? 0)) {
      retryRatio = UNRUNGED_REFUSAL_RETRY_RATIO;
    }
    if (retryRatio !== undefined) {
      this.ceilings.set(
        modelId,
        Math.min(
          this.ceilings.get(modelId) ?? Infinity,
          Math.floor(refusedInputTokens * retryRatio)
        )
      );
    }
    return false;
  }
}

function boundCustomInstructions({
  modelId,
  customInstructions,
  inputLimit,
}: {
  modelId: string;
  customInstructions: string | undefined;
  inputLimit: number;
}): string | undefined {
  if (!customInstructions) return undefined;
  const budget = Math.max(
    1,
    Math.floor(inputLimit * CUSTOM_INSTRUCTIONS_INPUT_SHARE)
  );
  const bounded = truncateTextToTokenBudget(customInstructions, budget);
  if (bounded !== customInstructions) {
    logWarn(
      '[Compaction] Summarizer bounded custom instructions to the model window',
      {
        modelId,
        limit: inputLimit,
        tokens: estimateTextTokens(customInstructions),
        budget,
      }
    );
  }
  return bounded;
}

/**
 * Bound everything the summarizer sends so the request fits `inputLimit`.
 * The previous summary and the prompt are fixed cost; custom instructions
 * are truncated to a share of the limit; the transcript takes what is left.
 */
export function fitSummaryInputToLimit({
  modelId,
  messages,
  previousSummaryTokens,
  customInstructions,
  inputLimit,
}: {
  modelId: string;
  messages: FactoryDroidMessage[];
  previousSummaryTokens: number;
  customInstructions: string | undefined;
  inputLimit: number;
}): SummaryInput {
  const boundedInstructions = boundCustomInstructions({
    modelId,
    customInstructions,
    inputLimit,
  });
  const fixedInputTokens =
    previousSummaryTokens +
    (boundedInstructions ? estimateTextTokens(boundedInstructions) : 0) +
    SUMMARIZER_PROMPT_RESERVE_TOKENS;
  if (fixedInputTokens >= inputLimit) {
    throw new MetaError(
      'The existing summary and compaction instructions do not fit the selected model input window. Choose a compaction model with a larger context window.',
      { modelId, limit: inputLimit }
    );
  }

  const transcriptBudget = inputLimit - fixedInputTokens;
  const fitted = fitMessagesToTokenBudget({
    messages,
    budgetTokens: transcriptBudget,
  });
  if (fitted.clampedCount > 0 || fitted.omittedCount > 0) {
    // processedCount = messages clamped in place; numMessagesRemoved =
    // oldest messages dropped from the summarizer input entirely.
    logWarn('[Compaction] Summarizer bounded transcript to the model window', {
      modelId,
      limit: inputLimit,
      budget: transcriptBudget,
      tokens: fitted.estimatedTokens,
      count: messages.length,
      processedCount: fitted.clampedCount,
      numMessagesRemoved: fitted.omittedCount,
    });
  }
  return {
    messages: fitted.messages,
    customInstructions: boundedInstructions,
    inputTokens: fixedInputTokens + fitted.estimatedTokens,
  };
}
