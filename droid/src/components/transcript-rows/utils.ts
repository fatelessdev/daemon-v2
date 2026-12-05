import { ToolOutputDisplay } from '@factory/common/cli';
import { MissionV2SessionKind } from '@factory/common/session';
import { hasJsonRenderTags } from '@factory/utils/jsonRender';
import { toolResultDisplayText } from '@factory/utils/messages';

import { getAssociatedHooksSummaryRows } from '@/components/AssociatedHooksSummary';
import {
  getAbortNoticeDisplayText,
  isAbortNoticeMessage,
} from '@/components/chat/abortNotice';
import {
  ASSISTANT_MESSAGE_INSET,
  USER_BUBBLE_INSET,
} from '@/components/chat/constants';
import {
  drawsHookMessage,
  drawsHookSummary,
  drawsRowlessCall,
  shouldHideHookMessageFromUserViews,
} from '@/components/hookDisplayUtils';
import type {
  CompactTranscriptOptions,
  CompactTranscriptRow,
  CompactTranscriptRowCache,
} from '@/components/mission-control/types';
import {
  buildCompactTranscriptRows,
  OPEN_TOOL_ROW_MARK,
} from '@/components/mission-control/views/CompactTranscriptEntries';
import {
  MouseCopyRegionKind,
  MouseSelectionRowRole,
} from '@/components/mouse/enums';
import type {
  MouseCopyLayout,
  MouseCopyLine,
  MouseCopyRows,
  MouseCopySourceLine,
  MouseRowSources,
} from '@/components/mouse/types';
import {
  alignMouseCopyRows,
  getCopyRowJoinWithin,
  readRecordedCopyRow,
  shiftMouseCopyLayout,
} from '@/components/mouse/utils';
import {
  layoutMarkdownCopyLines,
  measureMarkdownRows,
} from '@/components/renderMarkdown';
import { getFileChangePresentation } from '@/components/tools/file-change/utils';
import { withoutAgentProfileConnectLinks } from '@/components/tools/implementations/ConnectAppTool';
import {
  getMissionMessageBody,
  getMissionMessageHeading,
} from '@/components/tools/implementations/MissionAgentTools';
import {
  drawsToolResultAsJsonList,
  drawsToolResultAsWritten,
  getToolOutputLineCount,
} from '@/components/tools/registry';
import {
  TOOL_OUTPUT_PREVIEW_LINES,
  TRANSCRIPT_PROMPT_PREVIEW_ROWS,
} from '@/components/transcript-rows/constants';
import {
  LeadChatMode,
  LeadChatRowKind,
  LeadChatSourceKind,
  LeadChatUnitKind,
} from '@/components/transcript-rows/enums';
import {
  getLeadChatUnitRow,
  getLeadChatUnitRowCount,
  parseLeadChatRowKey,
} from '@/components/transcript-rows/rowIndex';
import type {
  LeadChatAskedQuestion,
  LeadChatClickedFold,
  LeadChatGrowingUnit,
  LeadChatMeasure,
  LeadChatMeasureCache,
  LeadChatPromptFold,
  LeadChatRow,
  LeadChatSegment,
  LeadChatSource,
  LeadChatToolGrouping,
  LeadChatUnit,
  TranscriptFolds,
  TranscriptKeys,
  TranscriptView,
  TranscriptViewportPolicy,
  TranscriptWindow,
} from '@/components/transcript-rows/types';
import {
  filterMainChatMessages,
  buildUiMessages,
} from '@/components/useUiMessages';
import { MessageRole, MessageType } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { getI18n } from '@/i18n';
import {
  formatChordLabelForKeyHint,
  getKeyboardChords,
  terminalSendsTranscriptPagingKeys,
} from '@/keyboard/keyboardChords';
import { getSettingsService } from '@/services/SettingsService';
import type {
  AssociatedHookExecution,
  AssociatedHooksByPlacement,
  ToolExecution,
} from '@/types/types';
import {
  DIFF_LINE_SIGNS,
  MISSION_MESSAGE_PREVIEW_ROWS,
} from '@/utils/constants';
import {
  displayWidth,
  getCenteredRuleDashes,
  getWrappedTextRowCount,
} from '@/utils/displayWidth';
import { canUseMouseReporting } from '@/utils/interactiveTerminalState';
import { parseMarkdown } from '@/utils/markdown/parser';
import { getThemedMarkdownConfig } from '@/utils/markdown/themedConfig';
import type { ParsedMarkdown } from '@/utils/markdown/types';
import { assistantMarkdownText } from '@/utils/mentionedImages';
import {
  findUserMessageStarts,
  getCompactionNoticeLabel,
  getHistoryCompactionNotice,
  getHistoryMessageSourceId,
  getUserMessageImagesMarker,
} from '@/utils/messageUtils';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { buildLanedTranscriptUnits } from '@/utils/scriptLanes';
import {
  drawsNoTranscriptRow,
  isLiveToolExecutionForTranscript,
  isToolExecution,
} from '@/utils/transcriptLiveness';
import {
  buildAskUserContextUnits,
  buildAssociatedHooksUnit,
  buildTranscriptRenderUnits,
  collectAssociatedHooks,
  filterUserVisibleTranscriptItems,
  isGrowingGroupUnit,
  keepsFullTranscriptRow,
} from '@/utils/transcriptRenderPlan';
import { prepareDisplayLine } from '@/utils/truncate';
import type { ImageScope, TranscriptRenderUnit } from '@/utils/types';

import type { ShellSearchDialect } from '@factory/utils/shell';
/** Not thinking, a hook or a notice, which the folded chat draws as scrollback does, if at all. */
function isConversationMessage(message: HistoryMessage): boolean {
  return (
    message.messageType !== MessageType.Thinking &&
    message.messageType !== MessageType.HookExecution &&
    message.messageType !== MessageType.SystemNotification &&
    message.messageType !== MessageType.TerminalSetupNudge &&
    message.role !== MessageRole.System
  );
}

/**
 * A lead chat message as the main chat draws its text: one an orchestrator
 * sent keeps no heading, while an agent's keeps who sent it, and images show
 * only as the chat's marker, which the pane's row count can measure. A tool's
 * image-only output, such as a screenshot, would otherwise draw nothing.
 * Outside the detailed view a reply's connect links are rewritten here, so the
 * rows measured, copied and clicked are the rows drawn.
 */
function toLeadChatMessage(
  message: HistoryMessage,
  detailed = false
): HistoryMessage {
  const fromOrchestrator =
    message.sender?.kind === MissionV2SessionKind.Orchestrator;
  const content =
    !detailed && message.role === MessageRole.Assistant
      ? withoutAgentProfileConnectLinks(message.content)
      : message.content;
  if (!fromOrchestrator && !message.images) {
    return content === message.content ? message : { ...message, content };
  }
  const marker = getUserMessageImagesMarker(message.images?.length ?? 0);
  return {
    ...message,
    content: marker + content,
    sender: fromOrchestrator ? undefined : message.sender,
    images: undefined,
  };
}

/** How the chat draws an assistant's markdown `width` columns wide. */
function getLeadChatMarkdownConfig(width: number) {
  return { ...getThemedMarkdownConfig(), maxWidth: Math.max(1, width) };
}

/** The rows the heading over a message another session sent wraps to at `width`. */
function getMissionHeadingRows(
  sender: NonNullable<HistoryMessage['sender']>,
  width: number
): number {
  return getWrappedTextRowCount(
    getMissionMessageHeading(sender),
    Math.max(1, width - USER_BUBBLE_INSET)
  );
}

/**
 * The rows the main chat's message row takes for `message` at `width`, its
 * marker or accent bar included, its markdown read by `parse`.
 */
export function measureLeadChatMessageRows(
  message: HistoryMessage,
  width: number,
  parse: (markdown: string) => ParsedMarkdown = parseMarkdown
): number {
  // Its text is only for older clients; the rule draws its label, which
  // wraps once the column is narrower than it.
  const compactionNotice = getHistoryCompactionNotice(message);
  if (compactionNotice) {
    return getWrappedTextRowCount(
      ` ${getCompactionNoticeLabel(compactionNotice.compactedTokens)} `,
      Math.max(1, width - ASSISTANT_MESSAGE_INSET)
    );
  }
  if (message.role !== MessageRole.User) {
    const textWidth = Math.max(1, width - ASSISTANT_MESSAGE_INSET);
    const markdown = assistantMarkdownText(message);
    if (markdown !== undefined) {
      return measureMarkdownRows(
        parse(markdown),
        getLeadChatMarkdownConfig(textWidth)
      );
    }
    const content = message.content.trimStart();
    if (
      message.role === MessageRole.Assistant &&
      message.messageType === MessageType.Markdown &&
      hasJsonRenderTags(content)
    ) {
      // A completed <json-render> reply draws its components, whose height
      // only their renderer knows; the pane reports it once drawn.
      return 1;
    }
    return getWrappedTextRowCount(content, textWidth);
  }
  // An abort notice draws in the assistant's row.
  if (isAbortNoticeMessage(message)) {
    return getWrappedTextRowCount(
      getAbortNoticeDisplayText(message.content),
      Math.max(1, width - ASSISTANT_MESSAGE_INSET)
    );
  }
  // The main chat marks a user message's images before its text.
  const content =
    getUserMessageImagesMarker(message.images?.length ?? 0) +
    message.content.trimEnd();
  // A message another session sent draws its markdown under a heading
  // naming it, as its bubble lays them out.
  if (message.sender) {
    const textWidth = Math.max(1, width - USER_BUBBLE_INSET);
    const body = getMissionMessageBody(content, textWidth, parse);
    return (
      getMissionHeadingRows(message.sender, width) +
      body.rows +
      (body.truncationNotice === undefined
        ? 0
        : getWrappedTextRowCount(body.truncationNotice, textWidth))
    );
  }
  // The bubble's text ends with a space, which can wrap to a row of its own.
  return getWrappedTextRowCount(
    `${content} `,
    Math.max(1, width - USER_BUBBLE_INSET)
  );
}

/**
 * A notice the session wrote for the user, such as a hook's warning, stop
 * reason or error, or the notice an interrupted turn leaves, which the folded
 * chat draws as the main chat does. Scrollback draws a message that is the
 * interrupted notice by its text as that notice, so such a message counts too.
 */
