import { Text } from 'ink';
import { useTranslation } from 'react-i18next';

import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

import { COLORS } from '@/components/chat/themedColors';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { getReasoningEffortDisplayName } from '@/models/config';

interface ReasoningEffortSelectorProps {
  /** Undefined when the default option is current. */
  currentEffort: ReasoningEffort | undefined;
  supportedEfforts: ReasoningEffort[];
  onSelect: (effort: ReasoningEffort) => void;
  onCancel: () => void;
  title?: string;
  /** A first row that leaves the effort to its default. */
  defaultOption?: { label: string; onSelect: () => void };
}

const DEFAULT_ROW_KEY = 'default';

interface EffortRow {
  key: string;
  label: string;
  isCurrent: boolean;
  select: () => void;
}

export function ReasoningEffortSelector({
  currentEffort,
  supportedEfforts,
  onSelect,
  onCancel,
  title,
  defaultOption,
}: ReasoningEffortSelectorProps) {
  const { t } = useTranslation();
  const rows: EffortRow[] = [
    ...(defaultOption
      ? [
          {
            key: DEFAULT_ROW_KEY,
            label: defaultOption.label,
            isCurrent: currentEffort === undefined,
            select: defaultOption.onSelect,
          },
        ]
      : []),
    ...supportedEfforts.map((effort) => ({
      key: effort,
      label: getReasoningEffortDisplayName(effort),
      isCurrent: effort === currentEffort,
      select: () => onSelect(effort),
    })),
  ];

  const { selectedIndex } = useMenuListSelection({
    rows,
    rowKey: (row) => row.key,
    anchorKey: (rows.find((row) => row.isCurrent) ?? rows[0])?.key ?? null,
    onSelect: (row) => row.select(),
    onCancel,
  });

  return (
    <MenuContainer title={title ?? t('common:reasoningEffort.title')}>
      {rows.map(({ key, label, isCurrent }, index) => {
        const isSelected = index === selectedIndex;
        const color: string | undefined = isSelected
          ? COLORS.primary
          : undefined;

        return (
          <Text key={key} color={color}>
            {isSelected ? '> ' : '  '}
            {label}
            {isCurrent && (
              <Text color={COLORS.text.secondary}>
                {' '}
                {t('common:reasoningEffort.current')}
              </Text>
            )}
          </Text>
        );
      })}
    </MenuContainer>
  );
}
