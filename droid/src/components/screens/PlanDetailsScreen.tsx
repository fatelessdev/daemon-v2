import { Box, Text } from 'ink';
import { useMemo } from 'react';

import { COLORS } from '@/components/chat/themedColors';
import { wrapTextToPhysicalRows } from '@/components/chat/wrapText';
import { TodoItem } from '@/components/TodoItem';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useScrollOffset } from '@/hooks/useScrollOffset';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { getI18n } from '@/i18n';
import { parseTodosInput } from '@/utils/todo-utils';

import type { TodoWriteToolInput } from '@factory/droid-core/tools/definitions/todo';

interface PlanDetailsScreenProps {
  todos: TodoWriteToolInput;
  width: number;
}

export function PlanDetailsScreen({ todos, width }: PlanDetailsScreenProps) {
  const t = getI18n().t;
  const { height } = useTerminalDimensions();
  const displayTodos = useMemo(() => parseTodosInput(todos), [todos]);
  const completedCount = useMemo(
    () => displayTodos.filter((todo) => todo.status === 'completed').length,
    [displayTodos]
  );
  const contentWidth = Math.max(1, width - 4);
  const displayRows = useMemo(
    () =>
      displayTodos.flatMap((todo) =>
        wrapTextToPhysicalRows(todo.content, contentWidth).map(
          (content, index) => ({
            key: `${todo.id}-${index}`,
            showIcon: index === 0,
            todo: {
              ...todo,
              content,
            },
          })
        )
      ),
    [contentWidth, displayTodos]
  );
  const visibleRowCount = Math.max(1, height - 5);
  const maxOffset = Math.max(0, displayRows.length - visibleRowCount);
  const { clampedOffset: visibleStart, handleScrollKey } = useScrollOffset({
    maxOffset,
    pageSize: visibleRowCount,
  });
  const visibleRows = displayRows.slice(
    visibleStart,
    visibleStart + visibleRowCount
  );

  useKeypressHandler(handleScrollKey);

  return (
    <Box flexDirection="column" width="100%" height="100%">
      <Box flexGrow={1} flexDirection="column" width={width}>
        <Box marginBottom={1}>
          <Text bold color={COLORS.primary}>
            {t('common:planDetails.title')} · {completedCount}/
            {displayTodos.length}
          </Text>
        </Box>
        <Box
          flexDirection="column"
          borderStyle="bold"
          borderLeft
          borderRight={false}
          borderTop={false}
          borderBottom={false}
          borderColor={COLORS.text.muted}
          paddingLeft={1}
        >
          {visibleRows.map((row) => (
            <TodoItem key={row.key} todo={row.todo} showIcon={row.showIcon} />
          ))}
        </Box>
      </Box>
      <Box flexShrink={0} width={width} justifyContent="center" paddingY={1}>
        <Text color={COLORS.text.muted}>
          {t('common:planDetails.returnHint')}
        </Text>
      </Box>
    </Box>
  );
}
