import { Box, Text } from 'ink';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import { TodoItem } from '@/components/TodoItem';
import { truncateEndByDisplayWidth } from '@/utils/displayWidth';
import { parseTodosInput } from '@/utils/todo-utils';

import type { TodoWriteToolInput } from '@factory/droid-core/tools/definitions/todo';

interface PinnedTodoDisplayProps {
  todos: TodoWriteToolInput;
  width: number;
  maxVisibleRows: number;
}

export function PinnedTodoDisplay({
  todos,
  width,
  maxVisibleRows,
}: PinnedTodoDisplayProps) {
  const { t } = useTranslation();
  // Show all todos (pending, in_progress, and completed)
  const displayTodos = useMemo(() => parseTodosInput(todos), [todos]);

  // Check if all todos are completed
  const allCompleted = useMemo(() => {
    if (displayTodos.length === 0) {
      return true;
    }
    return displayTodos.every((todo) => todo.status === 'completed');
  }, [displayTodos]);

  const completedCount = useMemo(
    () => displayTodos.filter((todo) => todo.status === 'completed').length,
    [displayTodos]
  );

  // Each row is a single line: border (1) + padding (1) + icon and space (2)
  // leave width - 4 columns for the tail-truncated content.
  const contentWidth = Math.max(1, width - 4);
  const visibleRowCount = Math.max(1, Math.floor(maxVisibleRows));

  const { visibleTodos, hiddenCount } = useMemo(() => {
    // The topmost row is the most recently completed item so the window
    // tracks work as it progresses; without completions, anchor on the
    // current in-progress item.
    let start = displayTodos.findLastIndex(
      (todo) => todo.status === 'completed'
    );
    if (start === -1) {
      start = displayTodos.findIndex((todo) => todo.status === 'in_progress');
    }
    if (start === -1) {
      start = 0;
    }

    const sliced = displayTodos.slice(start, start + visibleRowCount);
    return {
      visibleTodos: sliced.map((todo) => ({
        ...todo,
        content: truncateEndByDisplayWidth(todo.content, contentWidth),
      })),
      hiddenCount: Math.max(0, displayTodos.length - (start + visibleRowCount)),
    };
  }, [contentWidth, displayTodos, visibleRowCount]);

  // Don't render if there are no todos or if all are completed
  if (displayTodos.length === 0 || allCompleted) {
    return null;
  }

  return (
    <Box flexDirection="column" width={width} marginTop={1}>
      <Box>
        <Text color={COLORS.text.secondary}>
          {t('common:pinnedTodo.plan')} · {completedCount}/{displayTodos.length}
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
        {visibleTodos.map((todo) => (
          <TodoItem key={todo.id} todo={todo} />
        ))}
        {hiddenCount > 0 && (
          <Text key="hidden-todo-count" color={COLORS.text.muted}>
            {t('common:pinnedTodo.moreItemsHint', { count: hiddenCount })}
          </Text>
        )}
      </Box>
    </Box>
  );
}
