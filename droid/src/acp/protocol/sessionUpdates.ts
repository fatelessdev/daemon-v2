import { taskOutputCliTool } from '@factory/droid-core/tools/definitions/cli';
import { DaemonSpecificNotificationType } from '@factory/droid-sdk-core/protocol/daemon';
import { SessionNotificationType } from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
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
  toolResultDisplayText,
  type ScriptPresentationAdapter,
} from '@factory/utils/messages';
import {
  buildTaskCompletionTurnMessageId,
  extractTaskInvocationAssignment,
  splitTaskResultPreamble,
} from '@factory/utils/session';

import { SessionUpdateMetadataSchema } from '@/acp/protocol/schemas';
import {
  buildToolCallFields,
  buildToolLocations,
  buildToolInputContent,
  buildToolResultContent,
  generateTaskOutputTitle,
  mapTodoPriority,
  mapTodoStatus,
  parseTodoParams,
} from '@/acp/protocol/translator';
import type { AcpSessionUpdate } from '@/acp/types';
import {
  parseBackgroundTaskCompletionPrompt,
  parseTaskBackgroundLaunchSessionId,
} from '@/services/task-invocations/completion';
import { TaskCompletionCategory } from '@/services/task-invocations/enums';
import { generateUUID } from '@/utils/uuid';

import type { ToolCallContent, ToolCallStatus } from '@agentclientprotocol/sdk';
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
  terminalId?: string;
  inputContent: ToolCallContent[];
  output: string;
  exited: boolean;
}

interface SessionUpdateOptions {
  terminalOutput?: boolean;
  getCwd?: () => string | undefined;
  /** The local subagent session a Task tool call runs, when one exists. */
  getSubagentSessionId?: (toolUseId: string) => string | undefined;
  /** Show live user text, for sessions the client does not prompt itself. */
  showLiveUserText?: boolean;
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

type AgentChunkKind = 'text' | 'thought';

/**
 * Zed's extension that links a tool call to the subagent session it runs.
 * Droid cannot know the client's entry indexes, so the preview starts at the
 * child's first entry and has no end index.
 */
function subagentSessionMeta(sessionId: string) {
  return {
    subagent_session_info: { session_id: sessionId, message_start_index: 0 },
  };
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
  getToolResultUseId: (result) => result.toolUseId,
  getToolUse: (block) =>
    block.type === MessageContentBlockType.ToolUse ? block : undefined,
  getToolUseId: (toolUse) => toolUse.id,
  getToolUseName: (toolUse) => toolUse.name,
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
    const content = message.content.filter(classification.shouldKeepBlock);
    if (content.length === message.content.length) return [message];
    if (content.length === 0 && message.content.length > 0) return [];
    return [{ ...message, content }];
  });
}

