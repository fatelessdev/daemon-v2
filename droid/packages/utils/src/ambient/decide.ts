import { AmbientMode, AmbientSurface } from '@factory/common/feature-flags';
import { logWarn } from '@factory/logging';

import { isTimeoutError, withTimeout } from '../function/timeout';
import { sha1Digest } from '../session-search/sha1Digest';
import {
  AMBIENT_PROACTIVE_PROMPT,
  AMBIENT_PROMPT,
  WORKSTREAM_PROMPT,
} from './constants';
import {
  AmbientDecisionKind,
  AmbientDecisionSource,
  AmbientReason,
  AmbientVerdict,
  WorkstreamMessageKind,
} from './enums';
import {
  buildAmbientModelRequest,
  buildAmbientProactiveModelRequest,
  buildWorkstreamModelRequest,
  capAmbientReach,
  readAmbientConfidence,
  readAmbientProactiveConfidence,
  readWorkstreamAnswers,
} from './prompt';
import { applyAmbientProactiveRules, applyAmbientRules } from './rules';
import { applyWorkstreamWakeRules } from './workstream';

import type {
  AmbientDecision,
  AmbientDecisionInput,
  AmbientModelCall,
  AmbientModelRequest,
  AmbientProactiveConfig,
  AmbientProactiveDecisionInput,
  AmbientSurfaceConfig,
  WorkstreamDecisionInput,
  WorkstreamSurfaceConfig,
} from './types';
import type {
  DecisionModelEvaluateResponse,
  DecisionModelId,
} from '@factory/common/api/decision-models';

type AmbientOutcome = Omit<
  AmbientDecision,
  'source' | 'shadow' | 'promptVersion'
>;

type AmbientModelFailure = { reason: AmbientReason; error?: unknown };

// The one place a reason's source is defined, so the two never disagree.
const SOURCE_BY_REASON: Record<AmbientReason, AmbientDecisionSource> = {
  [AmbientReason.SurfaceOff]: AmbientDecisionSource.Rule,
  [AmbientReason.Mentioned]: AmbientDecisionSource.Rule,
  [AmbientReason.NotInThread]: AmbientDecisionSource.Rule,
  [AmbientReason.Idle]: AmbientDecisionSource.Rule,
  [AmbientReason.FromDroid]: AmbientDecisionSource.Rule,
  [AmbientReason.AgentTurnFailed]: AmbientDecisionSource.Rule,
  [AmbientReason.RosterUnavailable]: AmbientDecisionSource.Rule,
  [AmbientReason.NoAgentsWorking]: AmbientDecisionSource.Rule,
  [AmbientReason.DeferralDeadline]: AmbientDecisionSource.Rule,
  [AmbientReason.DeferralCap]: AmbientDecisionSource.Rule,
  [AmbientReason.Duplicate]: AmbientDecisionSource.Rule,
  [AmbientReason.DoneResult]: AmbientDecisionSource.Model,
  [AmbientReason.ModelWake]: AmbientDecisionSource.Model,
  [AmbientReason.ModelDefer]: AmbientDecisionSource.Model,
  [AmbientReason.FromBot]: AmbientDecisionSource.Rule,
  [AmbientReason.MentionsOthers]: AmbientDecisionSource.Rule,
  [AmbientReason.TooShort]: AmbientDecisionSource.Rule,
  [AmbientReason.Stale]: AmbientDecisionSource.Rule,
  [AmbientReason.ModelForDroid]: AmbientDecisionSource.Model,
  [AmbientReason.ModelNotForDroid]: AmbientDecisionSource.Model,
  [AmbientReason.ModelCanAnswer]: AmbientDecisionSource.Model,
  [AmbientReason.ModelNotQuestion]: AmbientDecisionSource.Model,
  [AmbientReason.ModelCannotAnswer]: AmbientDecisionSource.Model,
  [AmbientReason.ModelTimeout]: AmbientDecisionSource.Fallback,
  [AmbientReason.ModelError]: AmbientDecisionSource.Fallback,
  [AmbientReason.ModelRefusal]: AmbientDecisionSource.Fallback,
  [AmbientReason.ModelMalformed]: AmbientDecisionSource.Fallback,
  [AmbientReason.ModelUnavailable]: AmbientDecisionSource.Fallback,
};

