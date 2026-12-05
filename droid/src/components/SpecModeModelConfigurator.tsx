import { Box, Text } from 'ink';
import { forwardRef, useEffect, useImperativeHandle, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import {
  hasReasoningEnabled,
  isAnthropicModel,
  parseConcreteModelID,
} from '@factory/utils/llm';

import { COLORS } from '@/components/chat/themedColors';
import { SpecModeConfiguratorState } from '@/components/enums';
import { ModelSelector } from '@/components/ModelSelector';
import { ReasoningEffortSelector } from '@/components/ReasoningEffortSelector';
import type {
  SpecModeModelConfiguratorProps,
  SpecModeModelConfiguratorRef,
} from '@/components/types';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import { getTuiModelConfig } from '@/models/config';

import type { UserModelSelection } from '@factory/common/llm';

function isAnthropicModelById(rawId: string): boolean {
  const concrete = parseConcreteModelID(rawId);
  return concrete !== undefined && isAnthropicModel(concrete);
}

/**
 * Reasoning efforts a spec model may use next to the main model. An empty
 * list means the effort is not chosen: the spec model has at most one, or a
 * reasoning main model from another provider leaves it as is. An Anthropic
 * spec model behind a non-Anthropic main model only runs with reasoning off.
 */
export function getSpecModeReasoningEfforts({
  mainModel,
  mainReasoningEffort,
  specModel,
  supportedEfforts,
}: {
  mainModel: string;
  mainReasoningEffort: ReasoningEffort | undefined;
  specModel: string;
  supportedEfforts: ReasoningEffort[];
}): ReasoningEffort[] {
  const mainIsAnthropic = isAnthropicModelById(mainModel);
  if (
    supportedEfforts.length <= 1 ||
    (!mainIsAnthropic && hasReasoningEnabled(mainReasoningEffort))
  ) {
    return [];
  }
  if (!mainIsAnthropic && isAnthropicModelById(specModel)) {
    return [ReasoningEffort.Off];
  }
  return supportedEfforts;
}

export const SpecModeModelConfigurator = forwardRef<
  SpecModeModelConfiguratorRef,
  SpecModeModelConfiguratorProps
>(function SpecModeModelConfigurator(
  {
    onClose,
    onBack,
    onStateChange,
    currentMainModel,
    currentSpecModel,
    currentMainReasoningEffort,
    currentSpecReasoningEffort,
    onSetSpecModel,
    onClearSpecModel,
  },
  ref
) {
  const { t } = useTranslation();
  const [state, setState] = useState<SpecModeConfiguratorState>(
    SpecModeConfiguratorState.Asking
  );
  const [selectedOption, setSelectedOption] = useState<'yes' | 'no' | 'clear'>(
    'no'
  );
  const [pendingModel, setPendingModel] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const specModelConfig = currentSpecModel
    ? getTuiModelConfig(currentSpecModel)
    : null;

  // Expose handleEsc method to parent via ref
  useImperativeHandle(
    ref,
    () => ({
      handleEsc: () => {
        switch (state) {
          case SpecModeConfiguratorState.Asking:
            // At top level - go back to model selector
            if (onBack) {
              onBack();
            } else {
              onClose();
            }
            return true;
          case SpecModeConfiguratorState.SelectingModel:
            // In model selector - go back to asking
            setState(SpecModeConfiguratorState.Asking);
            return true;
          case SpecModeConfiguratorState.SelectingReasoning:
            // In reasoning selector - go back to model selector
            setState(SpecModeConfiguratorState.SelectingModel);
            return true;
          case SpecModeConfiguratorState.ClearConfirm:
            // Cancel clear - go back to asking
            setState(SpecModeConfiguratorState.Asking);
            return true;
          case SpecModeConfiguratorState.Error:
            // Dismiss error - go back to model selection
            setErrorMessage(null);
            setPendingModel(null);
            setState(SpecModeConfiguratorState.SelectingModel);
            return true;
          default:
            return false;
        }
      },
    }),
    [state, onBack, onClose]
  );

  // Notify parent when state changes to control global ESC handler
  useEffect(() => {
    if (onStateChange) {
      onStateChange(state);
    }
  }, [state, onStateChange]);

  useKeypressHandler(
    (event) => {
      const char = plainChar(event);
      if (state === SpecModeConfiguratorState.Error) {
        // Any key press returns to model selection
        setErrorMessage(null);
        setPendingModel(null); // Clear stale pending model
        setState(SpecModeConfiguratorState.SelectingModel);
        return;
      }

      if (state === SpecModeConfiguratorState.Asking) {
        if (isKey(event, NamedKey.Escape) || char === 'q') {
          // Use onBack if provided, otherwise onClose
          if (onBack) {
            onBack();
          } else {
            onClose();
          }
          return;
        }

        if (
          isKey(event, NamedKey.UpArrow) ||
          isKey(event, NamedKey.DownArrow)
        ) {
          if (currentSpecModel) {
            // If spec model exists, cycle through yes/no/clear
            setSelectedOption((prev) => {
              if (prev === 'yes')
                return isKey(event, NamedKey.UpArrow) ? 'clear' : 'no';
              if (prev === 'no')
                return isKey(event, NamedKey.UpArrow) ? 'yes' : 'clear';
              return isKey(event, NamedKey.UpArrow) ? 'no' : 'yes';
            });
          } else {
            // If no spec model, toggle between yes/no
            setSelectedOption((prev) => (prev === 'yes' ? 'no' : 'yes'));
          }
          return;
        }

        if (isKey(event, NamedKey.Return)) {
          if (selectedOption === 'yes') {
            setState(SpecModeConfiguratorState.SelectingModel);
          } else if (selectedOption === 'clear') {
            setState(SpecModeConfiguratorState.ClearConfirm);
          } else {
            onClose();
          }
          return;
        }
      }

      if (state === SpecModeConfiguratorState.ClearConfirm) {
        if (isKey(event, NamedKey.Escape) || char === 'q') {
          // Cancel - go back to asking
          setState(SpecModeConfiguratorState.Asking);
          return;
        }
        if (isKey(event, NamedKey.Return)) {
          void (async () => {
            await onClearSpecModel();
            onClose();
          })();
        }
      }
    },
    {
      isActive:
        state === SpecModeConfiguratorState.Asking ||
        state === SpecModeConfiguratorState.ClearConfirm ||
        state === SpecModeConfiguratorState.Error,
    }
  );

  const specEfforts = (model: string) =>
    getSpecModeReasoningEfforts({
      mainModel: currentMainModel,
      mainReasoningEffort: currentMainReasoningEffort,
      specModel: model,
      supportedEfforts: getTuiModelConfig(model).supportedReasoningEfforts,
    });

  const handleModelSelect = async (model: UserModelSelection) => {
    const efforts = specEfforts(model);
    if (efforts.length > 1) {
      setPendingModel(model);
      setState(SpecModeConfiguratorState.SelectingReasoning);
      return;
    }
    try {
      await onSetSpecModel(model, efforts[0]);
      onClose();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
      setState(SpecModeConfiguratorState.Error);
    }
  };

  const handleReasoningSelect = async (effort: ReasoningEffort) => {
    if (pendingModel) {
      try {
        await onSetSpecModel(pendingModel, effort);
        onClose();
      } catch (error) {
        setErrorMessage(error instanceof Error ? error.message : String(error));
        setState(SpecModeConfiguratorState.Error);
      }
    } else {
      // Handle unexpected case where pendingModel is null
      onClose(); // Close dialog as fallback
    }
  };

  if (state === SpecModeConfiguratorState.SelectingModel) {
    return (
      <ModelSelector
        currentModel={currentSpecModel || currentMainModel}
        currentReasoningEffort={currentSpecReasoningEffort}
        mainReasoningEffort={currentMainReasoningEffort}
        specModeModel={currentSpecModel}
        specModeReasoningEffort={currentSpecReasoningEffort}
        onSelect={handleModelSelect}
        onCancel={() => setState(SpecModeConfiguratorState.Asking)}
      />
    );
  }

  if (state === SpecModeConfiguratorState.SelectingReasoning && pendingModel) {
    return (
      <ReasoningEffortSelector
        currentEffort={currentSpecReasoningEffort}
        supportedEfforts={specEfforts(pendingModel)}
        disabledEfforts={
          getTuiModelConfig(pendingModel).disabledReasoningEfforts
        }
        onSelect={handleReasoningSelect}
        onCancel={() => setState(SpecModeConfiguratorState.SelectingModel)}
      />
    );
  }

  if (state === SpecModeConfiguratorState.ClearConfirm) {
    return (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={COLORS.border}
      >
        <Box paddingX={1} paddingY={1}>
          <Text>{t('common:specModelConfigurator.clearConfirm')}</Text>
        </Box>
        <Box paddingX={1}>
          <Text color={COLORS.text.muted}>
            {t('common:specModelConfigurator.clearHint')}
          </Text>
        </Box>
      </Box>
    );
  }

  if (state === SpecModeConfiguratorState.Error && errorMessage) {
    return (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={COLORS.error}
        paddingX={1}
        paddingY={1}
      >
        <Box paddingBottom={1}>
          <Text bold color={COLORS.error}>
            ⚠{' '}
            {errorMessage?.toLowerCase().includes('compatibility')
              ? t('common:specModelConfigurator.errorCompatibility')
              : t('common:specModelConfigurator.errorConfiguration')}
          </Text>
        </Box>
        <Box>
          <Text wrap="wrap">{errorMessage}</Text>
        </Box>
        <Box paddingTop={1}>
          <Text color={COLORS.text.muted}>
            {t('common:specModelConfigurator.errorDismissHint')}
          </Text>
        </Box>
      </Box>
    );
  }

  // Default: asking state
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={COLORS.border}>
      <Box paddingX={1} paddingTop={1}>
        <Text bold>{t('common:specModelConfigurator.title')}</Text>
      </Box>

      <Box paddingX={1} paddingTop={1}>
        <Text color={COLORS.text.muted}>
          {t('common:specModelConfigurator.description')}
        </Text>
      </Box>

      {currentSpecModel && (
        <Box paddingX={1} paddingTop={1}>
          <Text color={COLORS.text.muted}>
            {t('common:specModelConfigurator.currentModel')}{' '}
            <Text color={COLORS.primary}>{specModelConfig?.displayName}</Text>
          </Text>
        </Box>
      )}

      <Box paddingX={1} paddingTop={1}>
        <Text>{t('common:specModelConfigurator.selectPrompt')}</Text>
      </Box>

      <Box flexDirection="column" paddingX={1} paddingTop={1} paddingBottom={1}>
        <Box>
          <Text
            color={
              selectedOption === 'yes' ? COLORS.text.primary : COLORS.text.muted
            }
            bold={selectedOption === 'yes'}
          >
            {t('common:specModelConfigurator.optionYes')}
          </Text>
        </Box>
        <Box>
          <Text
            color={
              selectedOption === 'no' ? COLORS.text.primary : COLORS.text.muted
            }
            bold={selectedOption === 'no'}
          >
            {currentSpecModel
              ? t('common:specModelConfigurator.optionNoKeepCurrent')
              : t('common:specModelConfigurator.optionNoKeepMain')}
          </Text>
        </Box>
        {currentSpecModel && (
          <Box>
            <Text
              color={
                selectedOption === 'clear'
                  ? COLORS.text.primary
                  : COLORS.text.muted
              }
              bold={selectedOption === 'clear'}
            >
              {t('common:specModelConfigurator.optionClear')}
            </Text>
          </Box>
        )}
      </Box>

      <Box paddingX={1}>
        <Text color={COLORS.text.muted}>
          {t('common:specModelConfigurator.navigationHint')}
        </Text>
      </Box>
    </Box>
  );
});
