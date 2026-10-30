import { Box, Text } from 'ink';
import { useTranslation } from 'react-i18next';

import { QueuePlacement } from '@factory/droid-sdk-core/protocol/droid';

import { COLORS } from '@/components/chat/themedColors';
import {
  quickSelectIndex,
  useMenuListSelection,
} from '@/components/common/menuListSelection';
import { REVIEW_PRESETS } from '@/components/review/constants';
import type { ReviewPreset } from '@/components/review/types';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { isKey } from '@/keyboard/keyEventMatcher';

type Props = {
  width: number;
  onSelect: (preset: ReviewPreset, queuePlacement?: QueuePlacement) => void;
  presets?: ReviewPreset[];
};

export function PresetSelectionScreen({
  width,
  onSelect,
  presets = REVIEW_PRESETS,
}: Props) {
  const { t } = useTranslation();

  // Canonical menu-list selection: identity-based rows, wrap-around arrows
  // (the old hand-rolled handler wrapped at both ends), and number-key quick
  // select via onAdditionalKey. Enter stays in the custom handler below because
  // the hook's onSelect cannot see the Ctrl modifier (ctrl-enter queues).
  const { selectedIndex, selectedRow } = useMenuListSelection<ReviewPreset>({
    rows: presets,
    rowKey: (preset) => preset.id,
    wrapAround: true,
    enableCharKeys: false,
    onAdditionalKey: (event) => {
      const index = quickSelectIndex(event, presets.length);
      if (index === undefined) return false;
      onSelect(presets[index]);
      return true;
    },
  });

  useKeypressHandler((event) => {
    if (!isKey(event, NamedKey.Return) || !selectedRow) {
      return;
    }
    // Ctrl+Enter queues the generated review prompt at end-of-loop; plain
    // Enter steers (undefined -> EndOfTurn downstream).
    const queuePlacement = matchKeyboardChord(event, 'ctrl-enter')
      ? QueuePlacement.EndOfLoop
      : undefined;
    onSelect(selectedRow, queuePlacement);
  });

  const renderPreset = (preset: ReviewPreset, index: number) => {
    const isSelected = index === selectedIndex;
    const indicator = isSelected ? '› ' : '  ';
    const number = `${index + 1}.`;
    const color = isSelected ? COLORS.primary : undefined;
    const descriptionColor = isSelected ? undefined : COLORS.text.muted;

    return (
      <Box
        key={preset.id}
        flexDirection="row"
        marginBottom={index < presets.length - 1 ? 1 : 0}
      >
        <Text color={color}>
          {indicator}
          {number} {t(preset.name)}
        </Text>
        {preset.description && (
          <Text color={descriptionColor}> ({t(preset.description)})</Text>
        )}
      </Box>
    );
  };

  return (
    <Box
      width={width}
      flexDirection="column"
      paddingX={2}
      paddingY={1}
      borderStyle="round"
      borderColor={COLORS.border}
    >
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold>{t('common:review.presetTitle')}</Text>
          <Text color={COLORS.text.muted}>
            {t('common:review.presetSubtitle')}
          </Text>
        </Box>

        <Box marginTop={1} flexDirection="column">
          {presets.map((preset, index) => renderPreset(preset, index))}
        </Box>

        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('common:review.presetHelp', { count: presets.length })}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}
