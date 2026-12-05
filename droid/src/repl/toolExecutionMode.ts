import { SCRIPT_TOOL_MODELS } from '@factory/common/feature-flags';
import { resolveWaitForScriptTarget } from '@factory/droid-core/tools/definitions/cli/script';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  type FactoryDroidMessage,
  type ToolResultBlock,
  type ToolUseBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import {
  TOOL_LLM_ID_SCRIPT,
  TOOL_LLM_ID_WAIT_FOR_SCRIPT,
} from '@factory/droid-sdk-core/protocol/tools';
import { readDynamicConfig } from '@factory/runtime/feature-flags';
import { isCustomModelID } from '@factory/utils/llm';
import { resolveEffectiveModelId } from '@factory/utils/models';

import { getSettingsService } from '@/services/SettingsService';
import { canonicalizeAnnouncedSet } from '@/utils/systemReminderUtils';

/**
 * `script_tool_models` decides which models use Script by default. An
 * explicit mode (exec flag or protocol) applies to any model.
 */
export function resolveToolExecutionMode(params: {
  modelId: string;
  override?: ToolExecutionMode;
}): ToolExecutionMode {
  if (params.override !== undefined) return params.override;
  const scriptOnlyModelIds = readDynamicConfig(SCRIPT_TOOL_MODELS)?.models;
  // Built-in IDs resolve to themselves, so only custom IDs read settings.
  const effectiveModelId = isCustomModelID(params.modelId)
    ? resolveEffectiveModelId(
        params.modelId,
        getSettingsService().getCustomModels()
      )
    : params.modelId;
  return scriptOnlyModelIds?.some(
    (modelId) => modelId === params.modelId || modelId === effectiveModelId
  )
    ? ToolExecutionMode.ScriptOnly
    : ToolExecutionMode.DirectOnly;
}

const TOOL_EXECUTION_MODE_TRANSITION_TEXT: Record<ToolExecutionMode, string> = {
  [ToolExecutionMode.DirectOnly]:
    'The tool setup for this session changed. Script is no longer available; call tools directly from now on. Earlier Script runs are shown as the direct tool calls they made.',
  [ToolExecutionMode.ScriptOnly]:
    'The tool setup for this session changed. Most tools are now available only inside Script; call them through Script from now on, and call the remaining top-level tools directly. Earlier direct tool calls remain in the conversation as history.',
};

export function getToolExecutionModeTransitionText(
  mode: ToolExecutionMode
): string {
  return TOOL_EXECUTION_MODE_TRANSITION_TEXT[mode];
}

/**
 * Follow-up for a turn whose direct calls to Script tools ran anyway. Names
 * are sorted so the same set always renders the same text.
 */
export function getScriptToolsCalledDirectlyText(
  toolNames: readonly string[]
): string {
  const names = canonicalizeAnnouncedSet(toolNames);
  const list = names.join(', ');
  const subject = names.length === 1 ? 'That call' : 'Those calls';
  return `You called ${list} directly. ${subject} ran this time, but in this session ${list} and every other tool outside your top-level tool list belong inside Script. Call them through Script from now on, as \`tools.<path>(input)\`.`;
}

type ContentBlock = FactoryDroidMessage['content'][number];

const SYNTHETIC_MESSAGE = Symbol('syntheticMessage');

/**
 * A row synthesized for one request and never stored: a Script batch
 * projected here, or a result the conversation state adds for calls left
 * unanswered. A summary never anchors at one; see `summaryAnchorIndices`.
 * The mark is a symbol key, which a spread copy keeps and serialization
 * drops, so no stored row is ever synthetic, whatever its id.
 */
export function syntheticMessage(
  name: string,
  message: Omit<FactoryDroidMessage, 'id'>
): FactoryDroidMessage {
  const synthetic: FactoryDroidMessage & { [SYNTHETIC_MESSAGE]: true } = {
    ...message,
    id: `synthetic-${name}`,
    [SYNTHETIC_MESSAGE]: true,
  };
  return synthetic;
}

export function isSyntheticMessage(message: object): boolean {
  return SYNTHETIC_MESSAGE in message;
}

