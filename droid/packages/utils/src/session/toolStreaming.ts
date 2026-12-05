import { MetaError } from '@factory/common/errors';
import { summarizeSessionToolUsage as summarizeSessionToolUsageImpl } from '@factory/daemon-sdk';
import {
  ToolExecutionRenderStatus,
  type ToolStreamingUpdate,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  type FactoryDroidMessage,
  type ToolResultBlock,
  type ToolUseBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  DROID_COMMAND_NAMES,
  DROID_TOOL_NAMES,
  droidCommandLlmId,
  TOOL_LLM_ID_APPLY_PATCH,
  TOOL_LLM_ID_CREATE,
  TOOL_LLM_ID_EDIT,
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_GLOB,
  TOOL_LLM_ID_GREP,
  TOOL_LLM_ID_LIST_WORK,
  TOOL_LLM_ID_LS,
  TOOL_LLM_ID_READ,
  TOOL_LLM_ID_READ_WORK,
  TOOL_LLM_ID_TODO_WRITE,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';

import {
  getVisibleContent,
  isPendingToolResultMarker,
  isStandaloneSystemReminderText,
  toolResultText,
} from '../messages/contentBlocks';
import { isScriptLifecycleWrapper } from '../messages/scriptPresentation';
import {
  FUSION_BRIEF_BEGIN_MARKER,
  FUSION_BRIEF_END_MARKER,
  SESSION_ACTIVITY_MESSAGE_LOOKBACK,
  SYSTEM_REMINDER_MESSAGE_ID_PREFIX,
  TASK_BACKGROUND_LAUNCH_MARKER,
  TASK_INVOCATION_PROMPT_HEADING,
  TASK_PROMPT_BEGIN_MARKER,
  TASK_PROMPT_END_MARKER,
  TASK_RESULT_ELAPSED_PREFIX,
  TASK_RESULT_GUIDANCE,
  TASK_RESULT_SESSION_ID_PREFIX,
  TODO_PLAN_UP_TO_DATE_REPLY,
} from './constants';

import type {
  LatestSessionActivitySummary,
  NewestFirstMessages,
  TaskResultPreamble,
} from './types';

export function summarizeSessionToolUsage(messages: FactoryDroidMessage[]): {
  toolUseCount: number;
  durationMs?: number;
} {
  return summarizeSessionToolUsageImpl(messages);
}

const DEFAULT_MAX_TEXT_LENGTH = 500;
const EMPTY_TOOL_USE_IDS: ReadonlySet<string> = new Set();

/**
 * `text` with whitespace runs collapsed to one space and trimmed, or the same
 * for a prefix of it once that prefix normalizes past `maxLength`. Normalizing
 * a prefix yields a prefix of the normalized whole, so the rest of the text
 * cannot change a preview cut at `maxLength`.
 */
function normalizeSessionTextHead(text: string, maxLength: number): string {
  // A maxLength below 1 would keep `end` from growing.
  for (let end = maxLength * 2; maxLength >= 1 && end < text.length; end *= 4) {
    const head = text.slice(0, end).replace(/\s+/g, ' ').trim();
    if (head.length > maxLength) return head;
  }
  return text.replace(/\s+/g, ' ').trim();
}

function truncateSessionText(
  text: string,
  maxLength = DEFAULT_MAX_TEXT_LENGTH
): string {
  const normalized = normalizeSessionTextHead(text, maxLength);
  if (normalized.length <= maxLength) return normalized;
  // Join copies the prefix; a slice or template string keeps the whole
  // normalized text alive (V8 and JSC).
  return [normalized.slice(0, maxLength - 1), '…'].join('');
}

function parseRecord(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined;
  }
  return input as Record<string, unknown>;
}

function stringifySessionToolInput(input: unknown): string {
  const values = parseRecord(input);
  if (!values) return '';
  if (typeof values.command === 'string') return `$ ${values.command}`;
  if (typeof values.summary === 'string') return values.summary;
  if (typeof values.file_path === 'string') return values.file_path;
  return truncateSessionText(JSON.stringify(values), 180);
}

/** The message's text; a reply that ended on progress updates alone reports those. */
function extractSessionReplyText(message: FactoryDroidMessage): string {
  const { parts, hasAnswerText } = getVisibleContent(message.content);
  const kind = hasAnswerText ? 'answer' : 'note';
  return parts
    .filter((part) => part.kind === kind && part.text)
    .map((part) => part.text)
    .join('\n')
    .trim();
}

