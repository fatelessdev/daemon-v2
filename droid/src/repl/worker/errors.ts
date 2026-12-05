import {
  ScriptFailureCategory,
  type ScriptFailure,
} from '@factory/common/session';
import { MetaError } from '@factory/logging/errors';

import { REPL_PROTOCOL_VERSION } from '@/repl/protocol/constants';
import type { ScriptRuntimeErrorClass } from '@/repl/protocol/enums';
import type { ReplScriptPosition } from '@/repl/protocol/types';

import type { ErrorMetadata } from '@factory/common/errors';

/** A Script run failure, tagged where it originates with what failed. */
export class ScriptRunError extends MetaError {
  /** Where V8 reported the program failed, inside the evaluated program. */
  readonly position?: ReplScriptPosition;

  /** The nested call whose own rejection escaped the program, or the refused bare Task it never claimed. */
  readonly toolUseId?: string;

  /** What kind of error the program let escape; telemetry only, never persisted. */
  readonly runtimeErrorClass?: ScriptRuntimeErrorClass;

  constructor(
    message: string,
    readonly category: ScriptFailureCategory,
    {
      position,
      toolUseId,
      runtimeErrorClass,
      ...metadata
    }: ErrorMetadata & {
      position?: ReplScriptPosition;
      toolUseId?: string;
      runtimeErrorClass?: ScriptRuntimeErrorClass;
    } = {}
  ) {
    super(message, metadata);
    Object.setPrototypeOf(this, new.target.prototype);
    this.position = position;
    this.toolUseId = toolUseId;
    this.runtimeErrorClass = runtimeErrorClass;
  }

  /**
   * The failure contract. What a nested call itself failed with is known only
   * to the host that dispatched it, so the caller supplies that lookup.
   */
  failure(callFailures?: ReadonlyMap<string, ScriptFailure>): ScriptFailure {
    const { category, toolUseId } = this;
    if (category !== ScriptFailureCategory.NestedTool || !toolUseId) {
      return { category };
    }
    return callFailures?.get(toolUseId) ?? { category };
  }
}

export class ScriptRunNotFoundError extends ScriptRunError {
  /**
   * With `runningRunIds` (newest first), the message names every id the
   * model can wait on instead of the one it guessed.
   */
  constructor(runId: string, runningRunIds?: readonly string[]) {
    super(
      runningRunIds
        ? `Script run not found: ${runId}. ${
            runningRunIds.length > 0
              ? `Running Scripts: ${runningRunIds.join(', ')}.`
              : 'No Scripts are running.'
          }`
        : 'Script run not found',
      ScriptFailureCategory.RunNotFound,
      { runId }
    );
  }
}

/**
 * A worker byte stream the host refuses for a reason it can name: the
 * message is what the run records, where any other malformed frame records
 * only that the frame was invalid.
 */
export class ScriptProtocolError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'ScriptProtocolError';
  }
}

/** A worker frame larger than any worker frame can be (`REPL_WORKER_FRAME_MAX_BYTES`). */
export class ScriptFrameTooLargeError extends ScriptProtocolError {
  constructor(part: 'header' | 'slots', bytes: number, limit: number) {
    super(
      part === 'header'
        ? `Script worker sent a frame header of ${bytes} bytes, over the ${limit} bytes a worker frame header can hold`
        : `Script worker sent a frame of ${bytes} slot bytes, over the ${limit} bytes its output and input budgets allow`
    );
    this.name = 'ScriptFrameTooLargeError';
  }
}

/**
 * The worker speaks another version of the protocol than this host: its
 * `ready` frame says so, or its byte stream opened with `{`, as a v1 worker's
 * does (it wrote one JSON object per line; read as a length prefix, that
 * byte names a frame of over a gigabyte and the reader would wait for it
 * until the start timeout). The message names the stale binary and the whole
 * recovery: this process keeps starting the runtime it resolved, so
 * replacing the binary takes effect only after a restart.
 */
export class ScriptProtocolMismatchError extends ScriptProtocolError {
  constructor(spoken: number) {
    super(
      `Script worker spoke protocol v${spoken} where v${REPL_PROTOCOL_VERSION} was expected; the bundled Script runtime is stale. Rebuild it with \`cd apps/cli && npm run setup\`, or reinstall Droid, then restart Droid.`
    );
    this.name = 'ScriptProtocolMismatchError';
  }
}