function isVisibleToLLM(message: FactoryDroidMessage): boolean {
  return message.visibility !== MessageVisibility.UserOnly;
}

function waitForScriptTarget(
  block: ToolUseBlock,
  scriptToolUseIds: ReadonlySet<string>
): string | undefined {
  const toolCallId = (block.input as { toolCallId?: unknown }).toolCallId;
  return typeof toolCallId === 'string'
    ? resolveWaitForScriptTarget(toolCallId, scriptToolUseIds)
    : undefined;
}

/** One parallel batch of a Script run's nested calls, as direct calls. */
interface ProjectedBatch {
  calls: readonly ToolUseBlock[];
  results: readonly ToolResultBlock[];
  /** The id of the row that stored the batch's last missing result. */
  closingRowId: string;
  /** The batch as its own call/result pair after its run's outer result. */
  afterOuterResult: readonly FactoryDroidMessage[];
  /** The same pair, its call row standing for the closing row. */
  atClosingRow: readonly FactoryDroidMessage[];
}

/** A user-only row, numbered in the order the index read it. */
interface ReadRow {
  row: FactoryDroidMessage;
  at: number;
}

interface NestedCall extends ReadRow {
  call: ToolUseBlock;
}

/** Nested rows of one Script run, in the order they reached the history. */
interface ScriptRunLog {
  outerToolUseId: string;
  calls: NestedCall[];
  /**
   * Bumped on each call recorded for this run and the first result for a
   * recorded call, so it changes whenever this run's projection inputs do;
   * stamps `projection`.
   */
  rows: number;
  projection?: { rows: number; batches: readonly ProjectedBatch[] };
}

/** The later of two rows, or undefined while either is missing. */
function laterRow(a?: ReadRow, b?: ReadRow): ReadRow | undefined {
  return a && b && (a.at > b.at ? a : b);
}

/**
 * Group a run's nested calls into parallel batches in stored order. A call
 * stored while the run's current batch still has an unanswered call joins
 * that batch; any other call starts a new one. A batch closes at the row
 * that stores the last missing result of its calls, a result stored before
 * its call answering it at the call's row. So only a run's last batch can be
 * open, it stays hidden until it closes, and appending a row never changes a
 * batch already shown: a summary covers only work no later row changes. The
 * host stores a result before the program receives it, so a program that
 * had every earlier reply when it issued a call gets one batch per stage; a
 * call issued beside an earlier one but stored after that one's batch closed
 * is shown as a later batch. Ending a run stores a result for every call it
 * left unanswered, or leaves that repair to session recovery.
 */
function projectRun(
  log: ScriptRunLog,
  results: ReadonlyMap<string, ReadRow & { block: ToolResultBlock }>
): ProjectedBatch[] {
  const batches: { issued: number; calls: NestedCall[]; closing?: ReadRow }[] =
    [];
  log.calls.forEach((nested, issued) => {
    const answer = laterRow(nested, results.get(nested.call.id));
    const batch = batches.at(-1);
    if (batch && !(batch.closing && batch.closing.at < nested.at)) {
      batch.calls.push(nested);
      batch.closing = laterRow(batch.closing, answer);
    } else {
      batches.push({ issued, calls: [nested], closing: answer });
    }
  });
  return batches.flatMap(({ issued, calls, closing }) => {
    if (!closing) return [];
    const batchResults = calls.flatMap(
      ({ call }) => results.get(call.id) ?? []
    );
    const key = `${log.outerToolUseId}:${issued}`;
    const { createdAt, updatedAt } = calls[0].row;
    const callRow = {
      role: MessageRole.Assistant,
      content: calls.map(({ call }) => call),
      createdAt,
      updatedAt,
    };
    const blocks = batchResults.map(({ block }) => block);
    const resultRow = syntheticMessage(`script-batch-result:${key}`, {
      role: MessageRole.Tool,
      content: blocks,
      createdAt,
      updatedAt,
    });
    return [
      {
        calls: callRow.content,
        results: blocks,
        closingRowId: closing.row.id,
        afterOuterResult: [
          syntheticMessage(`script-batch:${key}`, callRow),
          resultRow,
        ],
        atClosingRow: [{ ...callRow, id: closing.row.id }, resultRow],
      },
    ];
  });
}