function isFoldedNoticeMessage(message: HistoryMessage): boolean {
  return (
    (message.role === MessageRole.System &&
      message.messageType === MessageType.Text &&
      message.content.trim() !== '') ||
    isAbortNoticeMessage(message)
  );
}

/**
 * Messages the folded chat draws as messages of its own: the user's and the
 * orchestrator's. Thinking, hooks and notices, the interrupted notice among
 * them, draw as scrollback draws them, or not at all.
 */
function isFoldedChatMessage(message: HistoryMessage): boolean {
  return (
    isConversationMessage(message) &&
    message.messageType !== MessageType.ToolCall &&
    message.messageType !== MessageType.ToolResult &&
    !isAbortNoticeMessage(message) &&
    (message.content.trim() !== '' || Boolean(message.images?.length))
  );
}

export function getToolUnitKey(tool: ToolExecution): string {
  return `tool:${tool.id}`;
}

function getMessageUnitKey(message: HistoryMessage): string {
  return `message:${message.id}`;
}

/**
 * What a message's measured rows depend on, besides the width: its text and
 * the marker of its images, which follows the CLI's language.
 */
function getMessageSignature(message: HistoryMessage): string {
  const marker = getUserMessageImagesMarker(message.images?.length ?? 0);
  return `${marker}${message.content}\u0000${message.isStreaming ? 1 : 0}`;
}

// A call's input is replaced, not edited, as it streams.
const toolInputSignatures = new WeakMap<Record<string, unknown>, string>();

/** What a tool call draws, folded or opened, its streamed output included. */
export function getToolContentSignature(tool: ToolExecution): string {
  let input = toolInputSignatures.get(tool.toolInput);
  if (input === undefined) {
    input = JSON.stringify(tool.toolInput);
    toolInputSignatures.set(tool.toolInput, input);
  }
  return [
    tool.status,
    tool.executionPhase,
    tool.isError ? 1 : 0,
    tool.result,
    tool.detailedContent,
    tool.progressUpdates?.length ?? 0,
    tool.lastUpdateAt,
    tool.images?.length ?? 0,
    input,
  ].join('\u0000');
}

export function getHooksSignature(
  hooks: readonly AssociatedHookExecution[] | undefined
): string {
  return (hooks ?? [])
    .map((hook) => `${hook.hookStatus}:${hook.hookResults?.length ?? 0}`)
    .join(',');
}

function getToolHooksSignature(hooks: AssociatedHooksByPlacement): string {
  return `\u0001${getHooksSignature(hooks.before)}\u0001${getHooksSignature(hooks.after)}`;
}

/**
 * What a main-chat unit draws. The transcript's own signature names only
 * which rows a unit holds, as printed history never redraws.
 */
function getChatUnitSignature(unit: TranscriptRenderUnit): string {
  switch (unit.kind) {
    case 'item': {
      const { item } = unit;
      const content = isToolExecution(item)
        ? getToolContentSignature(item)
        : [
            getMessageSignature(item),
            item.thinkingBlock?.thinking,
            item.thinking?.thinking,
            item.images?.length ?? 0,
            item.toolCallStatus,
            item.hookStatus,
            item.hookResults?.length ?? 0,
          ].join('\u0000');
      return [
        unit.signature,
        content,
        getHooksSignature(unit.associatedHooks?.before),
        getHooksSignature(unit.associatedHooks?.after),
      ].join('\u0001');
    }
    case 'collapsed-group':
      return [
        unit.signature,
        ...unit.group.tools.map(getToolContentSignature),
        getHooksSignature(unit.group.associatedHooks?.before),
        getHooksSignature(unit.group.associatedHooks?.after),
      ].join('\u0001');
    case 'associated-hooks':
      return `${unit.signature}\u0001${getHooksSignature(unit.associatedHooks)}`;
    case 'proposal-body':
      return `${unit.signature}\u0001${getToolContentSignature(unit.item)}`;
    default:
      return unit.signature;
  }
}

/** A guess at an opened tool call's rows below its call row, its output cut to `cutOutputLines`. */
export function estimateToolResultRows(
  tool: ToolExecution,
  cutOutputLines?: number
): number {
  if (cutOutputLines !== undefined) return TOOL_OUTPUT_PREVIEW_LINES + 1;
  const result = tool.detailedContent || tool.result;
  return result ? 1 + Math.min(200, result.split('\n').length) : 0;
}

const TOOL_OUTPUT_FOLD_SUFFIX = ':output';

/** What a click on the row under an opened call's cut output opens: all of it. */
function getToolOutputFoldId(toolId: string): string {
  return `${toolId}${TOOL_OUTPUT_FOLD_SUFFIX}`;
}

function isToolOutputFoldId(id: string): boolean {
  return id.endsWith(TOOL_OUTPUT_FOLD_SUFFIX);
}

/**
 * The lines of an opened call's output where it draws only the first
 * TOOL_OUTPUT_PREVIEW_LINES, and under them a row a click shows them all
 * on, until that click opens {@link getToolOutputFoldId}. A running call
 * draws its newest lines instead, uncut.
 */
export function getCutOutputLines(
  tool: ToolExecution,
  openIds: Pick<ReadonlySet<string>, 'has'>,
  shellSearchDialect: ShellSearchDialect
): number | undefined {
  if (
    isLiveToolExecutionForTranscript(tool) ||
    openIds.has(getToolOutputFoldId(tool.id))
  ) {
    return undefined;
  }
  const lines = getToolOutputLineCount(tool, shellSearchDialect);
  return lines !== undefined && lines > TOOL_OUTPUT_PREVIEW_LINES
    ? lines
    : undefined;
}

/** The row of an opened call's `unitRows` that shows all its cut output. */
function getToolOutputFoldRow(
  unit: Extract<LeadChatUnit, { kind: LeadChatUnitKind.ToolDetail }>,
  unitRows: number
): number | undefined {
  return unit.cutOutputLines === undefined
    ? undefined
    : unitRows - 1 - getAssociatedHooksSummaryRows(unit.hooks?.after);
}

/** A guess at an opened tool call's rows, its wrapped call row first, until it is drawn. */
function estimateToolDetailRows(
  tool: ToolExecution,
  header: CompactTranscriptRow,
  width: number,
  cutOutputLines: number | undefined
): number {
  const headerWidth = header.parts.reduce(
    (total, part) => total + displayWidth(part.text),
    0
  );
  return (
    Math.ceil(headerWidth / Math.max(1, width)) +
    estimateToolResultRows(tool, cutOutputLines)
  );
}

/**
 * Whether `unit` is a hook row that draws nothing, so it must take no row.
 */
function isHiddenHookRow(
  unit: TranscriptRenderUnit,
  hookRowsShown: boolean | undefined
): boolean {
  return (
    unit.kind === 'item' &&
    !isToolExecution(unit.item) &&
    unit.item.messageType === MessageType.HookExecution &&
    !drawsHookMessage(unit.item, hookRowsShown)
  );
}

/**
 * Whether `unit` is a call that draws no row of its own and none of its hooks
 * either, so it must take no row.
 */
function isEmptyRowlessCall(
  unit: TranscriptRenderUnit,
  hookRowsShown: boolean | undefined
): boolean {
  return (
    unit.kind === 'item' &&
    isToolExecution(unit.item) &&
    drawsNoTranscriptRow(unit.item.toolName) &&
    !drawsRowlessCall(unit.item, unit.associatedHooks, hookRowsShown)
  );
}

/** A guess at a main-chat unit's rows, its top margin included, until it is drawn. */
function estimateChatUnitRows(
  unit: TranscriptRenderUnit,
  detailed: boolean,
  measure: LeadChatMeasure
): number {
  switch (unit.kind) {
    case 'item': {
      if (isToolExecution(unit.item)) return detailed ? 3 : 2;
      const message = toLeadChatMessage(unit.item, detailed);
      return (
        1 +
        measure(
          message,
          getMessageUnitKey(message),
          getMessageSignature(message)
        )
      );
    }
    case 'collapsed-group':
      return detailed
        ? 3 * unit.group.tools.length
        : 2 + Math.min(8, unit.group.tools.length);
    default:
      return 2;
  }
}

// The folded rows of a tool call are cached, so their signature is too.
const toolRowsSignatures = new WeakMap<
  readonly CompactTranscriptRow[],
  string
>();

function getToolRowsSignature(rows: readonly CompactTranscriptRow[]): string {
  let signature = toolRowsSignatures.get(rows);
  if (signature === undefined) {
    signature = rows
      .map((row) =>
        row.parts
          .map(
            (part) =>
              `${part.shimmer ? '*' : ''}${part.color ?? ''}\u0000${part.text}`
          )
          .join('')
      )
      .join('\n');
    toolRowsSignatures.set(rows, signature);
  }
  return signature;
}

/**
 * A tool call's folded rows, kept in `cache` while what they draw from is
 * unchanged. Each call gets a cache of its own rows alone, as
 * `buildCompactTranscriptRows` drops the cached rows of every item it isn't
 * given; the caller drops the rows of calls no longer shown.
 */
export function getCachedToolRows(
  tool: ToolExecution,
  options: Omit<CompactTranscriptOptions, 'rowCache'>,
  cache: CompactTranscriptRowCache
): CompactTranscriptRow[] {
  const own: CompactTranscriptRowCache = new Map();
  const cached = cache.get(tool.id);
  if (cached) own.set(tool.id, cached);
  const rows = buildCompactTranscriptRows([{ kind: 'tool', data: tool }], {
    ...options,
    rowCache: own,
  });
  const built = own.get(tool.id);
  if (!built) return rows;
  cache.set(tool.id, built);
  // The cached array itself, which keys its signature from one build to the next.
  return built.rows;
}

/** A tool call's rows at any width, such as an opened call's call row. */
export function getUncutToolRows(
  tool: ToolExecution,
  options: Omit<CompactTranscriptOptions, 'rowCache' | 'width'>
): CompactTranscriptRow[] {
  return buildCompactTranscriptRows([{ kind: 'tool', data: tool }], {
    ...options,
    width: Number.POSITIVE_INFINITY,
  });
}

/**
 * Text of `bodyRows` past `limit` previews its first `limit` rows below the
 * unit's `leadingRows`, which the preview's rows count and the hidden ones don't.
 */
