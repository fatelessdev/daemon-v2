import { SubagentSoundMode } from '@factory/common/settings';

import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { MenuOptionRow } from '@/components/common/MenuOptionRow';
import { getI18n } from '@/i18n';

interface SubagentSoundSelectorProps {
  currentMode: SubagentSoundMode;
  onSelect: (mode: SubagentSoundMode) => void;
  onCancel: () => void;
}

interface SubagentSoundOption {
  value: SubagentSoundMode;
  labelKey: string;
  descriptionKey: string;
}

const SUBAGENT_SOUND_OPTIONS: SubagentSoundOption[] = [
  {
    value: SubagentSoundMode.Off,
    labelKey: 'common:subagentSoundSelector.offLabel',
    descriptionKey: 'common:subagentSoundSelector.offDescription',
  },
  {
    value: SubagentSoundMode.Quiet,
    labelKey: 'common:subagentSoundSelector.quietLabel',
    descriptionKey: 'common:subagentSoundSelector.quietDescription',
  },
  {
    value: SubagentSoundMode.Inherit,
    labelKey: 'common:subagentSoundSelector.inheritLabel',
    descriptionKey: 'common:subagentSoundSelector.inheritDescription',
  },
];

export function SubagentSoundSelector({
  currentMode,
  onSelect,
  onCancel,
}: SubagentSoundSelectorProps) {
  const initialIndex = Math.max(
    0,
    SUBAGENT_SOUND_OPTIONS.findIndex((opt) => opt.value === currentMode)
  );

  const { selectedIndex } = useMenuListSelection({
    rows: SUBAGENT_SOUND_OPTIONS,
    rowKey: (option) => option.value,
    anchorKey: SUBAGENT_SOUND_OPTIONS[initialIndex]?.value ?? null,
    wrapAround: true,
    onSelect: (option) => {
      if (option.value === currentMode) {
        onCancel();
      } else {
        onSelect(option.value);
      }
    },
    onCancel,
  });

  const { t } = getI18n();

  return (
    <MenuContainer title={t('common:subagentSoundSelector.title')} paddingY={0}>
      {SUBAGENT_SOUND_OPTIONS.map((option, index) => (
        <MenuOptionRow
          key={option.value}
          label={t(option.labelKey)}
          description={t(option.descriptionKey)}
          isSelected={index === selectedIndex}
          isCurrent={option.value === currentMode}
          currentLabel={t('common:subagentSoundSelector.current')}
        />
      ))}
    </MenuContainer>
  );
}
