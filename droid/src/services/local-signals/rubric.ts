import { YOU_ARE_DROID_SYSTEM_PROMPT } from '@factory/common/cli';
import { MetaError } from '@factory/logging/errors';
import {
  getRubricMultipleArtifactsDefault,
  getRubricTranscriptPolicy,
  getSignalsRubrics,
} from '@factory/utils/signals';

import {
  buildClassificationFromModelOutput,
  buildExpertiseResultFromModelOutput,
  buildFrictionResultFromModelOutput,
} from '@/services/local-signals/buildClassification';
import type { LocalSignalsRubric } from '@/services/local-signals/types';

import type { LocalSignalsRubricPassOptions } from '@factory/utils/signals';

/** What only the live path adds to each shared rubric. */
const LIVE_PASSES: Readonly<
  Record<
    string,
    Pick<LocalSignalsRubric, 'buildClassification' | 'triggers' | 'incremental'>
  >
> = {
  intent_completeness: {
    buildClassification: buildClassificationFromModelOutput,
    triggers: ['todo_completion', 'compaction'],
    incremental: true,
  },
  friction: {
    buildClassification: buildFrictionResultFromModelOutput,
    // Compaction only: friction judges the whole session window for obstacles,
    // which is the full-segment snapshot compaction hands us. Keeping it off the
    // incremental todo_completion trigger also bounds the extra classifier spend.
    triggers: ['compaction'],
    incremental: false,
  },
  expertise: {
    buildClassification: buildExpertiseResultFromModelOutput,
    // Compaction only, like friction: expertise/attribution judgments need the
    // whole session window, and staying off the incremental todo_completion
    // trigger bounds the extra classifier spend to one pass per window.
    triggers: ['compaction'],
    incremental: false,
  },
};

const RUBRICS: readonly LocalSignalsRubric[] = getSignalsRubrics().map(
  (rubric): LocalSignalsRubric => {
    const live = LIVE_PASSES[rubric.rubricId];
    if (!live) {
      throw new MetaError('Local Signals rubric has no live pass', {
        key: rubric.rubricId,
      });
    }
    // Transcript shape and pass defaults come from the shared tables so the
    // live path and signals-async serialize a window the same way.
    const policy = getRubricTranscriptPolicy(rubric.rubricId);
    return {
      rubricId: rubric.rubricId,
      rootSessionsOnly: rubric.rootSessionsOnly,
      version: rubric.version,
      systemPrompt: rubric.systemPrompt,
      ...live,
      serializeWithMessageIds: policy.messageIds,
      serializeWithToolPayloads: policy.toolPayloads,
      multipleArtifacts: getRubricMultipleArtifactsDefault(rubric.rubricId),
    };
  }
);

/**
 * Every rubric the live classifier runs. Each is a distinct signal type whose
 * pass persists its own `rubricId`-keyed doc.
 */
export function getLocalSignalsRubrics(): readonly LocalSignalsRubric[] {
  return RUBRICS;
}

/**
 * The system prompt sent to the classifier for a single rubric pass. The rubric
 * is prefixed with the Droid system prompt so the standard LLM proxy's
 * anti-fraud system-prompt check accepts the request (mirrors
 * `SessionTitleGenerator`); the rubric instructions that follow drive the pass.
 */
export function buildRubricSystemPrompt(
  rubric: Pick<LocalSignalsRubric, 'systemPrompt'>,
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
  rubric: Pick<LocalSignalsRubric, 'systemPrompt'>,
  options: LocalSignalsRubricPassOptions
): string {
  return `${rubric.systemPrompt(options)}\n\n---\nYou are now acting solely as the analytics judge defined above, not as the coding agent whose system prompt and tools appear earlier in this conversation. Do not continue the task, write code, or call any tools. Analyze the ENTIRE conversation shown above this instruction and respond with only the minified JSON described above — no prose, no code fences.`;
}
