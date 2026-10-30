import { useTranslation } from 'react-i18next';

import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { MenuOptionRow } from '@/components/common/MenuOptionRow';
import type { OutputStyleOption } from '@/hooks/types';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { displayWidth, truncateEndByDisplayWidth } from '@/utils/displayWidth';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type { OutputStyleId } from '@factory/common/settings';

const MAX_MENU_WIDTH = 78;
const MENU_LABEL_HORIZONTAL_OVERHEAD = 6;
const MENU_DESCRIPTION_HORIZONTAL_OVERHEAD = 8;

interface OutputStyleSelectorProps {
  title?: string;
  currentId: OutputStyleId;
  options: OutputStyleOption[];
  onSelect: (id: OutputStyleId) => void;
  onCancel: () => void;
}

function safeText(value: string): string {
  return sanitizeTerminalDisplayText(value, { stripSgr: true }).replace(
    /\s*\n+\s*/g,
    ' '
  );
}

export function OutputStyleSelector({
  title,
  currentId,
  options,
  onSelect,
  onCancel,
}: OutputStyleSelectorProps) {
  const { t } = useTranslation();
  const { width: terminalWidth } = useTerminalDimensions();
  const initialIndex = options.findIndex((option) => option.id === currentId);
  const { selectedIndex } = useMenuListSelection({
    rows: options,
    rowKey: (option) => option.id,
    anchorKey: options[initialIndex]?.id ?? null,
    wrapAround: true,
    onSelect: (option) => {
      if (option.disabledReason !== undefined) {
        return;
      }
      if (option.id === currentId) {
        onCancel();
        return;
      }
      onSelect(option.id);
    },
    onCancel,
  });
  const menuWidth = Math.max(1, Math.min(MAX_MENU_WIDTH, terminalWidth - 2));
  const labelWidth = Math.max(1, menuWidth - MENU_LABEL_HORIZONTAL_OVERHEAD);
  const descriptionWidth = Math.max(
    1,
    menuWidth - MENU_DESCRIPTION_HORIZONTAL_OVERHEAD
  );
  const currentLabel = t('common:outputStyleSelector.current');

  return (
    <MenuContainer
      title={title ?? t('common:outputStyleSelector.title')}
      paddingY={0}
      width={menuWidth}
    >
      {options.map((option, index) => {
        const rawLabel = option.labelKey
          ? t(option.labelKey)
          : safeText(option.name);
        const isCurrent = option.id === currentId;
        const boundedCurrentLabel = isCurrent
          ? truncateEndByDisplayWidth(
              currentLabel,
              Math.max(0, Math.floor(labelWidth / 2))
            )
          : currentLabel;
        const currentLabelWidth = isCurrent
          ? displayWidth(boundedCurrentLabel) + 1
          : 0;
        const label = truncateEndByDisplayWidth(
          rawLabel,
          Math.max(0, labelWidth - currentLabelWidth)
        );
        const source = t(
          `common:outputStyleSelector.sources.${option.sourceKind}`
        );
        const optionDescription = option.descriptionKey
          ? t(option.descriptionKey)
          : option.description;
        const details = option.disabledReason
          ? `${t('common:outputStyleSelector.invalid')} · /diagnostics · ${source}`
          : optionDescription
            ? `${source} · ${safeText(optionDescription)}`
            : source;
        const description = truncateEndByDisplayWidth(
          details,
          descriptionWidth
        );

        return (
          <MenuOptionRow
            key={option.id}
            label={label}
            description={description}
            isSelected={index === selectedIndex}
            isCurrent={isCurrent}
            currentLabel={boundedCurrentLabel}
            unselectable={option.disabledReason !== undefined}
          />
        );
      })}
    </MenuContainer>
  );
}
