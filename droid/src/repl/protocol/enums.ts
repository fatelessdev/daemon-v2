/** Durable states persisted for a Script run. */
export enum ScriptRunStatus {
  Running = 'running',
  Interrupting = 'interrupting',
  Killing = 'killing',
  Completed = 'completed',
  Failed = 'failed',
  Cancelled = 'cancelled',
}

/** How one dry run of a program ended, or that it is still running. */
export enum ScriptOracleStatus {
  Running = 'running',
  Done = 'done',
  Failed = 'failed',
  Exited = 'exited',
  Budget = 'budget',
}

/** Delivery phase of a queued Script notification held until its turn settles. */
export enum QueuedOutputHoldPhase {
  Admitted = 'admitted',
  Retrying = 'retrying',
}

/**
 * What kind of error a program let escape, read from V8's own message
 * templates. A telemetry label: it never carries the message itself.
 */
export enum ScriptRuntimeErrorClass {
  /**
   * `x is not a function`: a call on a value that is not callable. V8's
   * compound `f(...) is not a function or its return value is not iterable`
   * is `Other`, since it cannot say which of the two failed.
   */
  NotAFunction = 'not_a_function',
  /** The plain `x is not iterable`: spreading or looping over a non-iterable. */
  NotIterable = 'not_iterable',
  /**
   * Using undefined or null as an object: `Cannot read properties of`,
   * `Cannot set properties of`, `Cannot destructure`, `Cannot convert
   * undefined or null to object`, or the `in` operator on either.
   */
  ReadOfNullish = 'read_of_nullish',
  /** `x is not defined`: a free identifier with no binding. */
  NotDefined = 'not_defined',
  /** The guest's own refusal of a `tools.<path>` that is not bound. */
  UnknownBinding = 'unknown_binding',
  /** `JSON.parse` refused its text. */
  JsonParse = 'json_parse',
  Range = 'range',
  /**
   * A thrown value that does not read as a native error constructor: a plain
   * `Error`, a custom error class, or a non-error value.
   */
  UserThrow = 'user_throw',
  /**
   * A native error constructor (`TypeError`, `SyntaxError`, ...) whose message
   * matches no template above, a program's own `throw new TypeError('x')`
   * included, and V8's compound `f(...) is not a function or its return value
   * is not (async) iterable`, which a missing callee and a non-iterable result
   * share.
   */
  Other = 'other',
}