function sessionMessageHasToolUse(message: FactoryDroidMessage): boolean {
  return message.content.some(
    (block) => block.type === MessageContentBlockType.ToolUse
  );
}

/**
 * Whether a Task tool result is a background launch, for rendering and state
 * recovery from a transcript. Prefer the durable invocation ledger when the
 * caller has one; the launch result is the transcript's only record of the
 * mode, so a Task with no result yet reads as foreground.
 */
export function isBackgroundTaskLaunchResult(
  result: string | undefined
): boolean {
  return result?.startsWith(TASK_BACKGROUND_LAUNCH_MARKER) ?? false;
}

/** Framing that Task prompts written before 2026-07-30 put around the assignment. */
const LEGACY_TASK_PROMPT_LEAD_IN =
  'Execute the following assignment precisely and efficiently. Do not perform any other work.';
const LEGACY_TASK_PROMPT_REPORTING_HEADING = '\n\n## Reporting requirements\n';

function extractFramedTaskAssignment(text: string): string | undefined {
  // The header's task description can hold the marker too, so the framing
  // is the first marker that opens the `## Task` section.
  const begin = `\n${TASK_PROMPT_BEGIN_MARKER}\n`;
  let start = text.indexOf(begin);
  while (
    start !== -1 &&
    !text.endsWith('\n## Task', start) &&
    !text.endsWith(`\n## Task\n${LEGACY_TASK_PROMPT_LEAD_IN}\n`, start)
  ) {
    start = text.indexOf(begin, start + 1);
  }
  if (start === -1) return undefined;
  const assignmentStart = start + begin.length;
  const end = text.lastIndexOf(`\n${TASK_PROMPT_END_MARKER}`);
  if (end < assignmentStart) return undefined;
  const trailer = text.slice(end + 1 + TASK_PROMPT_END_MARKER.length);
  if (
    trailer &&
    !(
      trailer.startsWith(LEGACY_TASK_PROMPT_REPORTING_HEADING) &&
      trailer
        .slice(LEGACY_TASK_PROMPT_REPORTING_HEADING.length)
        .split('\n')
        .every((line) => line.startsWith('- '))
    )
  ) {
    return undefined;
  }
  return text.slice(assignmentStart, end);
}

function extractFusionBrief(text: string): string | undefined {
  // The lead conversation before the brief can quote the framing, so the
  // brief starts at the last opening marker.
  const begin = `\n## Task\n${FUSION_BRIEF_BEGIN_MARKER}\n`;
  const start = text.lastIndexOf(begin);
  if (start === -1) return undefined;
  const briefStart = start + begin.length;
  const end = text.lastIndexOf(`\n${FUSION_BRIEF_END_MARKER}`);
  if (end < briefStart) return undefined;
  const trailer = text
    .slice(end + 1 + FUSION_BRIEF_END_MARKER.length)
    .replace(/^\n+/, '');
  if (trailer && !isStandaloneSystemReminderText(trailer)) return undefined;
  return text.slice(briefStart, end);
}

/**
 * The parent's assignment inside the prompt that started a Task's subagent,
 * without the framing addressed to the subagent model, or `undefined` for any
 * other text. Older prompts also put a lead-in line before the assignment and
 * a list of reporting requirements after it. A Fusion worker's prompt has no
 * subagent type line, frames the lead's brief with its own markers, and may
 * end with a system reminder after them.
 */
export function extractTaskInvocationAssignment(
  text: string
): string | undefined {
  if (text.startsWith(`${TASK_INVOCATION_PROMPT_HEADING}\n\nSubagent type: `)) {
    return extractFramedTaskAssignment(text);
  }
  if (text.startsWith(`${TASK_INVOCATION_PROMPT_HEADING}\n\n`)) {
    return extractFusionBrief(text);
  }
  return undefined;
}

// Leading whitespace, any letter case, and a report that continues on the
// `session_id:` line are accepted because Desktop has always stripped them.
const TASK_RESULT_SESSION_ID_LINE = new RegExp(
  String.raw`^\s*${TASK_RESULT_SESSION_ID_PREFIX.trim()}\s*(\S+)[^\S\r\n]*(?:\r?\n)?`,
  'i'
);

