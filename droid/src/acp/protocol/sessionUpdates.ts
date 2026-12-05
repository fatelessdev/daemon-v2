import { taskOutputCliTool } from '@factory/droid-core/tools/definitions/cli';
import { DaemonSpecificNotificationType } from '@factory/droid-sdk-core/protocol/daemon';
import {
  AgentTurnCompletionReason,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  SystemNoticeKind,
  getSessionRename,
  isSystemNotice,
  isWorkstreamSetupMessage,
  type FactoryDroidMessage,
  type RuntimeContentBlock,
  type ToolResultBlock,
  type ToolUseBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { TOOL_LLM_ID_TASK } from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';
import {
  classifyScriptPresentationBlocks,
  cleanMessage,
  isScriptLifecycleToolName,
  parseCompactionNoticeMessageId,
  toolResultDisplayText,
  type ScriptPresentationAdapter,
} from '@factory/utils/messages';
import {
  buildTaskCompletionTurnMessageId,
  extractTaskInvocationAssignment,
  splitTaskResultPreamble,
} from '@factory/utils/session';

import {
  buildToolCallDescriptor,
  buildToolInputItems,
  buildToolLocations,
  buildToolResultItems,
  generateTaskOutputTitle,
  mapTodoPriority,
  mapTodoStatus,
  parseTodoParams,
} from '@/acp/protocol/translator';
import type {
  AcpAgentChunkKind,
  AcpSessionUpdateEvent,
  AcpToolCallContentItem,
  AcpUserMessageContentBlock,
} from '@/acp/protocol/types';
import {
  parseBackgroundTaskCompletionPrompt,
  parseTaskBackgroundLaunchSessionId,
} from '@/services/task-invocations/completion';
import { TaskCompletionCategory } from '@/services/task-invocations/enums';
import { generateUUID } from '@/utils/uuid';

import type { DaemonSessionNotificationParams } from '@factory/droid-sdk-core/protocol/daemon';

const TODO_WRITE_TOOL_NAME = 'TodoWrite';
const TASK_BACKGROUND_LAUNCH_TEXT = 'Running in background';

/**
 * A foreground Task result's report without the lines addressed to the parent
 * model. Results written before the guidance line existed start with only the
 * `session_id:` line, which a report could also start with, so that form is
 * stripped only when it names `childSessionId`.
 */
function stripTaskResultPreamble(
  result: string,
  childSessionId?: string
): string {
  const preamble = splitTaskResultPreamble(result);
  if (!preamble) return result;
  return preamble.hasGuidance || preamble.sessionId === childSessionId
    ? preamble.report
    : result;
}

interface ExecuteOutput {
  terminalId: string;
  inputContent: AcpToolCallContentItem[];
  output: string;
  exited: boolean;
}

interface SessionUpdateOptions {
  getCwd?: () => string | undefined;
  /** The local subagent session a Task tool call runs, when one exists. */
  getSubagentSessionId?: (toolUseId: string) => string | undefined;
  /**
   * The Task that started a session, when this machine's ledger has it.
   * `local` is whether this agent can load the session.
   */
  getTaskSession?: (
    sessionId: string
  ) => { title?: string; local: boolean } | undefined;
  /**
   * Where a background Task stands now, for a launch whose completion the
   * replayed history does not contain.
   */
  getBackgroundTaskStatus?: (
    toolUseId: string
  ) => 'running' | 'completed' | 'failed';
  /** The ledger invocation a Task call started, when this machine has it. */
  getTaskInvocationId?: (toolUseId: string) => string | undefined;
}

interface AgentChunk {
  kind: AcpAgentChunkKind;
  text: string;
}

/**
 * One traversal of an assistant message. `held` keeps whitespace-only text
 * of each kind for that kind's next visible text in the message. Each kind
 * waits apart: a thought between two text blocks, shown or not, keeps the
 * text's indentation.
 */
interface MessageTraversal {
  id: string;
  held: Record<AcpAgentChunkKind, string>;
  /** Visible chunk kinds already emitted under `id` during live streaming. */
  emittedKinds?: Set<AcpAgentChunkKind>;
}

/**
 * The text and thinking blocks a message streamed. Provider block indexes also
 * count blocks that never stream (tool calls, redacted thinking), so a gap in
 * them means such a block sits between. Only blocks contiguous with the first
 * one stream live; a block after a gap waits for the commit, which places it
 * after the blocks before it. It is also the message's traversal, so its
 * deltas and its commit hold whitespace in one place.
 */
interface StreamedMessage extends MessageTraversal {
  firstBlockIndex: number;
  blocks: AgentChunk[];
}

/** The text or thinking a content block shows as agent chunks, if any. */
function agentChunkOf(block: RuntimeContentBlock): AgentChunk | undefined {
  if (block.type === MessageContentBlockType.Text && block.text) {
    return { kind: 'text', text: block.text };
  }
  if (
    block.type === MessageContentBlockType.Thinking &&
    !block.progressUpdate &&
    block.thinking
  ) {
    return { kind: 'thought', text: block.thinking };
  }
  return undefined;
}

/**
 * Whether committing this tool block sends the client an update it places in
 * transcript order: a Script wrapper is never shown, a TodoWrite shows a plan
 * only when its input parses, and every other tool call shows a card. A card
 * the client already holds is not a reordering, so this errs toward retracting
 * the streamed text, which only costs a replay.
 */
function isClientOrderedToolBlock(block: ToolUseBlock): boolean {
  if (isScriptLifecycleToolName(block.name)) return false;
  if (block.name === TODO_WRITE_TOOL_NAME) {
    return parseTodoParams(block.input) !== undefined;
  }
  return true;
}

/** Output notifications contain bounded snapshots, not append-only chunks. */
function terminalOutputDelta(previous: string, output: string): string {
  if (!previous) return output;
  if (output.startsWith(previous)) return output.slice(previous.length);
  if (!output) return '';

  // Find the longest suffix/prefix overlap in linear time when the tail rolls.
  const prefixes = new Uint32Array(output.length);
  for (let index = 1, length = 0; index < output.length; index++) {
    while (length && output[index] !== output[length])
      length = prefixes[length - 1]!;
    if (output[index] === output[length]) length++;
    prefixes[index] = length;
  }
  let overlap = 0;
  for (let index = 0; index < previous.length; index++) {
    const character = previous[index];
    while (
      overlap &&
      (overlap === output.length || character !== output[overlap])
    )
      overlap = prefixes[overlap - 1]!;
    if (character === output[overlap]) overlap++;
  }
  return output.slice(overlap);
}

const scriptPresentationAdapter: ScriptPresentationAdapter<
  FactoryDroidMessage,
  RuntimeContentBlock,
  ToolUseBlock,
  ToolResultBlock
> = {
  getBlocks: (message) => message.content,
  getScriptExecution: (toolUse) => toolUse.scriptExecution,
  getToolResult: (block) =>
    block.type === MessageContentBlockType.ToolResult ? block : undefined,
  getToolResultContent: (result) => result.content,
  getToolResultIsError: (result) => result.isError,
  getToolResultModelOnly: (result) => result.modelOnly,
  getToolResultUseId: (result) => result.toolUseId,
  getToolUse: (block) =>
    block.type === MessageContentBlockType.ToolUse ? block : undefined,
  getToolUseId: (toolUse) => toolUse.id,
  getToolUseName: (toolUse) => toolUse.name,
  isUserTurn: (message) =>
    message.role === MessageRole.User &&
    message.content.some(
      (block) => block.type === MessageContentBlockType.Text
    ) &&
    !message.content.some(
      (block) => block.type === MessageContentBlockType.ToolResult
    ),
  isTranscriptEvent: (message) => getSessionRename(message) !== undefined,
};

function filterScriptWrappersForDisplay(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  const classification = classifyScriptPresentationBlocks(
    messages,
    scriptPresentationAdapter
  );
  if (!classification.requiresFiltering) return messages;

  return messages.flatMap((message) => {
    const content = message.content.filter((block) =>
      classification.shouldKeepBlock(block)
    );
    if (content.length === message.content.length) return [message];
    if (content.length === 0 && message.content.length > 0) return [];
    return [{ ...message, content }];
  });
}

/**
 * Translates one daemon session's transcript into protocol-neutral ACP session
 * update facts (`AcpSessionUpdateEvent`). Text and thinking stream live as
 * they are generated. Committed messages and history replay share one
 * projection: assistant messages announce their text, thinking, plan and tool
 * calls, and tool results complete the calls announced before them.
 *
 * Wire-format policies (live user echo, Zed terminal `_meta`, JetBrains
 * `rawOutput`, paragraph breaks) live in per-version encoders rather than here.
 */
export class AcpSessionUpdateTranslator {
  /** Announced tool calls that still wait for their result, by tool use id. */
  private readonly openToolCalls = new Map<string, string>();

  private readonly executeOutputs = new Map<string, ExecuteOutput>();

  /**
   * A history read can overlap live notifications, so a message it replayed
   * may also arrive live afterwards.
   */
  private readonly replayedMessageIds = new Set<string>();

  /**
   * Background Task calls whose subagent has not reported back, with the
   * subagent session each runs, in launch order. A resumed subagent serves
   * several calls. A card the ledger closed stays here, so a completion
   * delivered later still adds the subagent's output.
   */
  private readonly backgroundTasks = new Map<string, string>();

  /** Background Task cards the ledger already closed. */
  private readonly settledBackgroundTasks = new Set<string>();

  /**
   * Text and thinking streamed for messages neither committed nor retracted,
   * by message id.
   */
  private readonly streamedMessages = new Map<string, StreamedMessage>();

  private readonly emit: (event: AcpSessionUpdateEvent) => Promise<void>;

  private readonly options: SessionUpdateOptions;

  constructor(
    emit: (event: AcpSessionUpdateEvent) => Promise<void>,
    options: SessionUpdateOptions = {}
  ) {
    this.emit = emit;
    this.options = options;
  }

  async replay(messages: FactoryDroidMessage[]): Promise<void> {
    // A replay rebuilds the client's view, so what streamed before it is no
    // longer on screen.
    this.streamedMessages.clear();
    for (const message of filterScriptWrappersForDisplay(messages)) {
      this.replayedMessageIds.add(message.id);
      // Replay order is the conversation order the client renders.
      await this.translateMessage(message, { replay: true });
    }
    await this.settleFinishedBackgroundTasks({ replay: true });
  }

  /**
   * A completion that never reached the parent's transcript, or that was
   * never delivered (a Script that is killed stops its Tasks without one),
   * would leave a background card running, so the ledger decides. A running
   * subagent keeps its card open until its completion arrives. Without the
   * ledger, only a replayed card closes: its completion is not coming live.
   */
  private async settleFinishedBackgroundTasks({
    replay,
  }: {
    replay: boolean;
  }): Promise<void> {
    const getStatus = this.options.getBackgroundTaskStatus;
    if (!getStatus && !replay) return;
    for (const toolUseId of this.backgroundTasks.keys()) {
      // A replay sends the launch card again, so it closes it again.
      if (!replay && this.settledBackgroundTasks.has(toolUseId)) continue;
      const status = getStatus?.(toolUseId) ?? 'completed';
      if (status === 'running') continue;
      this.settledBackgroundTasks.add(toolUseId);
      await this.send({
        type: 'tool_call_result',
        toolCallId: toolUseId,
        toolName: TOOL_LLM_ID_TASK,
        status,
        // The launch text says the subagent is still running.
        content: [],
      });
    }
  }

  async handleNotification(
    notification: DaemonSessionNotificationParams['notification']
  ): Promise<void> {
    if (
      notification.type === SessionNotificationType.ASSISTANT_TEXT_DELTA ||
      notification.type === SessionNotificationType.THINKING_TEXT_DELTA
    ) {
      await this.streamDelta(
        notification.type === SessionNotificationType.ASSISTANT_TEXT_DELTA
          ? 'text'
          : 'thought',
        notification
      );
    } else if (
      notification.type === SessionNotificationType.ASSISTANT_MESSAGE_RETRACTED
    ) {
      await this.dropStreamedMessage(notification.messageId);
    } else if (
      notification.type === SessionNotificationType.TOOL_PROGRESS_UPDATE
    ) {
      await this.updateExecuteOutput(notification);
    } else if (notification.type === SessionNotificationType.CREATE_MESSAGE) {
      if (this.replayedMessageIds.has(notification.message.id)) return;
      await this.translateMessage(notification.message, { replay: false });
    } else if (
      notification.type === SessionNotificationType.CHILD_SESSION_AVAILABLE
    ) {
      await this.linkSubagentSession(
        notification.toolUseId,
        notification.childSessionId
      );
    } else if (notification.type === SessionNotificationType.TOOL_RESULT) {
      await this.completeToolCall({
        toolUseId: notification.toolUseId,
        text: toolResultDisplayText(notification.content),
        isError: notification.isError ?? false,
      });
    } else if (
      notification.type === SessionNotificationType.SESSION_TITLE_UPDATED
    ) {
      // A title change rewrites the session file, so it is also the latest
      // activity that session/list reports as updatedAt.
      await this.send({
        type: 'session_info',
        title: notification.title,
        updatedAt: new Date().toISOString(),
      });
    } else if (
      (notification.type === SessionNotificationType.AGENT_TURN_COMPLETED &&
        !notification.unstarted) ||
      notification.type ===
        DaemonSpecificNotificationType.SESSION_PROCESS_EXITED
    ) {
      for (const toolUseId of this.executeOutputs.keys()) {
        await this.completeToolCall({ toolUseId, text: '', isError: true });
      }
      // A turn end keeps the last chunk: a background completion starts the
      // next turn without a visible user message between the answers.
      await this.settleFinishedBackgroundTasks({ replay: false });
      // A cancelled response stays on screen as the user saw it: the next
      // turn's in-memory history keeps it too. Any other message still
      // uncommitted at turn end was abandoned, so the client drops it.
      const cancelled =
        notification.type === SessionNotificationType.AGENT_TURN_COMPLETED &&
        notification.reason === AgentTurnCompletionReason.Cancelled;
      for (const messageId of [...this.streamedMessages.keys()]) {
        if (cancelled) this.streamedMessages.delete(messageId);
        else await this.dropStreamedMessage(messageId);
      }
    }
  }

  async sendAgentText(text: string): Promise<void> {
    await this.sendAgentChunk('text', text, undefined);
  }

  private async streamDelta(
    kind: AcpAgentChunkKind,
    {
      messageId,
      blockIndex,
      textDelta,
    }: { messageId: string; blockIndex: number; textDelta: string }
  ): Promise<void> {
    // A replayed message is already on screen whole, and its deltas can still
    // arrive after the history read that contained it.
    if (!textDelta || this.replayedMessageIds.has(messageId)) return;
    let streamed = this.streamedMessages.get(messageId);
    if (!streamed) {
      streamed = {
        id: messageId,
        held: { text: '', thought: '' },
        emittedKinds: new Set<AcpAgentChunkKind>(),
        firstBlockIndex: blockIndex,
        blocks: [{ kind, text: textDelta }],
      };
      this.streamedMessages.set(messageId, streamed);
    } else {
      const { firstBlockIndex, blocks } = streamed;
      const position = blockIndex - firstBlockIndex;
      const block = blocks[position];
      if (block) block.text += textDelta;
      else if (position === blocks.length)
        blocks.push({ kind, text: textDelta });
      else return;
    }
    await this.sendAgentChunk(kind, textDelta, streamed);
  }

  private async emitMessageRetracted(streamed: StreamedMessage): Promise<void> {
    const kinds: AcpAgentChunkKind[] = [];
    if (streamed.emittedKinds?.has('text')) kinds.push('text');
    if (streamed.emittedKinds?.has('thought')) kinds.push('thought');
    await this.send({
      type: 'message_retracted',
      messageId: streamed.id,
      kinds,
    });
  }

  private async dropStreamedMessage(messageId: string): Promise<void> {
    const streamed = this.streamedMessages.get(messageId);
    if (!streamed) return;
    this.streamedMessages.delete(messageId);
    await this.emitMessageRetracted(streamed);
  }

  /**
   * What a message committed live already streamed: its leading text and
   * thinking blocks in content order, and the whitespace still held for the
   * next visible text. Deltas carry the provider's block index, which also
   * counts blocks that the commit drops when empty, so streamed blocks pair
   * with committed ones by order, not by index. A commit can also rewrite what
   * streamed (canonical json-render specs, structured output, a fallback
   * model's handoff); when a committed block does not extend its streamed
   * text, the message is retracted and sent whole.
   */
  private async takeStreamedMessage(
    message: FactoryDroidMessage
  ): Promise<StreamedMessage | undefined> {
    const streamed = this.streamedMessages.get(message.id);
    if (!streamed) return undefined;
    this.streamedMessages.delete(message.id);
    // The client appends this message's chunks to its own text, so text that
    // streamed before a block the commit renders first would read above it.
    if (this.commitLeadsWithOrderedUpdate(message.content)) {
      await this.emitMessageRetracted(streamed);
      return undefined;
    }
    const committed = message.content.flatMap(
      (block) => agentChunkOf(block) ?? []
    );
    const { blocks } = streamed;
    const extendsStream = blocks.every((block, index) => {
      const match = committed[index];
      if (match?.kind !== block.kind) return false;
      // A suffix the commit added can only be appended at the end of the
      // message, so any block but the last must match its streamed text
      // exactly.
      return index === blocks.length - 1
        ? match.text.startsWith(block.text)
        : match.text === block.text;
    });
    if (extendsStream) return streamed;
    await this.emitMessageRetracted(streamed);
    return undefined;
  }

  /**
   * Whether the commit shows a block the client renders in transcript order
   * before the first streamed chunk. A tool card and a TodoWrite plan both
   * do; Script wrappers and every block that carries no text for the client
   * do not.
   */
  private commitLeadsWithOrderedUpdate(
    content: FactoryDroidMessage['content']
  ): boolean {
    for (const block of content) {
      // The first chunk is where this message's streamed text starts.
      if (agentChunkOf(block)) return false;
      if (
        block.type === MessageContentBlockType.ToolUse &&
        isClientOrderedToolBlock(block)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Clients that show each message id as its own entry render a chunk with
   * no visible text as an empty message, so whitespace-only text goes out
   * only as the prefix of the visible text after it.
   */
  private consumeVisibleChunkText(
    kind: AcpAgentChunkKind,
    text: string,
    message?: MessageTraversal
  ): string | undefined {
    if (!text.trim()) {
      if (message) message.held[kind] += text;
      return undefined;
    }
    const prefix = message?.held[kind] ?? '';
    if (message) message.held[kind] = '';
    return prefix + text;
  }

  private async sendAgentChunk(
    kind: AcpAgentChunkKind,
    text: string,
    message: MessageTraversal | undefined
  ): Promise<void> {
    const visible = this.consumeVisibleChunkText(kind, text, message);
    if (visible === undefined) return;
    message?.emittedKinds?.add(kind);
    await this.send({
      type: 'agent_chunk',
      kind,
      text: visible,
      ...(message && { messageId: message.id }),
    });
  }

  private async translateMessage(
    message: FactoryDroidMessage,
    { replay }: { replay: boolean }
  ): Promise<void> {
    if (message.visibility === MessageVisibility.LLMOnly) {
      await this.completeBackgroundTask(message);
      return;
    }

    if (message.noticeKind === SystemNoticeKind.ReasoningEffortDisabled) {
      const traversal: MessageTraversal = {
        id: message.id,
        held: { text: '', thought: '' },
      };
      for (const block of message.content) {
        if (block.type !== MessageContentBlockType.Text) continue;
        const visible = this.consumeVisibleChunkText(
          'text',
          block.text,
          traversal
        );
        if (visible !== undefined) {
          await this.send({
            type: 'notice',
            messageId: message.id,
            text: visible,
          });
        }
      }
      return;
    }

    if (message.role === MessageRole.Assistant) {
      const streamed = replay
        ? undefined
        : await this.takeStreamedMessage(message);
      // The commit continues the traversal its deltas started. It hands over
      // the message whole, so whitespace still held when it ends has no
      // visible text left to join.
      const traversal: MessageTraversal = streamed ?? {
        id: message.id,
        held: { text: '', thought: '' },
      };
      let chunkIndex = 0;
      for (const block of message.content) {
        // Blocks must reach the client in transcript order.
        const chunk = agentChunkOf(block);
        if (chunk) {
          const sent = streamed?.blocks[chunkIndex++]?.text.length ?? 0;
          const unsent = chunk.text.slice(sent);
          if (unsent) {
            await this.sendAgentChunk(chunk.kind, unsent, traversal);
          }
        } else if (
          block.type === MessageContentBlockType.ToolUse &&
          // Text after a tool card starts a block of its own; text after a
          // tool use that shows no card continues the block before it.
          (await this.announceToolCall(block, replay))
        ) {
          traversal.held.text = '';
          traversal.held.thought = '';
        }
      }
      return;
    }

    const toolResults = message.content.filter(
      (block): block is ToolResultBlock =>
        block.type === MessageContentBlockType.ToolResult
    );
    for (const result of toolResults) {
      await this.completeToolCall({
        toolUseId: result.toolUseId,
        text: toolResultDisplayText(result.content),
        isError: result.isError ?? false,
      });
    }

    if (
      toolResults.length > 0 ||
      message.role !== MessageRole.User ||
      isSystemNotice(message)
    )
      return;
    // A compaction notice and a workstream's setup row are saved as user rows
    // but are not prompts. The notice projected from a compaction record
    // carries no systemNotice marker.
    if (
      parseCompactionNoticeMessageId(message.id) ||
      isWorkstreamSetupMessage(message)
    )
      return;
    const content: AcpUserMessageContentBlock[] = [];
    for (const block of message.content) {
      if (block.type === MessageContentBlockType.Text) {
        const visible = cleanMessage(block.text, { collapseWhitespace: false });
        // A subagent's prompt shows only the assignment its parent wrote.
        const text =
          extractTaskInvocationAssignment(visible)?.trim() ?? visible;
        if (!text) continue;
        content.push({ type: 'text', text });
      } else if (
        block.type === MessageContentBlockType.Image &&
        block.source.type === 'base64' &&
        block.source.data &&
        block.source.mediaType
      ) {
        content.push({
          type: 'image',
          data: block.source.data,
          mimeType: block.source.mediaType,
        });
      }
    }
    await this.send({
      type: 'user_message',
      messageId: message.id,
      content,
      replay,
    });
  }

  /** Whether the call was announced as a tool card. */
  private async announceToolCall(
    toolUse: ToolUseBlock,
    replay: boolean
  ): Promise<boolean> {
    const status = replay ? 'completed' : 'pending';
    // Script and WaitForScript are model-facing wrappers; ACP shows the nested
    // calls they run as their own tool cards instead.
    if (isScriptLifecycleToolName(toolUse.name)) return false;

    if (toolUse.name === TODO_WRITE_TOOL_NAME) {
      const todos = parseTodoParams(toolUse.input);
      if (todos) {
        await this.send({
          type: 'plan',
          entries: todos.map((todo) => ({
            content: todo.content,
            priority: mapTodoPriority(todo.priority),
            status: mapTodoStatus(todo.status),
          })),
        });
      }
      return false;
    }

    if (this.openToolCalls.has(toolUse.id)) return false;
    this.openToolCalls.set(toolUse.id, toolUse.name);
    const inputContent = buildToolInputItems(toolUse.name, toolUse.input);
    const executeOutput =
      toolUse.name === 'Execute' && toolUse.input.fireAndForget !== true
        ? {
            terminalId: generateUUID(),
            inputContent: inputContent ?? [],
            output: '',
            exited: false,
          }
        : undefined;
    if (executeOutput) this.executeOutputs.set(toolUse.id, executeOutput);
    const cwd = this.options.getCwd?.();
    const descriptor = buildToolCallDescriptor(
      toolUse.name,
      toolUse.input,
      cwd
    );
    // A replayed call may have run in another directory than the session uses
    // now, so only its absolute paths are located.
    const locations = replay
      ? buildToolLocations(toolUse.name, toolUse.input)
      : descriptor.locations;
    const readTaskId =
      toolUse.name === taskOutputCliTool.llmId &&
      typeof toolUse.input.task_id === 'string'
        ? toolUse.input.task_id
        : undefined;
    const readTask = readTaskId
      ? this.options.getTaskSession?.(readTaskId)
      : undefined;
    const title = readTask
      ? generateTaskOutputTitle(toolUse.input, readTask.title)
      : descriptor.title;
    const subagentSessionId =
      toolUse.name === TOOL_LLM_ID_TASK
        ? this.options.getSubagentSessionId?.(toolUse.id)
        : readTask?.local
          ? readTaskId
          : undefined;
    await this.send({
      type: 'tool_call',
      toolCallId: toolUse.id,
      toolName: toolUse.name,
      title,
      kind: descriptor.kind,
      status,
      locations,
      rawInput: toolUse.input,
      inputContent,
      ...(descriptor.source && { source: descriptor.source }),
      ...(subagentSessionId && { subagentSessionId }),
      ...(executeOutput && {
        terminal: {
          terminalId: executeOutput.terminalId,
          ...(cwd && { cwd }),
        },
      }),
    });
    return true;
  }

  /**
   * A new Task's child session exists only once the call runs, so the link
   * follows the announced call. Remote children are not linked: this agent
   * cannot load them.
   */
  private async linkSubagentSession(
    toolUseId: string | undefined,
    childSessionId: string
  ): Promise<void> {
    if (!toolUseId) return;
    const toolName = this.openToolCalls.get(toolUseId);
    if (toolName !== TOOL_LLM_ID_TASK) return;
    if (this.options.getSubagentSessionId?.(toolUseId) !== childSessionId) {
      return;
    }
    await this.send({
      type: 'subagent_link',
      toolCallId: toolUseId,
      toolName,
      childSessionId,
    });
  }

  private async updateExecuteOutput(
    notification: Extract<
      DaemonSessionNotificationParams['notification'],
      { type: SessionNotificationType.TOOL_PROGRESS_UPDATE }
    >
  ): Promise<void> {
    const output = this.executeOutputs.get(notification.toolUseId);
    if (!output || output.exited || notification.toolName !== 'Execute') return;
    const { fullOutput, exitCode, signal } = notification.update;
    const previous = output.output;
    const exited = exitCode !== undefined || signal !== undefined;
    if (fullOutput !== undefined) output.output = fullOutput;
    output.exited = exited;
    const snapshotChanged = output.output !== previous;
    if (!snapshotChanged && !exited) return;
    const delta =
      fullOutput === undefined ? '' : terminalOutputDelta(previous, fullOutput);
    await this.send({
      type: 'execute_progress',
      toolCallId: notification.toolUseId,
      toolName: notification.toolName,
      terminalId: output.terminalId,
      inputContent: output.inputContent,
      output: output.output,
      snapshotChanged,
      ...(delta && { delta }),
      ...(exited && { exit: { exitCode, signal } }),
    });
  }

  /**
   * Results arrive both as TOOL_RESULT notifications and inside the persisted
   * tool-result message; only the first one for an announced call is sent.
   */
  private async completeToolCall(params: {
    toolUseId: string;
    text: string;
    isError: boolean;
  }): Promise<void> {
    const toolName = this.openToolCalls.get(params.toolUseId);
    if (toolName === undefined) return;
    this.openToolCalls.delete(params.toolUseId);

    const output = this.executeOutputs.get(params.toolUseId);
    this.executeOutputs.delete(params.toolUseId);

    const backgroundSessionId =
      toolName === TOOL_LLM_ID_TASK && !params.isError
        ? parseTaskBackgroundLaunchSessionId(params.text)
        : undefined;
    if (backgroundSessionId) {
      this.backgroundTasks.set(params.toolUseId, backgroundSessionId);
    }
    const text = backgroundSessionId
      ? TASK_BACKGROUND_LAUNCH_TEXT
      : toolName === TOOL_LLM_ID_TASK
        ? stripTaskResultPreamble(
            params.text,
            this.options.getSubagentSessionId?.(params.toolUseId)
          )
        : params.text;
    const content = buildToolResultItems(toolName, text);
    const finalTerminalOutput =
      output && !output.exited
        ? terminalOutputDelta(output.output, params.text)
        : '';
    await this.send({
      type: 'tool_call_result',
      toolCallId: params.toolUseId,
      toolName,
      // A background Task runs on until its subagent reports back.
      status: backgroundSessionId
        ? 'in_progress'
        : params.isError
          ? 'failed'
          : 'completed',
      resultText: text,
      ...(content && { content }),
      ...(output && {
        terminal: {
          terminalId: output.terminalId,
          exited: output.exited,
          lastOutput: output.output,
          ...(finalTerminalOutput && { finalOutput: finalTerminalOutput }),
        },
      }),
    });
  }

  /**
   * The parent hears that a background subagent finished through a prompt
   * only the model sees. It closes the Task card that launched the subagent,
   * with the subagent's output.
   */
  private async completeBackgroundTask(
    message: FactoryDroidMessage
  ): Promise<void> {
    for (const block of message.content) {
      if (block.type !== MessageContentBlockType.Text) continue;
      const completion = parseBackgroundTaskCompletionPrompt(block.text);
      const toolUseId =
        completion &&
        this.findBackgroundTask(completion.childSessionId, message.id);
      if (!completion || !toolUseId) continue;
      this.backgroundTasks.delete(toolUseId);
      this.settledBackgroundTasks.delete(toolUseId);
      const { finalOutput } = completion;
      const content = buildToolResultItems(TOOL_LLM_ID_TASK, finalOutput);
      await this.send({
        type: 'tool_call_result',
        toolCallId: toolUseId,
        toolName: TOOL_LLM_ID_TASK,
        status:
          completion.category === TaskCompletionCategory.Completed
            ? 'completed'
            : 'failed',
        resultText: finalOutput,
        ...(content && { content }),
      });
    }
  }

  /**
   * A completion is delivered under its invocation's id. Without a ledger
   * entry, a call takes the subagent's oldest unreported launch, because a
   * subagent runs one call at a time. Only that fallback goes by the child:
   * the prompt of a call launched again can name an earlier child of it.
   */
  private findBackgroundTask(
    childSessionId: string,
    messageId: string
  ): string | undefined {
    const launches = [...this.backgroundTasks]
      .map(([toolUseId, sessionId]) => ({
        toolUseId,
        sessionId,
        invocationId: this.options.getTaskInvocationId?.(toolUseId),
      }))
      .filter(
        ({ sessionId, invocationId }) =>
          invocationId !== undefined || sessionId === childSessionId
      );
    return (
      launches.find(
        ({ invocationId }) =>
          invocationId !== undefined &&
          buildTaskCompletionTurnMessageId(invocationId) === messageId
      ) ?? launches.find(({ invocationId }) => invocationId === undefined)
    )?.toolUseId;
  }

  private async send(event: AcpSessionUpdateEvent): Promise<void> {
    try {
      await this.emit(event);
    } catch (error) {
      logWarn(
        event.type === 'message_retracted'
          ? '[Daemon] ACP failed to send message retraction'
          : '[Daemon] ACP failed to send session update',
        { cause: error, type: event.type }
      );
    }
  }
}