function foldPastPreview(
  bodyRows: number,
  {
    limit,
    leadingRows,
    open,
  }: { limit: number; leadingRows: number; open: boolean }
): LeadChatPromptFold | undefined {
  if (bodyRows <= limit) return undefined;
  return {
    previewRows: leadingRows + limit,
    hiddenRows: bodyRows - limit,
    open,
  };
}

/**
 * A message another session sent, in the main chat, that runs past the rows
 * scrollback previews under its heading, which then ends on a row to open
 * or fold it.
 */
function getSenderFold(
  sender: NonNullable<HistoryMessage['sender']>,
  { textRows, width, open }: { textRows: number; width: number; open: boolean }
): LeadChatPromptFold | undefined {
  const headingRows = getMissionHeadingRows(sender, width);
  return foldPastPreview(textRows - headingRows, {
    limit: MISSION_MESSAGE_PREVIEW_ROWS,
    leadingRows: headingRows,
    open,
  });
}

/**
 * A prompt the user sent (not an agent's message, nor a notice) that runs
 * past the preview's rows, which then ends on a row to open or fold it.
 * `leadingRows` are the unit's rows above its text.
 */
function getPromptFold(
  message: HistoryMessage,
  {
    textRows,
    leadingRows,
    open,
  }: { textRows: number; leadingRows: number; open: boolean }
): LeadChatPromptFold | undefined {
  if (
    message.role !== MessageRole.User ||
    message.sender !== undefined ||
    isAbortNoticeMessage(message)
  ) {
    return undefined;
  }
  return foldPastPreview(textRows, {
    limit: TRANSCRIPT_PROMPT_PREVIEW_ROWS,
    leadingRows,
    open,
  });
}

/** A unit's rows and signature with its prompt folded or opened, and the row that toggles it. */
function withPromptFold<T extends LeadChatUnit>(
  unit: T,
  fold: LeadChatPromptFold | undefined
): T {
  if (!fold) return unit;
  return {
    ...unit,
    fold,
    signature: `${unit.signature}\u0000${fold.open ? 'open' : 'folded'}`,
    estimatedRows: (fold.open ? unit.estimatedRows : fold.previewRows) + 1,
  };
}

/**
 * Measures a message's rows at `width`, keeping them in `measureCache`
 * while its signature and the width hold, and its parsed markdown while its
 * signature does.
 */
function createLeadChatMeasure(
  width: number,
  measureCache: Pick<LeadChatMeasureCache, 'get' | 'set'> | undefined
): LeadChatMeasure {
  return (message, key, signature) => {
    const cached = measureCache?.get(key);
    if (cached?.signature === signature && cached.width === width) {
      return cached.rows;
    }
    let markdown =
      cached?.signature === signature ? cached.markdown : undefined;
    const rows = measureLeadChatMessageRows(message, width, (text) => {
      markdown ??= parseMarkdown(text);
      return markdown;
    });
    measureCache?.set(key, { signature, width, rows, markdown });
    return rows;
  };
}

/** The hooks of `hooks` that belong to call `toolId`, such as one call's of a group's. */
function getToolHooksIn(
  hooks: AssociatedHooksByPlacement | undefined,
  toolId: string
): AssociatedHooksByPlacement | undefined {
  if (!hooks) return undefined;
  const own = {
    before: hooks.before.filter((hook) => hook.hookToolCallId === toolId),
    after: hooks.after.filter((hook) => hook.hookToolCallId === toolId),
  };
  return own.before.length > 0 || own.after.length > 0 ? own : undefined;
}

/**
 * The rows an opened call's uncut call row wraps to, its parts drawn after
 * a mark as wide as their gutter.
 */
function getToolDetailHeaderRows(
  header: CompactTranscriptRow,
  width: number
): number {
  const [mark, ...parts] = header.parts;
  return getWrappedTextRowCount(
    parts.map((part) => part.text).join(''),
    Math.max(1, width - displayWidth(mark?.text ?? ''))
  );
}

/**
 * A tool call folded to its `rows`, or opened under its uncut call row
 * `header`, with its hooks around it.
 */
function buildToolUnit(
  tool: ToolExecution,
  {
    rows,
    header,
    hooks,
    gapBefore,
    width,
    mainChat,
    cutOutputLines,
  }: {
    rows: readonly CompactTranscriptRow[];
    header: CompactTranscriptRow | undefined;
    hooks: AssociatedHooksByPlacement | undefined;
    gapBefore: boolean;
    width: number;
    mainChat: boolean;
    cutOutputLines: number | undefined;
  }
): LeadChatUnit {
  // An open call keeps its folded row's key, so a click that opens or folds
  // it can keep its first row under the pointer.
  const key = getToolUnitKey(tool);
  const hooksSignature = hooks ? getToolHooksSignature(hooks) : '';
  return header
    ? {
        kind: LeadChatUnitKind.ToolDetail,
        key,
        signature: `${getToolContentSignature(tool)}\u0000${getToolRowsSignature([header])}${hooksSignature}\u0000${cutOutputLines ?? ''}`,
        gapBefore,
        estimatedRows: estimateToolDetailRows(
          tool,
          header,
          width,
          cutOutputLines
        ),
        tool,
        header,
        headerRows: getToolDetailHeaderRows(header, width),
        ...(hooks ? { hooks } : {}),
        ...(mainChat ? { mainChat: true } : {}),
        ...(cutOutputLines === undefined ? {} : { cutOutputLines }),
      }
    : {
        kind: LeadChatUnitKind.Tool,
        key,
        signature: `${getToolRowsSignature(rows)}${hooksSignature}`,
        gapBefore,
        estimatedRows: rows.length,
        tool,
        rows,
        ...(hooks ? { hooks } : {}),
      };
}

/**
 * A message drawn on rows of its own, `item` as the transcript holds it; a
 * long prompt shows its first rows until `expandedIds` has it. With
 * `previewsSenders`, a message another session sent shows its heading and
 * first rows; otherwise an agent's message shows only its heading, and any
 * other sender's draws `whole`.
 */
function buildMessageUnit(
  item: HistoryMessage,
  message: HistoryMessage,
  {
    gapBefore,
    width,
    measure,
    expandedIds,
    whole,
    previewsSenders,
  }: {
    gapBefore: boolean;
    width: number;
    measure: LeadChatMeasure;
    expandedIds: Pick<ReadonlySet<string>, 'has'>;
    whole: boolean;
    previewsSenders: boolean;
  }
): LeadChatUnit {
  const key = getMessageUnitKey(message);
  const signature = getMessageSignature(message);
  const rows = Math.max(1, measure(message, key, signature));
  if (previewsSenders && message.sender) {
    return withPromptFold(
      {
        kind: LeadChatUnitKind.Message,
        key,
        signature,
        gapBefore,
        estimatedRows: rows,
        message,
        whole: true,
      },
      getSenderFold(message.sender, {
        textRows: rows,
        width,
        open: expandedIds.has(message.id),
      })
    );
  }
  if (message.sender?.kind === MissionV2SessionKind.Agent) {
    const open = expandedIds.has(message.id);
    const headingRows = getMissionHeadingRows(message.sender, width);
    return {
      kind: LeadChatUnitKind.Message,
      key,
      signature: `${signature}\u0000${open ? 'open' : 'folded'}`,
      gapBefore,
      // Opened, it ends on the row that folds it.
      estimatedRows: open ? rows + 1 : headingRows,
      message,
      collapse: { open, headingRows },
    };
  }
  return withPromptFold(
    {
      kind: LeadChatUnitKind.Message,
      key,
      signature,
      gapBefore,
      estimatedRows: rows,
      message,
      ...(whole ? { whole } : {}),
    },
    // The orchestrator's own relayed text is no prompt, even where it loses
    // its sender.
    getPromptFold(item, {
      textRows: rows,
      leadingRows: 0,
      open: expandedIds.has(message.id),
    })
  );
}

/**
 * One of the main chat's transcript units as the folded chat keeps it, or
 * none for a hook row the setting hides.
 */
function toFoldedChatUnit(
  unit: TranscriptRenderUnit,
  {
    measure,
    hookRowsShown,
    indent = 0,
    key = `${LeadChatMode.Chat}:${unit.unitId}`,
  }: {
    measure?: LeadChatMeasure;
    hookRowsShown: boolean | undefined;
    indent?: number;
    key?: string;
  }
): LeadChatUnit | undefined {
  if (isHiddenHookRow(unit, hookRowsShown)) return undefined;
  return {
    kind: LeadChatUnitKind.ChatUnit,
    key,
    // Hook rows read the setting as they draw, so a toggle redraws every
    // unit.
    signature: `${getChatUnitSignature(unit)}\u0002${hookRowsShown ? 1 : 0}${indent ? `\u0000${indent}` : ''}`,
    gapBefore: false,
    estimatedRows: measure ? estimateChatUnitRows(unit, false, measure) : 0,
    unit,
    ...(indent ? { indent } : {}),
  };
}

/**
 * The main chat's units of `items`, planned as its chat view plans them, and
 * `groupTools` set up to draw their groups and run lines into `units`, with
 * what an open run lists drawn as the main chat draws it. `measure` estimates
 * each chat unit's rows for a view that scrolls; a printed one passes none.
 */
