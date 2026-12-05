import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { sendCompletion } from '@factory/droid-core/llms/client/sendMessage';
import {
  isContentModerationError,
  isContextLimitError,
  isFactoryManagedBillingOrAuthError,
  isRequestTooLargeError,
  LLMContentModerationError,
  LLMEmptyResponseError,
  LLMOutputDegenerationError,
} from '@factory/droid-core/llms/errors';
import { LanguageModelFinishReason } from '@factory/droid-core/streaming/enums';
import {
  isCustomModelID,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import { serializeConversation } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  estimateTextTokens,
  getCompactionModerationFallbackPreference,
  usesNeutralTranscriptSerialization,
} from '@factory/utils/llm';
import {
  findCustomModel,
  resolveEffectiveModelId,
} from '@factory/utils/models';

import { formatTodoForSummary } from '@/hooks/compaction/CompactionManager';
import { stripLegacySkillsBlocks } from '@/hooks/compaction/retention';
import {
  fitSummaryInputToLimit,
  SummaryInputLimits,
} from '@/hooks/compaction/summaryInput';
import type { SummarizeFn } from '@/hooks/compaction/types';
import { isModelAllowed } from '@/models/availability';
import { generateIterativeSummarizationSystemPrompt } from '@/prompts/_utils/generateIterativeSummarizationSystemPrompt';
import { createOneShotSendMessageClient } from '@/services/oneShotSendMessageClient';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { resolveTurnModelContext } from '@/utils/modelUtils';

const DEFAULT_MAX_OUTPUT_TOKENS = 4000;
const CUSTOM_MODEL_MAX_OUTPUT_TOKENS_CAP = 8000;

/**
 * The model compaction summaries use: the user's compaction model setting,
 * or the session's model when it is set to follow the session, with the
 * output cap a custom model advertises.
 */
export function resolveSummaryModel(): {
  requestedModelId: string;
  sessionModelId: string;
  isRequestedCustomModel: boolean;
  isSessionCustomModel: boolean;
  requestedReasoningEffort: ReasoningEffort;
  customModelMaxOutputTokens: number | undefined;
  sessionCustomModelMaxOutputTokens: number | undefined;
} {
  const settingsService = getSettingsService();
  const sessionService = getSessionService();
  const {
    modelSetting: currentSessionModel,
    reasoningEffort: requestedReasoningEffort,
  } = resolveTurnModelContext(sessionService);
  const requestedModelId =
    settingsService.resolveSummaryModelId(currentSessionModel);
  const customModels = settingsService.getCustomModels();
  const resolveCustomOutputCap = (modelId: string): number | undefined => {
    const customModel = findCustomModel(modelId, customModels);
    return customModel
      ? customModel.maxOutputTokens || CUSTOM_MODEL_MAX_OUTPUT_TOKENS_CAP
      : undefined;
  };
  return {
    requestedModelId,
    sessionModelId: currentSessionModel,
    isRequestedCustomModel: isCustomModelID(requestedModelId),
    isSessionCustomModel: isCustomModelID(currentSessionModel),
    requestedReasoningEffort,
    customModelMaxOutputTokens: resolveCustomOutputCap(requestedModelId),
    sessionCustomModelMaxOutputTokens:
      resolveCustomOutputCap(currentSessionModel),
  };
}

/**
 * Creates a summarizer function that generates summaries via the shared
 * droid-core `sendCompletion` helper. Provider routing, retry, and BYOK
 * plumbing live in the engine.
 */