const TASK_RESULT_ELAPSED_LINE = new RegExp(
  String.raw`^${TASK_RESULT_ELAPSED_PREFIX}[^\r\n]*(?:\r?\n|$)`
);

/**
 * Split a foreground Task result into the child session it names and the
 * child's report, or `undefined` when the result does not start with a
 * `session_id:` line. An `elapsed:` line right after it is dropped too.
 */
export function splitTaskResultPreamble(
  result: string
): TaskResultPreamble | undefined {
  const match = TASK_RESULT_SESSION_ID_LINE.exec(result);
  const sessionId = match?.[1];
  if (!match || !sessionId) return undefined;
  const afterSessionId = result.slice(match[0].length);
  const elapsedLine = TASK_RESULT_ELAPSED_LINE.exec(afterSessionId);
  const rest = elapsedLine
    ? afterSessionId.slice(elapsedLine[0].length)
    : afterSessionId;
  const afterGuidance = rest.startsWith(TASK_RESULT_GUIDANCE)
    ? rest.slice(TASK_RESULT_GUIDANCE.length)
    : undefined;
  const lineBreak =
    afterGuidance === undefined ? null : /^(?:\r?\n|$)/.exec(afterGuidance);
  if (afterGuidance === undefined || !lineBreak) {
    return { sessionId, hasGuidance: false, report: rest };
  }
  return {
    sessionId,
    hasGuidance: true,
    report: afterGuidance.slice(lineBreak[0].length),
  };
}

export function isToolExecutionInProgress(
  status: ToolExecutionRenderStatus | undefined
): boolean {
  return (
    status === ToolExecutionRenderStatus.Streaming ||
    status === ToolExecutionRenderStatus.Pending ||
    status === ToolExecutionRenderStatus.Executing
  );
}

export function getLatestStatusUpdateWithText(
  updates: ToolStreamingUpdate[]
): ToolStreamingUpdate | undefined {
  return updates.findLast(
    (update) => update.type === 'status' && Boolean(update.text)
  );
}

export function getStreamingOutputText(
  updates: ToolStreamingUpdate[]
): string | undefined {
  const latestStatusUpdate = getLatestStatusUpdateWithText(updates);
  if (!latestStatusUpdate) {
    return undefined;
  }

  return latestStatusUpdate.fullOutput || latestStatusUpdate.text;
}

function matchTrailingBasename(text: string): string | undefined {
  return text.match(/([^/\\]+)$/)?.[1];
}

export function formatToolProgressDetails(
  details: string | undefined,
  maxLength = 60
): string | undefined {
  if (!details) {
    return undefined;
  }

  if (details.length <= maxLength) {
    return details;
  }

  const basename = matchTrailingBasename(details);
  if (basename && basename.length + 4 < details.length) {
    return `.../${basename}`;
  }

  return `${details.substring(0, maxLength - 3)}...`;
}

type ToolActivityKind =
  | 'command'
  | 'other'
  | 'read'
  | 'search'
  | 'webpage'
  | 'write';

/**
 * Read-only lookups agents often run many times in a row. They group with
 * searches so a run of them reads as one exploration step.
 */
const LOOKUP_TOOL_NAMES: ReadonlySet<string> = new Set([
  DROID_TOOL_NAMES.ListSessions,
  DROID_TOOL_NAMES.ListSettings,
  DROID_TOOL_NAMES.ListTasks,
  DROID_TOOL_NAMES.ReadSession,
  DROID_TOOL_NAMES.ReadTask,
  DROID_TOOL_NAMES.SearchSessions,
  DROID_TOOL_NAMES.SlackListChannels,
  DROID_TOOL_NAMES.ViewSession,
  TOOL_LLM_ID_LIST_WORK,
  TOOL_LLM_ID_READ_WORK,
  ...[
    DROID_COMMAND_NAMES.AnalyticsEffectivenessUsage,
    DROID_COMMAND_NAMES.ComputerList,
    DROID_COMMAND_NAMES.ComputerServiceAccountsList,
    DROID_COMMAND_NAMES.EvalsDatasetsList,
    DROID_COMMAND_NAMES.EvalsDatasetsRead,
    DROID_COMMAND_NAMES.EvalsPresetsList,
    DROID_COMMAND_NAMES.EvalsRunsList,
    DROID_COMMAND_NAMES.EvalsRunsRead,
    DROID_COMMAND_NAMES.LoopList,
  ].map(droidCommandLlmId),
]);