/**
 * The nested call and result rows of every Script run in a history, keyed by
 * the outer Script tool_use id. Nested calls are persisted as user-only rows
 * stamped with `scriptExecution`; the first row for a call id wins, and so
 * does the first result for it, so a later duplicate never changes a batch
 * it closed. While a run's Script call stays in history its nested rows are
 * only ever appended, so each run's projection is a function of its row
 * count: a finished run is projected once, and a run still writing rows is
 * rebuilt alone when it gains one. `add` must see the user-only rows of a
 * history in history order: which rows win, how calls group into batches,
 * and each batch's timestamps and closing row all follow that order, so
 * feeding rows in any other order projects differently from a reload.
 * Visible rows may be skipped, since `add` ignores them.
 * Replace the index when the history is replaced, or when a row lands before
 * a user-only row the index has already read.
 */
export class ScriptRunIndex {
  private readonly runs = new Map<string, ScriptRunLog>();

  private readonly runsByCallId = new Map<string, ScriptRunLog>();

  private readonly results = new Map<
    string,
    ReadRow & { block: ToolResultBlock }
  >();

  private rowsRead = 0;

  static from(messages: readonly FactoryDroidMessage[]): ScriptRunIndex {
    const index = new ScriptRunIndex();
    for (const message of messages) index.add(message);
    return index;
  }

  add(message: FactoryDroidMessage): void {
    if (isVisibleToLLM(message)) return;
    const read = { row: message, at: this.rowsRead++ };
    if (message.role === MessageRole.Assistant) {
      for (const block of message.content) {
        if (block.type !== MessageContentBlockType.ToolUse) continue;
        const outerToolUseId = block.scriptExecution?.outerToolUseId;
        if (outerToolUseId === undefined || this.runsByCallId.has(block.id)) {
          continue;
        }
        const log = this.runs.get(outerToolUseId) ?? {
          outerToolUseId,
          calls: [],
          rows: 0,
        };
        this.runs.set(outerToolUseId, log);
        log.calls.push({
          call: {
            type: MessageContentBlockType.ToolUse,
            id: block.id,
            name: block.name,
            input: block.input,
          },
          ...read,
        });
        log.rows += 1;
        this.runsByCallId.set(block.id, log);
      }
      return;
    }
    if (message.role !== MessageRole.Tool) return;
    for (const block of message.content) {
      if (
        block.type !== MessageContentBlockType.ToolResult ||
        this.results.has(block.toolUseId)
      ) {
        continue;
      }
      this.results.set(block.toolUseId, { ...read, block });
      const log = this.runsByCallId.get(block.toolUseId);
      if (log) log.rows += 1;
    }
  }

  /** The Script tool_use id whose run made nested call `toolUseId`. */
  outerToolUseIdOf(toolUseId: string): string | undefined {
    return this.runsByCallId.get(toolUseId)?.outerToolUseId;
  }

  project(outerToolUseId: string): readonly ProjectedBatch[] | undefined {
    const log = this.runs.get(outerToolUseId);
    if (!log) return undefined;
    if (log.projection?.rows !== log.rows) {
      log.projection = {
        rows: log.rows,
        batches: projectRun(log, this.results),
      };
    }
    return log.projection.batches;
  }
}

interface ScriptProjectionOptions {
  /**
   * An index of `messages` the caller keeps across calls: fed their
   * user-only rows in history order, and rebuilt whenever the history is
   * replaced. Without one, each call that finds a Script call indexes
   * `messages` itself.
   */
  index?: ScriptRunIndex;
  /**
   * Drop the user-only source rows, for consumers such as transcript
   * serialization that keep a user-only row holding a tool call or result.
   */
  omitNestedSourceRows?: boolean;
}

