import {
  ScriptFailureCategory,
  type ScriptFailure,
} from '@factory/common/session';
import { MetaError } from '@factory/logging/errors';

import type { ReplScriptPosition } from '@/repl/protocol/types';

import type { ErrorMetadata } from '@factory/common/errors';

/** A Script run failure, tagged where it originates with what failed. */
export class ScriptRunError extends MetaError {
  /** Where V8 reported the program failed, inside the evaluated program. */
  readonly position?: ReplScriptPosition;

  /** The nested call whose own rejection escaped the program. */
  readonly toolUseId?: string;

  constructor(
    message: string,
    readonly category: ScriptFailureCategory,
    {
      position,
      toolUseId,
      ...metadata
    }: ErrorMetadata & {
      position?: ReplScriptPosition;
      toolUseId?: string;
    } = {}
  ) {
    super(message, metadata);
    Object.setPrototypeOf(this, new.target.prototype);
    this.position = position;
    this.toolUseId = toolUseId;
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
  constructor(runId: string) {
    super('Script run not found', ScriptFailureCategory.RunNotFound, {
      runId,
    });
  }
}
