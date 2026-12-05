import { Box, Spacer, Text } from 'ink';
import { useTranslation } from 'react-i18next';

import { getLocalizedCommandDescription } from '@/commands/commandDescriptions';
import { SlashCommandMenuGroup } from '@/commands/enums';
import {
  getSlashCommandMenuGroup,
  getSlashCommandMenuGroupLabel,
  getSlashCommandMenuGroupShortLabel,
} from '@/commands/slashCommandMenuGroups';
import {
  SlashCommandMenuGroupBlock,
  SlashCommandPresentation,
} from '@/commands/types';
import { COMMAND_SUGGESTIONS_MAX_ROWS } from '@/components/chat/constants';
import { COLORS } from '@/components/chat/themedColors';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type { ReactNode } from 'react';

interface CommandSuggestionsProps {
  commands: SlashCommandPresentation[];
  selectedIndex: number;
  width?: number;
  isFiltering?: boolean;
  menuGroupBlock?: SlashCommandMenuGroupBlock;
  isLoading?: boolean;
  /** Shown dimmed at the foot of the menu, such as another machine loading. */
  notice?: string;
}

interface CommandSuggestionDisplay {
  command: SlashCommandPresentation;
  commandIndex: number;
  description: string;
  group: SlashCommandMenuGroup;
  name: string;
}

type CommandSuggestionRow =
  | {
      type: 'header';
      group: SlashCommandMenuGroup;
    }
  | {
      type: 'command';
      command: CommandSuggestionDisplay;
    };

type HeaderRule = (
  command: CommandSuggestionDisplay,
  previousGroup: SlashCommandMenuGroup | undefined
) => SlashCommandMenuGroup | undefined;

function truncateDescription(description: string, available: number): string {
  if (description.length > available && available > 3) {
    return `${description.slice(0, available - 3)}...`;
  }
  if (available <= 3) {
    return '';
  }
  return description;
}

function CommandSuggestionsPadding({
  paddingRowCount,
  isLoading,
  notice,
}: {
  paddingRowCount: number;
  isLoading: boolean;
  notice: string | undefined;
}) {
  const { t } = useTranslation('common');

  return (
    <>
      {isLoading ? (
        <Text color={COLORS.text.muted} wrap="truncate-end">
          {t('chatInput.loadingCommands')}
        </Text>
      ) : null}
      {notice !== undefined ? (
        <Text color={COLORS.text.muted} wrap="truncate-end">
          {sanitizeTerminalDisplayText(notice, { stripSgr: true })}
        </Text>
      ) : null}
      {Array.from({ length: Math.max(0, paddingRowCount) }, (_, i) => (
        <Text key={`pad-${i}`}> </Text>
      ))}
    </>
  );
}

// Walks the command list from a start index, inserting header rows where the
// rule fires, and slides the window forward until the selected command fits
// inside the fixed row budget.
function buildVisibleRows(
  displayCommands: CommandSuggestionDisplay[],
  clampedSelectedIndex: number,
  headerRule: HeaderRule,
  rowBudget: number
): CommandSuggestionRow[] {
  const anchorRow = 3;

  const buildRows = (startIndex: number): CommandSuggestionRow[] => {
    const rows: CommandSuggestionRow[] = [];
    let previousGroup: SlashCommandMenuGroup | undefined;

    for (
      let commandIndex = startIndex;
      commandIndex < displayCommands.length && rows.length < rowBudget;
      commandIndex++
    ) {
      const command = displayCommands[commandIndex];
      const headerGroup = headerRule(command, previousGroup);
      if (headerGroup !== undefined) {
        if (rows.length >= rowBudget) break;
        rows.push({ type: 'header', group: headerGroup });
        previousGroup = headerGroup;
      }
      if (rows.length >= rowBudget) break;
      rows.push({ type: 'command', command });
    }

    return rows;
  };

  let windowStart = Math.max(0, clampedSelectedIndex - anchorRow);
  let visibleRows = buildRows(windowStart);

  while (
    windowStart < clampedSelectedIndex &&
    !visibleRows.some(
      (row) =>
        row.type === 'command' &&
        row.command.commandIndex === clampedSelectedIndex
    )
  ) {
    windowStart++;
    visibleRows = buildRows(windowStart);
  }

  return visibleRows;
}