export function planMainChatUnits({
  items,
  includeHeader,
  toolOutputMode,
  groupTools,
  units,
  expandedIds,
  measure,
  showThinking,
  hookRowsShown,
  quietHooks = false,
  scriptRows = false,
  images,
  shellSearchDialect,
  pushToolUnit,
}: {
  items: readonly (HistoryMessage | ToolExecution)[];
  includeHeader: boolean;
  toolOutputMode: ToolOutputDisplay | undefined;
  groupTools: LeadChatToolGrouping | undefined;
  units: LeadChatUnit[];
  expandedIds: Pick<ReadonlySet<string>, 'has'>;
  measure: LeadChatMeasure | undefined;
  showThinking: boolean;
  hookRowsShown: boolean | undefined;
  /** Keeps the hooks the chat hides but the user may see, for a detailed transcript. */
  quietHooks?: boolean;
  /** Script steps as rows of their own, for a view no row opens in as they form. */
  scriptRows?: boolean;
  /** Where the chat's images are read; absent, its rows claim none. */
  images?: ImageScope;
  shellSearchDialect: ShellSearchDialect;
  /** Draws a call as the surface folds it, for the calls the grouping's `ownsRow` claims. */
  pushToolUnit?: (tool: ToolExecution) => void;
}): {
  chatUnits: TranscriptRenderUnit[];
  pushChatUnit: (
    unit: TranscriptRenderUnit,
    options?: { indent?: number; key?: string }
  ) => void;
  drawGroup:
    | ((unit: LeadChatGrowingUnit, isFirst: boolean) => void)
    | undefined;
} {
  const view = { kind: 'chat', showThinking, quietHooks } as const;
  const pushChatUnit = (
    unit: TranscriptRenderUnit,
    { indent = 0, key }: { indent?: number; key?: string } = {}
  ) => {
    const chatUnit = toFoldedChatUnit(unit, {
      measure,
      hookRowsShown,
      indent,
      key,
    });
    if (chatUnit) units.push(chatUnit);
  };
  const chatUnits = buildTranscriptRenderUnits(
    filterMainChatMessages([...items]),
    {
      includeHeader,
      reskin: true,
      view,
      images,
      toolOutputMode,
      hookRowsShown,
      scriptRows,
      shellSearchDialect,
    }
  );
  const pushChatUnits = (
    messages: readonly (HistoryMessage | ToolExecution)[],
    indent: number
  ) => {
    for (const unit of buildTranscriptRenderUnits([...messages], {
      includeHeader: false,
      reskin: true,
      view,
      hookRowsShown,
      shellSearchDialect,
    })) {
      pushChatUnit(unit, { indent });
    }
  };
  const drawGroup = groupTools?.(chatUnits, {
    units,
    expandedIds,
    hookRowsShown,
    shellSearchDialect,
    pushToolUnit,
    pushChatUnits,
  });
  return { chatUnits, pushChatUnit, drawGroup };
}

/**
 * A Concise or Minimal group's drawn units, `drawn`, as a detailed transcript
 * opens them, each hook of a call the group lists, `calls`, printed whole
 * where the transcript's plan, `placements`, puts it: above the row of an
 * opened call it ran before, under the call's output when it ran after, and
 * above or under the whole group for a call that doesn't open. Hooks the chat
 * hides but the user may see print too, and the group's rows leave out their
 * summary of them.
 */
export function withGroupHookDetails(
  drawn: readonly LeadChatUnit[],
  {
    key,
    calls,
    placements,
    measure,
  }: {
    key: string;
    calls: readonly (HistoryMessage | ToolExecution)[];
    placements: ReadonlyMap<string, AssociatedHooksByPlacement>;
    measure: LeadChatMeasure | undefined;
  }
): LeadChatUnit[] {
  const shown = (hooks: readonly AssociatedHookExecution[]) =>
    hooks.filter((hook) => !shouldHideHookMessageFromUserViews(hook));
  const placed = new Map<string, AssociatedHooksByPlacement>();
  for (const call of calls) {
    const hooks = isToolExecution(call) ? placements.get(call.id) : undefined;
    if (hooks) {
      placed.set(call.id, {
        before: shown(hooks.before),
        after: shown(hooks.after),
      });
    }
  }
  const before = drawn.map((): AssociatedHookExecution[] => []);
  const after = drawn.map((): AssociatedHookExecution[] => []);
  drawn.forEach((unit, index) => {
    if (unit.kind !== LeadChatUnitKind.ToolDetail) return;
    const hooks = placed.get(unit.tool.id);
    if (!hooks) return;
    placed.delete(unit.tool.id);
    // An opened call's output follows the row that names it.
    before[Math.max(0, index - 1)]!.push(...hooks.before);
    after[index]!.push(...hooks.after);
  });
  const hookUnit = (
    suffix: string,
    hooks: AssociatedHookExecution[]
  ): LeadChatUnit[] => {
    const unit = buildAssociatedHooksUnit(hooks);
    return unit
      ? [
          {
            kind: LeadChatUnitKind.DetailedUnit,
            key: `${key}:hooks-${suffix}`,
            signature: getChatUnitSignature(unit),
            gapBefore: false,
            estimatedRows: measure
              ? estimateChatUnitRows(unit, true, measure)
              : 0,
            unit,
          },
        ]
      : [];
  };
  const rest = [...placed.values()];
  return [
    ...hookUnit(
      'before',
      rest.flatMap((hooks) => hooks.before)
    ),
    ...drawn.flatMap((unit, index) => [
      ...hookUnit(`before:${index}`, before[index]!),
      unit.kind === LeadChatUnitKind.ToolGroup ? { ...unit, hooks: [] } : unit,
      ...hookUnit(`after:${index}`, after[index]!),
    ]),
    ...hookUnit(
      'after',
      rest.flatMap((hooks) => hooks.after)
    ),
  ];
}

/**
 * A Concise or Minimal main chat's detailed transcript units: planned as the
 * chat plans them, its groups and run lines opened as `source.groupTools`
 * opens them with their hooks printed whole, and each other unit as `toUnit`
 * draws it, if at all.
 */
function planDetailedGroupedUnits(
  items: readonly (HistoryMessage | ToolExecution)[],
  {
    source,
    expandedIds,
    measure,
    showThinking,
    hookRowsShown,
    shellSearchDialect,
    toUnit,
  }: {
    source: Extract<LeadChatSource, { kind: LeadChatSourceKind.Main }>;
    expandedIds: Pick<ReadonlySet<string>, 'has'>;
    measure: LeadChatMeasure;
    showThinking: boolean;
    hookRowsShown: boolean | undefined;
    shellSearchDialect: ShellSearchDialect;
    toUnit: (unit: TranscriptRenderUnit) => LeadChatUnit | undefined;
  }
): LeadChatUnit[] {
  const units: LeadChatUnit[] = [];
  const groupUnits: LeadChatUnit[] = [];
  const { chatUnits, drawGroup } = planMainChatUnits({
    items,
    includeHeader: false,
    toolOutputMode: source.toolOutputMode,
    groupTools: source.groupTools,
    units: groupUnits,
    expandedIds,
    measure,
    showThinking,
    hookRowsShown,
    quietHooks: true,
    shellSearchDialect,
  });
  const placements = collectAssociatedHooks(
    filterMainChatMessages([...items])
  ).byToolId;
  for (const unit of chatUnits) {
    if (isGrowingGroupUnit(unit)) {
      drawGroup?.(unit, units.length === 0);
      units.push(
        ...withGroupHookDetails(groupUnits.splice(0), {
          key: unit.unitId,
          calls: unit.items,
          placements,
          measure,
        })
      );
    } else {
      const drawn = toUnit(unit);
      if (drawn) units.push(drawn);
    }
  }
  return units;
}

/**
 * The main chat's folded units, mapped from the units scrollback draws, so
 * both show the same items, hooks and proposals, in the same order. Each
 * tool call folds to its row and opens under its call row, its result shown
 * even where its detailed view draws only its input; a call with no folded
 * row, such as a TodoWrite, draws its hooks as scrollback does. Calls that
 * {@link keepsFullTranscriptRow} keep their full rows. Under Concise and
 * Minimal, `groupTools` draws the groups and run lines. The rest draws as
 * scrollback draws it, the user's and the agent's messages on rows of their
 * own.
 */
function buildFoldedMainChatUnits({
  source,
  width,
  expandedIds,
  getToolRows,
  measure,
  hookRowsShown,
  shellSearchDialect,
}: {
  source: Extract<LeadChatSource, { kind: LeadChatSourceKind.Main }>;
  width: number;
  expandedIds: Pick<ReadonlySet<string>, 'has'>;
  getToolRows: (
    tool: ToolExecution,
    uncut?: boolean
  ) => readonly CompactTranscriptRow[];
  measure: LeadChatMeasure;
  hookRowsShown: boolean | undefined;
  shellSearchDialect: ShellSearchDialect;
}): LeadChatUnit[] {
  const units: LeadChatUnit[] = [];
  const pushToolUnit = (
    tool: ToolExecution,
    hooks: AssociatedHooksByPlacement | undefined
  ) => {
    const rows = getToolRows(tool);
    if (rows.length === 0) return;
    const header = expandedIds.has(tool.id)
      ? (getToolRows(tool, true)[0] ?? rows[0])
      : undefined;
    // Unlike scrollback, each call is set apart.
    units.push(
      buildToolUnit(tool, {
        rows,
        header,
        hooks,
        gapBefore: units.length > 0,
        width,
        mainChat: true,
        cutOutputLines: header
          ? getCutOutputLines(tool, expandedIds, shellSearchDialect)
          : undefined,
      })
    );
  };
  const { chatUnits, pushChatUnit, drawGroup } = planMainChatUnits({
    items: source.items,
    includeHeader: source.header ?? true,
    toolOutputMode: source.toolOutputMode,
    groupTools: source.groupTools,
    units,
    expandedIds,
    measure,
    showThinking: getSettingsService().getShowThinkingInMainView(),
    hookRowsShown,
    shellSearchDialect,
    pushToolUnit: (tool) => pushToolUnit(tool, undefined),
  });
  for (const unit of chatUnits) {
    switch (unit.kind) {
      case 'summary-group':
      case 'run-line':
        drawGroup?.(unit, units.length === 0);
        break;
      case 'collapsed-group':
        // Each call of a group folds to a row of its own.
        for (const tool of unit.group.tools) {
          pushToolUnit(
            tool,
            getToolHooksIn(unit.group.associatedHooks, tool.id)
          );
        }
        break;
      case 'item': {
        const { item } = unit;
        if (!isToolExecution(item)) {
          if (isFoldedChatMessage(item)) {
            // The main chat draws a user message's images and who sent it
            // itself, and the orchestrator's message to an agent whole unless
            // it previews it.
            const message =
              item.role === MessageRole.User ? item : toLeadChatMessage(item);
            units.push(
              buildMessageUnit(item, message, {
                gapBefore: units.length > 0,
                width,
                measure,
                expandedIds,
                whole: message.sender !== undefined,
                previewsSenders: source.previewsSenders === true,
              })
            );
          } else {
            pushChatUnit(unit);
          }
          break;
        }
        if (drawsNoTranscriptRow(item.toolName)) {
          if (!isEmptyRowlessCall(unit, hookRowsShown)) pushChatUnit(unit);
        } else if (keepsFullTranscriptRow(item)) {
          // Keyed as its folded row was, so a FetchUrl whose result made it
          // keep its full row stays where the view held it.
          pushChatUnit(unit, { key: getToolUnitKey(item) });
        } else {
          pushToolUnit(item, unit.associatedHooks);
        }
        break;
      }
      case 'associated-hooks':
        // A Concise call that draws no row draws only these.
        if (drawsHookSummary(unit.associatedHooks, hookRowsShown)) {
          pushChatUnit(unit);
        }
        break;
      default:
        pushChatUnit(unit);
    }
  }
  return units;
}

