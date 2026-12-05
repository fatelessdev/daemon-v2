import { BACKGROUND_TASK_YIELD_GUIDANCE } from '@factory/droid-core/tools/definitions/cli/constants';

import type { Options } from 'acorn';

/**
 * Nested result text at least this large is matched against later text()
 * output; the closing line reports how many emitted bytes were results passed
 * through unfiltered, so the cost of echoing is a readout, not a rule.
 */
export const REPL_ECHOED_RESULT_MIN_BYTES = 1024;

/**
 * Bytes of nested results whose fingerprints one process keeps across its
 * sessions; the oldest is evicted first. A kept result pins the log holding
 * it, so this also bounds what the kept results keep on disk.
 */
export const REPL_RETAINED_RESULTS_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Per-session bound on the Script logs kept on disk (one file per Script,
 * every nested result whole). A Script's own log takes no section it has no
 * room for under it, and the session's older logs that nothing points at any
 * more are removed to keep the total under it; logs a live Script writes or
 * a retained result still names are kept whatever they cost.
 */
export const REPL_SCRIPT_LOG_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Stable first line of the post-compaction running-Scripts reminder, and the
 * marker its consumers key on.
 */
export const RUNNING_SCRIPTS_REMINDER_HEADER =
  'Scripts that were still running when this conversation was compacted:';

/**
 * Parent-side cap on concurrently dispatched inner tool calls per evaluation;
 * a slot is held until the call's result is queued on the worker's stdin.
 * Additional calls wait in FIFO order. A Task takes no slot: an awaited one
 * would hold it for its subagent's whole run, and its reply exists once the
 * subagent ends, slot or not. The daemon's session pool bounds how many
 * subagents run; replies waiting for the pipe are bounded only by the
 * worker's REPL_MAX_OUTSTANDING_TOOL_CALLS, each within the per-result cap.
 */
export const MAX_CONCURRENT_INNER_TOOL_CALLS = 8;

/**
 * The Script oracle's cadence and deadlines. A dry run of a 200-call program
 * takes 19-61 ms in a warm worker, and production worker startup (Axiom
 * `cli_script_worker_startup_latency`, p50/p95/p99 ms) is 2.6/35/100 on
 * Linux, 12/54/264 on macOS, and 31/1,212/3,752 on Windows: a prefix run
 * fits its deadline on a started worker everywhere, and a spawn inside the
 * deadline would not on Windows. A dry run takes the worker parked for its
 * session and cwd, the one its Script run takes next, and evaluates in a
 * fresh context; a prefix run with none ready is skipped rather than waiting.
 */
export const ORACLE_PREFIX_INTERVAL_MS = 200;
export const ORACLE_PREFIX_DEADLINE_MS = 250;
export const ORACLE_COMPLETE_DEADLINE_MS = 500;
/** Memoized oracle results, by program text and bindings. */
export const ORACLE_MEMO_LIMIT = 64;
/** The persisted and wire shape of a Script's oracle rows. */
export const ORACLE_STATE_ROW_LIMIT = 256;
export const ORACLE_STATE_STRING_LIMIT = 4096;

/**
 * The longest step text, in UTF-16 code units, with the ellipsis that marks
 * a cut. Every call under a descriptor repeats its text in its tool use, so
 * the bound keeps one long `//` line from inflating each of those messages
 * toward the cloud sync limit; a one-line step title fits well within it.
 */
export const SCRIPT_STEP_TEXT_MAX_CHARS = 200;

/**
 * Maximum call labels listed per distinct nested reminder body in a Script run;
 * further calls carrying the same body are summarized as `(+N more)`.
 */
export const SCRIPT_REMINDER_MAX_CALL_NAMES = 10;

/** One JavaScript line terminator. */
export const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;

/** The one parse every program gets, in the worker and in the oracle. */
export const SCRIPT_PARSE_OPTIONS = {
  ecmaVersion: 'latest',
  sourceType: 'script',
  allowAwaitOutsideFunction: true,
  allowReturnOutsideFunction: true,
  allowHashBang: true,
} as const satisfies Options;

