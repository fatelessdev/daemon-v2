import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { getFlag } from '@factory/runtime/feature-flags';
import { getBaseVariant, getFastVariant, getModel } from '@factory/utils/llm';
import { resolveHardDeprecatedModelFallbackCore } from '@factory/utils/models';

import { getCommandSessionId } from '@/commands/_helpers/commandSession';
import { SlashCommand, CommandContext, CommandResult } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import {
  isModelAllowed,
  isModelFeatureFlagEnabled,
} from '@/models/availability';
import { getTuiModelConfig } from '@/models/config';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getSettingsService } from '@/services/SettingsService';

function notify(
  addMessage: CommandContext['addEphemeralSystemMessage'],
  message: string
): void {
  addMessage(message, {
    messageType: MessageType.SystemNotification,
    visibility: MessageVisibility.UserOnly,
  });
}

async function getRetiredFastModeMessage(
  modelId: string
): Promise<string | undefined> {
  try {
    const resolution = resolveHardDeprecatedModelFallbackCore(modelId, {
      getFlag,
      isCandidateAllowed: isModelAllowed,
    });
    if (!resolution) {
      return undefined;
    }

    const config = getModel(modelId);
    if (!config.baseVariant) {
      return undefined;
    }

    const baseConfig = getModel(config.baseVariant);
    const fallbackModelId = resolution.fallbackModelId;
    const fallbackConfig = fallbackModelId
      ? getModel(fallbackModelId)
      : undefined;
    const fastFallbackName =
      fallbackModelId &&
      fallbackConfig?.baseVariant &&
      (await isModelFeatureFlagEnabled(fallbackModelId))
        ? fallbackConfig.shortName
        : undefined;

    if (fastFallbackName) {
      return [
        `${config.shortName} has been retired.`,
        `${baseConfig.shortName} remains available.`,
        `Use /model to switch to ${fastFallbackName}.`,
      ].join(' ');
    }

    return [
      `${config.shortName} has been retired.`,
      `${baseConfig.shortName} remains available; use a newer fast mode model if you need fast mode.`,
    ].join(' ');
  } catch {
    return undefined;
  }
}

// eslint-disable-next-line factory/constants-file-organization
export const fastCommand: SlashCommand = {
  name: 'fast',
  description: 'Enable fast mode for the current model (/fast off to disable)',
  execute: async (
    args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    const { addEphemeralSystemMessage } = context;
    const arg = args[0]?.toLowerCase();

    if (arg && arg !== 'on' && arg !== 'off') {
      notify(
        addEphemeralSystemMessage,
        `Invalid argument "${args[0]}". Usage: /fast, /fast on, or /fast off`
      );
      return { handled: true };
    }

    // Read current model from SSM/SessionStore (source of truth in daemon mode)
    const sessionId = getCommandSessionId(context);
    const adapter = getTuiDaemonAdapter();
    const ssm = adapter.getSessionStateManager();
    const defaultStore = ssm.getDefaultSettingsStore();
    const store = sessionId
      ? (ssm.getSessionManager(sessionId)?.getStore() ?? defaultStore)
      : defaultStore;
    const currentModel =
      context.currentModelId ??
      store.getModelId() ??
      getSettingsService().getModel();

    if (!currentModel) {
      notify(
        addEphemeralSystemMessage,
        'No model is currently set for this session'
      );
      return { handled: true };
    }

    const isOn = !arg || arg === 'on';
    const isCurrentlyFast = !!getBaseVariant(currentModel);

    if (isOn && isCurrentlyFast) {
      const config = getTuiModelConfig(currentModel);
      notify(
        addEphemeralSystemMessage,
        `⚡ Already in fast mode (${config.shortDisplayName || currentModel})`
      );
      return { handled: true };
    }

    if (!isOn && !isCurrentlyFast) {
      const config = getTuiModelConfig(currentModel);
      notify(
        addEphemeralSystemMessage,
        `Already using base model (${config.shortDisplayName || currentModel})`
      );
      return { handled: true };
    }

    const targetModel = isOn
      ? getFastVariant(currentModel)
      : getBaseVariant(currentModel);

    if (!targetModel) {
      const config = getTuiModelConfig(currentModel);
      const errorMsg = `No fast mode available for ${config.shortDisplayName || currentModel}`;
      notify(addEphemeralSystemMessage, errorMsg);
      return { handled: true };
    }

    const retiredFastModeMessage = isOn
      ? await getRetiredFastModeMessage(targetModel)
      : undefined;
    if (retiredFastModeMessage) {
      notify(addEphemeralSystemMessage, retiredFastModeMessage);
      return { handled: true };
    }

    if (isOn && !(await isModelFeatureFlagEnabled(targetModel))) {
      const config = getTuiModelConfig(currentModel);
      notify(
        addEphemeralSystemMessage,
        `Fast mode is not available for ${config.shortDisplayName || currentModel}`
      );
      return { handled: true };
    }

    if (!isModelAllowed(targetModel)) {
      const currentConfig = getTuiModelConfig(currentModel);
      const targetConfig = getTuiModelConfig(targetModel);
      notify(
        addEphemeralSystemMessage,
        isOn
          ? `Fast mode for ${currentConfig.shortDisplayName || currentModel} is disabled by your organization's model policy`
          : `Cannot switch back to base model (${targetConfig.shortDisplayName || targetModel}) because it is disabled by your organization's model policy`
      );
      return { handled: true };
    }

    // Propagate model change to daemon and await completion
    // This updates SSM/SessionStore, which is the source of truth
    if ((await context.updateSettings?.({ modelId: targetModel })) === false) {
      return { handled: true };
    }

    const config = getTuiModelConfig(targetModel);
    const isSwitchingToFast = !!getBaseVariant(targetModel);
    notify(
      addEphemeralSystemMessage,
      `${isSwitchingToFast ? '⚡ ' : ''}Switched to ${config.shortDisplayName || targetModel}`
    );
    return { handled: true };
  },
};
