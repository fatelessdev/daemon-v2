import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import {
  FactoryDroidMessage,
  isVisibleProgressUpdate,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { TOOL_LLM_ID_ASK_USER } from '@factory/droid-sdk-core/protocol/tools';
import {
  findClosestModelId,
  getLLMConfig,
  resolveCustomModelCapabilityId,
} from '@factory/utils/llm';
import { findCustomModel } from '@factory/utils/models';

import { isAgentDrivenSession } from '@/services/mission/sessionTags';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { isVisibleUserMessage } from '@/utils/sessionTitleSource';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';

import type { TuiModelConfig } from '@factory/common/cli';

/** Sent to Claude sessions created with the cadence gate on after a quiet stretch of tool calls. */
export const QUIET_TURN_REMINDER = wrapInSystemReminder(
  "The user hasn't heard from you in a while: say in a few words what you're doing, then continue."
);

const QUIET_STEPS_PER_REMINDER = 5;
const MAX_REMINDERS_PER_QUIET_STRETCH = 3;

/**
 * Whether this model gets the progress-update cadence prompt and the
 * quiet-turn reminder. `registryProvider` is the provider of the model's
 * registry family; when the registry knows the model it decides (Claude over
 * Bedrock Converse counts, GLM behind an Anthropic-compatible API does not),
 * and an opaque custom alias falls back to the configured `modelProvider`.
 * Reads the session's creation-time marker, not the live gate, so the system
 * prompt never changes mid-session. Agent-driven sessions (Task subagents,
 * missions v1 workers) are excluded: their output goes to another agent, not
 * to a person.
 */
export function usesClaudeProgressUpdateCadence(
  registryProvider: ModelProvider | undefined,
  modelProvider: ModelProvider
): boolean {
  const sessionService = getSessionService();
  return (
    (registryProvider ?? modelProvider) === ModelProvider.ANTHROPIC &&
    sessionService.getClaudeProgressUpdateCadence() &&
    !isAgentDrivenSession(sessionService.getCurrentSessionTags())
  );
}

/**
 * The registry family provider of the session's active model, resolved the way
 * requests resolve it: a custom model's explicit `baseModelId` outranks its
 * upstream name, so the reminder check agrees with the system prompt. Undefined
 * when the registry does not know the model.
 */
export function getActiveModelRegistryProvider(
  modelSetting: string,
  modelConfig: Pick<TuiModelConfig, 'id'>
): ModelProvider | undefined {
  const customModel = findCustomModel(
    modelSetting,
    getSettingsService().getCustomModels()
  );
  const registryModelId = customModel
    ? resolveCustomModelCapabilityId(customModel)
    : findClosestModelId(modelConfig.id);
  return registryModelId
    ? getLLMConfig({ modelId: registryModelId }).provider
    : undefined;
}

function hasUserFacingOutput(message: FactoryDroidMessage): boolean {
  return message.content.some(
    (block) =>
      (block.type === MessageContentBlockType.Text && !!block.text.trim()) ||
      isVisibleProgressUpdate(block) ||
      // The question is shown to the user and the answer comes back as a
      // tool result, so the exchange ends a quiet stretch.
      (block.type === MessageContentBlockType.ToolUse &&
        block.name === TOOL_LLM_ID_ASK_USER)
  );
}

function isQuietTurnReminder(message: FactoryDroidMessage): boolean {
  return (
    message.role === MessageRole.User &&
    message.visibility === MessageVisibility.LLMOnly &&
    message.content.some(
      (block) =>
        block.type === MessageContentBlockType.Text &&
        block.text === QUIET_TURN_REMINDER
    )
  );
}

/**
 * The quiet-turn reminder owed before the next request, or null. A quiet
 * stretch is the run of tool-calling assistant steps since the user last saw
 * the model write, either text or a progress update, or since the latest
 * user message. The reminder is owed after every
 * {@link QUIET_STEPS_PER_REMINDER} quiet steps, at most
 * {@link MAX_REMINDERS_PER_QUIET_STRETCH} times per stretch. Reads only the
 * history it is given, so callers pass the suffix after the latest summary.
 */
export function getQuietTurnReminder(
  history: readonly FactoryDroidMessage[]
): string | null {
  let quietStepsSinceReminder = 0;
  let remindersInStretch = 0;
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index];
    if (message.role === MessageRole.Assistant) {
      if (hasUserFacingOutput(message)) break;
      if (
        remindersInStretch === 0 &&
        message.content.some(
          (block) => block.type === MessageContentBlockType.ToolUse
        )
      ) {
        quietStepsSinceReminder++;
      }
    } else if (isVisibleUserMessage(message)) {
      break;
    } else if (isQuietTurnReminder(message)) {
      remindersInStretch++;
    }
  }
  return quietStepsSinceReminder >= QUIET_STEPS_PER_REMINDER &&
    remindersInStretch < MAX_REMINDERS_PER_QUIET_STRETCH
    ? QUIET_TURN_REMINDER
    : null;
}