function getToolActivityKind(toolName: string): ToolActivityKind {
  if (LOOKUP_TOOL_NAMES.has(toolName)) return 'search';
  switch (toolName) {
    case TOOL_LLM_ID_READ:
      return 'read';
    case TOOL_LLM_ID_FETCH_URL:
      return 'webpage';
    case TOOL_LLM_ID_GREP:
    case TOOL_LLM_ID_GLOB:
    case TOOL_LLM_ID_LS:
    case TOOL_LLM_ID_WEB_SEARCH:
      return 'search';
    case TOOL_LLM_ID_CREATE:
    case TOOL_LLM_ID_EDIT:
    case 'MultiEdit':
    case TOOL_LLM_ID_APPLY_PATCH:
      return 'write';
    case TOOL_LLM_ID_EXECUTE:
      return 'command';
    default:
      return 'other';
  }
}

export function isExplorationToolName(toolName: string): boolean {
  const kind = getToolActivityKind(toolName);
  return kind === 'read' || kind === 'search';
}

interface SessionActivityCounts {
  commands: number;
  filesRead: number;
  fileWrites: number;
  searches: number;
}

function collectSessionActivity(
  messages: readonly (FactoryDroidMessage | undefined)[],
  previouslySeenToolUseIds: ReadonlySet<string>
): {
  counts: SessionActivityCounts;
  seenToolUseIds: ReadonlySet<string>;
} {
  const counts: SessionActivityCounts = {
    commands: 0,
    filesRead: 0,
    fileWrites: 0,
    searches: 0,
  };
  const seenToolUseIds = new Set<string>();

  for (const message of messages) {
    if (message?.role !== MessageRole.Assistant) continue;
    for (const block of message.content) {
      if (
        block.type !== MessageContentBlockType.ToolUse ||
        seenToolUseIds.has(block.id)
      ) {
        continue;
      }
      seenToolUseIds.add(block.id);
      if (previouslySeenToolUseIds.has(block.id)) {
        continue;
      }
      switch (getToolActivityKind(block.name)) {
        case 'command':
          counts.commands++;
          break;
        case 'read':
          counts.filesRead++;
          break;
        case 'search':
          counts.searches++;
          break;
        case 'write':
          counts.fileWrites++;
          break;
        default:
          break;
      }
    }
  }

  return { counts, seenToolUseIds };
}

function formatCountedActivity(
  count: number,
  singular: string,
  plural: string
): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatExplorationActivity(counts: SessionActivityCounts): string {
  const { filesRead, searches } = counts;
  const searchLabel = formatCountedActivity(searches, 'search', 'searches');
  const fileLabel = formatCountedActivity(filesRead, 'file', 'files');
  if (searches > 0 && filesRead > 0) {
    return `Exploring ${searchLabel} and reading ${fileLabel}`;
  }
  if (searches > 0) return `Exploring ${searchLabel}`;
  return `Reading ${fileLabel}`;
}

/**
 * A single semantic "phase" a subagent can be in, derived from the trailing
 * content block of its latest transcript message. Modeling the activity as a
 * discriminated union keeps the phrasing decisions in one formatter instead of
 * scattering ad-hoc string building across the data layer, and lets the label
 * stay a clean status rather than an echo of the streaming chat log.
 */
type SessionActivity =
  | { kind: 'tool'; toolName: string }
  | { kind: 'plan' }
  | { kind: 'thinking' }
  | { kind: 'responding' };

/**
 * Assistant prose is intentionally represented as a stable phase label rather
 * than copied into the compact Task subtitle.
 */
function describeAssistantText(text: string): SessionActivity | undefined {
  return text.trim() ? { kind: 'responding' } : undefined;
}

/**
 * Script lifecycle wrappers report on a run rather than doing work, so the
 * activity label reflects the Script-owned tools even while a wait is visible.
 */
function isScriptLifecycleWrapperBlock(
  block: FactoryDroidMessage['content'][number]
): boolean {
  return (
    block.type === MessageContentBlockType.ToolUse &&
    isScriptLifecycleWrapper(block.name, block.scriptExecution !== undefined)
  );
}

/**
 * Classify the latest activity from a single transcript message by inspecting
 * its trailing content block. Cheap by design (single message, no transcript
 * walk) so collapsed Task rows can animate it without subscribing to the full
 * snapshot.
 */
