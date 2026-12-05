import chalk from 'chalk';

import { LLM_PROXY_UPSTREAM_ERROR_HEADER } from '@factory/common/api/llm-proxy';
import { visibleMessageContent } from '@factory/daemon-sdk';
import { ChatFailureReason } from '@factory/droid-core/core/enums';
import {
  extractErrorHeaders,
  getReasoningEffortPolicyRejectionMessage,
  isProxyInvalidModelError,
  isTimeoutError,
  LLMError,
  LLMHostDurationLimitError,
} from '@factory/droid-core/llms/errors';
import { AgentTurnCompletionReason } from '@factory/droid-sdk-core/protocol/droid';
import {
  isVisibleProgressUpdate,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { ExecOutputFormat as OutputFormat } from '@factory/droid-sdk-core/protocol/shared';
import { AuthenticationError } from '@factory/logging/errors';
import { findErrorCause } from '@factory/utils/errors/errorCode';
import { isCustomModelID } from '@factory/utils/llm';
import { toolResultText } from '@factory/utils/messages';

import type { ExecCommandOptions } from '@/commands/types';
import { TurnRecordNotSavedError } from '@/core/errors';
import {
  AgentEvent,
  agentEventBus,
  subscribeToMultipleAgentEvents,
} from '@/events/AgentEventBus';
import { ExecErrorCode, ExecSystemEventSubtype } from '@/exec/enums';
import { buildExecFailureSummary, getZeroUsage } from '@/exec/exec-summary';
import type {
  ErrorEvent,
  ExecEvent,
  ExecRunResult,
  ExecUsage,
  SystemHookSettingsChangedEvent,
} from '@/exec/types';
import { getI18n } from '@/i18n';
import { getSessionService } from '@/services/SessionService';
import { extractAgentErrorType } from '@/utils/agentErrorLogger';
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

const execErrorCodes = new WeakMap<Error, ExecErrorCode>();

/**
 * Attaches an explicit {@link ExecErrorCode} to a CLI error without mutating
 * telemetry metadata schemas.
 */
export function withExecErrorCode<T extends Error>(
  error: T,
  code: ExecErrorCode
): T {
  execErrorCodes.set(error, code);
  return error;
}

const MODEL_POLICY_FORBIDDEN_PATTERN =
  /not available due to your organization['’]s security settings|requires explicit organization opt-in|model blocked by organization policy|this model has been restricted for you by an organization admin/i;

// Matches only model-level policy blocks; reasoning-effort-only 403s are
// classified separately as `reasoning_effort_policy_blocked`.
function isModelPolicyForbiddenError(error: unknown): boolean {
  return (
    findErrorCause(error, (cause) => {
      if (!(cause instanceof Error)) return false;
      const diagnostic = LLMError.getLocalDiagnosticMessage(cause);
      return (
        MODEL_POLICY_FORBIDDEN_PATTERN.test(diagnostic) ||
        MODEL_POLICY_FORBIDDEN_PATTERN.test(cause.message)
      );
    }) !== undefined
  );
}

function isCustomEndpointError(
  error: unknown,
  fallbackIsCustomModel?: boolean
): boolean {
  const causeWithSentModel = findErrorCause(
    error,
    (cause) =>
      cause instanceof Error && LLMError.getSentModel(cause) !== undefined
  );
  if (causeWithSentModel instanceof Error) {
    return LLMError.getSentModel(causeWithSentModel)?.isCustomModel === true;
  }
  return fallbackIsCustomModel === true;
}

function getRetainedHttpFailureFacts(error: unknown) {
  const causeWithFacts = findErrorCause(
    error,
    (cause) =>
      cause instanceof Error &&
      LLMError.getHttpFailureFacts(cause) !== undefined
  );
  return causeWithFacts instanceof Error
    ? LLMError.getHttpFailureFacts(causeWithFacts)
    : undefined;
}

function isRetainedBillingFailure(error: unknown): boolean {
  const facts = getRetainedHttpFailureFacts(error);
  return facts?.failureStatus === 402 || facts?.factory402Detail !== undefined;
}

function isUpstreamForwardedError(error: unknown): boolean {
  if (getRetainedHttpFailureFacts(error)?.upstreamErrorHeader === true) {
    return true;
  }
  return (
    extractErrorHeaders(error)?.has(LLM_PROXY_UPSTREAM_ERROR_HEADER) === true
  );
}

function isActiveSessionModelCustom(): boolean {
  try {
    const activeModel = getSessionService().getActiveModel();
    return activeModel != null && isCustomModelID(activeModel);
  } catch {
    return false;
  }
}

/**
 * Maps an error (and optional terminal turn reason) to a stable public
 * {@link ExecErrorCode} for `droid exec` JSON / `stream-json` outputs.
 * Reuses `extractAgentErrorType` so LLM classification has one owner.
 */
export function classifyExecErrorCode(
  error: unknown,
  completionReason?: AgentTurnCompletionReason,
  options?: { isCustomModel?: boolean }
): ExecErrorCode | undefined {
  const explicitOrAuthCause = findErrorCause(
    error,
    (cause) =>
      (cause instanceof Error && execErrorCodes.has(cause)) ||
      cause instanceof AuthenticationError
  );
  if (explicitOrAuthCause instanceof Error) {
    const explicit = execErrorCodes.get(explicitOrAuthCause);
    if (explicit) return explicit;
  }
  if (explicitOrAuthCause instanceof AuthenticationError) {
    return ExecErrorCode.AuthError;
  }

  // A UserPromptSubmit hook veto carries author-written prose, never an LLM or
  // abort error.
  if (completionReason === AgentTurnCompletionReason.PromptRejected) {
    return undefined;
  }

  const isCustomEndpoint = isCustomEndpointError(error, options?.isCustomModel);
  if (!isCustomEndpoint && isProxyInvalidModelError(error)) {
    return ExecErrorCode.InvalidModel;
  }

  const errorType = extractAgentErrorType(error);
  switch (errorType) {
    case ChatFailureReason.PaymentRequired:
    case ChatFailureReason.QuotaExhausted:
      return ExecErrorCode.UsageLimit;
    case ChatFailureReason.Throttling: {
      // Managed Gemini HTTP 403s map to LLMThrottlingError while keeping the
      // proxy message/detail in the local diagnostic, so classify managed
      // proxy 403 model-policy denials before falling back to rate_limit.
      const facts = getRetainedHttpFailureFacts(error);
      const isNon403HttpFailure =
        facts?.failureStatus !== undefined && facts.failureStatus !== 403;
      if (
        !isCustomEndpoint &&
        !isNon403HttpFailure &&
        !isUpstreamForwardedError(error) &&
        isModelPolicyForbiddenError(error)
      ) {
        return ExecErrorCode.ModelPolicyBlocked;
      }
      return ExecErrorCode.RateLimit;
    }
    case ChatFailureReason.AuthError:
      return ExecErrorCode.AuthError;
    case ChatFailureReason.Forbidden:
      if (!isCustomEndpoint) {
        if (getReasoningEffortPolicyRejectionMessage(error) !== undefined) {
          return ExecErrorCode.ReasoningEffortPolicyBlocked;
        }
        if (
          !isUpstreamForwardedError(error) &&
          isModelPolicyForbiddenError(error)
        ) {
          return ExecErrorCode.ModelPolicyBlocked;
        }
      }
      return ExecErrorCode.PermissionDenied;
    case ChatFailureReason.LLMContextExceeded:
    case ChatFailureReason.RequestTooLarge:
    case ChatFailureReason.TextFieldsTooLarge:
      return ExecErrorCode.ContextTooLarge;
    case ChatFailureReason.Overloaded:
      return ExecErrorCode.Overloaded;
    case ChatFailureReason.NetworkError:
      return isTimeoutError(error) ||
        findErrorCause(
          error,
          (cause) => cause instanceof LLMHostDurationLimitError
        ) !== undefined
        ? ExecErrorCode.Timeout
        : ExecErrorCode.NetworkError;
    case ChatFailureReason.InvalidRequest:
      // Managed Gemini HTTP 402 billing failures are wrapped as
      // LLMInvalidRequestError while preserving HTTP failure facts on the
      // error, so check those facts before falling back to invalid_request.
      return isRetainedBillingFailure(error)
        ? ExecErrorCode.UsageLimit
        : ExecErrorCode.InvalidRequest;
    case ChatFailureReason.ContentModerationError:
      return ExecErrorCode.InvalidRequest;
    case 'aborted':
      return ExecErrorCode.Aborted;
    default:
      break;
  }

  switch (completionReason) {
    case AgentTurnCompletionReason.ModelAuthenticationFailed:
      return ExecErrorCode.AuthError;
    case AgentTurnCompletionReason.ModelUsageExhausted:
      return ExecErrorCode.UsageLimit;
    case AgentTurnCompletionReason.ModelRateLimited:
      return ExecErrorCode.RateLimit;
    case AgentTurnCompletionReason.PermissionRejected:
      return ExecErrorCode.PermissionDenied;
    case AgentTurnCompletionReason.Cancelled:
      return ExecErrorCode.Aborted;
    default:
      return undefined;
  }
}

export function buildCliErrorEvent(
  error: unknown,
  sessionId: string,
  errorCode?: ExecErrorCode,
  turnAssistantMessageCount?: number
): ErrorEvent {
  const resolvedCode = errorCode ?? classifyExecErrorCode(error);
  return {
    type: 'error',
    source: 'cli',
    message: error instanceof Error ? error.message : String(error),
    ...(resolvedCode ? { error_code: resolvedCode } : {}),
    ...(turnAssistantMessageCount !== undefined && {
      turnAssistantMessageCount,
    }),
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
 * Emits the structured stdout failure payload for `json`, `stream-json`, and
 * `debug` output formats. Returns true when a structured payload was written.
 */
function writeStructuredExecErrorOutput(
  outputFormat: OutputFormat | undefined,
  sessionId: string,
  durationMs: number,
  error: unknown,
  message: string,
  usage?: ExecUsage,
  errorCode?: ExecErrorCode,
  turnAssistantMessageCount?: number
): boolean {
  const resolvedErrorCode = errorCode ?? classifyExecErrorCode(error);
  if (outputFormat === OutputFormat.Json) {
    const errorSummary = buildExecFailureSummary(
      sessionId,
      durationMs,
      usage ?? getZeroUsage(),
      0,
      message,
      resolvedErrorCode,
      turnAssistantMessageCount
    );
    safeStdoutWrite(`${JSON.stringify(errorSummary)}\n`);
    return true;
  }
  if (
    outputFormat === OutputFormat.StreamJson ||
    outputFormat === OutputFormat.Debug
  ) {
    writeExecEvent(
      buildCliErrorEvent(
        error,
        sessionId,
        resolvedErrorCode,
        turnAssistantMessageCount
      )
    );
    return true;
  }
  return false;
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
      const errorCode = classifyExecErrorCode(error, undefined, {
        isCustomModel: isActiveSessionModelCustom(),
      });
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
          ...(errorCode ? { error_code: errorCode } : {}),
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

/**
 * Prints a failed run in its output format: the failure summary for json, a
 * cli error event for stream-json and debug, a line on stderr otherwise.
 * Usage defaults to the session's own; a run refused before it had a session
 * passes an empty id and reports none.
 */
export function printErrorOutput(
  outputFormat: ExecCommandOptions['outputFormat'],
  sessionId: string,
  startTime: number,
  error: unknown,
  message: string,
  usage?: ExecUsage,
  errorCode?: ExecErrorCode,
  turnAssistantMessageCount?: number
): void {
  if (
    writeStructuredExecErrorOutput(
      outputFormat,
      sessionId,
      Date.now() - startTime,
      error,
      message,
      usage ?? (sessionId ? getExecUsage() : getZeroUsage()),
      errorCode,
      turnAssistantMessageCount
    )
  ) {
    return;
  }
  process.stderr.write(
    `${chalk.red(
      getI18n().t('commands:exec.errorDuringExecution', {
        message: sanitizeTerminalDisplayText(message, { stripSgr: true }),
      })
    )}\n`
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
    turnAssistantMessageCount: result.turnAssistantMessageCount,
    durationMs,
    session_id: result.sessionId,
    timestamp: Date.now(),
    usage,
  };
}
