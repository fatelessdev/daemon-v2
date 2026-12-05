import {
  REPL_MAX_OUTSTANDING_TOOL_CALLS,
  REPL_MAX_OUTSTANDING_TOOL_INPUT_BYTES,
  REPL_OUTPUT_MAX_BYTES,
  REPL_OUTPUT_MAX_ITEMS,
} from '@factory/droid-core/tools/definitions/cli/script';

/** Version both sides of the worker pipe must agree on before anything else is sent. */
export const REPL_PROTOCOL_VERSION = 3;

/** Bytes of nested results all Scripts running in this process may hold at once; the worker refuses the call that would exceed it. */
const REPL_HELD_RESULT_MAX_BYTES = 512 * 1024 * 1024;

/** V8 heap the worker gives one evaluation; result strings live outside it. */
const REPL_HEAP_BYTES = 128 * 1024 * 1024;

/**
 * Strings of at least this many bytes of UTF-8 leave the frame header as slots, in a tool
 * result the host encodes and in a text() the worker encodes. Below it a heap
 * string is cheaper than an external one; this is tuning, not a limit.
 */
export const REPL_SLOT_MIN_BYTES = 16 * 1024;

/** Every budget the worker enforces, and the slot size it encodes by, sent with each evaluation. */
export const REPL_EVALUATE_LIMITS = {
  heldBytes: REPL_HELD_RESULT_MAX_BYTES,
  inputBytes: REPL_MAX_OUTSTANDING_TOOL_INPUT_BYTES,
  outstandingCalls: REPL_MAX_OUTSTANDING_TOOL_CALLS,
  outputBytes: REPL_OUTPUT_MAX_BYTES,
  outputItems: REPL_OUTPUT_MAX_ITEMS,
  heapBytes: REPL_HEAP_BYTES,
  slotBytes: REPL_SLOT_MIN_BYTES,
} as const;

/**
 * Ceilings on one worker frame, past which the host fails the transport
 * instead of buffering it. A frame's slots are one text()'s lifted strings,
 * which the worker charges to the output budget, or one call's input, which
 * it charges to the input budget. Its header carries JSON the guest built in
 * its heap that no budget bounds (a text()'s structure and the paths of its
 * slots, a program error's message, a notification), so the heap bounds it:
 * twice the heap covers the headroom the near-heap-limit callback grants
 * past it and the framing the kernel adds.
 */
export const REPL_WORKER_FRAME_MAX_BYTES = {
  header: 2 * REPL_EVALUATE_LIMITS.heapBytes,
  slots: Math.max(
    REPL_EVALUATE_LIMITS.outputBytes,
    REPL_EVALUATE_LIMITS.inputBytes
  ),
} as const;

/** Largest terminal Script result returned inline by WaitForScript. */
export const REPL_INLINE_RESULT_MAX_BYTES = 64 * 1024;

/**
 * Age past which a terminal run's unchanged bookkeeping is removed whatever it
 * still owes. A deferred or pull-only result nothing has asked about for this
 * long has no reader left, and the lifecycle hooks that release other runs
 * never reach it.
 */
export const REPL_TERMINAL_RUN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
