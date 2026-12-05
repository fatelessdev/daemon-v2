import { SessionUpdateMetadataSchema } from '@/acp/protocol/schemas';
import { buildToolResultItems } from '@/acp/protocol/translator';
import type {
  AcpAgentChunkKind,
  AcpSessionUpdateEvent,
  AcpToolCallContentItem,
  AcpToolCallDescriptor,
  AcpV1SessionUpdateEncoderOptions,
  AcpV1SessionUpdateFrame,
} from '@/acp/protocol/types';
import type { AcpSessionUpdate } from '@/acp/types';

import type {
  ToolCall,
  ToolCallContent,
} from '@agentclientprotocol/sdk/unstable';

const AGENT_CHUNK_UPDATE_TYPE: Record<
  AcpAgentChunkKind,
  'agent_message_chunk' | 'agent_thought_chunk'
> = {
  text: 'agent_message_chunk',
  thought: 'agent_thought_chunk',
};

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

/**
 * Encode protocol-neutral tool content items into ACP v1 `ToolCallContent`.
 */
export function toV1ToolCallContent(
  items: AcpToolCallContentItem[]
): ToolCallContent[] {
  return items.map((item) =>
    item.type === 'diff'
      ? item
      : { type: 'content', content: { type: 'text', text: item.text } }
  );
}

/**
 * Single v1 tool-card encoder shared by `tool_call` updates and
 * `session/request_permission` prompts so both carry identical titles, kinds,
 * locations, and provider `_meta`.
 */
export function toV1ToolCallFields(
  descriptor: AcpToolCallDescriptor
): Pick<ToolCall, 'title' | 'kind' | 'locations' | '_meta'> {
  return {
    title: descriptor.title,
    kind: descriptor.kind,
    locations: descriptor.locations,
    ...(descriptor.source && { _meta: { factory: descriptor.source } }),
  };
}

function validatedSessionUpdateFrame(
  update: AcpSessionUpdate
): AcpV1SessionUpdateFrame {
  return {
    kind: 'session_update',
    update: update._meta
      ? {
          ...update,
          _meta: SessionUpdateMetadataSchema.parse(update._meta),
        }
      : update,
  };
}

/**
 * Synchronous ACP v1 wire encoder. Folds protocol-neutral
 * `AcpSessionUpdateEvent` facts into ACP v1 frames, owning every v1 policy:
 * paragraph-break state between consecutive chunks, `echoLiveUserText`, Zed
 * `_meta` terminal/subagent extensions, JetBrains `rawOutput` conventions, and
 * translated `_meta` schema validation.
 */
export class AcpV1SessionUpdateEncoder {
  /**
   * The last text or thinking chunk encoded since a tool call or user message.
   * Clients append consecutive chunks of one kind into one block, so a new
   * message's chunk needs a paragraph break to stay apart from the last one.
   * A chunk without a message id (an error, or the last chunk of a retracted
   * message) is continued by no message.
   */
  private lastAgentChunk:
    | { kind: AcpAgentChunkKind; messageId: string | undefined }
    | undefined;

  private readonly terminalOutput: boolean;

  private readonly echoLiveUserText: boolean;

  constructor(options: AcpV1SessionUpdateEncoderOptions = {}) {
    this.terminalOutput = options.terminalOutput ?? false;
    this.echoLiveUserText = options.echoLiveUserText ?? false;
  }