/**
 * A chat's units from `source`, oldest first. Folded, each message draws as
 * the main chat draws it and each tool call as `getToolRows` folds it, a
 * blank row before each; a call in `expandedIds`
 * opens under its call row, uncut, as the main chat draws its body, and an
 * agent's message folds to its heading the same way. Otherwise the
 * units are the main chat's own, or its detailed transcript's, which end on
 * `asked`, the question the answer card shows, in place of its call's own
 * rows, then on how to return. Outside the detailed transcript, a long prompt
 * shows its first rows until `expandedIds` has it.
 * A message's measured rows are kept in `measureCache` while its signature
 * and `width` hold, so a streamed reply re-measures only itself, and its
 * parsed markdown while its signature does, so a new width, as while the
 * split is dragged, re-measures without parsing again.
 * From the main chat, folded units are those of
 * {@link buildFoldedMainChatUnits}.
 */
export function buildLeadChatUnits({
  source,
  mode,
  width,
  expandedIds,
  getToolRows,
  measureCache,
  asked,
  hookRowsShown,
  shellSearchDialect,
}: {
  source: LeadChatSource;
  mode: LeadChatMode;
  width: number;
  /** The tool calls, tool groups, agent messages and prompts opened. */
  expandedIds: Pick<ReadonlySet<string>, 'has'>;
  /** A call's folded rows, or with `uncut` its rows at any width. */
  getToolRows: (
    tool: ToolExecution,
    uncut?: boolean
  ) => readonly CompactTranscriptRow[];
  measureCache?: Pick<LeadChatMeasureCache, 'get' | 'set'>;
  asked?: LeadChatAskedQuestion;
  /** `hooks.showHookOutput`, read by the caller so a change rebuilds the units. */
  hookRowsShown?: boolean;
  /** The shell the chat's Execute calls ran in, which can be another machine's. */
  shellSearchDialect: ShellSearchDialect;
}): LeadChatUnit[] {
  const measure = createLeadChatMeasure(width, measureCache);
  if (mode === LeadChatMode.Folded && source.kind === LeadChatSourceKind.Main) {
    return buildFoldedMainChatUnits({
      source,
      width,
      expandedIds,
      getToolRows,
      measure,
      hookRowsShown,
      shellSearchDialect,
    });
  }
  const items =
    source.kind === LeadChatSourceKind.Main
      ? [...source.items]
      : buildUiMessages([...source.messages]);
  if (mode !== LeadChatMode.Folded) {
    const detailed = mode === LeadChatMode.Detailed;
    const showThinking = getSettingsService().getShowThinkingInMainView();
    const transcriptItems = detailed
      ? items.filter(
          (item) => !isToolExecution(item) || item.id !== asked?.toolCallId
        )
      : filterMainChatMessages(items);
    const drawsUnit = (unit: TranscriptRenderUnit) =>
      // A proposal's body draws only in the main chat's printed history.
      unit.kind !== 'header' &&
      unit.kind !== 'proposal-body' &&
      !isHiddenHookRow(unit, hookRowsShown) &&
      // The detailed transcript draws every call.
      (detailed || !isEmptyRowlessCall(unit, hookRowsShown));
    const toUnit = (unit: TranscriptRenderUnit): LeadChatUnit => {
      const estimatedRows = estimateChatUnitRows(unit, detailed, measure);
      const chatUnit: LeadChatUnit = {
        kind: detailed
          ? LeadChatUnitKind.DetailedUnit
          : LeadChatUnitKind.ChatUnit,
        key: `${mode}:${unit.unitId}`,
        // Hook rows read the setting as they draw, so a toggle redraws
        // every unit.
        signature: `${getChatUnitSignature(unit)}\u0002${hookRowsShown ? 1 : 0}`,
        gapBefore: false,
        estimatedRows,
        unit,
      };
      // The detailed transcript shows prompts whole; the chat's unit draws
      // one under a blank row.
      return detailed || unit.kind !== 'item' || isToolExecution(unit.item)
        ? chatUnit
        : withPromptFold(
            chatUnit,
            getPromptFold(unit.item, {
              textRows: estimatedRows - 1,
              leadingRows: 1,
              open: expandedIds.has(unit.item.id),
            })
          );
    };
    // A Concise or Minimal chat's detailed transcript keeps its groups, each
    // opened to its calls and each call with a body to it.
    const units: LeadChatUnit[] =
      detailed && source.kind === LeadChatSourceKind.Main && source.groupTools
        ? planDetailedGroupedUnits(transcriptItems, {
            source,
            expandedIds,
            measure,
            showThinking,
            hookRowsShown,
            shellSearchDialect,
            toUnit: (unit) => (drawsUnit(unit) ? toUnit(unit) : undefined),
          })
        : buildLanedTranscriptUnits(transcriptItems, {
            includeHeader: false,
            reskin: true,
            view: detailed
              ? { kind: 'detailed' }
              : { kind: 'chat', showThinking },
            hookRowsShown,
            shellSearchDialect,
          })
            .filter(drawsUnit)
            .map(toUnit);
    if (detailed && asked) {
      const { options } = asked.question;
      units.push({
        kind: LeadChatUnitKind.AskedQuestion,
        key: `${mode}:asked-question`,
        signature: JSON.stringify(asked.question),
        gapBefore: false,
        // A topic, context and question of a row each, and the row between,
        // then the row above the options and a row per label.
        estimatedRows: 5 + options.length,
        question: asked.question,
      });
    }
    if (detailed && units.length > 0) {
      units.push({
        kind: LeadChatUnitKind.TranscriptEnd,
        key: 'transcript-end',
        signature: '',
        gapBefore: false,
        estimatedRows: 2,
      });
    }
    return units;
  }
  const units: LeadChatUnit[] = [];
  for (const item of filterUserVisibleTranscriptItems(items)) {
    let previous = units.at(-1);
    if (isToolExecution(item)) {
      // A question's context is Droid's message, so it draws whole like one.
      const askUserContexts = buildAskUserContextUnits(item, undefined);
      for (const askUserContext of askUserContexts) {
        units.push({
          kind: LeadChatUnitKind.ChatUnit,
          key: `${mode}:${askUserContext.unitId}`,
          signature: askUserContext.signature,
          gapBefore: false,
          estimatedRows: estimateChatUnitRows(askUserContext, false, measure),
          unit: askUserContext,
        });
        previous = units.at(-1);
      }
      const rows = getToolRows(item);
      if (rows.length === 0) continue;
      const open = expandedIds.has(item.id);
      units.push(
        buildToolUnit(item, {
          rows,
          header: open ? (getToolRows(item, true)[0] ?? rows[0]) : undefined,
          hooks: undefined,
          // As in the main chat, each call is set apart.
          gapBefore: previous !== undefined,
          width,
          mainChat: false,
          cutOutputLines: open
            ? getCutOutputLines(item, expandedIds, shellSearchDialect)
            : undefined,
        })
      );
      continue;
    }
    if (isFoldedNoticeMessage(item) && !getHistoryCompactionNotice(item)) {
      for (const unit of buildTranscriptRenderUnits([item], {
        includeHeader: false,
        reskin: true,
        view: {
          kind: 'chat',
          showThinking: getSettingsService().getShowThinkingInMainView(),
        },
        hookRowsShown,
      })) {
        const chatUnit = toFoldedChatUnit(unit, { measure, hookRowsShown });
        if (chatUnit) units.push(chatUnit);
      }
      continue;
    }
    // A live compaction notice is a System message, which isFoldedChatMessage
    // drops; keep it so its rule draws, as in the main chat.
    if (!isFoldedChatMessage(item) && !getHistoryCompactionNotice(item)) {
      continue;
    }
    units.push(
      buildMessageUnit(item, toLeadChatMessage(item), {
        gapBefore: previous !== undefined,
        width,
        measure,
        expandedIds,
        whole: false,
        previewsSenders: false,
      })
    );
  }
  return units;
}

/**
 * A chat's rows, oldest first: each unit's `rowsOf`, after a
 * blank row where it wants one. Only the newest units that reach `maxRows`
 * are kept.
 */
export function buildLeadChatRows({
  units,
  rowsOf,
  maxRows = Number.POSITIVE_INFINITY,
}: {
  units: readonly LeadChatUnit[];
  rowsOf: (unit: LeadChatUnit) => number;
  maxRows?: number;
}): LeadChatRow[] {
  // Newest first, so a long chat stops once the rows are there.
  const blocks: LeadChatRow[][] = [];
  let count = 0;
  for (let index = units.length - 1; index >= 0 && count < maxRows; index--) {
    const unit = units[index];
    if (!unit) continue;
    const block = Array.from(
      { length: getLeadChatUnitRowCount(unit, rowsOf) },
      (_, offset) => getLeadChatUnitRow(unit, offset)
    );
    blocks.push(block);
    count += block.length;
  }
  return blocks.reverse().flat();
}

/** An opened call's rows past its own and before the rows that fold it. */
interface LeadChatToolOutputRows {
  tool: ToolExecution;
  from: number;
  to: number;
  /** The lines of its output it draws, from the first, where it cuts them. */
  lines?: number;
}

/**
 * How a copy treats each tool call's rows of `rows`, by key, and the rows
 * each opened call draws its output on, by its unit's key. The output of a
 * call drawn as written is literal.
 */
