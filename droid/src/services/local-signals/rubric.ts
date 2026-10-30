import {
  LOCAL_SIGNALS_EXPERTISE_RUBRIC_VERSION,
  LOCAL_SIGNALS_FRICTION_RUBRIC_VERSION,
  LOCAL_SIGNALS_INTENT_COMPLETENESS_RUBRIC_VERSION,
} from '@factory/common/api/v0/local-signals';
import { YOU_ARE_DROID_SYSTEM_PROMPT } from '@factory/common/cli';
import {
  buildExpertiseRubricPrompt,
  buildFrictionRubricPrompt,
  buildIntentCompletenessRubricPrompt,
  getRubricMultipleArtifactsDefault,
  getRubricTranscriptPolicy,
} from '@factory/utils/signals';

import {
  buildClassificationFromModelOutput,
  buildExpertiseResultFromModelOutput,
  buildFrictionResultFromModelOutput,
} from '@/services/local-signals/buildClassification';
import {
  DEFAULT_VARIANT,
  PAIRED_COMPACTION_VARIANT,
} from '@/services/local-signals/constants';
import type {
  LocalSignalsRubric,
  LocalSignalsRubricSet,
} from '@/services/local-signals/types';

import type { LocalSignalsRubricPassOptions } from '@factory/utils/signals';

/**
 * Transcript shape and pass defaults per rubric come from the shared tables so
 * the live path and signals-async serialize a rubric's window and build its
 * prompt the same way.
 */
function sharedRubricDefaults(
  rubricId: string
): Pick<
  LocalSignalsRubric,
  'serializeWithMessageIds' | 'serializeWithToolPayloads' | 'multipleArtifacts'
> {
  const policy = getRubricTranscriptPolicy(rubricId);
  return {
    serializeWithMessageIds: policy.messageIds,
    serializeWithToolPayloads: policy.toolPayloads,
    multipleArtifacts: getRubricMultipleArtifactsDefault(rubricId),
  };
}

const intentCompletenessRubric: LocalSignalsRubric = {
  rubricId: 'intent_completeness',
  version: LOCAL_SIGNALS_INTENT_COMPLETENESS_RUBRIC_VERSION,
  systemPrompt: buildIntentCompletenessRubricPrompt,
  triggers: ['todo_completion', 'compaction'],
  incremental: true,
  ...sharedRubricDefaults('intent_completeness'),
  buildClassification: (args) =>
    buildClassificationFromModelOutput({
      ...args,
      rubricId: intentCompletenessRubric.rubricId,
      rubricVersion: intentCompletenessRubric.version,
    }),
};

const frictionRubric: LocalSignalsRubric = {
  rubricId: 'friction',
  version: LOCAL_SIGNALS_FRICTION_RUBRIC_VERSION,
  systemPrompt: buildFrictionRubricPrompt,
  // Compaction only: friction judges the whole session window for obstacles,
  // which is the full-segment snapshot compaction hands us. Keeping it off the
  // incremental todo_completion trigger also bounds the extra classifier spend.
  triggers: ['compaction'],
  incremental: false,
  ...sharedRubricDefaults('friction'),
  buildClassification: (args) =>
    buildFrictionResultFromModelOutput({
      ...args,
      rubricId: frictionRubric.rubricId,
      rubricVersion: frictionRubric.version,
    }),
};

const expertiseRubric: LocalSignalsRubric = {
  rubricId: 'expertise',
  version: LOCAL_SIGNALS_EXPERTISE_RUBRIC_VERSION,
  systemPrompt: buildExpertiseRubricPrompt,
  // Compaction only, like friction: expertise/attribution judgments need the
  // whole session window, and staying off the incremental todo_completion
  // trigger bounds the extra classifier spend to one pass per window.
  triggers: ['compaction'],
  incremental: false,
  ...sharedRubricDefaults('expertise'),
  buildClassification: (args) =>
    buildExpertiseResultFromModelOutput({
      ...args,
      rubricId: expertiseRubric.rubricId,
      rubricVersion: expertiseRubric.version,
    }),
};

const DEFAULT_RUBRIC_SET: LocalSignalsRubricSet = {
  variant: DEFAULT_VARIANT,
  rubrics: [intentCompletenessRubric, frictionRubric, expertiseRubric],
};

const PAIRED_COMPACTION_RUBRIC_SET: LocalSignalsRubricSet = {
  variant: PAIRED_COMPACTION_VARIANT,
  rubrics: DEFAULT_RUBRIC_SET.rubrics,
};

