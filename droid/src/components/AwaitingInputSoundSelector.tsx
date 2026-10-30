import { useTranslation } from 'react-i18next';

import { BuiltInSound } from '@factory/common/settings';

import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { MenuOptionRow } from '@/components/common/MenuOptionRow';
import type { SoundOption } from '@/utils/types';

interface AwaitingInputSoundSelectorProps {
  currentSound: SoundOption;
  onSelect: (sound: SoundOption) => void;
  onCancel: () => void;
}

interface SoundOptionItem {
  value: SoundOption;
  labelKey: string;
  descriptionKey: string;
  selectable?: boolean;
}

const BASE_SOUND_OPTIONS: SoundOptionItem[] = [
  {
    value: 'off',
    labelKey: 'common:awaitingInputSoundSelector.off',
    descriptionKey: 'common:awaitingInputSoundSelector.offDescription',
  },
  {
    value: 'bell',
    labelKey: 'common:awaitingInputSoundSelector.terminalBell',
    descriptionKey: 'common:awaitingInputSoundSelector.terminalBellDescription',
  },
  {
    value: BuiltInSound.FX_OK01,
    labelKey: 'common:awaitingInputSoundSelector.fxOk01Label',
    descriptionKey: 'common:awaitingInputSoundSelector.fxOk01Description',
  },
  {
    value: BuiltInSound.FX_ACK01,
    labelKey: 'common:awaitingInputSoundSelector.fxAck01Label',
    descriptionKey: 'common:awaitingInputSoundSelector.fxAck01Description',
  },
  {
    value: '',
    labelKey: 'common:awaitingInputSoundSelector.customSound',
    descriptionKey:
      'common:awaitingInputSoundSelector.customSoundSetDescription',
    selectable: false,
  },
];

/**
 * Checks if a sound option is a custom file path
 */
function isCustomSoundPath(sound: SoundOption): boolean {
  return (
    sound !== 'off' &&
    sound !== 'bell' &&
    !Object.values(BuiltInSound).includes(sound as BuiltInSound)
  );
}

/** Stable row identity: the sound value, with a fixed key for the custom-sound placeholder row (empty value). */
function soundOptionRowKey(option: SoundOptionItem): string {
  return option.value !== '' ? option.value : 'custom-placeholder';
}

export function AwaitingInputSoundSelector({
  currentSound,
  onSelect,
  onCancel,
}: AwaitingInputSoundSelectorProps) {
  const { t } = useTranslation();

  // Build options list, replacing placeholder with actual custom sound if present
  const soundOptions: SoundOptionItem[] = BASE_SOUND_OPTIONS.map((opt) => {
    // Replace the custom sound placeholder (identified by empty value) with actual custom sound
    if (opt.value === '' && isCustomSoundPath(currentSound)) {
      return {
        value: currentSound,
        labelKey: 'common:awaitingInputSoundSelector.customSound',
        descriptionKey:
          'common:awaitingInputSoundSelector.customSoundFileDescription',
        selectable: true,
      };
    }
    return opt;
  });

  const initialIndex = Math.max(
    0,
    soundOptions.findIndex((opt) => opt.value === currentSound)
  );

  const { selectedIndex } = useMenuListSelection({
    rows: soundOptions,
    isSelectable: (option) => option.selectable !== false,
    rowKey: soundOptionRowKey,
    anchorKey:
      soundOptions[initialIndex] !== undefined
        ? soundOptionRowKey(soundOptions[initialIndex])
        : null,
    wrapAround: true,
    onSelect: (option) => {
      // If selecting the current option, go back to settings
      if (option.value === currentSound) {
        onCancel();
      } else {
        onSelect(option.value);
      }
    },
    onCancel,
  });

  return (
    <MenuContainer
      title={t('common:awaitingInputSoundSelector.title')}
      paddingY={0}
    >
      {soundOptions.map((option, index) => {
        const isSelected = index === selectedIndex;
        const isCurrent = option.value === currentSound;
        const isUnselectable = option.selectable === false;
        const displayLabel = t(option.labelKey);
        const displayDescription = isCustomSoundPath(option.value)
          ? t(option.descriptionKey, { path: option.value })
          : t(option.descriptionKey);

        return (
          <MenuOptionRow
            key={soundOptionRowKey(option)}
            label={displayLabel}
            description={displayDescription}
            isSelected={isSelected}
            isCurrent={isCurrent}
            currentLabel={t('common:awaitingInputSoundSelector.current')}
            unselectable={isUnselectable}
          />
        );
      })}
    </MenuContainer>
  );
}
