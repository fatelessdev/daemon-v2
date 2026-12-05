/**
 * Error classes for hooks functionality
 */

import { MetaError } from '@factory/logging/errors';

import { HOOK_STOP_ERROR_NAME } from '@/hooks/constants';

import type {
  ScriptFailure,
  ToolResultErrorType,
} from '@factory/common/session';

/**
 * Base error class for tool execution control flow.
 * Use this for errors that should interrupt normal execution flow
 * but are expected control flow mechanisms (not unexpected errors).
 */
export class ToolExecutionControlError extends MetaError {
  /** What the refused call's row shows, where that is not the message the model reads. */
  public readonly userMessage?: string;

  constructor(
    message: string,
    metadata?: Record<string, unknown>,
    userMessage?: string
  ) {
    super(message, metadata);
    this.name = 'ToolExecutionControlError';
    this.userMessage = userMessage;
  }
}

export class ToolFeedbackError extends MetaError {
  public readonly userMessage: string;

  public readonly errorType?: ToolResultErrorType;

  public readonly value?: unknown;

  /** What failed inside a Script run that reported this error. */
  public readonly scriptFailure?: ScriptFailure;

  constructor(
    llmMessage: string,
    userMessage: string,
    errorType?: ToolResultErrorType,
    value?: unknown,
    scriptFailure?: ScriptFailure
  ) {
    super(llmMessage);
    Object.setPrototypeOf(this, ToolFeedbackError.prototype);
    this.name = 'ToolFeedbackError';
    this.userMessage = userMessage;
    this.errorType = errorType;
    this.value = value;
    this.scriptFailure = scriptFailure;
  }
}

/**
 * A hook's refusal, told apart from a cancel or a timeout by `instanceof
 * HookStopError`, never by its reason's text; across the wire its `name` is
 * that identity, and the daemon keeps the message out of its logs by it. A
 * consumer throws one to end the run when a hook asks it to stop (unlike a
 * ToolExecutionControlError, which a tool call turns into a denial); a session
 * worker reports one on the agent error event for a prompt a UserPromptSubmit
 * hook or a SessionStart hook's stop refused. `noticeAppended` says whether the
 * hook owner saved the notice; false does not mean none was shown.
 */
export class HookStopError extends MetaError {
  constructor(
    reason: string,
    public readonly noticeAppended: boolean
  ) {
    super(reason);
    Object.setPrototypeOf(this, HookStopError.prototype);
    this.name = HOOK_STOP_ERROR_NAME;
  }
}