function describeSessionActivity(
  message: FactoryDroidMessage,
  previouslySeenToolUseIds: ReadonlySet<string>
): SessionActivity | undefined {
  for (let i = message.content.length - 1; i >= 0; i--) {
    const block = message.content[i];
    if (block === undefined)
      throw new MetaError('Missing session content block');
    if (block.type === MessageContentBlockType.ToolUse) {
      if (isScriptLifecycleWrapperBlock(block)) continue;
      if (previouslySeenToolUseIds.has(block.id)) return undefined;
      if (block.name === TOOL_LLM_ID_TODO_WRITE) return { kind: 'plan' };
      return { kind: 'tool', toolName: block.name };
    }
    if (block.type === MessageContentBlockType.Text) {
      const activity = describeAssistantText(block.text);
      if (activity) return activity;
    }
    if (block.type === MessageContentBlockType.Thinking) {
      return { kind: 'thinking' };
    }
  }
  return undefined;
}

function describeLatestSessionToolActivity(
  message: FactoryDroidMessage,
  previouslySeenToolUseIds: ReadonlySet<string>
): SessionActivity | undefined {
  for (let i = message.content.length - 1; i >= 0; i--) {
    const block = message.content[i];
    if (block === undefined)
      throw new MetaError('Missing session content block');
    if (
      block.type !== MessageContentBlockType.ToolUse ||
      isScriptLifecycleWrapperBlock(block) ||
      previouslySeenToolUseIds.has(block.id)
    ) {
      continue;
    }
    return block.name === TOOL_LLM_ID_TODO_WRITE
      ? { kind: 'plan' }
      : { kind: 'tool', toolName: block.name };
  }
  return undefined;
}

function formatSessionActivity(
  activity: SessionActivity,
  counts: SessionActivityCounts
): string {
  switch (activity.kind) {
    case 'tool': {
      const toolKind = getToolActivityKind(activity.toolName);
      switch (toolKind) {
        case 'read':
        case 'search':
          return formatExplorationActivity(counts);
        case 'write': {
          return `Making ${formatCountedActivity(
            counts.fileWrites,
            'file change',
            'file changes'
          )}`;
        }
        case 'command': {
          return `Running ${formatCountedActivity(
            counts.commands,
            'command',
            'commands'
          )}`;
        }
        case 'webpage':
          return 'Reading webpage';
        case 'other':
          return 'Working';
        default:
          return 'Working';
      }
    }
    case 'plan':
      return 'Planning';
    case 'thinking':
      return 'Thinking';
    case 'responding':
      return 'Writing response';
    default:
      return 'Working';
  }
}

/**
 * Derive the latest-activity label from the tail of a session transcript,
 * skipping non-assistant messages within the lookback window. Accepts sparse
 * entries so callers holding an id-ordered store can map ids to messages
 * without pre-filtering.
 */
export function getLatestSessionActivitySummary(
  messages: readonly (FactoryDroidMessage | undefined)[],
  previouslySeenToolUseIds?: ReadonlySet<string>
): LatestSessionActivitySummary {
  const startIndex = Math.max(
    0,
    messages.length - SESSION_ACTIVITY_MESSAGE_LOOKBACK
  );
  const recentMessages = messages.slice(startIndex);
  const seenBeforeBatch = previouslySeenToolUseIds ?? EMPTY_TOOL_USE_IDS;
  const { counts, seenToolUseIds } = collectSessionActivity(
    recentMessages,
    seenBeforeBatch
  );
  if (previouslySeenToolUseIds !== undefined) {
    for (let index = recentMessages.length - 1; index >= 0; index--) {
      const message = recentMessages[index];
      if (message?.role !== MessageRole.Assistant) continue;
      const activity = describeLatestSessionToolActivity(
        message,
        seenBeforeBatch
      );
      if (activity) {
        return {
          latestActivity: formatSessionActivity(activity, counts),
          seenToolUseIds,
        };
      }
    }
  }
  for (let index = recentMessages.length - 1; index >= 0; index--) {
    const message = recentMessages[index];
    if (
      message?.role !== MessageRole.Assistant ||
      (message.content.length > 0 &&
        message.content.every(isScriptLifecycleWrapperBlock))
    ) {
      continue;
    }
    const activity = describeSessionActivity(message, seenBeforeBatch);
    if (!activity) {
      return {
        latestActivity:
          previouslySeenToolUseIds === undefined ? 'Working' : undefined,
        seenToolUseIds,
      };
    }
    return {
      latestActivity: formatSessionActivity(activity, counts),
      seenToolUseIds,
    };
  }
  return { latestActivity: undefined, seenToolUseIds };
}

