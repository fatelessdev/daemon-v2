import { DefaultTool } from '@/components/tools/implementations/DefaultTool';
import {
  getOriginalTaskMeta,
  truncateTaskDescription,
} from '@/components/tools/implementations/originalTaskMeta';
import { getSubagentBadge } from '@/components/tools/implementations/subagentBadge';
import {
  ToolComponent,
  ToolHeaderBadge,
} from '@/components/tools/registry/types';

function getTaskId(input: Record<string, unknown>): string | undefined {
  return typeof input.task_id === 'string' ? input.task_id : undefined;
}

const taskStopTool: ToolComponent = {
  ...DefaultTool,
  getHeaderBadge(input: Record<string, unknown>): ToolHeaderBadge {
    const meta = getOriginalTaskMeta(getTaskId(input));
    const baseBadge = getSubagentBadge(meta?.subagentType ?? 'worker');
    return { ...baseBadge, text: `Stop ${baseBadge.text}` };
  },
  getHeaderLabel(input: Record<string, unknown>): string {
    const original = getOriginalTaskMeta(getTaskId(input))?.description;
    if (original) {
      return `"${truncateTaskDescription(original)}"`;
    }
    return DefaultTool.getHeaderLabel(input);
  },
};

export { taskStopTool as TaskStopTool };