export function CommandSuggestions({
  commands,
  selectedIndex,
  width = 60,
  isFiltering = false,
  menuGroupBlock,
  isLoading = false,
  notice,
}: CommandSuggestionsProps) {
  const { t } = useTranslation('common');

  const formatDescription = (description: string): string => {
    const formatted = description || t('chatInput.noDescription');
    return sanitizeTerminalDisplayText(formatted, { stripSgr: true })
      .replace(/\s+/g, ' ')
      .trim();
  };

  const displayCommands = commands.map(
    (cmd, commandIndex): CommandSuggestionDisplay => ({
      command: cmd,
      commandIndex,
      description: formatDescription(
        getLocalizedCommandDescription(cmd.name, cmd.description)
      ),
      group: getSlashCommandMenuGroup(cmd),
      name:
        sanitizeTerminalDisplayText(cmd.name, { stripSgr: true })
          .replace(/\s+/g, ' ')
          .trim() || 'command',
    })
  );

  // Calculate the maximum command name length for alignment
  const maxCommandLength = Math.max(
    0,
    ...displayCommands.map((command) => command.name.length)
  );

  const indent = 2;
  const contentWidth = Math.max(1, width - indent);
  const prefixWidth = 2; // "> " or "  "
  const slashWidth = 1;
  const minPadding = 2;
  const availableForDesc =
    contentWidth - prefixWidth - slashWidth - maxCommandLength - minPadding;

  const clampedSelectedIndex =
    displayCommands.length === 0
      ? 0
      : Math.max(0, Math.min(selectedIndex, displayCommands.length - 1));

  // Browsing bare `/` shows commands in group order with `/model`-style
  // section headers. Once the user types a query, match rank interleaves
  // groups, so headers would repeat and burn rows exactly when space is
  // scarcest — switch to a flat list with a right-aligned source column.
  // The one exception is the keyword-matched menu-group block appended by
  // matchCommands: it is group-homogeneous, so it earns a single header
  // separating "matched your text" from "matched a category".
  const headerRule: HeaderRule = isFiltering
    ? (command) =>
        menuGroupBlock && command.commandIndex === menuGroupBlock.startIndex
          ? menuGroupBlock.group
          : undefined
    : (command, previousGroup) =>
        command.group !== previousGroup ? command.group : undefined;

  const commandRowBudget =
    COMMAND_SUGGESTIONS_MAX_ROWS -
    (isLoading ? 1 : 0) -
    (notice !== undefined ? 1 : 0);
  const visibleRows = buildVisibleRows(
    displayCommands,
    clampedSelectedIndex,
    headerRule,
    commandRowBudget
  );

  const visibleCommandGroups = visibleRows.flatMap((row) =>
    row.type === 'command' ? [row.command.group] : []
  );
  const sourceColumnWidth = isFiltering
    ? Math.max(
        0,
        ...visibleCommandGroups.map(
          (group) => getSlashCommandMenuGroupShortLabel(group).length
        )
      )
    : 0;
  const descriptionBudget =
    availableForDesc - (isFiltering ? sourceColumnWidth + 2 : 0);

  let previousRow: CommandSuggestionRow | undefined;

  return (
    <Box flexDirection="column" width={contentWidth} marginLeft={indent}>
      {visibleRows.map((row): ReactNode => {
        const rowBefore = previousRow;
        previousRow = row;

        if (row.type === 'header') {
          return (
            <Text
              key={`header-${row.group}`}
              color={COLORS.text.menuSectionHeader}
            >
              {getSlashCommandMenuGroupLabel(row.group)}
            </Text>
          );
        }

        const { command } = row;
        const isSelected = command.commandIndex === clampedSelectedIndex;
        const color = isSelected ? COLORS.text.primary : COLORS.text.muted;
        const padding = ' '.repeat(
          Math.max(1, maxCommandLength - command.name.length + minPadding)
        );
        const description = truncateDescription(
          command.description,
          descriptionBudget
        );

        if (!isFiltering) {
          return (
            <Text
              key={`command-${command.command.name}-${command.commandIndex}`}
              bold={isSelected}
            >
              <Text color={color}> /{command.name}</Text>
              <Text color={COLORS.text.muted}>{padding}</Text>
              <Text color={COLORS.text.muted}>{description}</Text>
            </Text>
          );
        }

        // The label is suppressed right after the block header (which
        // already names the group) and deduplicated against the previous
        // visible command row.
        const showSourceLabel =
          rowBefore?.type !== 'header' &&
          (rowBefore === undefined ||
            (rowBefore.type === 'command' &&
              rowBefore.command.group !== command.group));

        return (
          <Box
            key={`command-${command.command.name}-${command.commandIndex}`}
            flexDirection="row"
            width={contentWidth}
          >
            <Text bold={isSelected}>
              <Text color={color}> /{command.name}</Text>
              <Text color={COLORS.text.muted}>{padding}</Text>
              <Text color={COLORS.text.muted}>{description}</Text>
            </Text>
            <Spacer />
            <Text color={COLORS.text.menuSectionHeader}>
              {showSourceLabel
                ? getSlashCommandMenuGroupShortLabel(command.group)
                : ''}
            </Text>
          </Box>
        );
      })}
      <CommandSuggestionsPadding
        paddingRowCount={commandRowBudget - visibleRows.length}
        isLoading={isLoading}
        notice={notice}
      />
    </Box>
  );
}