export function getLatestSessionActivityLabel(
  messages: readonly (FactoryDroidMessage | undefined)[]
): string | undefined {
  return getLatestSessionActivitySummary(messages).latestActivity;
}

export function buildTaskToolProgressEntries(
  updates: ToolStreamingUpdate[]
): Array<{
  toolName: string;
  details: string;
  status: 'running' | 'complete' | 'error';
  timestamp: number;
}> {
  const entries: Array<{
    toolName: string;
    details: string;
    status: 'running' | 'complete' | 'error';
    timestamp: number;
  }> = [];
  const entryByKey = new Map<string, (typeof entries)[number]>();

  for (const update of updates) {
    if (!update.toolName) {
      continue;
    }

    const details = formatToolProgressDetails(update.details);
    const key = `${update.toolName}:${update.details ?? ''}`;
    const status: 'running' | 'complete' | 'error' =
      update.type === 'error' || update.status === 'error'
        ? 'error'
        : update.type === 'tool_result' || update.status === 'completed'
          ? 'complete'
          : 'running';

    const existing = entryByKey.get(key);
    if (existing !== undefined) {
      existing.status = status;
      existing.timestamp = update.timestamp ?? existing.timestamp;
      continue;
    }

    const entry = {
      toolName: update.toolName,
      details: details ?? '',
      status,
      timestamp: update.timestamp ?? entries.length,
    };
    entryByKey.set(key, entry);
    entries.push(entry);
  }

  return entries;
}

/**
 * Summarize a subagent run into the completed tool-use count and wall-clock
 * duration shown on the compact Task result line. Shared by the renderer and
 * the durable stats recorder so live and persisted values always agree.
 */
export function summarizeSubagentToolUsage(updates: ToolStreamingUpdate[]): {
  toolUseCount: number;
  durationMs?: number;
} {
  // Count each tool invocation separately. The display entries from
  // `buildTaskToolProgressEntries` dedupe by `toolName:details`, which would
  // collapse distinct invocations that share a name and arguments (e.g. repeated
  // `sleep 1` Execute calls) into one. The tool-use total must instead match the
  // number of tool-use blocks in the subagent transcript, so count the raw
  // `tool_call` updates here.
  let toolUseCount = updates.filter(
    (update) => update.type === 'tool_call'
  ).length;
  if (toolUseCount === 0) {
    // Fallback for callers that only surface deduped/entry-style updates.
    toolUseCount = buildTaskToolProgressEntries(updates).length;
  }

  const timestamps = updates
    .map((update) => update.timestamp)
    .filter((timestamp): timestamp is number => Boolean(timestamp));
  const firstTimestamp = timestamps[0];
  const lastTimestamp = timestamps.at(-1);
  const durationMs =
    firstTimestamp !== undefined &&
    lastTimestamp !== undefined &&
    timestamps.length >= 2
      ? lastTimestamp - firstTimestamp
      : undefined;

  return {
    toolUseCount,
    ...(durationMs && durationMs > 0 ? { durationMs } : {}),
  };
}

type SessionProgressEntry =
  | { kind: 'update'; update: ToolStreamingUpdate }
  | {
      kind: 'result';
      block: ToolResultBlock;
      fullOutput?: string;
      details: string;
      timestamp: number;
      call?: ToolUseBlock;
    };

/** An array's messages newest-first, without copying it. */
export function newestFirstMessages(
  messages: readonly FactoryDroidMessage[]
): NewestFirstMessages {
  return function* () {
    for (let index = messages.length - 1; index >= 0; index--) {
      yield messages[index]!;
    }
  };
}

