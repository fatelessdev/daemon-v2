import { ToolAction } from '@/commands/mcp/views/enums';
import type { ToolActionItem } from '@/commands/mcp/views/types';
import { getI18n } from '@/i18n';

export function buildToolActions(
  isDisabled: boolean,
  canToggle: boolean
): ToolActionItem[] {
  const t = getI18n().t;
  const actions: ToolActionItem[] = [];
  if (canToggle) {
    actions.push({
      label: isDisabled
        ? `1. ${t('common:mcpViews.toolActions.enableTool')}`
        : `1. ${t('common:mcpViews.toolActions.disableTool')}`,
      action: isDisabled ? ToolAction.Enable : ToolAction.Disable,
    });
  }
  actions.push({
    label: `${actions.length + 1}. ${t('common:mcpViews.toolActions.back')}`,
    action: ToolAction.Back,
  });
  return actions;
}