// Changes whenever the prompt text does, so decisions can be compared by prompt.
function promptVersion(prompt: unknown): string {
  return Array.from(sha1Digest(JSON.stringify(prompt)).slice(0, 6), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}

const AMBIENT_PROMPT_VERSION = promptVersion(AMBIENT_PROMPT);

const WORKSTREAM_PROMPT_VERSION = promptVersion(WORKSTREAM_PROMPT);

const AMBIENT_PROACTIVE_PROMPT_VERSION = promptVersion(
  AMBIENT_PROACTIVE_PROMPT
);

/** Runs the model call under the timeout; a failure names its reason. */
async function callModelWithin(
  request: AmbientModelRequest,
  timeoutMs: number,
  callModel: AmbientModelCall
): Promise<{ response: DecisionModelEvaluateResponse } | AmbientModelFailure> {
  const controller = new AbortController();
  try {
    const result = await withTimeout(
      Promise.resolve().then(() => callModel(request, controller.signal)),
      timeoutMs
    );
    if ('unavailable' in result) {
      return { reason: AmbientReason.ModelUnavailable };
    }
    if ('refusal' in result) {
      return { reason: AmbientReason.ModelRefusal, error: result.refusal };
    }
    return result;
  } catch (error) {
    controller.abort();
    const reason = isTimeoutError(error)
      ? AmbientReason.ModelTimeout
      : AmbientReason.ModelError;
    // Class name only: provider error messages can echo conversation text.
    logWarn('[Ambient] Model call failed', {
      reason,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return { reason, error };
  }
}

function fallback(
  verdict: AmbientVerdict,
  { reason, error }: AmbientModelFailure
): AmbientOutcome {
  return { verdict, reason, ...(error === undefined ? {} : { error }) };
}

/**
 * The decision as the surface's mode applies it: shadow mode keeps what was
 * decided but returns the current behavior.
 */
function settle(
  outcome: AmbientOutcome,
  mode: AmbientMode.Shadow | AmbientMode.On,
  currentBehavior: AmbientVerdict,
  version: string
): AmbientDecision {
  const shadow = mode === AmbientMode.Shadow;
  return {
    ...outcome,
    verdict: shadow ? currentBehavior : outcome.verdict,
    source: SOURCE_BY_REASON[outcome.reason],
    shadow,
    promptVersion: version,
  };
}

function surfaceOff(
  currentBehavior: AmbientVerdict,
  version: string
): AmbientDecision {
  return {
    verdict: currentBehavior,
    reason: AmbientReason.SurfaceOff,
    source: AmbientDecisionSource.Rule,
    shadow: false,
    promptVersion: version,
  };
}

async function askModel(
  input: AmbientDecisionInput,
  config: AmbientSurfaceConfig,
  model: DecisionModelId,
  callModel: AmbientModelCall
): Promise<AmbientOutcome> {
  const reply = await callModelWithin(
    buildAmbientModelRequest({
      input,
      model,
      contextMessages: config.contextMessages,
    }),
    config.timeoutMs,
    callModel
  );
  if ('reason' in reply) return fallback(input.currentBehavior, reply);
  const confidence = readAmbientConfidence(reply.response);
  if (confidence === undefined) {
    return fallback(input.currentBehavior, {
      reason: AmbientReason.ModelMalformed,
    });
  }
  const modelVerdict =
    confidence >= config.threshold
      ? AmbientVerdict.Respond
      : AmbientVerdict.Silent;
  return {
    verdict: modelVerdict,
    reason:
      modelVerdict === AmbientVerdict.Respond
        ? AmbientReason.ModelForDroid
        : AmbientReason.ModelNotForDroid,
    confidence,
    modelVerdict,
  };
}

async function askProactiveModelOnce(
  input: AmbientProactiveDecisionInput,
  config: AmbientProactiveConfig,
  model: DecisionModelId,
  callModel: AmbientModelCall
): Promise<AmbientOutcome> {
  const result = await callModelWithin(
    buildAmbientProactiveModelRequest({
      input,
      model,
      contextMessages: config.contextMessages,
    }),
    config.timeoutMs,
    callModel
  );
  if (!('response' in result)) return fallback(AmbientVerdict.Silent, result);
  const confidences = readAmbientProactiveConfidence(result.response);
  if (!confidences) {
    return fallback(AmbientVerdict.Silent, {
      reason: AmbientReason.ModelMalformed,
    });
  }
  const { question, answer } = confidences;
  const modelVerdict =
    Math.min(question, answer) >= config.threshold
      ? AmbientVerdict.Respond
      : AmbientVerdict.Silent;
  let reason = AmbientReason.ModelCanAnswer;
  if (modelVerdict === AmbientVerdict.Silent) {
    // The weaker answer is the one that kept Droid quiet.
    reason =
      question <= answer
        ? AmbientReason.ModelNotQuestion
        : AmbientReason.ModelCannotAnswer;
  }
  return {
    verdict: modelVerdict,
    reason,
    confidence: question,
    answerConfidence: answer,
    modelVerdict,
  };
}

async function askProactiveModel(
  input: AmbientProactiveDecisionInput,
  config: AmbientProactiveConfig,
  model: DecisionModelId,
  callModel: AmbientModelCall
): Promise<AmbientOutcome> {
  const outcome = await askProactiveModelOnce(input, config, model, callModel);
  if (!input.reach) return outcome;
  const { tools, repos } = capAmbientReach(input.reach);
  return { ...outcome, reachCount: tools.length + repos.length };
}

async function decideProactive(
  input: AmbientProactiveDecisionInput,
  callModel: AmbientModelCall
): Promise<AmbientDecision> {
  const config = input.config?.surfaces[input.surface]?.proactive;
  if (!input.config || !config || config.mode === AmbientMode.Off) {
    return {
      ...surfaceOff(AmbientVerdict.Silent, AMBIENT_PROACTIVE_PROMPT_VERSION),
      kind: AmbientDecisionKind.Proactive,
    };
  }
  const outcome: AmbientOutcome =
    applyAmbientProactiveRules(input, config, input.now ?? Date.now()) ??
    (await askProactiveModel(input, config, input.config.model, callModel));
  // Shadow mode stays silent: proactive replies have no current behavior.
  return {
    ...settle(
      outcome,
      config.mode,
      AmbientVerdict.Silent,
      AMBIENT_PROACTIVE_PROMPT_VERSION
    ),
    kind: AmbientDecisionKind.Proactive,
  };
}

/**
 * Decides whether Droid should respond to a group-conversation message it
 * was not necessarily @mentioned in. Never throws: every failure returns the
 * surface's current behavior, or silence for a proactive decision. The caller
 * supplies the model call, so this module makes no network requests itself.
 */
export async function decideAmbient(
  input: AmbientDecisionInput | AmbientProactiveDecisionInput,
  callModel: AmbientModelCall
): Promise<AmbientDecision> {
  if (input.kind === AmbientDecisionKind.Proactive) {
    return decideProactive(input, callModel);
  }
  const config = input.config?.surfaces[input.surface];
  if (!input.config || !config || config.mode === AmbientMode.Off) {
    return {
      ...surfaceOff(input.currentBehavior, AMBIENT_PROMPT_VERSION),
      kind: AmbientDecisionKind.Thread,
    };
  }
  const outcome: AmbientOutcome =
    applyAmbientRules(input, config, input.now ?? Date.now()) ??
    (await askModel(input, config, input.config.model, callModel));
  return {
    ...settle(
      outcome,
      config.mode,
      input.currentBehavior,
      AMBIENT_PROMPT_VERSION
    ),
    kind: AmbientDecisionKind.Thread,
  };
}

async function askWorkstreamModel(
  input: WorkstreamDecisionInput,
  config: WorkstreamSurfaceConfig,
  model: DecisionModelId,
  callModel: AmbientModelCall
): Promise<AmbientOutcome> {
  const reply = await callModelWithin(
    buildWorkstreamModelRequest({
      input,
      model,
      contextMessages: config.contextMessages,
    }),
    config.timeoutMs,
    callModel
  );
  if (!('response' in reply)) return fallback(AmbientVerdict.Respond, reply);
  const answers = readWorkstreamAnswers(reply.response);
  if (!answers) {
    return fallback(AmbientVerdict.Respond, {
      reason: AmbientReason.ModelMalformed,
    });
  }
  // A finished result always wakes, and a message that only might be one
  // counts: the human is waiting to hear about it.
  const done =
    answers.kind === WorkstreamMessageKind.Done ||
    (answers.done ?? 0) >= config.threshold;
  const modelVerdict =
    done || answers.wake >= config.threshold
      ? AmbientVerdict.Respond
      : AmbientVerdict.Silent;
  return {
    verdict: modelVerdict,
    reason: done
      ? AmbientReason.DoneResult
      : modelVerdict === AmbientVerdict.Respond
        ? AmbientReason.ModelWake
        : AmbientReason.ModelDefer,
    confidence: answers.wake,
    modelVerdict,
    ...(answers.kind === undefined ? {} : { kind: answers.kind }),
  };
}

/**
 * Decides whether an agent's message wakes a Workstreams orchestrator
 * (`respond`) or waits in its history for the next turn (`silent`). Never
 * throws: every failure wakes it, as it wakes today.
 */
export async function decideWorkstreamWake(
  input: WorkstreamDecisionInput,
  callModel: AmbientModelCall
): Promise<AmbientDecision> {
  const config = input.config?.surfaces[AmbientSurface.Workstream];
  if (!input.config || !config || config.mode === AmbientMode.Off) {
    return surfaceOff(AmbientVerdict.Respond, WORKSTREAM_PROMPT_VERSION);
  }
  const outcome: AmbientOutcome =
    applyWorkstreamWakeRules(input.state, config, input.now ?? Date.now()) ??
    (await askWorkstreamModel(input, config, input.config.model, callModel));
  return settle(
    outcome,
    config.mode,
    AmbientVerdict.Respond,
    WORKSTREAM_PROMPT_VERSION
  );
}