/**
 * Translates one daemon session's transcript into ACP `session/update`
 * payloads. Live notifications and history replay share the same projection:
 * assistant messages announce their text, thinking, plan and tool calls, and
 * tool results complete the calls announced before them.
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
   * The last text or thinking chunk sent since a tool call or user message.
   * Clients append consecutive chunks of one kind into one block, so a new
   * message's chunk needs a paragraph break to stay apart from the last one.
   */
  private lastAgentChunk:
    | { kind: AgentChunkKind; messageId: string | undefined }
    | undefined;

  private readonly emit: (update: AcpSessionUpdate) => Promise<void>;

  constructor(
    emit: (update: AcpSessionUpdate) => Promise<void>,
    private readonly options: SessionUpdateOptions = {}
  ) {
    this.emit = emit;
  }

  async replay(messages: FactoryDroidMessage[]): Promise<void> {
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
        sessionUpdate: 'tool_call_update',
        toolCallId: toolUseId,
        name: TOOL_LLM_ID_TASK,
        status,
        // The launch text says the subagent is still running.
        content: [],
      });
    }
  }

  async handleNotification(
    notification: DaemonSessionNotificationParams['notification']
  ): Promise<void> {
    // ACP chunks cannot be retracted. CREATE_MESSAGE supplies the committed
    // content, so provisional text and thinking stay private across retries.
    if (notification.type === SessionNotificationType.TOOL_PROGRESS_UPDATE) {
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
        sessionUpdate: 'session_info_update',
        title: notification.title,
        updatedAt: new Date().toISOString(),
      });
    } else if (
      notification.type === SessionNotificationType.AGENT_TURN_COMPLETED ||
      notification.type ===
        DaemonSpecificNotificationType.SESSION_PROCESS_EXITED
    ) {
      for (const toolUseId of this.executeOutputs.keys()) {
        await this.completeToolCall({ toolUseId, text: '', isError: true });
      }
      // A turn end keeps the last chunk: a background completion starts the
      // next turn without a visible user message between the answers.
      await this.settleFinishedBackgroundTasks({ replay: false });
    }
  }

  async sendAgentText(text: string): Promise<void> {
    await this.sendAgentChunk('text', text, undefined);
  }

  /** A chunk without a message id always starts a new message. */
  private async sendAgentChunk(
    kind: AgentChunkKind,
    text: string,
    messageId: string | undefined
  ): Promise<void> {
    const previous = this.lastAgentChunk;
    const separated =
      previous?.kind === kind &&
      (messageId === undefined || previous.messageId !== messageId);
    this.lastAgentChunk = { kind, messageId };
    await this.send({
      sessionUpdate:
        kind === 'text' ? 'agent_message_chunk' : 'agent_thought_chunk',
      content: { type: 'text', text: separated ? `\n\n${text}` : text },
      // Clients such as JetBrains Air name a fork point by this id.
      ...(messageId !== undefined && { messageId }),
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

    if (message.role === MessageRole.Assistant) {
      for (const block of message.content) {
        // Blocks must reach the client in transcript order.
        await this.translateAssistantBlock(block, message.id, replay);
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

    if (toolResults.length > 0 || message.role !== MessageRole.User) return;
    // The client shows a prompt it sent as its own entry, so the next agent
    // message needs no separator.
    this.lastAgentChunk = undefined;
    // The client already shows the prompt it sent, so live user text is not
    // echoed back unless the client did not send it; history replay restores
    // it.
    if (!replay && !this.options.showLiveUserText) return;
    for (const block of message.content) {
      if (block.type !== MessageContentBlockType.Text) continue;
      const visible = cleanMessage(block.text, { collapseWhitespace: false });
      // A subagent's prompt shows only the assignment its parent wrote.
      const text = extractTaskInvocationAssignment(visible)?.trim() ?? visible;
      if (!text) continue;
      await this.send({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text },
        messageId: message.id,
      });
    }
  }

  private async translateAssistantBlock(
    block: RuntimeContentBlock,
    messageId: string,
    replay: boolean
  ): Promise<void> {
    if (block.type === MessageContentBlockType.Text) {
      if (block.text) await this.sendAgentChunk('text', block.text, messageId);
    } else if (block.type === MessageContentBlockType.Thinking) {
      if (block.thinking) {
        await this.sendAgentChunk('thought', block.thinking, messageId);
      }
    } else if (block.type === MessageContentBlockType.ToolUse) {
      await this.announceToolCall(block, replay);
    }
  }

  private async announceToolCall(
    toolUse: ToolUseBlock,
    replay: boolean
  ): Promise<void> {
    const status: ToolCallStatus = replay ? 'completed' : 'pending';
    // Script and WaitForScript are model-facing wrappers; ACP shows the nested
    // calls they run as their own tool cards instead.
    if (isScriptLifecycleToolName(toolUse.name)) return;

    if (toolUse.name === TODO_WRITE_TOOL_NAME) {
      const todos = parseTodoParams(toolUse.input);
      if (todos) {
        await this.send({
          sessionUpdate: 'plan',
          entries: todos.map((todo) => ({
            content: todo.content,
            priority: mapTodoPriority(todo.priority),
            status: mapTodoStatus(todo.status),
          })),
        });
      }
      return;
    }

    if (this.openToolCalls.has(toolUse.id)) return;
    this.openToolCalls.set(toolUse.id, toolUse.name);
    const inputContent = buildToolInputContent(toolUse.name, toolUse.input);
    const executeOutput =
      toolUse.name === 'Execute' && toolUse.input.fireAndForget !== true
        ? {
            terminalId: this.options.terminalOutput
              ? generateUUID()
              : undefined,
            inputContent: inputContent ?? [],
            output: '',
            exited: false,
          }
        : undefined;
    if (executeOutput) this.executeOutputs.set(toolUse.id, executeOutput);
    const terminalId = executeOutput?.terminalId;
    const cwd = this.options.getCwd?.();
    const { _meta: sourceMeta, ...fields } = buildToolCallFields(
      toolUse.name,
      toolUse.input,
      cwd
    );
    // A replayed call may have run in another directory than the session uses
    // now, so only its absolute paths are located.
    if (replay)
      fields.locations = buildToolLocations(toolUse.name, toolUse.input);
    const readTaskId =
      toolUse.name === taskOutputCliTool.llmId &&
      typeof toolUse.input.task_id === 'string'
        ? toolUse.input.task_id
        : undefined;
    const readTask = readTaskId
      ? this.options.getTaskSession?.(readTaskId)
      : undefined;
    if (readTask) {
      fields.title = generateTaskOutputTitle(toolUse.input, readTask.title);
    }
    const subagentSessionId =
      toolUse.name === TOOL_LLM_ID_TASK
        ? this.options.getSubagentSessionId?.(toolUse.id)
        : readTask?.local
          ? readTaskId
          : undefined;
    await this.send({
      sessionUpdate: 'tool_call',
      toolCallId: toolUse.id,
      ...fields,
      name: toolUse.name,
      status,
      rawInput: toolUse.input,
      content: terminalId ? [{ type: 'terminal', terminalId }] : inputContent,
      ...((terminalId || sourceMeta || subagentSessionId) && {
        _meta: {
          ...sourceMeta,
          ...(subagentSessionId && subagentSessionMeta(subagentSessionId)),
          ...(terminalId && {
            terminal_info: {
              terminal_id: terminalId,
              ...(cwd && { cwd }),
            },
          }),
        },
      }),
    });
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
      sessionUpdate: 'tool_call_update',
      toolCallId: toolUseId,
      name: toolName,
      _meta: subagentSessionMeta(childSessionId),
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
    const terminalId = output.terminalId;
    if (!terminalId) {
      if (output.output === previous && !exited) return;
      // ACP content replaces the prior content. Restate the tool input and the
      // bounded output snapshot instead of sending append-only text deltas.
      await this.send({
        sessionUpdate: 'tool_call_update',
        toolCallId: notification.toolUseId,
        name: notification.toolName,
        status: 'in_progress',
        // JetBrains command cards read rawOutput, not text content.
        rawOutput: output.output,
        content: [
          ...output.inputContent,
          ...(buildToolResultContent('Execute', output.output) ?? []),
        ],
      });
      return;
    }
    const data =
      fullOutput === undefined ? '' : terminalOutputDelta(previous, fullOutput);
    if (!data && !exited) return;
    await this.send({
      sessionUpdate: 'tool_call_update',
      toolCallId: notification.toolUseId,
      name: notification.toolName,
      _meta: {
        ...(data && { terminal_output: { terminal_id: terminalId, data } }),
        ...(exited && {
          terminal_exit: {
            terminal_id: terminalId,
            ...(exitCode != null && { exit_code: exitCode }),
            ...(signal && { signal }),
          },
        }),
      },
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
    const terminalId = output?.terminalId;

    const backgroundSessionId =
      toolName === TOOL_LLM_ID_TASK && !params.isError
        ? parseTaskBackgroundLaunchSessionId(params.text)
        : undefined;
    if (backgroundSessionId) {
      this.backgroundTasks.set(params.toolUseId, backgroundSessionId);
    }
    // Keep the last snapshot when cancellation supplies no result text.
    const text =
      toolName === 'Execute' && !terminalId && !params.text
        ? (output?.output ?? params.text)
        : backgroundSessionId
          ? TASK_BACKGROUND_LAUNCH_TEXT
          : toolName === TOOL_LLM_ID_TASK
            ? stripTaskResultPreamble(
                params.text,
                this.options.getSubagentSessionId?.(params.toolUseId)
              )
            : params.text;
    const content = buildToolResultContent(toolName, text);
    const finalTerminalOutput =
      terminalId && !output.exited
        ? terminalOutputDelta(output.output, params.text)
        : '';
    // Create/Edit results repeat the diff that the tool content already shows.
    const omitRawOutput = toolName === 'Create' || toolName === 'Edit';
    await this.send({
      sessionUpdate: 'tool_call_update',
      toolCallId: params.toolUseId,
      name: toolName,
      // A background Task runs on until its subagent reports back.
      status: backgroundSessionId
        ? 'in_progress'
        : params.isError
          ? 'failed'
          : 'completed',
      ...(!omitRawOutput &&
        !terminalId && {
          rawOutput: toolName === 'Execute' ? text : { text },
        }),
      ...(terminalId
        ? {
            content: [
              { type: 'terminal', terminalId },
              ...(params.isError && output.exited ? (content ?? []) : []),
            ],
            ...(!output.exited && {
              _meta: {
                ...(finalTerminalOutput && {
                  terminal_output: {
                    terminal_id: terminalId,
                    data: finalTerminalOutput,
                  },
                }),
                terminal_exit: { terminal_id: terminalId },
              },
            }),
          }
        : content && { content }),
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
      await this.send({
        sessionUpdate: 'tool_call_update',
        toolCallId: toolUseId,
        name: TOOL_LLM_ID_TASK,
        status:
          completion.category === TaskCompletionCategory.Completed
            ? 'completed'
            : 'failed',
        rawOutput: { text: finalOutput },
        content: buildToolResultContent(TOOL_LLM_ID_TASK, finalOutput),
      });
    }
  }

  /**
   * A completion is delivered under its invocation's id. Without a ledger
   * entry, a call takes the subagent's oldest unreported launch, because a
   * subagent runs one call at a time.
   */
  private findBackgroundTask(
    childSessionId: string,
    messageId: string
  ): string | undefined {
    const launches = [...this.backgroundTasks]
      .filter(([, sessionId]) => sessionId === childSessionId)
      .map(([toolUseId]) => ({
        toolUseId,
        invocationId: this.options.getTaskInvocationId?.(toolUseId),
      }));
    return (
      launches.find(
        ({ invocationId }) =>
          invocationId !== undefined &&
          buildTaskCompletionTurnMessageId(invocationId) === messageId
      ) ?? launches.find(({ invocationId }) => invocationId === undefined)
    )?.toolUseId;
  }

  private async send(update: AcpSessionUpdate): Promise<void> {
    if (
      update.sessionUpdate === 'tool_call' ||
      update.sessionUpdate === 'user_message_chunk'
    ) {
      this.lastAgentChunk = undefined;
    }
    try {
      await this.emit(
        update._meta
          ? {
              ...update,
              _meta: SessionUpdateMetadataSchema.parse(update._meta),
            }
          : update
      );
    } catch (error) {
      logWarn('[Daemon] ACP failed to send session update', {
        cause: error,
        type: update.sessionUpdate,
      });
    }
  }
}
