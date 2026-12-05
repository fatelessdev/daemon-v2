import { Text } from 'ink';

import { COLORS } from '@/components/chat/themedColors';

interface Tab<T extends string> {
  id: T;
  label: string;
  color?: string;
}

interface TabHeaderProps<T extends string> {
  tabs: Tab<T>[];
  activeTab: T;
}

// One Text so a bar wider than its frame truncates instead of wrapping into
// rows the surrounding layout does not budget for.
export function TabHeader<T extends string>({
  tabs,
  activeTab,
}: TabHeaderProps<T>) {
  return (
    <Text wrap="truncate-end">
      {tabs.map((tab, index) => {
        const isActive = tab.id === activeTab;
        const activeColor = tab.color ?? COLORS.primary;
        return (
          <Text key={tab.id}>
            {index > 0 && '  '}
            <Text color={isActive ? activeColor : COLORS.text.muted}>
              {isActive ? '◉' : '○'} {tab.label}
            </Text>
          </Text>
        );
      })}
    </Text>
  );
}
