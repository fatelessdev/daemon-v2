import { z } from 'zod';

import {
  DROID_SHIELD_CLASSIFY_CONCURRENCY,
  DROID_SHIELD_DOWNGRADE_BLOCK_THRESHOLD,
  DROID_SHIELD_RESPONSE_FORMAT,
  DROID_SHIELD_RISK_WARN_THRESHOLD,
  DROID_SHIELD_SYSTEM_PROMPTS,
  DroidShieldAction,
  DroidShieldTask,
  DroidShieldVerdict,
} from '@factory/common/droid-shield';
import { LLMMessageCallType } from '@factory/common/llm';
import { RetryStrategy } from '@factory/droid-core/llms/client/enums';
import { sendCompletion } from '@factory/droid-core/llms/client/sendMessage';
import { SHIELD_MODEL_IDS } from '@factory/droid-sdk-core/protocol/llm';
import { logWarn } from '@factory/logging';
import { getShieldModel } from '@factory/utils/droid-shield';
import { promisePool } from '@factory/utils/promise';

import { createOneShotSendMessageClient } from '@/services/oneShotSendMessageClient';

import type {
  DroidShieldClassifyInput,
  DroidShieldClassifyRequest,
  DroidShieldClassifyResponse,
  DroidShieldClassifyResult,
} from '@factory/common/droid-shield';
import type { TokenLogprob } from '@factory/droid-core/llms/client/types';

