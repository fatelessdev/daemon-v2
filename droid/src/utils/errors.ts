import { LogMetadata } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';

import {
  ModelRefusalReason,
  PreloadToolIdsRefusal,
  RipgrepFailure,
} from '@/utils/enums';
import type { FusionSelectionErrorParams } from '@/utils/types';

/**
 * Error thrown when the VSCode CLI is not available
 *
 * This can happen when:
 * - VSCode is not installed
 * - The 'code' command is not in PATH
 * - VSCode is installed but CLI tools are not set up
 */
export class VSCodeCliNotAvailableError extends Error {
  constructor(message?: string) {
    const defaultMessage = 'VSCode CLI is not available';
    super(message || defaultMessage);
    this.name = 'VSCodeCliNotAvailableError';
    Object.setPrototypeOf(this, VSCodeCliNotAvailableError.prototype);
  }
}

/**
 * Custom error class for ripgrep execution failures
 */
export class RipgrepError extends MetaError {
  /** What went wrong; callers decide their logging and error type from it. */
  public readonly kind: RipgrepFailure;

  public readonly exitCode: number | null;

  public readonly stderr: string;

  /**
   * The runner's own description of the outcome, without stderr. The only
   * text of this error that is safe for telemetry: stderr can echo the
   * arguments searched for.
   */
  public readonly outcome: string;

  /** Concise text for the user-facing error, when the message is too long for it. */
  public readonly userMessage: string | undefined;

  constructor(
    message: string,
    {
      kind,
      exitCode,
      stderr,
      cause,
      userMessage,
    }: {
      kind: RipgrepFailure;
      exitCode: number | null;
      stderr: string;
      cause?: unknown;
      userMessage?: string;
    }
  ) {
    const errorDetails = [];
    if (exitCode !== null) {
      errorDetails.push(`exit code: ${exitCode}`);
    }
    if (stderr) {
      errorDetails.push(`stderr: ${stderr}`);
    }

    const fullMessage =
      errorDetails.length > 0
        ? `${message} (${errorDetails.join(', ')})`
        : message;

    super(fullMessage, {
      cause,
      exitCode: exitCode as number,
      errorMessage: stderr,
    });
    this.name = 'RipgrepError';
    Object.setPrototypeOf(this, RipgrepError.prototype);
    this.kind = kind;
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.outcome = message;
    this.userMessage = userMessage;
  }
}

export class WindowsPowerShellNotFoundError extends Error {
  constructor() {
    super(
      'Unable to execute command because no Windows PowerShell executable is available in PATH. Tried: pwsh.exe, powershell.exe. Install PowerShell (pwsh) or add powershell.exe to PATH.'
    );
    this.name = 'WindowsPowerShellNotFoundError';
  }
}

/**
 * A Fusion request the session cannot honor. The message is shown to the
 * user as is, so it states what Fusion needs and what it got.
 */
export class FusionSelectionError extends MetaError {
  constructor(params: FusionSelectionErrorParams) {
    super(
      params.kind === 'ineligible'
        ? `Cannot use Fusion: expected an eligible session, but ${params.reason}`
        : `Fusion requires ${params.field} ${params.expected}, but the request sets ${params.actual}.`
    );
    this.name = 'FusionSelectionError';
    Object.setPrototypeOf(this, FusionSelectionError.prototype);
  }
}

/**
 * A request refused for what its caller asked: the caller is answered
 * INVALID_PARAMS with `userMessage`. The error's own message is a fixed
 * phrase, because `userMessage` may quote the caller's input, which is
 * content under the logging policy, and logs and spans record the message.
 */
export abstract class RequestRefusedError extends MetaError {
  public readonly userMessage: string;

  /** What the caller can act on without reading `userMessage`, sent as the error's `data`. */
  public readonly data: unknown;

  protected constructor(message: string, userMessage: string, data?: unknown) {
    super(message);
    this.userMessage = userMessage;
    this.data = data;
  }
}

/**
 * `preloadToolIds` a new session cannot load, each named under its refusal;
 * the error's `data` is `{ refused }`, the entries by refusal.
 */
export class PreloadToolIdsError extends RequestRefusedError {
  constructor(
    refused: Partial<Record<PreloadToolIdsRefusal, readonly string[]>>
  ) {
    const reasons: Record<PreloadToolIdsRefusal, string> = {
      [PreloadToolIdsRefusal.Malformed]: 'not mcp:<server>/<tool>',
      [PreloadToolIdsRefusal.Unlisted]:
        'no tool list from their server (not configured, failed, or not listed in time)',
      [PreloadToolIdsRefusal.Unknown]: 'not listed by their server',
      [PreloadToolIdsRefusal.Removed]:
        'not offered to the model (restrictToolIds, disabledToolIds, or a connector covering the same tool)',
    };
    const parts = Object.values(PreloadToolIdsRefusal).flatMap((kind) => {
      const toolIds = refused[kind];
      return toolIds?.length
        ? [
            `${reasons[kind]}: ${toolIds.map((id) => JSON.stringify(id)).join(', ')}`,
          ]
        : [];
    });
    super(
      'preloadToolIds names tools the session cannot load',
      `preloadToolIds names MCP tools the session cannot load, ${parts.join('; ')}`,
      { refused }
    );
    this.name = 'PreloadToolIdsError';
    Object.setPrototypeOf(this, PreloadToolIdsError.prototype);
  }
}