function getLeadChatRowRoles(rows: readonly LeadChatRow[]): {
  roles: Map<string, MouseSelectionRowRole>;
  outputs: Map<string, LeadChatToolOutputRows>;
  ends: Set<string>;
} {
  const built = new Map<string, MouseSelectionRowRole>();
  const outputs = new Map<string, LeadChatToolOutputRows>();
  // The rows a line ends on: each unit's last, and an opened call's last
  // call row, last output row, and each row below its output.
  const ends = new Set<string>();
  for (let index = 0; index < rows.length;) {
    const { unit } = rows[index]!;
    let end = index;
    while (
      rows[end]?.kind === LeadChatRowKind.Unit &&
      rows[end]?.unit.key === unit.key
    ) {
      end++;
    }
    if (end === index) {
      index++;
      continue;
    }
    ends.add(rows[end - 1]!.key);
    // The row that opens or folds a long message is none of its text.
    if (
      ('fold' in unit && unit.fold) ||
      (unit.kind === LeadChatUnitKind.Message && unit.collapse?.open)
    ) {
      built.set(rows[end - 1]!.key, MouseSelectionRowRole.Decoration);
    }
    if (unit.kind !== LeadChatUnitKind.ToolDetail) {
      index = end;
      continue;
    }
    const unitRows = rows[end - 1]!.row + 1;
    const outputFoldRow = getToolOutputFoldRow(unit, unitRows);
    const tail =
      outputFoldRow !== undefined
        ? unitRows - outputFoldRow
        : isLiveToolExecutionForTranscript(unit.tool)
          ? 1
          : 0;
    const headerRows = unit.headerRows ?? 0;
    const outputStart =
      headerRows + getAssociatedHooksSummaryRows(unit.hooks?.before);
    // Output that starts with an arrow of its own may be drawn without
    // one, as Execute's is, so its first row is left whole.
    const output = toolResultDisplayText(unit.tool.result);
    const gutter = output.trim() !== '' && !output.startsWith('↳');
    // A file change draws its diff, never its JSON result as a list.
    const jsonList =
      !getFileChangePresentation({
        toolName: unit.tool.toolName,
        input: unit.tool.toolInput,
        result: unit.tool.result,
        isError: unit.tool.isError,
      }) && drawsToolResultAsJsonList(unit.tool.toolName, output);
    const literal = jsonList || drawsToolResultAsWritten(unit.tool.toolName);
    // A JSON list's rows are not its result's lines, so none is aligned to
    // them: a value that also starts a line of the JSON would copy without
    // its bullet.
    if (!jsonList) {
      outputs.set(unit.key, {
        tool: unit.tool,
        from: headerRows,
        to: unitRows - tail,
        ...(outputFoldRow === undefined
          ? {}
          : { lines: TOOL_OUTPUT_PREVIEW_LINES }),
      });
    }
    for (let at = index; at < end; at++) {
      const { key, row } = rows[at]!;
      if (
        row === headerRows - 1 ||
        row === unitRows - tail - 1 ||
        row >= unitRows - tail
      ) {
        ends.add(key);
      }
      if (row < headerRows || row >= unitRows - tail) {
        built.set(key, MouseSelectionRowRole.Decoration);
      } else if (gutter && row === outputStart) {
        built.set(
          key,
          jsonList
            ? MouseSelectionRowRole.LiteralBesideGutter
            : literal
              ? MouseSelectionRowRole.LiteralGutter
              : MouseSelectionRowRole.Gutter
        );
      } else if (literal && row >= outputStart) {
        built.set(key, MouseSelectionRowRole.Literal);
      }
    }
    index = end;
  }
  return { roles: built, outputs, ends };
}

/**
 * The lines an opened call draws as its output, as a copy reads them: a
 * file change's diff with each line's sign, or the file it creates, else
 * its result's text.
 */
function readToolCopyLines(tool: ToolExecution): MouseCopySourceLine[] {
  const changes = getFileChangePresentation({
    toolName: tool.toolName,
    input: tool.toolInput,
    result: tool.result,
    isError: tool.isError,
  });
  if (changes) {
    return changes.flatMap(
      (change): MouseCopySourceLine[] =>
        change.diffLines?.map((line) => ({
          text: prepareDisplayLine(line.content),
          kind: MouseCopyRegionKind.Diff,
          prefix: DIFF_LINE_SIGNS[line.type],
        })) ??
        change.content?.split('\n').map((text) => ({
          text: prepareDisplayLine(text),
          kind: MouseCopyRegionKind.Code,
        })) ??
        []
    );
  }
  return sanitizeTerminalDisplayText(
    toolResultDisplayText(tool.detailedContent || tool.result)
  )
    .split('\n')
    .map((text) => ({ text, kind: MouseCopyRegionKind.Code }));
}

// Each call's output lines, kept while what they are read from holds, so a
// pointer moving over its output doesn't read them again.
const toolCopyLines = new WeakMap<
  ToolExecution,
  {
    input: ToolExecution['toolInput'];
    result: ToolExecution['result'];
    detailedContent: ToolExecution['detailedContent'];
    lines: MouseCopySourceLine[];
  }
>();

function getToolCopyLines(tool: ToolExecution): MouseCopySourceLine[] {
  const cached = toolCopyLines.get(tool);
  if (
    cached?.input === tool.toolInput &&
    cached.result === tool.result &&
    cached.detailedContent === tool.detailedContent
  ) {
    return cached.lines;
  }
  const lines = readToolCopyLines(tool);
  toolCopyLines.set(tool, {
    input: tool.toolInput,
    result: tool.result,
    detailedContent: tool.detailedContent,
    lines,
  });
  return lines;
}

// Each message's markdown laid out, by what its unit draws it from, kept
// while its text and width hold.
const markdownCopyLines = new WeakMap<
  object,
  {
    markdown: string;
    width: number;
    docsRoot: string | undefined;
    lines: MouseCopyLine[];
  }
>();

/** The rows an assistant's message in `unit` lays its markdown out to, and the column they start at. */
function getLeadChatMarkdownLines(
  unit: LeadChatUnit,
  width: number
): { lines: MouseCopyLine[]; column: number } | undefined {
  let message: HistoryMessage | undefined;
  let source: object | undefined;
  let indent = 0;
  if (unit.kind === LeadChatUnitKind.Message) {
    message = unit.message;
    source = unit.message;
  } else if (
    (unit.kind === LeadChatUnitKind.ChatUnit ||
      unit.kind === LeadChatUnitKind.DetailedUnit) &&
    unit.unit.kind === 'item' &&
    !isToolExecution(unit.unit.item)
  ) {
    message = toLeadChatMessage(
      unit.unit.item,
      unit.kind === LeadChatUnitKind.DetailedUnit
    );
    source = unit.unit.item;
    indent = unit.indent ?? 0;
  }
  if (!message || !source || message.role === MessageRole.User) {
    return undefined;
  }
  const markdown = assistantMarkdownText(message);
  if (markdown === undefined) return undefined;
  const column = indent + ASSISTANT_MESSAGE_INSET;
  const textWidth = width - column;
  const config = getLeadChatMarkdownConfig(textWidth);
  const cached = markdownCopyLines.get(source);
  if (
    cached?.markdown === markdown &&
    cached.width === textWidth &&
    cached.docsRoot === config.docsRoot
  ) {
    return { column, lines: cached.lines };
  }
  const lines = layoutMarkdownCopyLines(parseMarkdown(markdown), config);
  markdownCopyLines.set(source, {
    markdown,
    width: textWidth,
    docsRoot: config.docsRoot,
    lines,
  });
  return { column, lines };
}

// Each prompt's lines as a copy reads them, kept while its text holds.
const promptCopyLines = new WeakMap<
  HistoryMessage,
  { text: string; lines: MouseCopySourceLine[] }
>();

/**
 * The lines of a prompt the user sent in `unit` as its bubble draws them,
 * from its first row; none for any other unit.
 */
function getLeadChatPromptLines(
  unit: LeadChatUnit
): MouseCopySourceLine[] | undefined {
  if (unit.kind !== LeadChatUnitKind.Message) return undefined;
  const { message } = unit;
  if (
    message.role !== MessageRole.User ||
    message.sender !== undefined ||
    isAbortNoticeMessage(message)
  ) {
    return undefined;
  }
  const text =
    getUserMessageImagesMarker(message.images?.length ?? 0) +
    message.content.trimEnd();
  const cached = promptCopyLines.get(message);
  if (cached?.text === text) return cached.lines;
  const lines = text
    .split('\n')
    .map((line) => ({ text: line, kind: MouseCopyRegionKind.Prose }));
  promptCopyLines.set(message, { text, lines });
  return lines;
}

// Each opened call's call row as one line, kept while the call row holds.
const callCopyLines = new WeakMap<
  CompactTranscriptRow,
  MouseCopySourceLine[]
>();

/** The one line an opened call's call row `header` wraps, from its mark. */
function getLeadChatCallLines(
  header: CompactTranscriptRow
): MouseCopySourceLine[] {
  const cached = callCopyLines.get(header);
  if (cached) return cached;
  const lines = [
    {
      text:
        OPEN_TOOL_ROW_MARK.trimStart() +
        header.parts
          .slice(1)
          .map((part) => part.text)
          .join(''),
      kind: MouseCopyRegionKind.Prose,
    },
  ];
  callCopyLines.set(header, lines);
  return lines;
}

/** A unit's rows' layouts from aligning `lines` to them, and which rows had cells then. */
interface LeadChatAlignedRows {
  lines: MouseCopySourceLine[];
  layouts: (MouseCopyLayout | undefined)[];
  drawn: boolean[];
}

// Each row list's rows by key and how a copy treats them, kept while it is
// drawn at one width.
const leadChatRowReads = new WeakMap<
  readonly LeadChatRow[],
  { width: number; rows: Map<string, LeadChatRow> } & ReturnType<
    typeof getLeadChatRowRoles
  >
>();

function readLeadChatRows(rows: readonly LeadChatRow[], width: number) {
  const cached = leadChatRowReads.get(rows);
  if (cached?.width === width) return cached;
  const read = {
    width,
    rows: new Map(rows.map((row) => [row.key, row])),
    ...getLeadChatRowRoles(rows),
  };
  leadChatRowReads.set(rows, read);
  return read;
}

// The rows a unit draws above its message's text, as a main chat's unit's margin.
const LEAD_CHAT_MAX_LEADING_ROWS = 2;

/**
 * How a copy reads each row by key, drawn `width` columns wide, from the
 * rows `getRows` gives for it: at least its whole unit's, as a row's unit
 * says how it reads. An opened call's row and the row saying it runs are
 * decoration, as is the row that opens or folds a long message. A call's
 * output's first row may start with the `↳` its renderer draws, and the
 * output of a call drawn as written is literal where no layout reads it. An output row reads as the line `rowSources` records it
 * drawing where its cells draw that, else by aligning the output's lines to
 * the rows' cells. An assistant's message reads by how its markdown lays out,
 * on each row whose cells draw what that layout says; others read as drawn.
 * Rows are read as they are asked for, so rows a reply adds, or output rows
 * scrolled into view, during a drag are read too; a message is laid out only
 * once a row of it is, as only a copy asks.
 */
