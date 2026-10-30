import { Text } from 'ink';

import { COLORS } from '@/components/chat/themedColors';
import { MC_COLORS } from '@/components/mission-control/constants';

type TodoStatus = 'pending' | 'in_progress' | 'completed';

interface TodoItemProps {
  todo: {
    content: string;
    status: TodoStatus;
    priority?: 'high' | 'medium' | 'low';
    id: string;
  };
  showIcon?: boolean;
}

function getTodoIcon(status: TodoStatus): string {
  if (status === 'completed') return '✓';
  if (status === 'in_progress') return '●';
  return '○';
}

export function TodoItem({ todo, showIcon = true }: TodoItemProps) {
  const isCompleted = todo.status === 'completed';
  const icon = getTodoIcon(todo.status);

  // Resolve theme colors per render. A module-level map would freeze the
  // default (dark) palette before Auto theme detection swaps in the light
  // theme, leaving the in_progress row near-white and invisible on light bg.
  const statusColor: Record<TodoStatus, string | undefined> = {
    pending: COLORS.text.muted,
    in_progress: COLORS.text.primary,
    completed: COLORS.text.muted,
  };

  return (
    <Text color={statusColor[todo.status]} strikethrough={isCompleted}>
      <Text color={isCompleted ? MC_COLORS.done : statusColor[todo.status]}>
        {showIcon ? icon : ' '}
      </Text>
      <Text color={statusColor[todo.status]} strikethrough={isCompleted}>
        {' '}
        {todo.content}
      </Text>
    </Text>
  );
}
