import { Box, Text } from 'ink';

import {
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_SPAWN_AGENT,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';

import { AssociatedHooksSummary } from '@/components/AssociatedHooksSummary';
import { COLORS } from '@/components/chat/themedColors';
import { ToolHeaderState } from '@/components/enums';
import { resolveToolHeaderState } from '@/components/toolHeaderState';
import {
  describeSpawnMachine,
  sanitizeMissionLabel,
} from '@/components/tools/implementations/MissionAgentTools';
import { ToolHeaderName } from '@/components/tools/ToolHeader';
import { ToolCallStatus } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import type {
  CollapsedToolGroup as CollapsedToolGroupType,
  ToolExecution,
} from '@/types/types';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import {
  getBuiltInNetworkToolInputPreview,
  getDisplayNameForTool,
} from '@/utils/tool-display';

const MAX_PREVIEW_ITEMS = 8;
const MAX_PATH_SEGMENTS = 3;

function shortenPath(filePath: string): string {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const normalized =
    home && filePath.startsWith(home)
      ? `~${filePath.slice(home.length)}`
      : filePath;
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= MAX_PATH_SEGMENTS) return normalized;
  return `.../${parts.slice(-MAX_PATH_SEGMENTS).join('/')}`;
}

interface CollapsedToolGroupProps {
  group: CollapsedToolGroupType;
  contentWidth?: number;
  compact?: boolean;
}

const TOOL_NAME_COLOR = COLORS.toolName;
const TOOL_COLOR = COLORS.toolParam;