export function createSummarizer(): SummarizeFn {
  /**
   * Builds the user content for the summarization prompt
   */
  function buildUserContent(params: {
    transcript: string;
    previousSummary?: string;
    summarySoftCap?: number;
    previousSummaryTokens?: number;
    customInstructions?: string;
    toolsAbbreviated?: boolean;
  }): string {
    const {
      transcript,
      previousSummary,
      summarySoftCap,
      previousSummaryTokens,
      customInstructions,
      toolsAbbreviated = false,
    } = params;

    const toolsNote = toolsAbbreviated
      ? '\n\nNote: Tool call details have been abbreviated to save space.'
      : '';

    const instructionsNote = customInstructions
      ? `\n\nThe user has provided the following instructions for this summary:\n${customInstructions}\n\nIf necessary, you may add new sections or modify existing ones to align with the user's intent.`
      : '';

    if (previousSummary) {
      const capNote =
        summarySoftCap &&
        previousSummaryTokens &&
        previousSummaryTokens > summarySoftCap
          ? `\nIMPORTANT: Please keep your new <summary> around a similar length by trimming or condensing the least important information while preserving key facts.`
          : '';

      return `Previous summary:
\`\`\`
${previousSummary}
\`\`\`
${capNote}

These messages were sent since the previous summary:
\`\`\`
${transcript}
\`\`\`${toolsNote}${instructionsNote}

Please incorporate the new messages into the existing summary, preserving important details from both. Remember to wrap your final summary in <summary> tags.`;
    }

    return `Please summarize the following conversation:
\`\`\`
${transcript}
\`\`\`${toolsNote}${instructionsNote}

Remember to wrap your final summary in <summary> tags.`;
  }

  /**
   * Extracts summary from response text
   */
  function extractSummary(text: string): string {
    const summaryMatch = text.match(/<summary>([\s\S]*?)<\/summary>/i);
    if (summaryMatch) {
      return summaryMatch[1].trim();
    }
    // A `length`-truncated response can lose the closing tag; keep the
    // content after the opening tag instead of leaking the tag (and any
    // preamble before it) into the stored summary.
    const openTagMatch = text.match(/<summary>/i);
    if (openTagMatch?.index !== undefined) {
      return text.slice(openTagMatch.index + openTagMatch[0].length).trim();
    }
    return text.trim();
  }

  return async function summarize({
    messages,
    sessionId,
    previousSummary,
    previousSummaryTokens,
    summarySoftCap,
    summaryReserve,
    latestTodos,
    signal,
    customInstructions,
    contextLimitFallbackModelId,
    onModelRequest,
    onInputTokens,
    onRefusalRethrown,
  }: Parameters<SummarizeFn>[0]): Promise<string> {
    logInfo('[Compaction] Summarizer start', {
      count: messages.length,
      usesConversationSummary: !!previousSummary,
    });
    const todoBlock = latestTodos ? formatTodoForSummary(latestTodos) : '';
    // Early return behavior:
    // - If no new messages and we have a previous summary, return it (plus
    //   the current TODO block, which callers strip from the previous
    //   summary) to avoid unnecessary API call, unless new custom
    //   instructions ask for the previous summary to be rewritten
    // - If no messages and no previous summary, return empty string
    if (!messages.length && !(previousSummary && customInstructions?.trim())) {
      logInfo('[Compaction] Summarizer early return', {
        count: 0,
        usesConversationSummary: !!previousSummary,
      });
      if (previousSummary) {
        return todoBlock
          ? `${previousSummary}\n\n${todoBlock}`
          : previousSummary;
      }
      return '';
    }

    const systemPrompt = generateIterativeSummarizationSystemPrompt({
      previousSummaryExists: !!previousSummary,
      useAdaptivePrompt: getFlag(FactoryFeatureFlags.AdaptiveCompactionPrompt),
    });

    const settingsService = getSettingsService();
    const sessionService = getSessionService();
    const {
      requestedModelId,
      sessionModelId,
      isRequestedCustomModel,
      isSessionCustomModel,
      requestedReasoningEffort,
      customModelMaxOutputTokens,
      sessionCustomModelMaxOutputTokens,
    } = resolveSummaryModel();

    // Resolve any custom-model max-output cap up-front so we don't blow past
    // the user's advertised ceiling. The droid-core engine still applies its
    // own caps — this only narrows the request.
    let maxOutputTokens = summaryReserve || DEFAULT_MAX_OUTPUT_TOKENS;
    if (customModelMaxOutputTokens !== undefined) {
      maxOutputTokens = Math.min(maxOutputTokens, customModelMaxOutputTokens);
    }

    logInfo('[Compaction] Summarizer using model', {
      modelId: requestedModelId,
      maxOutputTokens,
    });

    const client = createOneShotSendMessageClient({
      emitLlmRetryStatus: true,
    });
    const providerRoutingOperation = {};

    const customModels = settingsService.getCustomModels();

    // Build the ordered attempt ladder once. Two failure modes share one
    // root class and feed the same escalation:
    //   1. an empty completion after the engine's one-shot effort floor and
    //      retry budget were exhausted;
    //   2. a context-limit error (transcript too large for the model).
    // Both advance to the next attempt rather than fail outright so a single
    // class-level recovery covers them.
    const fallbackModelId =
      contextLimitFallbackModelId &&
      contextLimitFallbackModelId !== requestedModelId
        ? contextLimitFallbackModelId
        : undefined;

    type SummaryAttempt = {
      modelId: string;
      reasoningEffort?: ReasoningEffort;
      abbreviateTools?: boolean;
    };

    const buildSummaryAttempts = (
      primaryModelId: string,
      escalationFallbackModelId?: string
    ): SummaryAttempt[] => [
      { modelId: primaryModelId },
      { modelId: primaryModelId, reasoningEffort: ReasoningEffort.None },
      ...(escalationFallbackModelId
        ? [
            {
              modelId: escalationFallbackModelId,
              reasoningEffort: ReasoningEffort.None,
            },
          ]
        : []),
      {
        modelId: escalationFallbackModelId ?? primaryModelId,
        reasoningEffort: ReasoningEffort.None,
        abbreviateTools: true,
      },
    ];

    const summaryAttempts: SummaryAttempt[] = buildSummaryAttempts(
      requestedModelId,
      fallbackModelId
    );
    const finalAttemptModelId = fallbackModelId ?? requestedModelId;

    // Bound the transcript to what the model can take in one request before
    // any attempt goes out. The ladder above only changes *how* the
    // transcript is rendered; it cannot shrink a single 900K-token paste or
    // a 2.5M-token uncompacted history, so without this every rung fails
    // identically and the session is stuck at the context limit. A model's
    // limit steps down when the provider refuses a request that fit it.
    const inputLimits = new SummaryInputLimits((modelId, reasoningEffort) =>
      settingsService.getModelInputWindow({ modelId, reasoningEffort })
    );
    const effortFor = (attempt: SummaryAttempt): ReasoningEffort =>
      attempt.reasoningEffort ?? requestedReasoningEffort;
    // Measured from the text that is sent, not the persisted token count,
    // which older metadata under-estimates for multi-byte summaries.
    const previousSummaryInputTokens = previousSummary
      ? estimateTextTokens(previousSummary)
      : 0;

    // Fit and serialize each model/limit/rendering combination at most once;
    // re-serializing the (potentially very long) conversation between
    // attempts is wasted work. A smaller fallback fits its own window without
    // forcing the requested model to discard history first.
    type PreparedInput = {
      userContent: string;
      /** Estimated input tokens of the whole request, summary and prompt included. */
      inputTokens: number;
    };
    const preparedInputCache = new Map<string, PreparedInput>();
    const prepareInput = (attempt: SummaryAttempt): PreparedInput => {
      const abbreviateTools = attempt.abbreviateTools ?? false;
      const inputLimit = inputLimits.limitFor(
        attempt.modelId,
        effortFor(attempt)
      );
      const cacheKey = `${attempt.modelId}\0${inputLimit}\0${abbreviateTools}`;
      const cached = preparedInputCache.get(cacheKey);
      if (cached !== undefined) return cached;

      const input = fitSummaryInputToLimit({
        modelId: attempt.modelId,
        messages,
        previousSummaryTokens: previousSummaryInputTokens,
        customInstructions,
        inputLimit,
      });
      // Resolve neutral transcript serialization from the attempt's own
      // effective model so BYOK fallback retains model-specific refusal
      // compatibility (e.g., a custom Fable 5 model falling back from Sonnet).
      const neutralLabels = usesNeutralTranscriptSerialization(
        resolveEffectiveModelId(attempt.modelId, customModels)
      );
      const prepared: PreparedInput = {
        userContent: buildUserContent({
          transcript: serializeConversation(input.messages, {
            abbreviateTools,
            neutralLabels,
          }),
          previousSummary,
          previousSummaryTokens,
          summarySoftCap,
          customInstructions: input.customInstructions,
          toolsAbbreviated: abbreviateTools,
        }),
        inputTokens: input.inputTokens,
      };
      preparedInputCache.set(cacheKey, prepared);
      return prepared;
    };

    let summaryInputTokens: number | undefined;
    let hasRetriedDegeneratedOutput = false;
    let lastRequestModelId = requestedModelId;
    const requestSummary = async (attempt: SummaryAttempt) => {
      const userContent = prepareInput(attempt).userContent;
      lastRequestModelId = attempt.modelId;
      onModelRequest?.(attempt.modelId);
      return await sendCompletion(client, {
        providerRoutingOperation,
        systemPrompt,
        userContent,
        modelId: attempt.modelId,
        maxTokensOverride: maxOutputTokens,
        sessionId,
        abortSignal: signal,
        // Honor spec mode if the session is in it — keeps the summarizer
        // model selection consistent with the active turn's model.
        isSpecMode: sessionService.isSpecMode(),
        ...(attempt.reasoningEffort
          ? { reasoningEffort: attempt.reasoningEffort }
          : {}),
      });
    };

    const sendOneSummary = async (
      attempt: SummaryAttempt
    ): Promise<string | undefined> => {
      let result: Awaited<ReturnType<typeof requestSummary>>;
      try {
        result = await requestSummary(attempt);
      } catch (error) {
        if (
          !(error instanceof LLMOutputDegenerationError) ||
          hasRetriedDegeneratedOutput
        ) {
          return await Promise.reject(error);
        }

        hasRetriedDegeneratedOutput = true;
        if (signal?.aborted) {
          throw new DOMException('Compaction aborted', 'AbortError');
        }
        logWarn('[Compaction] Summarizer resampling degenerated model output', {
          modelId: attempt.modelId,
          size: error.cycleLength,
          count: error.repetitionCount,
        });
        result = await requestSummary(attempt);
      }
      if (
        result.stopReason === LanguageModelFinishReason.Length ||
        result.stopReason ===
          LanguageModelFinishReason.ModelContextWindowExceeded
      ) {
        logWarn('[Compaction] Summarizer output truncated', {
          reason: result.stopReason,
          modelId: attempt.modelId,
          reasoningEffort: effortFor(attempt),
          maxOutputTokens,
          outputTokens: result.usage.outputTokens,
          usesConversationSummary: !!previousSummary,
        });
      }
      // The last request to resolve is the one whose text becomes the summary.
      const { inputTokens, cacheCreationInputTokens, cacheReadInputTokens } =
        result.usage;
      const total =
        inputTokens + cacheCreationInputTokens + cacheReadInputTokens;
      // Usage the provider did not report stays at its initialized zeros.
      summaryInputTokens = total > 0 ? total : undefined;
      return result.content;
    };

    const fullText = await (async () => {
      let lastContextLimitError: unknown;
      let lastEmptyResponseError: unknown;
      // Indexed because a rung can re-queue itself (see the smaller-limit
      // retry below), which a for-of over a snapshot would miss.
      for (let index = 0; index < summaryAttempts.length; index++) {
        const attempt = summaryAttempts[index];
        // An aborted request can resolve with empty text rather than throw,
        // so the empty-escalation path below would otherwise issue further
        // LLM calls after the user already cancelled compaction — billing
        // them for discarded work. Gate every attempt on the signal.
        if (signal?.aborted) {
          throw new DOMException('Compaction aborted', 'AbortError');
        }
        // A body-size refusal is not a token window, so once the smaller
        // input it led to no longer fits, report the refusal rather than the
        // fit error's context-window guidance.
        if (isRequestTooLargeError(lastContextLimitError)) {
          try {
            prepareInput(attempt);
          } catch (fitError) {
            logWarn(
              '[Compaction] Summarizer size-refused input no longer fits',
              {
                modelId: attempt.modelId,
                cause: fitError,
              }
            );
            throw lastContextLimitError;
          }
        }
        // Only a failure that has a successor attempt is recovered
        // (swallowed) here; the final attempt's failure is rethrown below
        // and reported once by the global handler. Logging unconditionally
        // would double-report that final failure (log-then-throw, EH-004).
        const hasNextAttempt = () => index < summaryAttempts.length - 1;
        try {
          const text = await sendOneSummary(attempt);
          if (text) return text;
          // Engine resolved with empty content (not an error). The engine
          // already burned its own empty-recovery budget, so advance to the
          // next attempt. Reasoning models commonly reach max_output_tokens
          // through pure reasoning and resolve with empty textual content;
          // only after we tried once with reasoning off can we conclude
          // the model truly cannot summarize.
          lastContextLimitError = undefined;
          lastEmptyResponseError = undefined;
          if (hasNextAttempt()) {
            logWarn(
              '[Compaction] Summarizer attempt produced no text, escalating',
              {
                modelId: attempt.modelId,
              }
            );
          }
        } catch (error) {
          // Two failure shapes are recoverable by escalating:
          //   - a context-limit error (transcript too large for this model);
          //   - an LLMEmptyResponseError whose stop reason indicates the
          //     output budget was spent on reasoning rather than a
          //     deterministic refusal. `length` /
          //     `model-context-window-exceeded` mean a reasoning-off retry
          //     can still produce visible text; `content-filter` and friends
          //     are deterministic for this transcript, and the engine has
          //     already spent its own empty-retry budget, so re-requesting
          //     only burns tokens and delays the actionable message.
          // Moderation refusals keep their model-specific fallback via the
          // outer handler; anything else (auth, 5xx, invalid request) is
          // fatal. The rethrow sits in its own block so it never shares a
          // scope with a log call (factory/no-log-exception-with-throw).
          // When a BYOK session uses a Factory-managed compactionModel setting
          // and Factory rejects it with a 402/auth error (e.g. no active
          // Factory subscription), fall back to the session's active BYOK
          // model instead of crashing compaction.
          if (
            isSessionCustomModel &&
            !isRequestedCustomModel &&
            attempt.modelId !== sessionModelId &&
            isFactoryManagedBillingOrAuthError(error)
          ) {
            if (sessionCustomModelMaxOutputTokens !== undefined) {
              maxOutputTokens = Math.min(
                summaryReserve || DEFAULT_MAX_OUTPUT_TOKENS,
                sessionCustomModelMaxOutputTokens
              );
            }
            summaryAttempts.splice(
              index + 1,
              summaryAttempts.length - (index + 1),
              ...buildSummaryAttempts(sessionModelId)
            );
            logWarn(
              '[Compaction] Managed compaction model unavailable on Factory billing/auth; falling back to session BYOK model',
              {
                modelId: attempt.modelId,
                fallbackModelId: sessionModelId,
                cause: error,
              }
            );
            continue;
          }
          const isBudgetBurnEmpty =
            error instanceof LLMEmptyResponseError &&
            (error.stopReason === LanguageModelFinishReason.Length ||
              error.stopReason ===
                LanguageModelFinishReason.ModelContextWindowExceeded);
          if (
            !isContextLimitError(error) &&
            !isRequestTooLargeError(error) &&
            !isBudgetBurnEmpty
          ) {
            throw error;
          }
          const isEmptyResponse = isBudgetBurnEmpty;
          // Only a context-limit error is replayed verbatim at loop exit;
          // an exhausted-empty failure falls through to the empty-text
          // guard so the caller gets the actionable model-named message.
          lastContextLimitError = isEmptyResponse ? undefined : error;
          lastEmptyResponseError = isEmptyResponse ? error : undefined;
          if (
            !isEmptyResponse &&
            inputLimits.shrinkBelow(
              attempt.modelId,
              effortFor(attempt),
              prepareInput(attempt).inputTokens
            )
          ) {
            // Re-run this rung with a smaller transcript before escalating:
            // the transcript, not the rendering, is what the provider refused.
            summaryAttempts.splice(index + 1, 0, attempt);
            logWarn(
              '[Compaction] Summarizer context limit hit, retrying with a smaller transcript',
              {
                modelId: attempt.modelId,
                limit: inputLimits.limitFor(
                  attempt.modelId,
                  effortFor(attempt)
                ),
                cause: error,
              }
            );
          } else if (hasNextAttempt()) {
            logWarn(
              isEmptyResponse
                ? '[Compaction] Summarizer attempt exhausted empty retries, escalating'
                : '[Compaction] Summarizer attempt hit context limit, escalating',
              { modelId: attempt.modelId, cause: error }
            );
          }
        }
      }
      // Every attempt was exhausted. Surface the final attempt's error type
      // to the outer catch so the agent loop and the actionable-message
      // wrapper both see the original classification: a context-limit error
      // replays verbatim, an exhausted-empty failure replays as
      // LLMEmptyResponseError (which the outer catch turns into the
      // model-named "/compact with a different model" guidance). Only a
      // silently-empty resolution with no error falls through to the guard.
      if (lastContextLimitError) throw lastContextLimitError;
      if (lastEmptyResponseError) throw lastEmptyResponseError;
      return '';
    })().catch(async (error: unknown) => {
      // Engine-level empty retries are exhausted. Refusals surface as
      // LLMContentModerationError and follow their own model-specific
      // fallback chain below; this catch covers transient / length-burn
      // empties. Surface an actionable message instead of an opaque failure
      // so users with a deterministically-empty provider don't retry-loop.
      if (error instanceof LLMEmptyResponseError) {
        const emptyModelId = error.modelId || requestedModelId;
        throw new MetaError(
          `Summarizer model "${emptyModelId}" returned no text` +
            `${error.stopReason ? ` (stop reason: ${error.stopReason})` : ''}. ` +
            'Run /compact with a different compaction model, or check your model provider.',
          {
            contextId: 'summarizer_empty_response',
            modelId: emptyModelId,
            reason: error.stopReason ?? 'none',
            cause: error,
          }
        );
      }

      // Moderation fallback chain. Moderation refusal classification lives
      // separate from the empty / context-limit escalation because the fix
      // is *model-aware* (e.g. retry Fable refusals with Opus) rather than
      // a generic ladder. Run it once with reasoning-off so a reasoning
      // model that burned its budget doesn't return an empty refusal response.
      if (isContentModerationError(error)) {
        const refusedModelId = lastRequestModelId;
        const moderationFallbackModelId =
          getCompactionModerationFallbackPreference(requestedModelId).find(
            (modelId) => modelId !== requestedModelId && isModelAllowed(modelId)
          );
        const refusal =
          error instanceof LLMContentModerationError ? error : undefined;
        if (moderationFallbackModelId) {
          logWarn(
            '[Compaction] Summarization refused, retrying with fallback model',
            {
              modelId: requestedModelId,
              fallbackModelId: moderationFallbackModelId,
              refusalCategory: refusal?.refusalCategory,
              refusalExplanation: refusal?.refusalExplanation,
              cause: error,
            }
          );
          try {
            const text = await sendOneSummary({
              modelId: moderationFallbackModelId,
              reasoningEffort: ReasoningEffort.None,
            });
            if (text) return text;
            logWarn(
              '[Compaction] Summarizer moderation fallback attempt produced no text',
              { modelId: moderationFallbackModelId }
            );
          } catch (fallbackError) {
            const crossedFromByokToManaged =
              isCustomModelID(refusedModelId) &&
              !isCustomModelID(moderationFallbackModelId);
            if (
              crossedFromByokToManaged &&
              isFactoryManagedBillingOrAuthError(fallbackError)
            ) {
              // Do not replace a BYOK refusal with a Factory 402/auth error
              // from a Factory-managed fallback model; surface the original
              // BYOK moderation refusal instead.
              logWarn(
                '[Compaction] Managed moderation fallback unavailable on Factory billing/auth; surfacing original BYOK refusal',
                {
                  modelId: refusedModelId,
                  fallbackModelId: moderationFallbackModelId,
                  cause: fallbackError,
                }
              );
            } else if (
              // Pass through fatal errors; let the empty-text guard pick up a
              // still-empty result on a context-limit failure (which the caller
              // will surface as a workflow-level context error).
              !isContextLimitError(fallbackError) &&
              !isRequestTooLargeError(fallbackError) &&
              !(fallbackError instanceof LLMEmptyResponseError)
            ) {
              throw fallbackError;
            }
          }
          // The moderation fallback could not produce text; surface the
          // refusal so the agent loop sees the original classification.
          onRefusalRethrown?.(refusedModelId);
          throw error;
        }
      }

      throw error;
    });

    // Defense-in-depth: every variant in the ordered attempt list resolved
    // with empty content and the engine did not escalate LLMEmptyResponseError.
    // Surface an explicit failure so users hit this concrete error instead of
    // an indefinite retry loop.
    if (!fullText) {
      throw new MetaError('Summarizer model response contained no text', {
        contextId: 'summarizer_no_text_content',
        modelId: finalAttemptModelId,
      });
    }

    // Extract summary section, with the TODO list if present. A model can
    // reproduce a legacy skills block it saw in the transcript; the retained
    // skills list is the only copy, so the block is dropped here, the one
    // place a summary is cleaned, and the empty check sees what saves.
    const extracted = extractSummary(fullText);
    const summary = stripLegacySkillsBlocks(
      todoBlock ? `${extracted}\n\n${todoBlock}` : extracted
    );
    // An empty `<summary></summary>` would let the compaction return without
    // saving anything, which every caller treats as nothing to compress.
    if (!summary) {
      throw new MetaError(
        'Summarizer model response contained an empty summary',
        {
          contextId: 'summarizer_empty_summary',
          modelId: lastRequestModelId,
        }
      );
    }

    logInfo('[Compaction] Summarizer response OK, extracted summary', {
      length: summary.length,
    });
    onInputTokens?.(summaryInputTokens);
    return summary;
  };
}