/**
 * The active organization or account changed before a request bound to
 * another went out.
 */
export class OrganizationSwitchedError extends MetaError {
  constructor() {
    super('The active organization changed before the request was sent');
    this.name = 'OrganizationSwitchedError';
    Object.setPrototypeOf(this, OrganizationSwitchedError.prototype);
  }
}

/**
 * The caller's input names something that does not exist or cannot be used
 * that way; the caller can fix the input and retry. Droid commands report it
 * as `invalid_input` rather than as an unexpected failure.
 */
export class InvalidInputError extends MetaError {
  constructor(message: string, options?: LogMetadata) {
    super(message, options);
    this.name = 'InvalidInputError';
    Object.setPrototypeOf(this, InvalidInputError.prototype);
  }
}

export class SessionNotFoundError extends MetaError {
  constructor(options: LogMetadata & { sessionId: string }) {
    const message = 'Session not found';
    super(message, options);
    this.name = 'SessionNotFoundError';
    Object.setPrototypeOf(this, SessionNotFoundError.prototype);
  }
}

/**
 * The transcript already holds a message's id with a different body or
 * parent, so it refused to store the message again.
 */
export class SessionMessageConflictError extends MetaError {
  constructor() {
    super('Conflicting session message');
    this.name = 'SessionMessageConflictError';
    Object.setPrototypeOf(this, SessionMessageConflictError.prototype);
  }
}

/**
 * A session to continue that runs on another machine, which holds its
 * transcript. The message says so to the user.
 */
export class SessionOnAnotherMachineError extends MetaError {
  constructor(message: string, options: LogMetadata & { sessionId: string }) {
    super(message, options);
    this.name = 'SessionOnAnotherMachineError';
    Object.setPrototypeOf(this, SessionOnAnotherMachineError.prototype);
  }
}

/**
 * A settings file startup could not read. Startup stops instead of skipping
 * it, because the file may be what turns the sandbox on.
 */
export class UnreadableSettingsFileError extends MetaError {
  readonly settingsPath: string;

  constructor(
    settingsPath: string,
    options: { cause: unknown } | { reason: string }
  ) {
    const reason =
      'reason' in options
        ? options.reason
        : UnreadableSettingsFileError.describe(options.cause);
    super(`Cannot read settings file (${reason})`, {
      path: settingsPath,
      reason,
      cause: 'cause' in options ? options.cause : undefined,
    });
    this.settingsPath = settingsPath;
    this.name = 'UnreadableSettingsFileError';
    Object.setPrototypeOf(this, UnreadableSettingsFileError.prototype);
  }

  private static describe(cause: unknown): string {
    const code = getErrorCode(cause);
    if (code === 'ENOENT') return 'not found';
    if (code === 'EACCES' || code === 'EPERM') return 'permission denied';
    return code ?? 'read failed';
  }
}

/** Ctrl-C at a prompt; readline takes it as input, so no SIGINT reaches the process. */
export class PromptInterruptedError extends MetaError {
  constructor() {
    super('The prompt was interrupted', { reason: 'interrupted' });
    this.name = 'PromptInterruptedError';
    Object.setPrototypeOf(this, PromptInterruptedError.prototype);
  }
}

/** The input ended (Ctrl-D, or a closed pipe) before an answer. */
export class PromptClosedError extends MetaError {
  constructor() {
    super('The input closed before an answer', { reason: 'closed' });
    this.name = 'PromptClosedError';
    Object.setPrototypeOf(this, PromptClosedError.prototype);
  }
}

/**
 * An explicit model requested at session start was unknown or disallowed by
 * organization policy. Expected caller input error: telemetry does not mark it
 * as an internal fault, and the generic message keeps raw model IDs out of
 * telemetry and logs.
 */
export class ModelRefusedError extends RequestRefusedError {
  public readonly reason: ModelRefusalReason;

  constructor(reason: ModelRefusalReason, userMessage: string) {
    super('Model refused', userMessage);
    this.name = 'ModelRefusedError';
    this.reason = reason;
    Object.setPrototypeOf(this, ModelRefusedError.prototype);
  }
}

export class InvalidSessionListCursorError extends Error {
  constructor(cursor: string) {
    super(`Invalid session list cursor: ${cursor}`);
    this.name = 'InvalidSessionListCursorError';
    Object.setPrototypeOf(this, InvalidSessionListCursorError.prototype);
  }
}