// The action comes from the verdict token's logprobs, not the sampled label.
const DroidShieldModelOutputSchema = z.object({ reason: z.string().min(1) });
const VERDICT_PREFIX = /^\s*\{\s*"verdict"\s*:\s*"[SB]"/;

// The downgrade finetune was trained with every reason opening in the sampled
// verdict's voice ("Clear false positive: ..." / "Should remain blocked
// because ..."). The action is decided by P(B) against a threshold, so that
// lead-in can contradict the outcome we show; keep only the evidence.
const VERDICT_LEAD_IN =
  /^(?:clear false positive|should remain blocked)\b[\s,]*(?::|because\b)?\s*/i;

function stripVerdictLeadIn(reason: string): string {
  const stripped = reason.replace(VERDICT_LEAD_IN, '');
  if (stripped === reason || stripped.length === 0) {
    return reason;
  }
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

interface TaskInput {
  task: DroidShieldTask;
  input: DroidShieldClassifyInput;
}

function fallbackAction(task: DroidShieldTask): DroidShieldAction {
  return task === DroidShieldTask.Downgrade
    ? DroidShieldAction.Block
    : DroidShieldAction.None;
}

function actionFor(
  task: DroidShieldTask,
  probabilityB: number
): DroidShieldAction {
  if (task === DroidShieldTask.Risk) {
    return probabilityB >= DROID_SHIELD_RISK_WARN_THRESHOLD
      ? DroidShieldAction.Warn
      : DroidShieldAction.None;
  }
  return probabilityB >= DROID_SHIELD_DOWNGRADE_BLOCK_THRESHOLD
    ? DroidShieldAction.Block
    : DroidShieldAction.Warn;
}

function normalizeVerdictToken(token: string): DroidShieldVerdict | undefined {
  const normalized = token.trim().replaceAll('"', '');
  if (
    normalized === DroidShieldVerdict.Safe ||
    normalized === DroidShieldVerdict.Block
  ) {
    return normalized as DroidShieldVerdict;
  }
  return undefined;
}

/**
 * Align the logprobs to the first JSON field, the verdict. A token in the
 * free-text reason can also have S and B alternatives, but they don't score
 * the verdict.
 */
function getProbabilityB(
  content: string,
  logprobs: TokenLogprob[]
): number | undefined {
  const prefix = VERDICT_PREFIX.exec(content)?.[0];
  if (prefix === undefined) return undefined;

  const verdictOffset = prefix.length - 2; // Label before the closing quote.
  let offset = 0;
  for (const { token, topLogprobs } of logprobs) {
    if (!content.startsWith(token, offset)) return undefined;
    offset += token.length;
    if (offset <= verdictOffset) continue;
    if (!normalizeVerdictToken(token)) return undefined;

    const alternatives = new Map(
      topLogprobs.flatMap(({ token: alternative, logprob }) => {
        const v = normalizeVerdictToken(alternative);
        return v ? [[v, logprob] as const] : [];
      })
    );
    const s = alternatives.get(DroidShieldVerdict.Safe);
    const b = alternatives.get(DroidShieldVerdict.Block);
    if (s === undefined || b === undefined) return undefined;
    const max = Math.max(s, b);
    return Math.exp(b - max) / (Math.exp(s - max) + Math.exp(b - max));
  }
  return undefined;
}

function parseModelReason(content: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    const result = DroidShieldModelOutputSchema.safeParse(parsed);
    return result.success ? stripVerdictLeadIn(result.data.reason) : undefined;
  } catch (error) {
    logWarn('[Droid Shield] Model returned malformed JSON', { cause: error });
    return undefined;
  }
}

// Fail-closed: any transport/parse failure resolves to the fallback action so
// the caller's deterministic decision still stands (downgrade contexts keep
// blocking, risk contexts stay unwarned).
async function classifyOne(
  input: DroidShieldClassifyInput,
  task: DroidShieldTask,
  sessionId?: string,
  abortSignal?: AbortSignal
): Promise<DroidShieldClassifyResult> {
  try {
    const client = createOneShotSendMessageClient({
      messageCallType: LLMMessageCallType.DroidShieldClassification,
      // Classification blocks the foreground command, so fail straight to the fallback.
      retryStrategy: RetryStrategy.NoRetry,
    });
    const { content, tokenLogprobs } = await sendCompletion(client, {
      modelId: SHIELD_MODEL_IDS[task],
      systemPrompt: DROID_SHIELD_SYSTEM_PROMPTS[task],
      userContent: JSON.stringify(input.input, null, 2),
      maxTokensOverride: getShieldModel(SHIELD_MODEL_IDS[task]).maxOutputTokens,
      sessionId: sessionId ?? '',
      abortSignal,
      extraRequestParams: {
        temperature: 0,
        response_format: DROID_SHIELD_RESPONSE_FORMAT,
        logprobs: true,
        top_logprobs: 2,
        // The shield finetunes run on a hybrid-reasoning base model. Without
        // this, the Fireworks chat template opens a thinking block the
        // finetune was never trained to close: every token streams back as
        // reasoning_content, content stays empty, and classification fails
        // closed. Forcing non-thinking mode restores the trained strict-JSON
        // output and the calibrated verdict-token logprobs.
        reasoning_effort: 'none',
      },
    });

    const reason = parseModelReason(content);
    if (!reason) {
      logWarn('[Droid Shield] Model output was invalid', { state: task });
      return { id: input.id, action: fallbackAction(task) };
    }

    const probabilityB = tokenLogprobs
      ? getProbabilityB(content, tokenLogprobs)
      : undefined;
    if (probabilityB === undefined) {
      logWarn('[Droid Shield] Missing verdict logprobs; using fallback', {
        state: task,
      });
      return { id: input.id, action: fallbackAction(task) };
    }

    return {
      id: input.id,
      action: actionFor(task, probabilityB),
      reason,
    };
  } catch (error) {
    logWarn('[Droid Shield] Learned classification unavailable', {
      state: task,
      cause: error,
    });
    return { id: input.id, action: fallbackAction(task) };
  }
}

export async function classifyDroidShieldContexts(
  body: DroidShieldClassifyRequest,
  options?: { sessionId?: string; signal?: AbortSignal }
): Promise<DroidShieldClassifyResponse> {
  if (body.risk.length === 0 && body.downgrade.length === 0) {
    return { results: [] };
  }

  const inputs: TaskInput[] = [
    ...body.risk.map((input) => ({
      task: DroidShieldTask.Risk,
      input,
    })),
    ...body.downgrade.map((input) => ({
      task: DroidShieldTask.Downgrade,
      input,
    })),
  ];

  const { results } = await promisePool(
    inputs.map(
      ({ task, input }) =>
        () =>
          classifyOne(input, task, options?.sessionId, options?.signal)
    ),
    DROID_SHIELD_CLASSIFY_CONCURRENCY
  );

  return {
    results: results.filter(
      (r): r is DroidShieldClassifyResult => r !== undefined
    ),
  };
}