/**
 * Rewrite Script runs as the direct tool calls they made, for sessions that
 * can no longer call Script. A run becomes the ordered chain of parallel
 * batches its user-only nested rows record, each shown once it closes (see
 * `projectRun`). Batches closed before the outer result take its place: the
 * first replaces the outer Script tool_use in place, and its results take the
 * outer result's place in the tool message that follows the outer assistant
 * message; an interrupted run whose transcript has no such message gets one
 * of its own, so a later batch never shows a result its producer lacks. Each
 * later batch follows that tool message as its own assistant/tool pair. A
 * batch closed after the outer result, as a background run's later work is,
 * is shown at its closing row instead, before the next visible message that
 * is not a tool message so it never splits a call from its result, and its
 * call row takes that row's id. At the end of the history it stays hidden
 * while the last visible message is an assistant message waiting for its tool
 * message, which would otherwise land before it. A summary anchored between
 * two of a run's batches then covers the ones stored before its anchor and
 * leaves the rest in the suffix after it. An outer result anywhere else, and
 * WaitForScript calls for those runs, are dropped. The user-only source rows
 * stay hidden, except the row a shown batch's call row stands for; the
 * returned copies are visible to the model. Input messages are never mutated.
 */
export function projectScriptRunsAsDirectToolCalls(
  messages: readonly FactoryDroidMessage[],
  options: ScriptProjectionOptions = {}
): readonly FactoryDroidMessage[] {
  const scriptToolUseIds = new Set<string>();
  const waitForScriptCalls: ToolUseBlock[] = [];
  for (const message of messages) {
    if (message.role !== MessageRole.Assistant || !isVisibleToLLM(message)) {
      continue;
    }
    for (const block of message.content) {
      if (block.type !== MessageContentBlockType.ToolUse) continue;
      if (block.name === TOOL_LLM_ID_SCRIPT) scriptToolUseIds.add(block.id);
      if (block.name === TOOL_LLM_ID_WAIT_FOR_SCRIPT) {
        waitForScriptCalls.push(block);
      }
    }
  }
  if (scriptToolUseIds.size === 0) return messages;
  const index = options.index ?? ScriptRunIndex.from(messages);

  const droppedToolUseIds = new Set<string>();
  for (const block of waitForScriptCalls) {
    const target = waitForScriptTarget(block, scriptToolUseIds);
    if (target !== undefined && scriptToolUseIds.has(target)) {
      droppedToolUseIds.add(block.id);
    }
  }
  const isNestedCallId = (toolUseId: string) => {
    const outerToolUseId = index.outerToolUseIdOf(toolUseId);
    return outerToolUseId !== undefined && scriptToolUseIds.has(outerToolUseId);
  };
  const isNestedCallBlock = (block: ContentBlock) =>
    (block.type === MessageContentBlockType.ToolUse &&
      isNestedCallId(block.id)) ||
    (block.type === MessageContentBlockType.ToolResult &&
      isNestedCallId(block.toolUseId));

  const projected: FactoryDroidMessage[] = [];
  // Ids of the user-only rows read so far.
  const read = new Set<string>();
  // Batches closed after their run's outer result, by the id of the row that
  // closes each, and the ones whose row has been read.
  const pending = new Map<string, ProjectedBatch[]>();
  const due: ProjectedBatch[] = [];
  const showDue = () => {
    for (const batch of due.splice(0)) projected.push(...batch.atClosingRow);
  };
  // The last outer assistant message whose calls are rewritten, where its
  // copy goes in `projected`, and its Script runs, until the next visible
  // message answers them.
  let awaiting:
    | {
        assistant: FactoryDroidMessage;
        at: number;
        runs: Map<string, readonly ProjectedBatch[]>;
      }
    | undefined;
  /**
   * Answer `awaiting` with the next visible message. The batches of each run
   * closed before it are shown here, and the rest wait for their closing
   * row. Its outer Script results become their runs' first-batch
   * results, runs it carries no result for are answered after its blocks,
   * and any other Script or dropped WaitForScript result in it is removed. A
   * next message that is not a tool message gets a tool message of its own
   * before it. The runs' later batches follow.
   */
  const answerAwaiting = (message: FactoryDroidMessage | undefined) => {
    const runs = new Map<string, readonly ProjectedBatch[]>();
    for (const [outerToolUseId, batches] of awaiting?.runs ?? []) {
      const late = batches.findIndex((batch) => !read.has(batch.closingRowId));
      const shown = late < 0 ? batches : batches.slice(0, late);
      runs.set(outerToolUseId, shown);
      for (const batch of batches.slice(shown.length)) {
        pending.set(batch.closingRowId, [
          ...(pending.get(batch.closingRowId) ?? []),
          batch,
        ]);
      }
    }
    if (awaiting) {
      projected[awaiting.at] = {
        ...awaiting.assistant,
        content: awaiting.assistant.content.flatMap<ContentBlock>((block) => {
          if (block.type !== MessageContentBlockType.ToolUse) return [block];
          if (droppedToolUseIds.has(block.id)) return [];
          if (!scriptToolUseIds.has(block.id)) return [block];
          return runs.get(block.id)?.[0]?.calls ?? [];
        }),
      };
    }
    const answered = new Set<string>();
    let rewritten = false;
    const content = (message?.content ?? []).flatMap<ContentBlock>((block) => {
      if (
        block.type !== MessageContentBlockType.ToolResult ||
        !(
          scriptToolUseIds.has(block.toolUseId) ||
          droppedToolUseIds.has(block.toolUseId)
        )
      ) {
        return [block];
      }
      rewritten = true;
      if (!runs.has(block.toolUseId)) return [];
      answered.add(block.toolUseId);
      return runs.get(block.toolUseId)?.[0]?.results ?? [];
    });
    for (const [outerToolUseId, [first]] of runs) {
      if (answered.has(outerToolUseId) || !first) continue;
      rewritten = true;
      content.push(...first.results);
    }
    if (message && !rewritten) {
      projected.push(message);
    } else if (message && content.length > 0) {
      projected.push({ ...message, content });
    } else if (awaiting && content.length > 0) {
      projected.push(
        syntheticMessage(`script-batch-result:${[...runs.keys()][0]}`, {
          role: MessageRole.Tool,
          content,
          createdAt: awaiting.assistant.createdAt,
          updatedAt: awaiting.assistant.updatedAt,
        })
      );
    }
    for (const [, ...later] of runs.values()) {
      for (const batch of later) projected.push(...batch.afterOuterResult);
    }
    awaiting = undefined;
  };
  let waitsForToolMessage = false;
  // The outer assistant and tool copies are rebuilt on every call: the outer
  // Script result is filled in place after the run starts, so a cached copy
  // would go stale.
  for (const message of messages) {
    if (!isVisibleToLLM(message)) {
      read.add(message.id);
      const completed = pending.get(message.id);
      if (completed) {
        pending.delete(message.id);
        due.push(...completed);
      } else if (
        !options.omitNestedSourceRows ||
        message.content.length === 0 ||
        !message.content.every(isNestedCallBlock)
      ) {
        projected.push(message);
      }
      continue;
    }
    waitsForToolMessage =
      message.role === MessageRole.Assistant &&
      message.content.some(
        (block) => block.type === MessageContentBlockType.ToolUse
      );
    if (message.role === MessageRole.Tool) {
      answerAwaiting(message);
      continue;
    }
    if (awaiting) answerAwaiting(undefined);
    showDue();
    if (
      message.role !== MessageRole.Assistant ||
      !message.content.some(
        (block) =>
          block.type === MessageContentBlockType.ToolUse &&
          (scriptToolUseIds.has(block.id) || droppedToolUseIds.has(block.id))
      )
    ) {
      projected.push(message);
      continue;
    }
    const runs = new Map<string, readonly ProjectedBatch[]>();
    for (const block of message.content) {
      if (
        block.type === MessageContentBlockType.ToolUse &&
        scriptToolUseIds.has(block.id)
      ) {
        runs.set(block.id, index.project(block.id) ?? []);
      }
    }
    awaiting = { assistant: message, at: projected.push(message) - 1, runs };
  }
  if (awaiting) answerAwaiting(undefined);
  if (!waitsForToolMessage) showDue();
  return projected;
}