export function getLeadChatRowCopy(
  getRows: (key: string) => readonly LeadChatRow[],
  width: number,
  rowSources: MouseRowSources
): MouseCopyRows {
  return (cells) => {
    // Each opened call's output rows' layouts, and which rows had cells to
    // align when they were laid out.
    const outputs = new Map<
      string,
      { layouts: (MouseCopyLayout | undefined)[]; drawn: boolean[] }
    >();
    // The same for each prompt, and each opened call's call rows, while
    // their lines hold.
    const prompts = new Map<string, LeadChatAlignedRows>();
    const calls = new Map<string, LeadChatAlignedRows>();
    // The unit rows above each message's first line, from the rows that had
    // cells to show it; null where none of them drew its lines.
    const leadings = new Map<
      string,
      { lines: MouseCopyLine[]; leading: number | null; read: Set<string> }
    >();
    // Cells hold text as the renderer was given it, and lines in NFC.
    const draws = (key: string, column: number, text: string) => {
      const drawn = cells(key);
      return (
        drawn !== undefined &&
        drawn.slice(column).join('').normalize('NFC').trimEnd() ===
          text.trimEnd()
      );
    };
    const findLeading = (
      unitKey: string,
      lines: MouseCopyLine[],
      column: number
    ) => {
      const read = new Set<string>();
      let best = { leading: 0, matches: 0 };
      for (let leading = 0; leading <= LEAD_CHAT_MAX_LEADING_ROWS; leading++) {
        const matches = lines.filter((line, index) => {
          if (line.text === undefined || line.text.trim() === '') return false;
          const key = `${unitKey}:${index + leading}`;
          if (cells(key) !== undefined) read.add(key);
          return draws(key, column, line.text);
        }).length;
        if (matches > best.matches) best = { leading, matches };
      }
      return { lines, leading: best.matches > 0 ? best.leading : null, read };
    };
    const getLayout = (row: LeadChatRow): MouseCopyLayout | undefined => {
      const { unit } = row;
      const message = getLeadChatMarkdownLines(unit, width);
      if (!message) return undefined;
      const { lines, column } = message;
      let found = leadings.get(unit.key);
      // Searched again for a message's new text, or once a row it couldn't
      // read is drawn.
      if (
        found?.lines !== lines ||
        (found.leading === null &&
          !found.read.has(row.key) &&
          cells(row.key) !== undefined)
      ) {
        found = findLeading(unit.key, lines, column);
        leadings.set(unit.key, found);
      }
      if (found.leading === null) return undefined;
      const line = lines[row.row - found.leading];
      if (
        !line?.layout ||
        line.text === undefined ||
        !draws(row.key, column, line.text)
      ) {
        return undefined;
      }
      return shiftMouseCopyLayout(
        { ...line.layout, region: `${unit.key}/${line.layout.region}` },
        column
      );
    };
    const getOutputLayout = (
      row: LeadChatRow,
      output: LeadChatToolOutputRows
    ): MouseCopyLayout | undefined => {
      if (row.row < output.from || row.row >= output.to) return undefined;
      const { key } = row.unit;
      const region = `${key}/output`;
      const recorded = readRecordedCopyRow(
        cells(row.key),
        rowSources.get(key) ?? [],
        row.row,
        region
      );
      if (recorded) return recorded;
      const index = row.row - output.from;
      let aligned = outputs.get(key);
      if (!aligned || (!aligned.drawn[index] && cells(row.key) !== undefined)) {
        const drawn = Array.from({ length: output.to - output.from }, (_, at) =>
          cells(`${key}:${output.from + at}`)
        );
        aligned = {
          layouts: alignMouseCopyRows(
            drawn,
            getToolCopyLines(output.tool).slice(0, output.lines),
            region,
            // An opened call's diff draws its signs in either diff mode.
            { drawsSigns: true }
          ),
          drawn: drawn.map((rowCells) => rowCells !== undefined),
        };
        outputs.set(key, aligned);
      }
      return aligned.layouts[index];
    };
    // The layout of a unit's row among its first `count` rows, from
    // aligning `lines` to them, kept in `found` by unit while they hold.
    const getAlignedLayout = (
      found: Map<string, LeadChatAlignedRows>,
      row: LeadChatRow,
      lines: MouseCopySourceLine[],
      part: string,
      count: number
    ): MouseCopyLayout | undefined => {
      if (row.row >= count) return undefined;
      const { key } = row.unit;
      let aligned = found.get(key);
      if (
        aligned?.lines !== lines ||
        (!aligned.drawn[row.row] && cells(row.key) !== undefined)
      ) {
        const drawn = Array.from({ length: count }, (_, at) =>
          cells(`${key}:${at}`)
        );
        aligned = {
          lines,
          layouts: alignMouseCopyRows(drawn, lines, `${key}/${part}`),
          drawn: drawn.map((rowCells) => rowCells !== undefined),
        };
        found.set(key, aligned);
      }
      return aligned.layouts[row.row];
    };
    // Whether no word goes on from an opened call's call row to the next,
    // by aligning its call row's text to them: a call row the next one
    // continues mid-word holds only part of a URL. Its layout isn't kept,
    // so the call rows still copy as decoration.
    const callRowEnds = (row: LeadChatRow): boolean => {
      const { unit } = row;
      if (unit.kind !== LeadChatUnitKind.ToolDetail || !unit.header) {
        return false;
      }
      const headerRows = unit.headerRows ?? 0;
      if (row.row >= headerRows - 1) return false;
      const lines = getLeadChatCallLines(unit.header);
      const layout = getAlignedLayout(calls, row, lines, 'call', headerRows);
      if (layout) return layout.join !== '';
      // Scrolled past the call row's first rows, the alignment can't place
      // this one, but where its text shows in the one line still can.
      const rowCells = cells(row.key);
      const join = rowCells && getCopyRowJoinWithin(rowCells, lines[0]!.text);
      return join !== undefined && join !== '';
    };
    return (key) => {
      const read = readLeadChatRows(getRows(key), width);
      const row = read.rows.get(key);
      if (row?.kind !== LeadChatRowKind.Unit) return undefined;
      const role = read.roles.get(key);
      const output = read.outputs.get(row.unit.key);
      const promptLines = output ? undefined : getLeadChatPromptLines(row.unit);
      const layout = output
        ? getOutputLayout(row, output)
        : promptLines
          ? getAlignedLayout(
              prompts,
              row,
              promptLines,
              'prompt',
              row.unit.estimatedRows
            )
          : getLayout(row);
      const ends = read.ends.has(key) || callRowEnds(row);
      const { unit } = row;
      const hidesBelow =
        unit.kind === LeadChatUnitKind.Message &&
        unit.fold !== undefined &&
        !unit.fold.open &&
        row.row === unit.fold.previewRows - 1;
      if (!role && !layout && !ends && !hidesBelow) return undefined;
      return {
        ...(role ? { role } : {}),
        ...(layout ? { layout } : {}),
        ...(ends ? { ends: true as const } : {}),
        ...(hidesBelow ? { hidesBelow: true as const } : {}),
      };
    };
  };
}

/** Runs of rows that draw together: a unit's visible rows, or the gap before it. */
export function groupLeadChatRows(
  rows: readonly LeadChatRow[]
): LeadChatSegment[] {
  const segments: LeadChatSegment[] = [];
  for (const row of rows) {
    const last = segments.at(-1);
    if (last?.kind === row.kind && last.unit.key === row.unit.key) {
      last.rowCount += 1;
      continue;
    }
    segments.push({
      kind: row.kind,
      unit: row.unit,
      firstRow: row.row,
      rowCount: 1,
    });
  }
  return segments;
}

/** The pane row of the window's first row; the chat sits at the bottom while it is short. */
function getLeadChatWindowTop(
  window: TranscriptWindow,
  chatRows: number
): number {
  return Math.max(0, chatRows - (window.end - window.start));
}

/** The lead chat row under the window's `paneRow`. */
function getLeadChatRowAt(
  rows: readonly LeadChatRow[],
  window: TranscriptWindow,
  chatRows: number,
  paneRow: number
): { row: LeadChatRow; windowRow: number } | undefined {
  const windowRow = paneRow - getLeadChatWindowTop(window, chatRows);
  if (windowRow < 0 || windowRow >= window.end - window.start) {
    return undefined;
  }
  const row = rows[window.start + windowRow];
  return row ? { row, windowRow } : undefined;
}

/**
 * What a click on the row at `index` opens or folds: a folded tool call
 * anywhere on it and an open one only on its call row, an agent's message
 * on its heading or its last row, and a long prompt on its last row, the
 * one that says so. An open call's or message's body stays free for
 * selecting its text.
 */
function getFoldAt(
  rows: readonly LeadChatRow[],
  index: number,
  rowsOf: (unit: LeadChatUnit) => number
): Pick<LeadChatClickedFold, 'id' | 'open' | 'linksWin'> | undefined {
  const row = rows[index];
  if (row?.kind !== LeadChatRowKind.Unit) return undefined;
  const { unit } = row;
  const next = rows[index + 1];
  const isUnitLastRow =
    next?.kind !== LeadChatRowKind.Unit || next.unit.key !== unit.key;
  switch (unit.kind) {
    case LeadChatUnitKind.Tool:
      return { id: unit.tool.id, open: false };
    case LeadChatUnitKind.ToolDetail: {
      if (row.row < (unit.headerRows ?? 0)) {
        return { id: unit.tool.id, open: true, linksWin: true };
      }
      // Counted from the unit's own rows: `rows` can stop above its last.
      return row.row === getToolOutputFoldRow(unit, Math.max(1, rowsOf(unit)))
        ? { id: getToolOutputFoldId(unit.tool.id), open: false }
        : undefined;
    }
    case LeadChatUnitKind.ToolGroup:
    case LeadChatUnitKind.ToolGroupItem:
      return unit.foldId === undefined
        ? undefined
        : { id: unit.foldId, open: unit.open };
    case LeadChatUnitKind.Message:
      if (unit.collapse) {
        return row.row < unit.collapse.headingRows || isUnitLastRow
          ? { id: unit.message.id, open: unit.collapse.open }
          : undefined;
      }
      return unit.fold && isUnitLastRow
        ? { id: unit.message.id, open: unit.fold.open }
        : undefined;
    case LeadChatUnitKind.ChatUnit:
      return unit.fold && isUnitLastRow && unit.unit.kind === 'item'
        ? { id: unit.unit.item.id, open: unit.fold.open }
        : undefined;
    default:
      return undefined;
  }
}