function getStringInput(
  input: Record<string, unknown>,
  key: string
): string | undefined {
  const value = input[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getToolSubtitle(tool: ToolExecution): string | null {
  const input = tool.toolInput;
  if (!input) return null;

  switch (tool.toolName) {
    case 'Read': {
      const filePath = getStringInput(input, 'file_path');
      return filePath ? shortenPath(filePath) : null;
    }
    case 'Grep': {
      const pattern = getStringInput(input, 'pattern');
      if (!pattern) return null;
      const quoted = `"${pattern}"`;
      const grepPath =
        getStringInput(input, 'path') ?? getStringInput(input, 'folder');
      if (grepPath) return `${quoted} in ${shortenPath(grepPath)}`;
      return quoted;
    }
    case 'Glob': {
      const patterns = input.patterns;
      if (typeof patterns === 'string') return patterns;
      if (Array.isArray(patterns)) return patterns.join(', ');
      return null;
    }
    case 'LS': {
      const directoryPath = getStringInput(input, 'directory_path');
      return directoryPath ? shortenPath(directoryPath) : null;
    }
    case TOOL_LLM_ID_WEB_SEARCH:
    case TOOL_LLM_ID_FETCH_URL:
      return getBuiltInNetworkToolInputPreview(tool.toolName, input) ?? null;
    case TOOL_LLM_ID_SPAWN_AGENT: {
      const title = getStringInput(input, 'title');
      if (!title) return null;
      const inFlight =
        tool.status === ToolCallStatus.Pending ||
        tool.status === ToolCallStatus.Executing;
      const machine = describeSpawnMachine(input);
      return [title, machine.label, inFlight ? machine.setupNote : null]
        .filter((part): part is string => Boolean(part))
        .map(sanitizeMissionLabel)
        .join(' · ');
    }
    default:
      return null;
  }
}

// Left margin (3) + subtitle indent (1) + arrow prefix (2) = 6 chars
const SUBTITLE_INDENT = 6;

function truncateSubtitle(text: string, _toolName: string): string {
  const sanitized = sanitizeTerminalDisplayText(text);
  const maxWidth = (process.stdout.columns || 80) - SUBTITLE_INDENT;
  if (sanitized.length > maxWidth) {
    return `${sanitized.slice(0, maxWidth - 3)}...`;
  }
  return sanitized;
}

interface CollapsedToolDisplayIdentity {
  toolName: string;
  primary?: string;
  qualifier?: string;
  uniqueKey?: string;
}

interface CollapsedToolDisplayEntry {
  key: string;
  subtitle: string | null;
  isError: boolean;
  status: ToolCallStatus;
  identity: CollapsedToolDisplayIdentity;
}

function hasExplicitReadRange(input: Record<string, unknown>): boolean {
  return Object.hasOwn(input, 'offset') || Object.hasOwn(input, 'limit');
}

function isActiveStatus(status: ToolCallStatus): boolean {
  return (
    status === ToolCallStatus.Executing || status === ToolCallStatus.Pending
  );
}

interface ReadFileDisplayState {
  count: number;
  hasExplicitRange: boolean;
  hasActiveRead: boolean;
}

interface ReadDisplayDedupeState {
  dedupedFilePaths: Set<string>;
  shouldDeferUnknownActiveReads: boolean;
}

function getReadDisplayDedupeState(
  tools: ToolExecution[]
): ReadDisplayDedupeState {
  const fileStates = new Map<string, ReadFileDisplayState>();
  let identifiedReadCount = 0;

  for (const tool of tools) {
    if (tool.toolName !== 'Read') continue;

    const filePath = getStringInput(tool.toolInput, 'file_path');
    if (!filePath) continue;

    identifiedReadCount += 1;

    const current = fileStates.get(filePath) ?? {
      count: 0,
      hasExplicitRange: false,
      hasActiveRead: false,
    };

    current.count += 1;
    current.hasExplicitRange =
      current.hasExplicitRange || hasExplicitReadRange(tool.toolInput);
    current.hasActiveRead =
      current.hasActiveRead || isActiveStatus(tool.status);
    fileStates.set(filePath, current);
  }

  const dedupedFilePaths = new Set<string>();
  for (const [filePath, state] of fileStates) {
    if (state.hasExplicitRange || (state.count > 1 && state.hasActiveRead)) {
      dedupedFilePaths.add(filePath);
    }
  }

  return {
    dedupedFilePaths,
    shouldDeferUnknownActiveReads: identifiedReadCount > 0,
  };
}

function getDisplayIdentity(
  tool: ToolExecution,
  readDedupeState: ReadDisplayDedupeState
): CollapsedToolDisplayIdentity | null {
  const uniqueKey = `${tool.toolName}:${tool.id}`;
  const { toolInput } = tool;

  switch (tool.toolName) {
    case 'Read': {
      const filePath = getStringInput(toolInput, 'file_path');
      if (
        !filePath &&
        isActiveStatus(tool.status) &&
        readDedupeState.shouldDeferUnknownActiveReads
      ) {
        return null;
      }
      if (
        filePath &&
        (hasExplicitReadRange(toolInput) ||
          readDedupeState.dedupedFilePaths.has(filePath))
      ) {
        return { toolName: tool.toolName, primary: filePath };
      }
      return { toolName: tool.toolName, uniqueKey };
    }
    case 'Grep': {
      const pattern = getStringInput(toolInput, 'pattern');
      if (!pattern) return { toolName: tool.toolName, uniqueKey };

      const qualifier =
        getStringInput(toolInput, 'path') ??
        getStringInput(toolInput, 'folder');
      return { toolName: tool.toolName, primary: pattern, qualifier };
    }
    case 'Glob': {
      const patterns = toolInput.patterns;
      if (typeof patterns === 'string' && patterns.length > 0) {
        return { toolName: tool.toolName, primary: patterns };
      }
      if (Array.isArray(patterns) && patterns.length > 0) {
        return {
          toolName: tool.toolName,
          primary: patterns
            .filter((pattern): pattern is string => typeof pattern === 'string')
            .join('\n'),
        };
      }
      return { toolName: tool.toolName, uniqueKey };
    }
    case 'LS': {
      const directoryPath = getStringInput(toolInput, 'directory_path');
      return directoryPath
        ? { toolName: tool.toolName, primary: directoryPath }
        : { toolName: tool.toolName, uniqueKey };
    }
    case TOOL_LLM_ID_WEB_SEARCH:
    case TOOL_LLM_ID_FETCH_URL: {
      const preview = getBuiltInNetworkToolInputPreview(
        tool.toolName,
        toolInput
      );
      return preview
        ? { toolName: tool.toolName, primary: preview }
        : { toolName: tool.toolName, uniqueKey };
    }
    default:
      return { toolName: tool.toolName, uniqueKey };
  }
}

function mergeStatus(
  current: ToolCallStatus,
  next: ToolCallStatus
): ToolCallStatus {
  if (isActiveStatus(next)) return next;
  if (isActiveStatus(current)) return current;
  return next;
}

function getDisplayKey(identity: CollapsedToolDisplayIdentity): string {
  if (identity.uniqueKey) return identity.uniqueKey;
  return JSON.stringify([
    identity.toolName,
    identity.primary,
    identity.qualifier ?? null,
  ]);
}

function identitiesMatch(
  current: CollapsedToolDisplayIdentity,
  next: CollapsedToolDisplayIdentity
): boolean {
  if (current.uniqueKey || next.uniqueKey) {
    return (
      current.uniqueKey !== undefined && current.uniqueKey === next.uniqueKey
    );
  }

  return (
    current.toolName === next.toolName &&
    current.primary === next.primary &&
    (current.qualifier === undefined ||
      next.qualifier === undefined ||
      current.qualifier === next.qualifier)
  );
}

function mergeIdentity(
  current: CollapsedToolDisplayIdentity,
  next: CollapsedToolDisplayIdentity
): CollapsedToolDisplayIdentity {
  return {
    toolName: current.toolName,
    primary: current.primary,
    qualifier: next.qualifier ?? current.qualifier,
  };
}

function buildDisplayEntries(
  tools: ToolExecution[]
): CollapsedToolDisplayEntry[] {
  const readDedupeState = getReadDisplayDedupeState(tools);
  const entries: CollapsedToolDisplayEntry[] = [];

  for (const tool of tools) {
    const identity = getDisplayIdentity(tool, readDedupeState);
    if (!identity) continue;

    const existingIndex = entries.findIndex((entry) =>
      identitiesMatch(entry.identity, identity)
    );
    const subtitle = getToolSubtitle(tool);

    if (existingIndex === -1) {
      entries.push({
        key: getDisplayKey(identity),
        subtitle,
        isError: tool.isError === true,
        status: tool.status,
        identity,
      });
      continue;
    }

    const existing = entries[existingIndex];
    existing.subtitle = subtitle;
    existing.isError = existing.isError || tool.isError === true;
    existing.status = mergeStatus(existing.status, tool.status);
    existing.identity = mergeIdentity(existing.identity, identity);
    existing.key = getDisplayKey(existing.identity);
    entries.splice(existingIndex, 1);
    entries.push(existing);
  }

  return entries;
}

function getToolNoun(toolName: string): string {
  switch (toolName) {
    case 'Read':
      return 'file';
    case 'Grep':
      return 'search';
    case 'Glob':
      return 'pattern';
    case 'LS':
      return 'directory';
    case TOOL_LLM_ID_WEB_SEARCH:
      return 'search';
    case TOOL_LLM_ID_FETCH_URL:
      return 'URL';
    case TOOL_LLM_ID_SPAWN_AGENT:
      return 'agent';
    default:
      return 'item';
  }
}

function pluralize(noun: string, count: number): string {
  if (count === 1) return noun;
  if (noun === 'search') return 'searches';
  if (noun === 'directory') return 'directories';
  return `${noun}s`;
}

export function resolveCollapsedToolGroupHeaderState(
  tools: readonly ToolExecution[]
): ToolHeaderState {
  const states = tools.map((tool) =>
    resolveToolHeaderState({
      status: tool.status,
      result: tool.result,
      isError: tool.isError,
      executionPhase: tool.executionPhase,
    })
  );

  if (states.some((state) => state === ToolHeaderState.Active)) {
    return ToolHeaderState.Active;
  }
  return states.some((state) => state === ToolHeaderState.Executed)
    ? ToolHeaderState.Executed
    : ToolHeaderState.NotExecuted;
}

export function CollapsedToolGroupComponent({
  group,
  contentWidth,
  compact = false,
}: CollapsedToolGroupProps) {
  const { tools, toolName, associatedHooks } = group;
  const headerState = resolveCollapsedToolGroupHeaderState(tools);
  const nameColor =
    headerState === ToolHeaderState.NotExecuted
      ? COLORS.text.muted
      : TOOL_NAME_COLOR;
  const displayEntries = buildDisplayEntries(tools);
  const count = displayEntries.length;
  const errorCount = displayEntries.filter((entry) => entry.isError).length;
  const isLoading = tools.some(
    (t) =>
      t.status === ToolCallStatus.Executing ||
      t.status === ToolCallStatus.Pending
  );

  // Agents read as the desktop words them: "Starting 2 agents", "Started 2 agents".
  // A batch is starting until every call settles, then counts only the agents
  // that started; one where none started keeps the plain tool name.
  const startedCount = displayEntries.filter(
    (entry) => entry.status === ToolCallStatus.Completed && !entry.isError
  ).length;
  const spawnHeader =
    toolName !== TOOL_LLM_ID_SPAWN_AGENT
      ? null
      : isLoading
        ? { name: getI18n().t('common:missionTools.groupPending'), count }
        : startedCount > 0
          ? {
              name: getI18n().t('common:missionTools.groupDone'),
              count: startedCount,
            }
          : null;
  const displayName = spawnHeader?.name ?? getDisplayNameForTool(toolName);
  const headerCount = spawnHeader?.count ?? count;
  const noun = getToolNoun(toolName);

  const beforeHookSummary =
    associatedHooks && associatedHooks.before.length > 0 ? (
      <AssociatedHooksSummary
        hooks={associatedHooks.before}
        contentWidth={contentWidth}
      />
    ) : null;
  const afterHookSummary =
    associatedHooks && associatedHooks.after.length > 0 ? (
      <AssociatedHooksSummary
        hooks={associatedHooks.after}
        contentWidth={contentWidth}
      />
    ) : null;

  // In compact mode: find the most recent executing/pending tool
  const activeEntry = compact
    ? displayEntries.findLast((entry) => isActiveStatus(entry.status))
    : undefined;

  if (compact) {
    const activeSubtitle = activeEntry?.subtitle ?? null;

    const compactBody = (
      <Box flexDirection="row" marginLeft={3}>
        <Box flexGrow={1} flexDirection="column">
          <Box flexDirection="row">
            <ToolHeaderName
              text={displayName}
              isPending={headerState === ToolHeaderState.Active}
              color={nameColor}
            />
            <Text color={TOOL_COLOR}>
              {' '}
              {headerCount} {pluralize(noun, headerCount)}
            </Text>
            {errorCount > 0 && (
              <Text color={COLORS.error}>
                {` (${getI18n().t('common:toolDisplay.countFailed', { count: errorCount })})`}
              </Text>
            )}
          </Box>
          {activeSubtitle && (
            <Box marginLeft={1}>
              <Text color={COLORS.text.muted}>
                {'↳ '}
                {truncateSubtitle(activeSubtitle, toolName)}
              </Text>
            </Box>
          )}
        </Box>
      </Box>
    );

    if (!beforeHookSummary && !afterHookSummary) {
      return compactBody;
    }

    return (
      <Box flexDirection="column">
        {beforeHookSummary}
        {compactBody}
        {afterHookSummary}
      </Box>
    );
  }

  // Expanded mode: sliding window of last 8 items
  const entriesWithSubtitles = displayEntries.filter((entry) => entry.subtitle);

  const totalItems = entriesWithSubtitles.length;
  const overflowCount = totalItems - MAX_PREVIEW_ITEMS;
  const visibleEntries =
    totalItems > MAX_PREVIEW_ITEMS
      ? entriesWithSubtitles.slice(-MAX_PREVIEW_ITEMS)
      : entriesWithSubtitles;

  const expandedBody = (
    <Box flexDirection="row" marginLeft={3}>
      <Box flexGrow={1} flexDirection="column">
        <Box flexDirection="row" flexWrap="wrap">
          <ToolHeaderName
            text={displayName}
            isPending={headerState === ToolHeaderState.Active}
            color={nameColor}
          />
          <Text color={TOOL_COLOR}>
            {' '}
            {headerCount} {pluralize(noun, headerCount)}
          </Text>
          {overflowCount > 0 && (
            <Text color={COLORS.text.muted}>
              {'   '}
              {getI18n().t('common:toolDisplay.ctrlOToViewAll')}
            </Text>
          )}
        </Box>
        <Box flexDirection="column" marginLeft={1}>
          {visibleEntries.map((entry, index) => {
            const subtitle = entry.subtitle!;
            return (
              <Text key={entry.key} color={COLORS.text.muted}>
                {index === 0 ? '↳ ' : '  '}
                {truncateSubtitle(subtitle, toolName)}
                {entry.isError ? (
                  <Text color={COLORS.error}>
                    {' '}
                    {getI18n().t('common:toolDisplay.errorSuffix')}
                  </Text>
                ) : null}
              </Text>
            );
          })}
          {errorCount > 0 && (
            <Text color={COLORS.error}>
              {errorCount} {pluralize(noun, errorCount)}{' '}
              {getI18n().t('common:toolDisplay.failedSuffix')}
            </Text>
          )}
        </Box>
      </Box>
    </Box>
  );

  if (!beforeHookSummary && !afterHookSummary) {
    return expandedBody;
  }

  return (
    <Box flexDirection="column">
      {beforeHookSummary}
      {expandedBody}
      {afterHookSummary}
    </Box>
  );
}
