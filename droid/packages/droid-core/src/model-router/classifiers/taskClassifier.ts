import { createHash } from 'node:crypto';

import {
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getLLMConfig, parseBuiltInModelID } from '@factory/utils/llm';
import { normalizeFactoryRouterRules } from '@factory/utils/settings';

import {
  CLASSIFIER_MAX_COMPLETION_TOKENS,
  CLASSIFIER_TIMEOUT_MS,
  DEFAULT_TASK_CLASSIFIER_MODEL_ID,
} from '../constants';
import { clampScore } from './clampScore';
import { parseTaskClassifierResponse } from './parseTaskClassifierResponse';
import {
  buildDynamicTaskUserPrompt,
  buildStaticClassifierSystemPrompt,
} from './prompt';

import type { SendMessageClient } from '../../llms/client/types';
import type {
  CandidateModel,
  CandidateScore,
  ClassifierResult,
  ClassifierSignals,
  TaskClassifierDeps,
  TurnClassifier,
} from '../types';

/**
 * The `onTimeout` hook is required for cancellation: without it,
 * `sendCompletion` keeps the SSE stream + retry pipeline running long
 * after the router has fallen back, burning tokens against the user.
 */
function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        onTimeout?.();
      } catch (abortError) {
        // Timeout is the primary signal; a flaky abort hook must not mask it.
        logWarn('[Model-Router] Classifier timeout abort hook threw', {
          cause: abortError,
        });
      }
      reject(
        new MetaError('Task classifier timed out', { timeout: timeoutMs })
      );
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * One prompt-cache key per static-prefix cohort. The system prompt is
 * byte-identical across calls that share a candidate set and org
 * guidance/rules, so a short content hash keys exactly the reusable
 * prefix, and any prompt change (rubric edit, card update, new
 * candidate, guidance tweak) rolls the key automatically. Scoped to
 * first-party OpenAI classifier models: that is the only path where the
 * request builder pairs the key with 24h retention (CL-304); BYOK ids
 * and other providers keep today's behavior.
 */
function buildTaskClassifierPromptCacheKey(
  modelId: string,
  systemPrompt: string
): string | undefined {
  const builtInModelId = parseBuiltInModelID(modelId);
  if (
    builtInModelId === undefined ||
    getLLMConfig({ modelId: builtInModelId }).provider !== ModelProvider.OPENAI
  ) {
    return undefined;
  }
  const digest = createHash('sha256')
    .update(systemPrompt)
    .digest('hex')
    .slice(0, 12);
  return `task-classifier-v1:${digest}`;
}

/**
 * Missing scores default to 0. Image-blind candidates score 0 on
 * image turns even if the LLM forgot to do it itself.
 */
function assembleScores(
  candidates: readonly CandidateModel[],
  signals: ClassifierSignals,
  rawScores: Record<string, number>
): CandidateScore[] {
  return candidates.map((candidate) => {
    if (signals.hasImages && !candidate.supportsImages) {
      return { modelId: candidate.modelId, score: 0 };
    }
    const raw = rawScores[candidate.modelId];
    return {
      modelId: candidate.modelId,
      score: typeof raw === 'number' ? clampScore(raw) : 0,
    };
  });
}

/**
 * Throws on any failure (parse, timeout, upstream error); the Router
 * converts it into a safe fallback decision.
 */
export class TaskClassifier implements TurnClassifier {
  private readonly sendMessageClient: SendMessageClient;

  private readonly sendCompletion: TaskClassifierDeps['sendCompletion'];

  private readonly modelId: string;

  private readonly telemetrySource: string;

  private readonly now: () => number;

  private readonly customGuidance: string | undefined;

  private readonly customRules: TaskClassifierDeps['customRules'];

  constructor(deps: TaskClassifierDeps) {
    this.sendMessageClient = deps.sendMessageClient;
    this.sendCompletion = deps.sendCompletion;
    this.modelId = deps.modelId ?? DEFAULT_TASK_CLASSIFIER_MODEL_ID;
    this.telemetrySource = deps.telemetrySource ?? this.modelId;
    this.now = deps.now ?? (() => performance.now());
    const trimmed = deps.customGuidance?.trim();
    this.customGuidance = trimmed || undefined;
    this.customRules = normalizeFactoryRouterRules(deps.customRules);
  }

  async classify(
    signals: ClassifierSignals,
    candidates: readonly CandidateModel[]
  ): Promise<ClassifierResult> {
    if (candidates.length === 0) {
      throw new MetaError(
        'TaskClassifier requires at least one candidate model'
      );
    }
    const started = this.now();
    const result = await this.callClassifier(signals, candidates);
    return {
      ...result,
      latencyMs: this.now() - started,
      // The actual classifier identity (ClassifierSource.Llm is the
      // *default* id and would mislabel telemetry when the caller falls
      // through to e.g. Haiku for orgs that block gpt-5.4-mini).
      source: this.telemetrySource,
      hasCustomGuidance:
        this.customGuidance !== undefined || this.customRules !== undefined,
    };
  }

  private async callClassifier(
    signals: ClassifierSignals,
    candidates: readonly CandidateModel[]
  ): Promise<Omit<ClassifierResult, 'latencyMs' | 'source'>> {
    const systemPrompt = buildStaticClassifierSystemPrompt(candidates, {
      customGuidance: this.customGuidance,
      customRules: this.customRules,
    });
    const userContent = buildDynamicTaskUserPrompt(signals);

    const text = await raceWithTimeout(
      (async () =>
        (
          await this.sendCompletion(this.sendMessageClient, {
            sessionId: signals.sessionId,
            modelId: this.modelId,
            // GPT-5.4-mini rejects 'minimal'; temperature=0 is rejected
            // when reasoning_effort is set, so 'low' is the cheapest knob.
            reasoningEffort: ReasoningEffort.Low,
            maxTokensOverride: CLASSIFIER_MAX_COMPLETION_TOKENS,
            systemPrompt,
            userContent,
            // OpenAI's automatic prefix cache (every other provider
            // ignores the key): the static prefix (rubric + capability
            // cards) is ~70-85% of the call's input tokens, so one
            // content-derived key per cohort lets OpenAI write the prefix
            // once and read it back on every later call.
            promptCacheKey: buildTaskClassifierPromptCacheKey(
              this.modelId,
              systemPrompt
            ),
          })
        ).content)(),
      CLASSIFIER_TIMEOUT_MS,
      () => this.sendMessageClient.abortStreaming()
    );

    const payload = parseTaskClassifierResponse(text);
    return {
      scores: assembleScores(candidates, signals, payload.scores),
      reasoning: payload.reasoning,
    };
  }
}
