import { Box, Text } from 'ink';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { McpMenuList } from '@/commands/mcp/views/McpMenuList';
import type { ServerToolsGroup } from '@/commands/mcp/views/types';
import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { plainChar } from '@/keyboard/keyEventMatcher';

import type { McpToolInfo } from '@factory/droid-sdk-core/protocol/droid';

interface ToolsOverviewViewProps {
  tools: McpToolInfo[];
  onToggleTool: (serverName: string, toolName: string) => void;
  onToggleServer: (serverName: string) => void;
  onToggleAll: () => void;
  /** Whether the member can change the tools of a server; A changes only those. */
  canToggleServerTools: (serverName: string) => boolean;
  onViewToolDetail?: (serverName: string, toolName: string) => void;
  paneHeight?: number;
}

interface FlattenedTool {
  type: 'tool';
  serverName: string;
  toolName: string;
  description?: string;
  isEnabled: boolean;
  isReadOnly: boolean;
}

interface ServerHeader {
  type: 'serverHeader';
  serverName: string;
  enabledCount: number;
  totalCount: number;
}

type ListItem = FlattenedTool | ServerHeader;

export function ToolsOverviewView({
  tools: allTools,
  onToggleTool,
  onToggleServer,
  onToggleAll,
  canToggleServerTools,
  onViewToolDetail,
  paneHeight,
}: ToolsOverviewViewProps) {
  const { t } = useTranslation('common');
  // Build grouped data structure from flat McpToolInfo list
  const serverGroups: ServerToolsGroup[] = useMemo(() => {
    const grouped = new Map<string, McpToolInfo[]>();
    for (const tool of allTools) {
      const list = grouped.get(tool.serverName) ?? [];
      list.push(tool);
      grouped.set(tool.serverName, list);
    }

    return Array.from(grouped.entries())
      .map(([serverName, serverTools]) => {
        const toolItems = serverTools.map((tool) => ({
          serverName,
          toolName: tool.name,
          description: tool.description,
          isEnabled: tool.isEnabled,
          isReadOnly: tool.isReadOnly === true,
        }));

        return {
          serverName,
          tools: toolItems,
          enabledCount: toolItems.filter((item) => item.isEnabled).length,
          totalCount: serverTools.length,
        };
      })
      .sort((a, b) => a.serverName.localeCompare(b.serverName));
  }, [allTools]);

  // Flatten into a list for navigation (server headers + tools)
  const flatList: ListItem[] = useMemo(() => {
    const items: ListItem[] = [];
    for (const group of serverGroups) {
      items.push({
        type: 'serverHeader',
        serverName: group.serverName,
        enabledCount: group.enabledCount,
        totalCount: group.totalCount,
      });
      for (const tool of group.tools) {
        items.push({
          type: 'tool',
          ...tool,
        });
      }
    }
    return items;
  }, [serverGroups]);

  // Calculate totals
  const totalTools = serverGroups.reduce((sum, g) => sum + g.totalCount, 0);
  const totalEnabled = serverGroups.reduce((sum, g) => sum + g.enabledCount, 0);
  const toggleableTools = allTools.filter((tool) =>
    canToggleServerTools(tool.serverName)
  );
  const canToggleAll = toggleableTools.length > 0;
  const allEnabled = toggleableTools.every((tool) => tool.isEnabled);

  // Canonical menu-list selection over the flattened header+tool list. Enter
  // opens a tool's details (headers fall through); space/a/s toggle via
  // onAdditionalKey (none collide with the built-in j/k/q keys).
  const { selectedIndex, selectedRow } = useMenuListSelection<ListItem>({
    rows: flatList,
    rowKey: (item) =>
      item.type === 'serverHeader'
        ? `header-${item.serverName}`
        : `tool-${item.serverName}-${item.toolName}`,
    onSelect: (item) => {
      if (item.type === 'tool') {
        onViewToolDetail?.(item.serverName, item.toolName);
      }
    },
    onAdditionalKey: (event) => {
      const char = plainChar(event);
      switch (char) {
        case ' ':
          if (selectedRow?.type === 'tool') {
            onToggleTool(selectedRow.serverName, selectedRow.toolName);
          } else if (selectedRow?.type === 'serverHeader') {
            onToggleServer(selectedRow.serverName);
          }
          return true;
        case 'a':
        case 'A':
          if (!canToggleAll) return false;
          onToggleAll();
          return true;
        case 's':
        case 'S':
          if (selectedRow) {
            onToggleServer(selectedRow.serverName);
          }
          return true;
        default:
          return false;
      }
    },
  });

  if (totalTools === 0) {
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text bold>{t('mcpViews.toolsOverview.titleEmpty')}</Text>
        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('mcpViews.toolsOverview.noToolsAvailable')}
          </Text>
        </Box>
        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('mcpViews.toolsOverview.pressEscBack')}
          </Text>
        </Box>
      </Box>
    );
  }

  const items = flatList.map((item) => {
    if (item.type === 'serverHeader') {
      return {
        key: `header-${item.serverName}`,
        label: `${item.serverName} (${t(
          'mcpViews.toolsOverview.enabledSuffix',
          {
            enabled: item.enabledCount,
            total: item.totalCount,
          }
        )}`,
      };
    }

    const badges = item.isReadOnly
      ? t('mcpViews.toolsOverview.readOnlyBadge')
      : '';

    return {
      key: `tool-${item.serverName}-${item.toolName}`,
      label: `[${item.isEnabled ? '✓' : ' '}] ${item.toolName}`,
      suffix: badges,
      dimmed: !item.isEnabled,
    };
  });

  return (
    <McpMenuList
      title={t('mcpViews.toolsOverview.titleWithCount', {
        enabled: totalEnabled,
        total: totalTools,
      })}
      items={items}
      selectedIndex={selectedIndex}
      helpText={
        canToggleAll
          ? t('mcpViews.toolsOverview.hint')
          : t('mcpViews.toolsOverview.hintNoToggleAll')
      }
      visibleCount={12}
      paneHeight={paneHeight}
      reservedContentRows={canToggleAll ? 2 : 0}
    >
      {canToggleAll && (
        <Box marginBottom={1}>
          <Text color={COLORS.text.secondary}>
            [{allEnabled ? '✓' : ' '}] {t('mcpViews.toolsOverview.selectAll')}
          </Text>
        </Box>
      )}
    </McpMenuList>
  );
}
