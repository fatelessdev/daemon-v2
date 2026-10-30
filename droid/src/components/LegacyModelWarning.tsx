import { Box, Text } from 'ink';
import { useState } from 'react';

import { COLORS } from '@/components/chat/themedColors';
import { LegacyModelWarningOption } from '@/components/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { getI18n } from '@/i18n';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';

interface LegacyModelWarningProps {
  width: number;
  /** Display name of the legacy model the user just picked. */
  legacyModelName: string;
  /** Display name of the selectable replacement. */
  replacementModelName: string;
  /** Recommended path: switch to the replacement. */
  onSwitchToLatest: () => void;
  /** Explicit override: proceed with the legacy model as selected. */
  onKeepUsingLegacy: () => void;
  onCancel: () => void;
}

/**
 * Shown in place of the model list when a user selects a model flagged
 * `legacy` in the registry (and hasn't already overridden that model).
 * "Switch to latest" is pre-selected; "Keep using legacy" is one arrow-press
 * away, matching the graceful (not blocking) warning shape from the
 * legacy-model rollout plan.
 */
export function LegacyModelWarning({
  width,
  legacyModelName,
  replacementModelName,
  onSwitchToLatest,
  onKeepUsingLegacy,
  onCancel,
}: LegacyModelWarningProps) {
  const [selectedOption, setSelectedOption] =
    useState<LegacyModelWarningOption>(LegacyModelWarningOption.SwitchToLatest);

  useKeypressHandler(
    (event) => {
      const char = plainChar(event);
      if (char === '1') {
        setSelectedOption(LegacyModelWarningOption.SwitchToLatest);
        onSwitchToLatest();
      } else if (char === '2') {
        setSelectedOption(LegacyModelWarningOption.KeepUsingLegacy);
        onKeepUsingLegacy();
      } else if (
        isKey(event, NamedKey.UpArrow) ||
        isKey(event, NamedKey.DownArrow)
      ) {
        setSelectedOption((previous) =>
          previous === LegacyModelWarningOption.SwitchToLatest
            ? LegacyModelWarningOption.KeepUsingLegacy
            : LegacyModelWarningOption.SwitchToLatest
        );
      } else if (isKey(event, NamedKey.Return)) {
        if (selectedOption === LegacyModelWarningOption.SwitchToLatest) {
          onSwitchToLatest();
        } else {
          onKeepUsingLegacy();
        }
      } else if (isKey(event, NamedKey.Escape)) {
        onCancel();
      }
    },
    { isActive: true }
  );

  const isSwitchSelected =
    selectedOption === LegacyModelWarningOption.SwitchToLatest;

  return (
    <Box flexDirection="column" width={width}>
      <Box
        borderStyle="round"
        borderColor={COLORS.border}
        padding={1}
        flexDirection="column"
        marginBottom={1}
      >
        <Text bold color={COLORS.warning}>
          {getI18n().t('common:legacyModelWarning.title')}
        </Text>
        <Box marginTop={1}>
          <Text>
            {getI18n().t('common:legacyModelWarning.description', {
              legacyModel: legacyModelName,
            })}
          </Text>
        </Box>
      </Box>

      <Box flexDirection="column" marginBottom={1}>
        <Text
          bold={isSwitchSelected}
          color={isSwitchSelected ? COLORS.primary : undefined}
        >
          {isSwitchSelected ? '> ' : '  '}
          {getI18n().t('common:legacyModelWarning.switchToLatestNamed', {
            replacementModel: replacementModelName,
          })}
        </Text>
        <Text
          bold={!isSwitchSelected}
          color={isSwitchSelected ? undefined : COLORS.primary}
        >
          {isSwitchSelected ? '  ' : '> '}
          {getI18n().t('common:legacyModelWarning.keepUsingLegacy')}
        </Text>
        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {getI18n().t('common:legacyModelWarning.navigationHint')}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}
