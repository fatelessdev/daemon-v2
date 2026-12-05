import { Box, Text } from 'ink';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import { TodoItem } from '@/components/TodoItem';
import { truncateEndByDisplayWidth } from '@/utils/displayWidth';
import { parseTodosInput } from '@/utils/todo-utils';

import type { TodoWriteToolInput } from '@factory/droid-core/tools/definitions/todo';

/**
 * The todos the plan shows in `maxVisibleRows` rows and how many follow
 * them; none while it has nothing left to do. The topmost row is the most
 * recently completed item so the window tracks work as it progresses;
 * without completions, it anchors on the current in-progress item.
 */
function windowPinnedTodos<T extends { status: string }>(
  todos: T[],
  maxVisibleRows: number
): { visible: T[]; hiddenCount: number } | undefined {
  if (todos.every((todo) => todo.status === 'completed')) return undefined;
  const visibleRowCount = Math.max(1, Math.floor(maxVisibleRows));
  let start = todos.findLastIndex((todo) => todo.status === 'completed');
  if (start === -1) {
    start = todos.findIndex((todo) => todo.status === 'in_progress');
  }
  if (start === -1) {
    start = 0;
  }
  return {
    visible: todos.slice(start, start + visibleRowCount),
    hiddenCount: Math.max(0, todos.length - (start + visibleRowCount)),
  };
}

/**
 * The rows {@link PinnedTodoDisplay} takes for `todos` in `maxVisibleRows`,
 * its top margin included: none while it draws nothing.
 */
export function getPinnedTodoRows(
  todos: TodoWriteToolInput,
  maxVisibleRows: number
): number {
  const window = windowPinnedTodos(parseTodosInput(todos), maxVisibleRows);
  if (!window) return 0;
  // The margin and the heading, then a row per todo and the "more" hint.
  return 2 + window.visible.length + (window.hiddenCount > 0 ? 1 : 0);
}
interface PinnedTodoDisplayProps {
  todos: TodoWriteToolInput;
  width: number;
  maxVisibleRows: number;
  /** Whether Alt/Option+P opens the whole plan where it is drawn. */
  viewAllShortcut?: boolean;
}

export function PinnedTodoDisplay({
  todos,
  width,
  maxVisibleRows,
  viewAllShortcut = true,
}: PinnedTodoDisplayProps) {
  const { t } = useTranslation();
  // Show all todos (pending, in_progress, and completed)
  const displayTodos = useMemo(() => parseTodosInput(todos), [todos]);

  const completedCount = useMemo(
    () => displayTodos.filter((todo) => todo.status === 'completed').length,
    [displayTodos]
  );

  // Each row is a single line: border (1) + padding (1) + icon and space (2)
  // leave width - 4 columns for the tail-truncated content.
  const contentWidth = Math.max(1, width - 4);

  const window = useMemo(() => {
    const shown = windowPinnedTodos(displayTodos, maxVisibleRows);
    return (
      shown && {
        visibleTodos: shown.visible.map((todo) => ({
          ...todo,
          content: truncateEndByDisplayWidth(todo.content, contentWidth),
        })),
        hiddenCount: shown.hiddenCount,
      }
    );
  }, [contentWidth, displayTodos, maxVisibleRows]);

  // Don't render if there are no todos or if all are completed
  if (!window) {
    return null;
  }
  const { visibleTodos, hiddenCount } = window;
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
            {viewAllShortcut
              ? t('common:pinnedTodo.moreItemsHint', { count: hiddenCount })
              : t('common:pinnedTodo.moreItems', { count: hiddenCount })}
          </Text>
        )}
      </Box>
    </Box>
  );
}