/**
 * Bun's REPL transform owns what a program means, in the real run and the
 * dry run alike: its top-level declarations become globals assigned where
 * they stand, a write to a top-level `const` is refused before the run, a
 * function declared in a block is the block's own, a trailing expression
 * yields inside `{ __proto__: null, value }`, and a program that starts
 * with `{` and does not end with `;` is an object literal. The define
 * reads `require` from the guest's global: Bun would otherwise fold its
 * `typeof`, and declare it from `import.meta`, which a script cannot
 * read, for a program that reads it as a value.
 */
export const SCRIPT_TRANSFORM_OPTIONS = {
  loader: 'js',
  target: 'bun',
  replMode: true,
  define: { require: 'globalThis.require' },
} as const satisfies Bun.TranspilerOptions;

/**
 * The run's root parameter. A read of it at the root of a call's callee
 * (the `tools` in `tools.a.b(...)`) is rewritten to the view for that
 * read's offset, and the helper swaps in the sited view only when the value
 * is the run's own root; every other read, and every call through a value
 * the program kept, compared, or passed (`const t = tools; t.Read(...)`),
 * is handled by JavaScript's own scoping and carries no site.
 */
export const TOOLS_PARAMETER = 'tools';

/**
 * The worker's error text for a read of a missing binding, word for word
 * (bootstrap.js, pinned by the protocol fixtures).
 */
export const UNKNOWN_BINDING_TEXT =
  'Unknown Script tool binding. Use the exact tools.<path> in the Script reference; inspect Object.keys(tools). This does not establish that an app is disconnected.';

/**
 * The keys whose function the worker's rendering of a sink's arguments
 * (bootstrap.js `render` and the requests `callHost` encodes) calls:
 * JSON.stringify's `toJSON`, and Date's `toISOString` behind it, and the
 * conversions to a primitive. worker/dryRun.test.ts derives the list from
 * bootstrap.js.
 */
export const RENDERED_KEYS = ['toJSON', 'toISOString', 'toString', 'valueOf'];
/** The same for the well-known symbols, by their name on `Symbol`. */
export const RENDERED_SYMBOLS = ['toPrimitive'];

/**
 * How long ending a run waits for calls whose side effect landed to record
 * their own results; one that takes longer is recorded interrupted. This
 * bounds only that wait, not how long ending the run takes overall.
 */
export const COMMITTED_CALL_SETTLE_MS = 5_000;

/**
 * An exit's stop of the Script runs this process holds, from their kill
 * fences to their settled states. The exit kill's shutdown hook declares the
 * same budget, so the hooks after it keep theirs. It is shorter than
 * `COMMITTED_CALL_SETTLE_MS`, so a one-shot exec's committed call still
 * running at exit relies on the owed-work settlement, which runs ahead of the
 * exit kill.
 */
export const EXIT_STOP_BUDGET_MS = 3_000;

/**
 * Script-contract lines of the session contract. A session that closes after
 * the turn still receives background Task completions as further turns,
 * unlike a running Script, which it stops.
 */
export const REPL_TASK_BACKGROUND_DELIVERY_CONTRACT = `- Background Tasks are the exception. ${BACKGROUND_TASK_YIELD_GUIDANCE}`;
export const REPL_TASK_DELEGATED_CONTRACT =
  '- This delegated session exits after its turn, so it cannot receive a detached Task completion. Await tools.Task(...) in the Script foreground instead.';
export const REPL_SCRIPT_COMPLETION_CONTRACT =
  "- A running Script's completion wakes you in a new turn with its result. Once no other work remains, end your turn; call WaitForScript only when your next step needs that result now, never repeatedly to wait.";
export const REPL_SCRIPT_AND_TASK_COMPLETION_CONTRACT =
  "- A running Script's or background Task's completion wakes you in a new turn with its result. Once no other work remains, end your turn; do not poll, sleep, or keep this turn open just to wait, and call WaitForScript only when your next step needs that Script's result now.";

/**
 * How a session collects or stops a running Script before it ends; the
 * Script contract and the turn-end reminder share it.
 */
export const SCRIPT_COLLECT_RUNNING_GUIDANCE = `call WaitForScript with its toolCallId until it reports a terminal status, or stop it with \`WaitForScript({ toolCallId, action: "kill" })\` if it is no longer needed.`;