/**
 * A/B variants keyed by variant string. Unknown/missing keys fall back to the
 * default set.
 */
const RUBRIC_SETS_BY_VARIANT: Record<string, LocalSignalsRubricSet> = {
  [DEFAULT_VARIANT]: DEFAULT_RUBRIC_SET,
  [PAIRED_COMPACTION_VARIANT]: PAIRED_COMPACTION_RUBRIC_SET,
};

export function resolveRubricSet(
  variantKey?: string | null
): LocalSignalsRubricSet {
  // `variantKey` comes from remote dynamic config, so guard against inherited
  // keys like `__proto__`/`toString` resolving to a non-rubric object.
  if (variantKey && Object.hasOwn(RUBRIC_SETS_BY_VARIANT, variantKey)) {
    return RUBRIC_SETS_BY_VARIANT[variantKey];
  }
  return DEFAULT_RUBRIC_SET;
}

/** A rubric's compiled-in defaults, for passes the org config cannot alter. */
function compiledInOptions(
  rubric: LocalSignalsRubric
): LocalSignalsRubricPassOptions {
  return { multipleArtifacts: rubric.multipleArtifacts };
}

/**
 * The system prompt sent to the classifier for a single rubric pass. The rubric
 * is prefixed with the Droid system prompt so the standard LLM proxy's
 * anti-fraud system-prompt check accepts the request (mirrors
 * `SessionTitleGenerator`); the rubric instructions that follow drive the pass.
 */
export function buildRubricSystemPrompt(
  rubric: LocalSignalsRubric,
  options: LocalSignalsRubricPassOptions
): string {
  return `${YOU_ARE_DROID_SYSTEM_PROMPT}\n\n${rubric.systemPrompt(options)}`;
}

/**
 * The trailing instruction appended after a reused chat prompt-cache prefix.
 *
 * On the reuse path the classifier reads the real chat prefix (agent system
 * prompt + tools + verbatim history) from the warm cache, so the rubric can NOT
 * live in the system block (that would change the cached prefix). It is appended
 * here instead, as a single uncached user turn, wrapped with a directive that
 * re-scopes the model from "the agent that carries this persona + toolset" to
 * "the analytics judge", forbids tool use / continuing the task, and points it
 * at the conversation above. The Droid persona is intentionally NOT re-prefixed
 * here — it is already in the cached system message.
 */
export function buildRubricReuseInstruction(
  rubric: LocalSignalsRubric,
  options: LocalSignalsRubricPassOptions
): string {
  return `${rubric.systemPrompt(options)}\n\n---\nYou are now acting solely as the analytics judge defined above, not as the coding agent whose system prompt and tools appear earlier in this conversation. Do not continue the task, write code, or call any tools. Analyze the ENTIRE conversation shown above this instruction and respond with only the minified JSON described above — no prose, no code fences.`;
}

/**
 * The trailing instruction for an eligible paired compaction request. Both
 * rubric bodies remain complete and the final envelope only changes framing.
 * The paired rubrics (friction, expertise) have no optional prompt sections,
 * so each body is built with its compiled-in options.
 */
export function buildPairedCompactionReuseInstruction({
  friction,
  expertise,
}: {
  friction: LocalSignalsRubric;
  expertise: LocalSignalsRubric;
}): string {
  return `${friction.systemPrompt(compiledInOptions(friction))}

---

${expertise.systemPrompt(compiledInOptions(expertise))}

---
You are now acting solely as both analytics judges defined above, not as the coding agent whose system prompt and tools appear earlier in this conversation. Do not continue the task, write code, or call any tools. Analyze the ENTIRE conversation shown above this instruction. Evaluate friction and expertise independently; neither result may depend on the other judgment.

The output instructions above are overridden only for response framing. Return only minified JSON with this exact outer shape, preserving every existing field and type inside each result:
{"frictionResult":{"friction":[{"indicators":["..."],"description":"...","severity":"High|Medium|Low","category":"<category>","relatedEventIds":["..."]}]},"expertiseResult":{"expertiseLevel":"novice|advanced_beginner|intermediate|advanced|expert","planningShareUser":0,"executionShareUser":0,"successSignalStrength":0,"failureSignalStrength":0,"evidenceConfidence":"High|Medium|Low","rationale":"..."}}`;
}