export function buildSessionToolProgressUpdates(
  readNewestFirst: NewestFirstMessages,
  options: {
    maxUpdates?: number;
    maxTextLength?: number;
    includeResultParameters?: boolean;
    /** Preserve result text for non-visual consumers while previews stay capped. */
    includeResultFullOutput?: boolean;
  } = {}
): ToolStreamingUpdate[] {
  const { maxUpdates, maxTextLength } = options;
  // Limits below one keep the slice(-maxUpdates) semantics applied at the end.
  const limit =
    maxUpdates !== undefined && maxUpdates >= 1
      ? Math.trunc(maxUpdates)
      : Number.POSITIVE_INFINITY;
  // Untimestamped messages read the clock oldest-first, so their fallback
  // timestamps stay nondecreasing in history order. Only a walk that meets
  // one pays for the full read.
  let fallbackTimestamps: number[] | undefined;
  const readFallbackTimestamps = (): number[] => {
    const history = Array.from(readNewestFirst());
    const timestamps = new Array<number>(history.length);
    for (let index = history.length - 1; index >= 0; index--) {
      const message = history[index]!;
      timestamps[index] = message.updatedAt || message.createdAt || Date.now();
    }
    return timestamps;
  };
  const newestFirst: SessionProgressEntry[] = [];
  // A kept result is named by the nearest earlier assistant call with its id,
  // which can sit before the kept window, so the walk continues until each
  // kept result has met its call or the history ends.
  const unresolved = new Map<
    string,
    Array<Extract<SessionProgressEntry, { kind: 'result' }>>
  >();
  let messageIndex = -1;
  for (const message of readNewestFirst()) {
    if (newestFirst.length >= limit && unresolved.size === 0) break;
    messageIndex++;
    const timestamp =
      message.updatedAt ||
      message.createdAt ||
      (fallbackTimestamps ??= readFallbackTimestamps())[messageIndex]!;
    const isAssistant = message.role === MessageRole.Assistant;
    for (
      let blockIndex = message.content.length - 1;
      blockIndex >= 0;
      blockIndex--
    ) {
      const block = message.content[blockIndex]!;
      const windowFull = newestFirst.length >= limit;
      if (isAssistant && block.type === MessageContentBlockType.ToolUse) {
        const results = unresolved.get(block.id);
        if (results) {
          for (const result of results) result.call = block;
          unresolved.delete(block.id);
        }
        if (windowFull) continue;
        newestFirst.push({
          kind: 'update',
          update: {
            type: 'tool_call',
            toolName: block.name,
            status: 'running',
            text: block.name,
            details: stringifySessionToolInput(block.input),
            parameters: block.input,
            timestamp,
          },
        });
      } else if (windowFull) {
        continue;
      } else if (isAssistant && block.type === MessageContentBlockType.Text) {
        const messageText = truncateSessionText(block.text, maxTextLength);
        if (!messageText) continue;
        newestFirst.push({
          kind: 'update',
          update: {
            type: 'message',
            text: messageText,
            details: messageText,
            timestamp,
          },
        });
      } else if (
        block.type === MessageContentBlockType.ToolResult &&
        // A load stands this in for a call still running; it is no result.
        !isPendingToolResultMarker(block)
      ) {
        const fullOutput = toolResultText(block.content);
        const details = truncateSessionText(fullOutput, maxTextLength);
        if (!details) continue;
        const result = {
          kind: 'result' as const,
          block,
          ...(options.includeResultFullOutput ? { fullOutput } : {}),
          details,
          timestamp,
        };
        newestFirst.push(result);
        const sameId = unresolved.get(block.toolUseId);
        if (sameId) sameId.push(result);
        else unresolved.set(block.toolUseId, [result]);
      }
    }
  }

  const updates = newestFirst.reverse().map((entry): ToolStreamingUpdate =>
    entry.kind === 'update'
      ? entry.update
      : {
          type: 'tool_result',
          toolName: entry.call?.name ?? entry.block.toolUseId,
          ...(options.includeResultParameters && entry.call
            ? { parameters: entry.call.input }
            : {}),
          status: entry.block.isError ? 'error' : 'completed',
          text: entry.details,
          details: entry.details,
          ...(entry.fullOutput !== undefined
            ? { fullOutput: entry.fullOutput }
            : {}),
          timestamp: entry.timestamp,
        }
  );
  return limit === Number.POSITIVE_INFINITY && maxUpdates
    ? updates.slice(-maxUpdates)
    : updates;
}

