import { Box, Text } from 'ink';
import { useTranslation } from 'react-i18next';

import { McpMenuList } from '@/commands/mcp/views/McpMenuList';
import type { ToolInfo } from '@/commands/mcp/views/types';
import { convertMcpToolInfoToToolInfo } from '@/commands/mcp/views/utils';
import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';

import type { McpToolInfo } from '@factory/droid-sdk-core/protocol/droid';

interface ToolsListViewProps {
  /** Display label for the server; tools still key by the raw server name */
  serverLabel: string;
  tools: McpToolInfo[];
  onSelectTool: (toolName: string) => void;
  paneHeight?: number;
}

export function ToolsListView({
  serverLabel,
  tools: mcpTools,
  onSelectTool,
  paneHeight,
}: ToolsListViewProps) {
  const { t } = useTranslation('common');
  const tools: ToolInfo[] = mcpTools.map(convertMcpToolInfoToToolInfo);
  const enabledCount = tools.filter(
    (tool, idx) => mcpTools[idx].isEnabled
  ).length;

  // Canonical menu-list selection: arrows walk the tool list, Enter reports
  // the chosen tool to the navigator.
  const { selectedIndex } = useMenuListSelection<McpToolInfo>({
    rows: mcpTools,
    rowKey: (tool) => tool.name,
    onSelect: (tool) => onSelectTool(tool.name),
  });

  if (tools.length === 0) {
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text bold>
          {t('mcpViews.toolsList.titleEmpty', { name: serverLabel })}
        </Text>
        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('mcpViews.toolsList.noToolsAvailable')}
          </Text>
        </Box>
        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('mcpViews.toolsList.pressEscBack')}
          </Text>
        </Box>
      </Box>
    );
  }

  const items = tools.map((tool, idx) => {
    const isToolDisabled = !mcpTools[idx].isEnabled;
    const badges = [
      tool.isReadOnly ? t('mcpViews.toolsList.readOnlyBadge') : '',
      isToolDisabled ? t('mcpViews.toolsList.disabledBadge') : '',
    ]
      .filter(Boolean)
      .join(' ');

    return {
      key: `tool-${tool.name}`,
      label: tool.name,
      value: tool.name,
      suffix: badges ? ` ${badges}` : undefined,
      dimmed: isToolDisabled,
    };
  });

  return (
    <McpMenuList
      title={t('mcpViews.toolsList.titleWithCount', {
        name: serverLabel,
        enabled: enabledCount,
        total: tools.length,
      })}
      items={items}
      selectedIndex={selectedIndex}
      helpText={t('mcpViews.toolsList.hint')}
      paneHeight={paneHeight}
    />
  );
}
