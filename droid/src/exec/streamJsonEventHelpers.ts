import { visibleMessageContent } from '@factory/daemon-sdk';
import { LLMError } from '@factory/droid-core/llms/errors';
import {
  isVisibleProgressUpdate,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { toolResultText } from '@factory/utils/messages';

import { TurnRecordNotSavedError } from '@/core/errors';
import {
  AgentEvent,
  agentEventBus,
  subscribeToMultipleAgentEvents,
} from '@/events/AgentEventBus';
import { ExecSystemEventSubtype } from '@/exec/enums';
import type {
  ErrorEvent,
  ExecEvent,
  ExecRunResult,
  ExecUsage,
  SystemHookSettingsChangedEvent,
} from '@/exec/types';
import { getSessionService } from '@/services/SessionService';
import { safeStdoutWrite } from '@/utils/safeStdoutWrite';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type { TokenUsage } from '@factory/common/session/settings';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * Converts a FactoryDroidMessage into stream-json ExecEvent objects.
 *
 * Handles:
 * - Reasoning content from chatCompletionReasoningContent (generic providers like Nemotron)
 * - Reasoning content from thinking blocks (Anthropic-style extended thinking)
 * - Progress updates (thinking blocks flagged `progressUpdate`), emitted as
 *   assistant messages because the model wrote them for the user
 * - Text messages
 * - Tool calls
 *
 * @param msg The assistant message to convert
 * @param sessionId The session ID to include in events
 * @param toolUseIdMap Optional map to store tool use ID -> tool name mappings for later lookup
 * @returns Array of ExecEvent objects to emit
 */
export function buildExecEventsFromAssistantMessage(
  msg: FactoryDroidMessage,
  sessionId: string,
  toolUseIdMap?: Map<string, string>
): ExecEvent[] {
  const events: ExecEvent[] = [];

  // Emit reasoning from chatCompletionReasoningContent (generic chat completion providers)
  if (msg.chatCompletionReasoningContent?.trim()) {
    events.push({
      type: 'reasoning',
      id: msg.id,
      text: msg.chatCompletionReasoningContent,
      timestamp: msg.createdAt,
      session_id: sessionId,
    });
  }

  // Process content blocks
  for (const block of msg.content) {
    if (
      block.type === MessageContentBlockType.Thinking &&
      block.thinking.trim()
    ) {
      const base = {
        id: msg.id,
        text: block.thinking,
        timestamp: msg.createdAt,
        session_id: sessionId,
      };
      events.push(
        isVisibleProgressUpdate(block)
          ? { type: 'message', role: MessageRole.Assistant, ...base }
          : { type: 'reasoning', ...base }
      );
    } else if (block.type === 'text' && block.text.trim()) {
      events.push({
        type: 'message',
        role: MessageRole.Assistant,
        id: msg.id,
        text: block.text,
        timestamp: msg.createdAt,
        session_id: sessionId,
      });
    } else if (block.type === 'tool_use') {
      // Store the mapping for later lookup in tool results (if map provided)
      if (toolUseIdMap) {
        toolUseIdMap.set(block.id, block.name);
      }
      events.push({
        type: 'tool_call',
        id: block.id,
        messageId: msg.id,
        toolId: block.name,
        toolName: block.name,
        parameters: block.input,
        timestamp: msg.createdAt,
        session_id: sessionId,
      });
    }
  }

  return events;
}

/**
 * Converts a tool message into one stream-json `tool_result` event per
 * tool_result block. Content is flattened with image placeholders but
 * otherwise byte for byte: a consumer may parse the value, so a reminder pair
 * quoted inside file content or a connector's JSON is data, and leading and
 * trailing whitespace (a `git status` column, a final newline) is part of it.
 * Guidance for the model alone never enters the content; it rides beside it
 * as `modelContent`.
 */
export function buildExecEventsFromToolMessage(
  msg: FactoryDroidMessage,
  sessionId: string,
  toolUseIdMap: ReadonlyMap<string, string>
): ExecEvent[] {
  const events: ExecEvent[] = [];
  for (const block of msg.content) {
    if (block.type !== MessageContentBlockType.ToolResult) continue;
    const value = toolResultText(block.content, 'placeholder');
    events.push({
      type: MessageContentBlockType.ToolResult,
      id: block.toolUseId,
      messageId: msg.id,
      toolId: toolUseIdMap.get(block.toolUseId) ?? '',
      isError: !!block.isError,
      value: block.isError ? undefined : value,
      error: block.isError ? { type: 'tool_error', message: value } : undefined,
      timestamp: msg.createdAt,
      session_id: sessionId,
    });
  }
  return events;
}

export function buildCliErrorEvent(
  error: unknown,
  sessionId: string
): ErrorEvent {
  return {
    type: 'error',
    source: 'cli',
    message: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
    session_id: sessionId,
  };
}

/** The notice that the run's hooks changed with their settings. */
export function buildHookSettingsChangedEvent(
  message: string,
  sessionId: string
): SystemHookSettingsChangedEvent {
  return {
    type: 'system',
    subtype: ExecSystemEventSubtype.HookSettingsChanged,
    message,
    timestamp: Date.now(),
    session_id: sessionId,
  };
}

export function writeExecEvent(event: ExecEvent): void {
  safeStdoutWrite(`${JSON.stringify(event)}\n`);
}

/**
 * Streams every message, tool result, and agent error to stdout as
 * stream-json events until the returned function is called.
 */
export function subscribeToStreamJsonEvents(): () => void {
  const toolUseIdMap = new Map<string, string>();
  const write = (events: readonly ExecEvent[]) => {
    for (const event of events) writeExecEvent(event);
  };
  return subscribeToMultipleAgentEvents({
    [AgentEvent.UserMessage]: ({ message: msg, sessionId }) => {
      // No user view shows an LLM-only message, and its text cannot be left
      // to the tag filter: a background Execute completion quotes command
      // output, which can close the reminder around it early.
      if (msg.visibility === MessageVisibility.LLMOnly) return;
      write(
        visibleMessageContent(msg).flatMap((block): ExecEvent[] => {
          if (block.type !== MessageContentBlockType.Text) return [];
          const text = block.text.trim();
          return text
            ? [
                {
                  type: 'message',
                  role: MessageRole.User,
                  id: msg.id,
                  text,
                  timestamp: msg.createdAt,
                  session_id: sessionId,
                },
              ]
            : [];
        })
      );
    },
    [AgentEvent.AssistantMessage]: ({ message: msg, sessionId }) => {
      write(buildExecEventsFromAssistantMessage(msg, sessionId, toolUseIdMap));
    },
    [AgentEvent.ToolMessage]: ({ message: msg, sessionId }) => {
      write(buildExecEventsFromToolMessage(msg, sessionId, toolUseIdMap));
    },
    [AgentEvent.AgentError]: ({ error, sessionId, userMessage }) => {
      write([
        {
          type: 'error',
          source: 'agent_loop',
          // stdout is the only surface an exec user sees, so it gets the
          // local diagnostic (which may name the configured AWS profile or
          // quote the provider), not the telemetry text. A failed save's own
          // message does not say what refused it.
          message:
            userMessage ??
            (error instanceof TurnRecordNotSavedError
              ? error.shownMessage
              : error instanceof Error
                ? LLMError.getLocalDiagnosticMessage(error)
                : String(error)),
          timestamp: Date.now(),
          session_id: sessionId,
        },
      ]);
    },
  });
}

/**
 * Prints every hook notice to stderr as its owner persists it, for the rest
 * of the process. Exec has no transcript view in any output format, and its
 * notices run from the SessionStart hooks inside session creation to the
 * SessionEnd hooks of shutdown.
 */
export function printHookNoticesToStderr(): void {
  agentEventBus.on(AgentEvent.HookNoticeAppended, ({ message }) => {
    for (const block of message.content) {
      if (block.type === MessageContentBlockType.Text) {
        process.stderr.write(
          `${sanitizeTerminalDisplayText(block.text, { stripSgr: true })}\n`
        );
      }
    }
  });
}

/** Token usage in exec's snake_case shape (the Claude Code and Codex CLI convention). */
export function toExecUsage(
  tokenUsage: TokenUsage,
  ttftMs?: number
): ExecUsage {
  return {
    input_tokens: tokenUsage.inputTokens,
    output_tokens: tokenUsage.outputTokens,
    cache_read_input_tokens: tokenUsage.cacheReadTokens,
    cache_creation_input_tokens: tokenUsage.cacheCreationTokens,
    factory_credits: tokenUsage.factoryCredits ?? 0,
    thinking_tokens: tokenUsage.thinkingTokens,
    ...(ttftMs !== undefined ? { ttft_ms: ttftMs } : {}),
  };
}

/** Token usage of the current session. */
export function getExecUsage(): ExecUsage {
  const sessionService = getSessionService();
  // Inclusive of child sessions, matching the stream-jsonrpc turn-completion
  // payload: subagent tokens are billed to this run either way.
  return toExecUsage(
    sessionService.getInclusiveTokenUsage(),
    sessionService.getMeanTimeToFirstTokenMs()
  );
}

/** The stream-json event that closes a successful exec turn. */
export function buildExecCompletionEvent(
  result: ExecRunResult,
  durationMs: number,
  usage: ExecUsage
): ExecEvent {
  return {
    type: 'completion',
    finalText: result.finalText,
    numTurns: result.numTurns,
    durationMs,
    session_id: result.sessionId,
    timestamp: Date.now(),
    usage,
  };
}