  encode(event: AcpSessionUpdateEvent): AcpV1SessionUpdateFrame[] {
    switch (event.type) {
      case 'agent_chunk':
        return [this.encodeAgentChunk(event.kind, event.text, event.messageId)];

      case 'message_retracted': {
        // Clients that honor the retraction drop the message's chunks. For
        // clients that ignore it, the message's next chunk starts a new
        // paragraph so the replay stays apart from the abandoned text.
        if (this.lastAgentChunk?.messageId === event.messageId) {
          this.lastAgentChunk = {
            kind: this.lastAgentChunk.kind,
            messageId: undefined,
          };
        }
        return [{ kind: 'retract_message', messageId: event.messageId }];
      }

      case 'notice':
        // ACP v1 has no notice update, so notices render as agent text under
        // their row id.
        return [this.encodeAgentChunk('text', event.text, event.messageId)];

      case 'user_message': {
        // The client shows a prompt it sent as its own entry, so the next agent
        // message needs no separator.
        this.lastAgentChunk = undefined;
        // The client already shows the prompt it sent, so live user text is not
        // echoed back unless the client did not send it; history replay
        // restores it.
        if (!event.replay && !this.echoLiveUserText) return [];
        const frames: AcpV1SessionUpdateFrame[] = [];
        for (const block of event.content) {
          if (block.type !== 'text') continue;
          frames.push(
            validatedSessionUpdateFrame({
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: block.text },
              messageId: event.messageId,
            })
          );
        }
        return frames;
      }

      case 'plan':
        return [
          validatedSessionUpdateFrame({
            sessionUpdate: 'plan',
            entries: event.entries,
          }),
        ];

      case 'tool_call': {
        this.lastAgentChunk = undefined;
        const { _meta: sourceMeta, ...fields } = toV1ToolCallFields({
          title: event.title,
          kind: event.kind,
          locations: event.locations,
          source: event.source,
        });
        const terminal = this.terminalOutput ? event.terminal : undefined;
        const content = terminal
          ? [{ type: 'terminal' as const, terminalId: terminal.terminalId }]
          : event.inputContent
            ? toV1ToolCallContent(event.inputContent)
            : undefined;
        return [
          validatedSessionUpdateFrame({
            sessionUpdate: 'tool_call',
            toolCallId: event.toolCallId,
            ...fields,
            name: event.toolName,
            status: event.status,
            rawInput: event.rawInput,
            content,
            ...((terminal || sourceMeta || event.subagentSessionId) && {
              _meta: {
                ...sourceMeta,
                ...(event.subagentSessionId &&
                  subagentSessionMeta(event.subagentSessionId)),
                ...(terminal && {
                  terminal_info: {
                    terminal_id: terminal.terminalId,
                    ...(terminal.cwd && { cwd: terminal.cwd }),
                  },
                }),
              },
            }),
          }),
        ];
      }

      case 'subagent_link':
        return [
          validatedSessionUpdateFrame({
            sessionUpdate: 'tool_call_update',
            toolCallId: event.toolCallId,
            name: event.toolName,
            _meta: subagentSessionMeta(event.childSessionId),
          }),
        ];

      case 'execute_progress': {
        if (this.terminalOutput) {
          if (!event.delta && !event.exit) return [];
          return [
            validatedSessionUpdateFrame({
              sessionUpdate: 'tool_call_update',
              toolCallId: event.toolCallId,
              name: event.toolName,
              _meta: {
                ...(event.delta && {
                  terminal_output: {
                    terminal_id: event.terminalId,
                    data: event.delta,
                  },
                }),
                ...(event.exit && {
                  terminal_exit: {
                    terminal_id: event.terminalId,
                    ...(event.exit.exitCode != null && {
                      exit_code: event.exit.exitCode,
                    }),
                    ...(event.exit.signal && { signal: event.exit.signal }),
                  },
                }),
              },
            }),
          ];
        }
        if (!event.snapshotChanged && !event.exit) return [];
        // ACP v1 content replaces prior content. Restate the tool input and the
        // bounded output snapshot instead of sending append-only text deltas.
        return [
          validatedSessionUpdateFrame({
            sessionUpdate: 'tool_call_update',
            toolCallId: event.toolCallId,
            name: event.toolName,
            status: 'in_progress',
            // JetBrains command cards read rawOutput, not text content.
            rawOutput: event.output,
            content: toV1ToolCallContent([
              ...event.inputContent,
              ...(buildToolResultItems('Execute', event.output) ?? []),
            ]),
          }),
        ];
      }

      case 'tool_call_result': {
        const terminal = this.terminalOutput ? event.terminal : undefined;
        // Keep the last Execute snapshot when cancellation supplies no result
        // text and the client does not render Zed's display terminal.
        const effectiveText =
          event.terminal && !this.terminalOutput && !event.resultText
            ? event.terminal.lastOutput
            : event.resultText;
        const effectiveItems =
          event.terminal &&
          !this.terminalOutput &&
          !event.resultText &&
          event.terminal.lastOutput
            ? buildToolResultItems('Execute', event.terminal.lastOutput)
            : event.content;
        const v1Content = effectiveItems
          ? toV1ToolCallContent(effectiveItems)
          : undefined;
        // Create/Edit results repeat the diff that the tool content already shows.
        const omitRawOutput =
          event.toolName === 'Create' || event.toolName === 'Edit';
        return [
          validatedSessionUpdateFrame({
            sessionUpdate: 'tool_call_update',
            toolCallId: event.toolCallId,
            name: event.toolName,
            status: event.status,
            ...(!omitRawOutput &&
              !terminal &&
              effectiveText !== undefined && {
                rawOutput:
                  event.toolName === 'Execute'
                    ? effectiveText
                    : { text: effectiveText },
              }),
            ...(terminal
              ? {
                  content: [
                    { type: 'terminal', terminalId: terminal.terminalId },
                    ...(event.status === 'failed' && terminal.exited
                      ? (v1Content ?? [])
                      : []),
                  ],
                  ...(!terminal.exited && {
                    _meta: {
                      ...(terminal.finalOutput && {
                        terminal_output: {
                          terminal_id: terminal.terminalId,
                          data: terminal.finalOutput,
                        },
                      }),
                      terminal_exit: { terminal_id: terminal.terminalId },
                    },
                  }),
                }
              : v1Content && { content: v1Content }),
          }),
        ];
      }

      case 'session_info':
        return [
          validatedSessionUpdateFrame({
            sessionUpdate: 'session_info_update',
            title: event.title,
            updatedAt: event.updatedAt,
          }),
        ];

      case 'usage':
        return [
          {
            kind: 'session_update',
            update: {
              sessionUpdate: 'usage_update',
              used: event.used,
              size: event.size,
              ...((event.credits !== undefined ||
                event.contextUsageRatio !== undefined) && {
                _meta: {
                  factory: {
                    ...(event.credits !== undefined && {
                      credits: event.credits,
                    }),
                    ...(event.contextUsageRatio !== undefined && {
                      contextUsageRatio: event.contextUsageRatio,
                    }),
                  },
                },
              }),
            },
          },
        ];

      case 'session_settings': {
        const frames: AcpV1SessionUpdateFrame[] = [];
        if (event.currentModeId !== undefined) {
          frames.push({
            kind: 'session_update',
            update: {
              sessionUpdate: 'current_mode_update',
              currentModeId: event.currentModeId,
            },
          });
        }
        if (event.configOptions !== undefined) {
          frames.push({
            kind: 'session_update',
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: event.configOptions,
            },
          });
        }
        return frames;
      }

      case 'available_commands':
        return [
          {
            kind: 'session_update',
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: event.commands,
            },
          },
        ];

      default: {
        const exhaustive: never = event;
        return exhaustive;
      }
    }
  }

  private encodeAgentChunk(
    kind: AcpAgentChunkKind,
    text: string,
    messageId: string | undefined
  ): AcpV1SessionUpdateFrame {
    const previous = this.lastAgentChunk;
    const continues =
      previous?.kind === kind &&
      messageId !== undefined &&
      previous.messageId === messageId;
    const separator = !continues && previous?.kind === kind ? '\n\n' : '';
    this.lastAgentChunk = { kind, messageId };
    return validatedSessionUpdateFrame({
      sessionUpdate: AGENT_CHUNK_UPDATE_TYPE[kind],
      content: { type: 'text', text: separator + text },
      // Clients such as JetBrains Air name a fork point by this id.
      ...(messageId !== undefined && { messageId }),
    });
  }
}
