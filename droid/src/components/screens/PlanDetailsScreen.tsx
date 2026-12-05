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

function usePlanRows(todos: TodoWriteToolInput, width: number) {
  const displayTodos = useMemo(() => parseTodosInput(todos), [todos]);
  const completedCount = useMemo(
    () => displayTodos.filter((todo) => todo.status === 'completed').length,
    [displayTodos]
  );
  const contentWidth = Math.max(1, width - 4);
  const rows = useMemo(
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
  const title = `${getI18n().t('common:planDetails.title')} · ${completedCount}/${displayTodos.length}`;
  return { rows, title };
}

function PlanDetailsBody({
  title,
  rows,
  width,
}: {
  title: string;
  rows: ReturnType<typeof usePlanRows>['rows'];
  width: number;
}) {
  return (
    <Box flexDirection="column" width={width}>
      <Box marginBottom={1}>
        <Text bold color={COLORS.primary}>
          {title}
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
        {rows.map((row) => (
          <TodoItem key={row.key} todo={row.todo} showIcon={row.showIcon} />
        ))}
      </Box>
    </Box>
  );
}

/** Every row of the plan, for a caller that scrolls them itself. */
export function PlanDetailsView({ todos, width }: PlanDetailsScreenProps) {
  const { rows, title } = usePlanRows(todos, width);
  return <PlanDetailsBody title={title} rows={rows} width={width} />;
}

export function PlanDetailsScreen({ todos, width }: PlanDetailsScreenProps) {
  const { height } = useTerminalDimensions();
  const { rows, title } = usePlanRows(todos, width);
  const visibleRowCount = Math.max(1, height - 5);
  const maxOffset = Math.max(0, rows.length - visibleRowCount);
  const { clampedOffset: visibleStart, handleScrollKey } = useScrollOffset({
    maxOffset,
    pageSize: visibleRowCount,
  });

  useKeypressHandler(handleScrollKey);

  return (
    <Box flexDirection="column" width="100%" height="100%">
      <Box flexGrow={1} flexDirection="column" width={width}>
        <PlanDetailsBody
          title={title}
          rows={rows.slice(visibleStart, visibleStart + visibleRowCount)}
          width={width}
        />
      </Box>
      <Box flexShrink={0} width={width} justifyContent="center" paddingY={1}>
        <Text color={COLORS.text.muted}>
          {getI18n().t('common:planDetails.returnHint')}
        </Text>
      </Box>
    </Box>
  );
}
