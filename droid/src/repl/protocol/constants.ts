/** Property names that Script tool namespaces must never expose as paths. */
export const UNSAFE_SCRIPT_BINDING_PATH_SEGMENTS: readonly string[] = [
  '__proto__',
  'constructor',
  'prototype',
];

/**
 * Cap on one nested tool result handed to a script. Program memory is bound
 * by memory rather than tokens, so this sits far above the context-budget
 * truncation threshold; it exists only to keep a pathological payload from
 * being pushed through the worker protocol. Results beyond the cap are
 * rejected before they reach the worker.
 */
export const REPL_INNER_RESULT_MAX_BYTES = 5 * 1024 * 1024;

/** Aggregate decoded content emitted through text(), image(), and notify(). */
export const REPL_OUTPUT_MAX_BYTES = 5 * 1024 * 1024;

/** Maximum encoded size of one newline-delimited worker protocol frame. */
export const REPL_WORKER_MAX_PROTOCOL_LINE_BYTES = 10 * 1024 * 1024;

/** Largest terminal Script result returned inline by WaitForScript. */
export const REPL_INLINE_RESULT_MAX_BYTES = 64 * 1024;

/**
 * Age past which a terminal run's unchanged bookkeeping is removed whatever it
 * still owes. A deferred or pull-only result nothing has asked about for this
 * long has no reader left, and the lifecycle hooks that release other runs
 * never reach it.
 */
export const REPL_TERMINAL_RUN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
