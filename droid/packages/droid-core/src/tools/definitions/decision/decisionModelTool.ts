import {
  DecisionModelEvaluateRequestSchema,
  DecisionModelEvaluateResponseSchema,
} from '@factory/common/api/decision-models';
import {
  ToolExecutionLocation,
  TOOL_LLM_ID_DECISION_MODEL,
} from '@factory/droid-sdk-core/protocol/tools';
import {
  DEFAULT_DECISION_MODEL,
  getDecisionModel,
} from '@factory/utils/decision-models';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

const { maxChoiceOptions, maxScoreLevels } = getDecisionModel(
  DEFAULT_DECISION_MODEL
);

const DECISION_MODEL_DESCRIPTION = `Answers typed questions about a piece of content with a decision model (${DEFAULT_DECISION_MODEL} by default): a small, fast, low-cost model that returns calibrated probabilities instead of free text.
Use it for classification, yes/no judgments, and graded scoring, especially when the same judgment repeats over many items (inside Script, call it per item or batch several questions per call). Do not use it for open-ended generation, reasoning chains, or anything that needs a written answer.
- \`state\`: the content every question is evaluated against. Plain text, or a JSON object/array (records, chat logs, application state). The model sees only \`state\` and the questions, never the conversation.
- \`questions\`: map of your own question id to a question. Answers come back under the same ids. Each question has \`type\`, \`instructions\` (the question), and \`criteria\`:
  - \`noul\`: yes/no. Optional \`criteria: { true: "...", false: "..." }\`. Answer \`noul\` is a 0-1 probability of yes.
  - \`choice\`: pick one option. \`criteria\` maps option name to a description (or null), up to ${maxChoiceOptions} options. Answer has \`choice\`, per-option \`probabilities\`, and \`confidence\`.
  - \`score\`: ordered levels. \`criteria\` is an array of level descriptions, lowest first, up to ${maxScoreLevels} levels. Answer has \`score\` (0-based level index, fractional), \`legend\`, \`probabilities\`, and \`confidence\`.
\`instructions\` may be an object: put the question in one field and supporting data in others, then reference those fields by name in backticks.
Write criteria that are mutually exclusive and specific; the answer quality depends on them. Treat a low \`confidence\` as "uncertain" rather than forcing a decision.`;

/**
 * Client-executed tool that evaluates typed questions against a state with a
 * registry decision model through the Factory decision-model API. The CLI
 * registers it behind the `decision_models` feature flag.
 */
export const decisionModelTool = createTool({
  id: 'decision-model',
  llmId: TOOL_LLM_ID_DECISION_MODEL,
  backendOnly: true,
  uiGroupId: ToolUIGroupId.DecisionModel,
  displayName: 'Decision Model',
  description: DECISION_MODEL_DESCRIPTION,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: DecisionModelEvaluateRequestSchema,
  outputSchemas: { result: DecisionModelEvaluateResponseSchema },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.Network],
  toolkit: Toolkit.Base,
  deferred: true,
  isToolEnabled: true,
});
