import { Box, Text } from 'ink';
import { useContext } from 'react';

import {
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_SPAWN_AGENT,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';
import { ToolCallState } from '@factory/utils/toolCallGrouping';

import { AssociatedHooksSummary } from '@/components/AssociatedHooksSummary';
import { COLORS } from '@/components/chat/themedColors';
import { CallStopKind, ToolHeaderState } from '@/components/enums';
import { OverflowHintText } from '@/components/OverflowHintText';
import {
  getCallStop,
  getCompactRowState,
  getHookStopText,
  resolveToolHeaderState,
  splitLabelAndTail,
} from '@/components/toolHeaderState';
import { getFetchUrlSignInNotice } from '@/components/tools/implementations/FetchUrlTool';
import {
  describeSpawnMachine,
  MissionToolsMissionContext,
  sanitizeMissionLabel,
} from '@/components/tools/implementations/MissionAgentTools';
import { ToolHeaderName } from '@/components/tools/ToolHeader';
import { toneColor } from '@/components/ToolSummaryRow';
import type { CallStop } from '@/components/types';
import { getI18n } from '@/i18n';
import type {
  CollapsedToolGroup as CollapsedToolGroupType,
  ToolExecution,
} from '@/types/types';
import { displayWidth } from '@/utils/displayWidth';
import { ToolCallOutcome } from '@/utils/enums';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import {
  getBuiltInNetworkToolInputPreview,
  getDisplayNameForTool,
} from '@/utils/tool-display';
import { getOutcomeState, stateCounts } from '@/utils/toolOutputGrouping';
import { isLiveToolExecutionForTranscript } from '@/utils/transcriptLiveness';
import { truncateLongLine } from '@/utils/truncate';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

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
  contentWidth: number;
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

function getToolSubtitle(
  tool: ToolExecution,
  leadTags: readonly SessionTag[] | undefined
): string | null {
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
      const inFlight = isLiveToolExecutionForTranscript(tool);
      const machine = describeSpawnMachine(input, leadTags);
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

function truncateSubtitle(text: string, maxWidth: number): string {
  return truncateLongLine(sanitizeTerminalDisplayText(text), maxWidth);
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
  /**
   * How the calls the entry stands for stand together: the ones that were
   * not rejected, or the rejected ones when every call was.
   */
  state: ToolCallState;
  /**
   * How the entry's calls that were neither rejected nor stopped by a hook
   * stand together, which its counts give beside those; undefined when every
   * call was one of them.
   */
  ranState?: ToolCallState;
  /** Whether any of the entry's calls was rejected before it ran. */
  rejected: boolean;
  /** Whether a hook's stop cut any of the entry's calls off. */
  hookStopped: boolean;
  /** Whether any of those calls can still get its result. */
  isLive: boolean;
  /** A fetch that hit a sign-in wall: shown in place of a generic error. */
  signInNotice?: ReturnType<typeof getFetchUrlSignInNotice>;
  /**
   * How the latest call ended when it had no outcome of its own, with the
   * first line of its reason: shown in place of a failure, which it is not.
   */
  stop?: CallStop;
  identity: CollapsedToolDisplayIdentity;
}

function hasExplicitReadRange(input: Record<string, unknown>): boolean {
  return Object.hasOwn(input, 'offset') || Object.hasOwn(input, 'limit');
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
      current.hasActiveRead || isLiveToolExecutionForTranscript(tool);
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
        isLiveToolExecutionForTranscript(tool) &&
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

// An entry several calls share stands as the earliest state, in the enum's
// order, that any of them holds: a failure outranks an interruption, either
// outranks a call in flight, and that outranks a done one.
const ENTRY_STATE_ORDER = Object.values(ToolCallState);

function mergeState(
  current: ToolCallState,
  next: ToolCallState
): ToolCallState {
  return ENTRY_STATE_ORDER.indexOf(next) < ENTRY_STATE_ORDER.indexOf(current)
    ? next
    : current;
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

function getSignInNotice(
  tool: ToolExecution
): ReturnType<typeof getFetchUrlSignInNotice> {
  if (tool.toolName !== TOOL_LLM_ID_FETCH_URL || tool.isError !== true) {
    return undefined;
  }
  return getFetchUrlSignInNotice(tool.result);
}

function getStopLine(tool: ToolExecution): CallStop | undefined {
  const stop = getCallStop(tool);
  if (stop === undefined || stop.kind === CallStopKind.Interrupted) return stop;
  const line =
    stop.reason.split('\n').find((candidate) => candidate.trim() !== '') ?? '';
  return { ...stop, reason: sanitizeTerminalDisplayText(line) };
}

function buildDisplayEntries(
  tools: ToolExecution[],
  leadTags: readonly SessionTag[] | undefined
): CollapsedToolDisplayEntry[] {
  const readDedupeState = getReadDisplayDedupeState(tools);
  const entries: CollapsedToolDisplayEntry[] = [];

  for (const tool of tools) {
    const identity = getDisplayIdentity(tool, readDedupeState);
    if (!identity) continue;

    const existingIndex = entries.findIndex((entry) =>
      identitiesMatch(entry.identity, identity)
    );
    const subtitle = getToolSubtitle(tool, leadTags);
    const state = getCompactRowState(tool);
    const outcome = getOutcomeState(state, getCallStop(tool));
    const rejected = outcome === ToolCallOutcome.Rejected;
    const hookStopped = outcome === ToolCallOutcome.HookStopped;
    const ran = !rejected && !hookStopped;
    const isLive = isLiveToolExecutionForTranscript(tool);

    if (existingIndex === -1) {
      entries.push({
        key: getDisplayKey(identity),
        subtitle,
        state,
        ...(ran ? { ranState: state } : {}),
        rejected,
        hookStopped,
        isLive,
        signInNotice: getSignInNotice(tool),
        stop: getStopLine(tool),
        identity,
      });
      continue;
    }

    const existing = entries[existingIndex];
    existing.subtitle = subtitle;
    if (ran) {
      existing.ranState =
        existing.ranState === undefined
          ? state
          : mergeState(existing.ranState, state);
    }
    existing.rejected ||= rejected;
    existing.hookStopped ||= hookStopped;
    existing.state = existing.ranState ?? mergeState(existing.state, state);
    existing.isLive ||= isLive;
    existing.signInNotice = getSignInNotice(tool) ?? existing.signInNotice;
    existing.stop = getStopLine(tool);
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
  // A surface showing another session's mission names its orchestrator's machines.
  const leadTags = useContext(MissionToolsMissionContext)?.leadTags;
  const displayEntries = buildDisplayEntries(tools, leadTags);
  const count = displayEntries.length;
  // An entry counts how its calls that ran stand and, apart, any hook's stop
  // or rejection, so a rejected or stopped retry hides no failure. An expanded entry gives the reason
  // its latest call was rejected, so only the compact header, which lists no
  // entries, counts that rejection.
  const outcomeCounts = stateCounts(
    displayEntries
      .filter((entry) => !entry.signInNotice)
      .flatMap((entry) => [
        ...(entry.ranState === undefined ? [] : [entry.ranState]),
        ...(entry.hookStopped ? [ToolCallOutcome.HookStopped] : []),
        ...(entry.rejected &&
        (compact || entry.stop?.kind !== CallStopKind.Rejected)
          ? [ToolCallOutcome.Rejected]
          : []),
      ])
  );
  const isLoading = tools.some((t) => isLiveToolExecutionForTranscript(t));

  // Agents read as the desktop words them: "Starting 2 agents", "Started 2 agents".
  // A batch is starting until every call settles, then counts only the agents
  // that started; one where none started keeps the plain tool name.
  const startedCount = displayEntries.filter(
    (entry) => entry.state === ToolCallState.Done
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
    ? displayEntries.findLast((entry) => entry.isLive)
    : undefined;

  if (compact) {
    const activeSubtitle = activeEntry?.subtitle ?? null;
    // The model is told the user already sees the connect link, so compact
    // rows keep it even though they hide every other per-call line.
    const connectNotices = new Map<string, string>();
    for (const { signInNotice } of displayEntries) {
      if (signInNotice?.connectLink) {
        connectNotices.set(signInNotice.connectLink, signInNotice.label);
      }
    }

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
            {outcomeCounts.map(({ state, text, tone }) => (
              <Text key={state} color={toneColor(tone)}>
                {` (${text})`}
              </Text>
            ))}
          </Box>
          {activeSubtitle && (
            <Box marginLeft={1}>
              <Text color={COLORS.text.muted}>
                {'↳ '}
                {truncateSubtitle(
                  activeSubtitle,
                  contentWidth - SUBTITLE_INDENT
                )}
              </Text>
            </Box>
          )}
          {[...connectNotices].map(([connectLink, label]) => (
            <Box key={connectLink} flexDirection="column" marginLeft={1}>
              <Text color={COLORS.warning}>
                {'↳ '}
                {sanitizeTerminalDisplayText(label)}
              </Text>
              <Text color={COLORS.text.secondary}>
                {'    '}
                {sanitizeTerminalDisplayText(connectLink)}
              </Text>
            </Box>
          ))}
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
              <OverflowHintText hintKey="common:toolDisplay.ctrlOToViewAll" />
            </Text>
          )}
        </Box>
        <Box flexDirection="column" marginLeft={1}>
          {visibleEntries.map((entry, index) => {
            const subtitle = entry.subtitle!;
            const connectLink = entry.signInNotice?.connectLink;
            const { stop } = entry;
            const rejection =
              stop?.kind === CallStopKind.Rejected && stop.reason !== ''
                ? stop.reason
                : undefined;
            // The suffix and its color follow the same call: a hook-stopped
            // retry of a failed one reads as stopped, not failed.
            const failed =
              stop?.kind !== CallStopKind.HookStop &&
              (rejection !== undefined || entry.state === ToolCallState.Failed);
            const fullSuffix = entry.signInNotice
              ? ` · ${sanitizeTerminalDisplayText(entry.signInNotice.label)}`
              : stop?.kind === CallStopKind.HookStop
                ? ` ${getHookStopText(stop.reason, 'suffix')}`
                : rejection !== undefined
                  ? ` · ${sanitizeTerminalDisplayText(rejection, { stripSgr: true })}`
                  : entry.state === ToolCallState.Failed
                    ? ` ${getI18n().t('common:toolDisplay.errorSuffix')}`
                    : entry.state === ToolCallState.Interrupted
                      ? ` ${getI18n().t('common:toolDisplay.interruptedSuffix')}`
                      : '';
            const label = sanitizeTerminalDisplayText(subtitle);
            const widths = splitLabelAndTail(
              contentWidth - SUBTITLE_INDENT,
              displayWidth(label),
              displayWidth(fullSuffix)
            );
            const shownLabel = truncateLongLine(label, widths.label);
            const suffix = truncateLongLine(fullSuffix, widths.tail);
            return (
              <Box key={entry.key} flexDirection="column">
                <Text color={COLORS.text.muted}>
                  {index === 0 ? '↳ ' : '  '}
                  {shownLabel}
                  {suffix && (
                    <Text
                      color={
                        entry.signInNotice
                          ? COLORS.warning
                          : failed
                            ? COLORS.error
                            : COLORS.text.muted
                      }
                    >
                      {suffix}
                    </Text>
                  )}
                </Text>
                {connectLink ? (
                  <Text color={COLORS.text.secondary}>
                    {'    '}
                    {sanitizeTerminalDisplayText(connectLink)}
                  </Text>
                ) : null}
              </Box>
            );
          })}
          {outcomeCounts.map(({ state, count: stateCount, text, tone }) => (
            <Text key={state} color={toneColor(tone)}>
              {state === ToolCallState.Failed
                ? `${stateCount} ${pluralize(noun, stateCount)} ${getI18n().t('common:toolDisplay.failedSuffix')}`
                : text}
            </Text>
          ))}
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