export function getLatestSessionAssistantText(
  messages: FactoryDroidMessage[]
): string {
  // Fall back to the reminder reply only if no real assistant text exists.
  let reminderReplyFallback = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message === undefined) throw new MetaError('Missing session message');
    if (message.role !== MessageRole.Assistant) continue;
    if (sessionMessageHasToolUse(message)) continue;

    const text = extractSessionReplyText(message);
    if (!text) continue;

    // The end-of-turn TodoWrite reminder can coerce the model into replying
    // with this exact stub after it already delivered its real report (e.g. a
    // subagent's findings). Skip it and keep walking back so the actual final
    // message is harvested instead of the reminder reply.
    if (text === TODO_PLAN_UP_TO_DATE_REPLY) {
      if (!reminderReplyFallback) reminderReplyFallback = text;
      continue;
    }

    return text;
  }

  return reminderReplyFallback;
}

function isStandaloneSystemReminderBlock(block: unknown): boolean {
  return (
    typeof block === 'object' &&
    block !== null &&
    'type' in block &&
    block.type === MessageContentBlockType.Text &&
    'text' in block &&
    typeof block.text === 'string' &&
    isStandaloneSystemReminderText(block.text.trim())
  );
}

/**
 * Whether a persisted user message opens a turn.
 *
 * Harness reminders are persisted mid-turn as hidden user messages. They must
 * not cut off that turn's result the way a real follow-up prompt does. An
 * LLM-only message under the CLI's reminder id prefix is never an anchor,
 * whatever its text, because some of those rows hold text the CLI did not
 * write, such as a hook's context saved as the hook returned it. Prompt
 * submission refuses a client id in that namespace; cloud-sync writes and
 * transcript imports keep the ids of the rows they carry. Any other LLM-only
 * message that is nothing but reminder blocks is not an anchor either.
 *
 * Hook runs (e.g. PreToolUse) also persist a `user_only` bookkeeping entry
 * mid-turn. That visibility never reaches the LLM, so from the model's
 * perspective the turn never restarted there either; treating it as an
 * anchor truncated turn-output recovery to whatever text preceded the first
 * hooked tool call (usually nothing).
 *
 * A reader may hand over a transcript row as it was written, which is cast
 * rather than validated, or its own projection of one that keeps the role as
 * its string value. String content is read as its text, an id that is no
 * string is under no prefix, and content holding anything other than text
 * blocks is not reminders alone.
 */
export function isSessionTurnUserMessage(
  message: Pick<FactoryDroidMessage, 'visibility'> & {
    role: `${MessageRole}`;
    id: string;
    content?: unknown;
  }
): boolean {
  if (message.role !== MessageRole.User) return false;
  if (message.visibility === MessageVisibility.UserOnly) return false;
  if (message.visibility !== MessageVisibility.LLMOnly) return true;
  if (
    typeof message.id === 'string' &&
    message.id.startsWith(SYSTEM_REMINDER_MESSAGE_ID_PREFIX)
  ) {
    return false;
  }
  const { content } = message;
  return !(typeof content === 'string'
    ? isStandaloneSystemReminderText(content.trim())
    : Array.isArray(content) &&
      content.length > 0 &&
      content.every(isStandaloneSystemReminderBlock));
}

/**
 * Final assistant text for one exact user-message turn, and whether the turn's
 * prompt was found, so a missing anchor is distinguishable from an empty
 * answer.
 *
 * The scan is bounded on both sides of the anchoring prompt: it starts after
 * `turnMessageId` and stops at the next real prompt, so a later resume of the
 * same session cannot supply the requested turn's result.
 */
export function getSessionTurnFinalOutput(
  messages: FactoryDroidMessage[],
  turnMessageId: string,
  /**
   * User messages folded into the running turn, such as a message steered
   * into it, which continue the turn rather than open the next one.
   */
  { coalescedTurnIds }: { coalescedTurnIds?: ReadonlySet<string> } = {}
): { anchored: boolean; text: string } {
  const anchorIndex = messages.findIndex(
    (message) => message.id === turnMessageId
  );
  if (anchorIndex === -1) return { anchored: false, text: '' };
  const messagesAfterAnchor = messages.slice(anchorIndex + 1);
  const nextUserIndex = messagesAfterAnchor.findIndex(
    (message) =>
      isSessionTurnUserMessage(message) && !coalescedTurnIds?.has(message.id)
  );
  const turnMessages =
    nextUserIndex === -1
      ? messagesAfterAnchor
      : messagesAfterAnchor.slice(0, nextUserIndex);
  return { anchored: true, text: getLatestSessionAssistantText(turnMessages) };
}