/** The tool call, agent message or long prompt a click on the chat's `paneRow` opens or folds. */
export function getLeadChatClickedFold(
  rows: readonly LeadChatRow[],
  window: TranscriptWindow,
  chatRows: number,
  paneRow: number,
  rowsOf: (unit: LeadChatUnit) => number
): LeadChatClickedFold | undefined {
  const clicked = getLeadChatRowAt(rows, window, chatRows, paneRow);
  if (!clicked) return undefined;
  const clickedIndex = window.start + clicked.windowRow;
  const fold = getFoldAt(rows, clickedIndex, rowsOf);
  if (fold === undefined) return undefined;
  // Showing all of a call's output keeps the clicked row, where the rest
  // starts, on its line; the call row may be above the window.
  const anchorKey = isToolOutputFoldId(fold.id)
    ? clicked.row.key
    : `${clicked.row.unit.key}:0`;
  const anchorIndex = rows.findIndex((row) => row.key === anchorKey);
  return {
    ...fold,
    anchorKey,
    windowRow: Math.max(0, clicked.windowRow - (clickedIndex - anchorIndex)),
  };
}

/**
 * The chat's pane rows a click opening or folding `id` acts on, as
 * {@link getLeadChatClickedFold} reads each row of the window.
 */
export function getLeadChatFoldRows(
  rows: readonly LeadChatRow[],
  window: TranscriptWindow,
  chatRows: number,
  id: string,
  rowsOf: (unit: LeadChatUnit) => number
): number[] {
  const top = getLeadChatWindowTop(window, chatRows);
  const foldRows: number[] = [];
  for (let index = window.start; index < window.end; index++) {
    if (getFoldAt(rows, index, rowsOf)?.id === id) {
      foldRows.push(top + index - window.start);
    }
  }
  return foldRows;
}

/**
 * What the rule marking a scrolled chat says while `count` rows sit below it.
 * Where the terminal cannot send the jump keys, it points at the click
 * instead, if the mouse reports clicks.
 */
export function getLeadChatNewerLabel(count: number): string {
  const i18n = getI18n();
  return i18n.t('common:workstreamControl.newerLines', {
    count,
    key:
      !terminalSendsTranscriptPagingKeys() && canUseMouseReporting()
        ? i18n.t('common:workstreamControl.newerLinesClick')
        : formatChordLabelForKeyHint(
            getKeyboardChords().transcriptJumpNewest.label
          ),
  });
}

/**
 * The newer-lines rule centered across `width` columns: its label, and how
 * many dashes draw before and after it, a space apart from the label.
 */
export function getLeadChatNewerRule(
  width: number,
  count: number
): { label: string; before: number; after: number } {
  const label = getLeadChatNewerLabel(count);
  return { label, ...getCenteredRuleDashes(width, label) };
}

/**
 * Where row `key` sits in `keys`. A unit that draws shorter than its
 * estimate loses its last rows, so a key past its end finds the unit's last
 * row rather than none; the blank row of a unit that lost it finds the unit's
 * first row.
 */
export function findTranscriptRow(keys: TranscriptKeys, key: string): number {
  if ('findRow' in keys) return keys.findRow(key);
  const index = keys.indexOf(key);
  if (index >= 0) return index;
  const parsed = parseLeadChatRowKey(key);
  if (parsed === undefined) return -1;
  if (parsed.row === 'gap') return keys.indexOf(`${parsed.unitKey}:0`);
  for (let row = keys.length - 1; row >= 0; row--) {
    const candidate = parseLeadChatRowKey(keys[row] ?? '');
    if (
      candidate?.unitKey === parsed.unitKey &&
      typeof candidate.row === 'number'
    ) {
      return row;
    }
  }
  return -1;
}

/** Whether `keys` holds row `key` itself, not only its unit's last row. */
function hasTranscriptRow(keys: TranscriptKeys, key: string): boolean {
  const index = findTranscriptRow(keys, key);
  return index >= 0 && keys.at(index) === key;
}

/**
 * The nearest row at or above row `index` of `before` that `after` still
 * holds, such as the header of a group that folded.
 */
function findKeptTranscriptRow(
  before: TranscriptKeys,
  after: TranscriptKeys,
  index: number
): { index: number; key: string } | undefined {
  for (let above = index; above >= 0; above--) {
    const key = before.at(above);
    if (key !== undefined && hasTranscriptRow(after, key)) {
      return { index: above, key };
    }
  }
  return undefined;
}

/** `view` following the newest rows, or `view` itself where it already does. */
export function followTranscriptNewest<Scroll>(
  view: TranscriptView<Scroll>
): TranscriptView<Scroll> {
  return view.scroll === null && !view.anchor
    ? view
    : { scroll: null, folds: view.folds };
}

/**
 * The scroll that keeps the row on the bottom line of a transcript scrolled
 * back to `scroll` on that line as its rows change from `before` to
 * `after`, or else the nearest row above it that `after` keeps, such as
 * the header of a group that folded. Following the newest rows, it keeps
 * following them.
 */
export function keepTranscriptBottomRow<Scroll>(
  policy: TranscriptViewportPolicy<Scroll>,
  before: TranscriptKeys,
  after: TranscriptKeys,
  rows: number,
  scroll: Scroll | null
): Scroll | null {
  if (scroll === null) return null;
  const { start, end } = policy.getWindow(before, rows, scroll);
  if (end >= before.length) return null;
  const kept = findKeptTranscriptRow(before, after, end - 1);
  const key = kept?.key ?? after.at(0);
  if (key === undefined) return null;
  return policy.scrollToRow(
    after,
    rows,
    key,
    kept ? end - 1 - start : 0,
    scroll
  );
}

/**
 * The row a click that opened or folded a unit keeps on line `line` as the
 * rows change from `before` to `after`: row `key`, or else the nearest row
 * above it that `after` keeps, such as the call row over output that folded.
 */
export function keepLeadChatClickedRow(
  before: TranscriptKeys,
  after: TranscriptKeys,
  key: string,
  line: number
): { key: string; line: number } | undefined {
  const index = findTranscriptRow(before, key);
  const kept =
    index < 0 ? undefined : findKeptTranscriptRow(before, after, index);
  return (
    kept && { key: kept.key, line: Math.max(0, line - (index - kept.index)) }
  );
}

/** The folds after a click folds `id` where it is `open`, else opens it. */
export function toggleTranscriptFold(
  folds: TranscriptFolds,
  id: string,
  open: boolean
): TranscriptFolds {
  return { ...folds, clicked: new Map(folds.clicked).set(id, !open) };
}

/**
 * The Ctrl+O level that opens every tool call and long prompt: the one after
 * the groups' where the mode groups calls.
 */
function getTranscriptDetailLevel(toolOutputMode: ToolOutputDisplay): number {
  return toolOutputMode === ToolOutputDisplay.Concise ||
    toolOutputMode === ToolOutputDisplay.Minimal
    ? 2
    : 1;
}

/** Folds that open every group and each call with a body, as a detailed transcript draws them. */
export function getOpenTranscriptFolds(
  toolOutputMode: ToolOutputDisplay
): TranscriptFolds {
  return {
    level: getTranscriptDetailLevel(toolOutputMode),
    clicked: new Map(),
  };
}

/** Whether a Ctrl+O from `level` opens a level more, not folds them all. */
export function ctrlOOpensLevel(
  level: number,
  toolOutputMode: ToolOutputDisplay
): boolean {
  return level < getTranscriptDetailLevel(toolOutputMode);
}

/** The folds after a Ctrl+O, which opens a level more or, at the last, folds all. */
export function cycleTranscriptFolds(
  folds: TranscriptFolds,
  toolOutputMode: ToolOutputDisplay
): TranscriptFolds {
  return {
    level: ctrlOOpensLevel(folds.level, toolOutputMode) ? folds.level + 1 : 0,
    clicked: new Map(),
  };
}

/**
 * The tool calls and long prompts the folds open, by id. Ctrl+O's last
 * level opens every call to all its output, which a click on a call opens
 * cut, so the keyboard reaches every line too.
 */
export function getTranscriptOpenIds(
  folds: TranscriptFolds,
  toolOutputMode: ToolOutputDisplay
): Pick<ReadonlySet<string>, 'has'> {
  const level = getTranscriptDetailLevel(toolOutputMode);
  return {
    has: (id) => folds.clicked.get(id) ?? folds.level >= level,
  };
}

function isUserItem(item: HistoryMessage | ToolExecution): boolean {
  return !isToolExecution(item) && item.role === MessageRole.User;
}

/**
 * The id of the user's message a unit draws a text block of, if it does.
 * Alt+PgUp/PgDn jump between those messages.
 */
function getLeadChatUserMessageId(unit: LeadChatUnit): string | undefined {
  switch (unit.kind) {
    case LeadChatUnitKind.Message:
      return unit.message.role === MessageRole.User
        ? getHistoryMessageSourceId(unit.message)
        : undefined;
    case LeadChatUnitKind.ChatUnit:
    case LeadChatUnitKind.DetailedUnit:
      return unit.unit.kind === 'item' && isUserItem(unit.unit.item)
        ? getHistoryMessageSourceId(unit.unit.item)
        : undefined;
    default:
      return undefined;
  }
}

/**
 * The first row of the user's next message after row `top` (`down`) or the
 * one before it, which Alt+PgDn and Alt+PgUp jump a chat to. Past the last
 * one it is null, for the tail; above the first there is none.
 */
export function findLeadChatUserMessage(
  rows: readonly LeadChatRow[],
  top: number,
  down: boolean
): string | null | undefined {
  const starts = findUserMessageStarts(rows, (row) =>
    row.kind === LeadChatRowKind.Unit && row.row === 0
      ? getLeadChatUserMessageId(row.unit)
      : undefined
  );
  const target = down
    ? starts.find((index) => index > top)
    : starts.findLast((index) => index < top);
  if (target === undefined) return down ? null : undefined;
  return rows[target]?.key;
}
