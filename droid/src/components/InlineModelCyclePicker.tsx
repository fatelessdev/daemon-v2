import { Box, Text } from 'ink';
import { useMemo } from 'react';

import { parseUserModelSelection } from '@factory/utils/llm';

import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { useMenuWheel } from '@/components/mouse/useMenuWheel';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { getTuiModelDisplayInfo } from '@/models/config';
import { getSettingsService } from '@/services/SettingsService';

import type { UserModelSelection } from '@factory/common/llm';

interface CycleModel {
  model: string;
  label: string;
}

interface InlineModelCyclePickerProps {
  availableModels: string[];
  currentModel: string;
  onSelect: (modelId: UserModelSelection) => void;
  onCancel: () => void;
  /** Which of `availableModels` it lists; this machine's model access by default. */
  isAllowed?: (modelId: string) => boolean;
}

function getVisibleCycleRows(
  models: CycleModel[],
  selectedIndex: number
): (CycleModel & { index: number })[] {
  const length = models.length;
  if (length === 0) return [];

  const normalize = (index: number) => ((index % length) + length) % length;
  const currentIndex = normalize(selectedIndex);

  if (length === 1) {
    return [{ ...models[currentIndex], index: currentIndex }];
  }

  if (length === 2) {
    const nextIndex = normalize(currentIndex + 1);
    return [
      { ...models[currentIndex], index: currentIndex },
      { ...models[nextIndex], index: nextIndex },
    ];
  }

  const prevIndex = normalize(currentIndex - 1);
  const nextIndex = normalize(currentIndex + 1);
  return [
    { ...models[prevIndex], index: prevIndex },
    { ...models[currentIndex], index: currentIndex },
    { ...models[nextIndex], index: nextIndex },
  ];
}

export function InlineModelCyclePicker({
  availableModels,
  currentModel,
  onSelect,
  onCancel,
  isAllowed,
}: InlineModelCyclePickerProps) {
  const settingsService = getSettingsService();

  const allowedModels = useMemo(
    () =>
      availableModels.filter((id) =>
        isAllowed
          ? isAllowed(id)
          : settingsService.validateModelAccess(id).allowed
      ),
    [availableModels, settingsService, isAllowed]
  );

  const currentIndex = allowedModels.indexOf(currentModel);

  const labeledModels = useMemo(
    () =>
      allowedModels.map((model) => ({
        model,
        label: getTuiModelDisplayInfo(model).displayName,
      })),
    [allowedModels]
  );

  // Canonical menu-list selection: anchored on the current model, wrapping so
  // cycling with the arrows behaves like the model-cycle chord.
  const { selectedIndex, handleArrow } = useMenuListSelection<CycleModel>({
    rows: labeledModels,
    rowKey: (row) => row.model,
    anchorKey: currentIndex >= 0 ? currentModel : null,
    wrapAround: true,
    onSelect: (row) => {
      const parsed = parseUserModelSelection(row.model);
      if (parsed !== undefined) onSelect(parsed);
    },
    onCancel,
    enableCharKeys: false,
  });

  useMenuWheel(allowedModels.length > 0);

  const maxLabelWidth = useMemo(
    () => Math.max(0, ...labeledModels.map(({ label }) => label.length)),
    [labeledModels]
  );

  // The model-cycle chord (Ctrl+N) is a modifier chord the menu hook doesn't
  // own: it advances the selection with wraparound, same as down-arrow.
  useKeypressHandler((event) => {
    if (matchKeyboardChord(event, 'model-cycle')) {
      handleArrow(1);
    }
  });

  if (allowedModels.length === 0) {
    return null;
  }

  const rows = getVisibleCycleRows(labeledModels, selectedIndex);

  return (
    <Box flexDirection="column">
      {rows.map((row, i) => {
        const isCurrent = row.model === currentModel;
        const isSelected = row.index === selectedIndex;
        return (
          <Box key={`${row.model}-${row.index}-${i}`}>
            <Text>{' '.repeat(maxLabelWidth - row.label.length)}</Text>
            <Text
              bold={isSelected}
              color={isSelected ? COLORS.text.primary : COLORS.text.muted}
            >
              {row.label}
            </Text>
            <Text color={isCurrent ? COLORS.primary : undefined}>
              {isCurrent ? ' ●' : '  '}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}
