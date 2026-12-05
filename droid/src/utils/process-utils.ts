// Intentionally dependency-free: the TUI e2e harness compiles this file into
// `.tui-test/cache/` and imports it by relative path without resolving the
// `@/` alias, so any aliased import here breaks that suite at runtime.

/**
 * Whether a pid is *proven* gone: only a probe that reported `ESRCH` proves
 * absence. `EPERM` proves the opposite, that the process exists under another
 * identity, and any other error means the probe could not be run at all, so
 * both answer no.
 *
 * The argument follows `process.kill`'s own convention, so a negative value
 * asks about that process group. `ProcessTracker` depends on it: a detached
 * root is signalled through its group (`-pid`), and its pre-flight must ask the
 * question the send will ask. Guarding non-positive values here would report
 * every detached group gone and skip the kill.
 *
 * Use it when the question is exactly "is this pid proven gone". A caller
 * asking a different question keeps its own probe and says why in its own doc:
 * a pid *and* its group (`ProcessTracker.isPidOrGroupAlive`), ownership
 * (`ExitCourier.isPidHeld` reads `EPERM` as another owner), a native identity
 * this signal cannot see (`BackgroundProcessTracker`), or a cancellation that
 * must expire within one grace period (`ProcessTracker.isProcessRunning`).
 * Probes elsewhere that ask this same question predate this change and are left
 * as they are, so the rule is about what new code should call.
 *
 * Why the target decides and not the sender: on Windows `tree-kill` hands back
 * `exec`'s error for `taskkill`, whose `code` is taskkill's numeric exit status
 * rather than an errno, so comparing it against `ESRCH` never matches and a
 * gone target reads as a failure.
 *
 * One platform caveat, stated because it is a real cost rather than a
 * formality. The runtime is Bun, whose signal-zero probe can report a live
 * `Start-Process` pid as absent — the reason `BackgroundProcessTracker` falls
 * back to a PowerShell probe and `e2e-tests/processProbe.ts` carries its own
 * Windows check. Where that happens this predicate answers "gone" for a live
 * target.
 *
 * The pre-flight gates lose nothing: they already read a throwing probe as
 * "not running", and neither version signals such a pid. The report sites do
 * lose something, because they never probed and reported every sender failure
 * unconditionally. For a live target whose send failed, the failed-kill record
 * is what disappears: it becomes the "gone" info record in `ProcessTracker`,
 * becomes `McpHub`'s "already exited" debug, or vanishes entirely in
 * `BackgroundTaskManager`, whose callbacks log only on a `'failed'` verdict. That is a real gap in the reporting, accepted
 * because the alternative — trusting a sender that cannot express win32's
 * numeric status — reports a failure for every target that is already gone,
 * which is the incident this change exists to end. No signal is skipped that
 * the old code sent, so containment is unchanged; only the record of it is.
 * Closing the gap means a cached native Windows probe, which is its own change
 * rather than a process spawn on a per-poll path here.
 */
export function isPidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? error.code
        : undefined;
    return code === 'ESRCH';
  }
}

/**
 * A tree-kill sender's error, in the bounded shape telemetry carries: no
 * `message`, which embeds the command line and the target's stderr.
 *
 * `errnoCode` is `process.kill`'s errno on POSIX and is never populated with
 * `taskkill`'s exit status, which lands in `exitCode` instead, so a caller
 * comparing `errnoCode` against an errno is never asking a question the
 * platform cannot answer.
 */
export function classifySignalSendFailure(error: unknown): {
  errnoCode?: string;
  exitCode?: number;
  errorName: string;
} {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
  const errorName = error instanceof Error ? error.name : 'unknown';
  if (typeof code === 'string') {
    return { errnoCode: code, errorName };
  }
  return typeof code === 'number'
    ? { exitCode: code, errorName }
    : { errorName };
}

/**
 * Sends `signal` to a PID, or to the process group `-target` names. Returns
 * a send the OS refused for a target it still holds, for the caller to
 * report. `ESRCH` is not one: the target was gone by the time the signal
 * arrived.
 */
export function sendSignal(
  target: number,
  signal: NodeJS.Signals
): ReturnType<typeof classifySignalSendFailure> | undefined {
  try {
    process.kill(target, signal);
    return undefined;
  } catch (error) {
    const failure = classifySignalSendFailure(error);
    return failure.errnoCode === 'ESRCH' ? undefined : failure;
  }
}

/**
 * What a tree-kill send says about its target, decided once for every owner
 * (`ProcessTracker`, `McpHub`, `BackgroundTaskManager`): the send completed, the target was already gone,
 * or the send failed and the target is still there.
 *
 * The sender's error is not the target's fate. `tree-kill` calls `taskkill` on
 * Windows, whose failure carries a numeric exit status in `code`, so a caller
 * comparing that code against `'ESRCH'` reports an already-gone target as a
 * failure — in telemetry as a spurious warning, and in the CLI as a
 * containment gap. Only the target's own probe can distinguish the cases, and
 * {@link isPidGone} is the one that refuses to read a refused or unreadable
 * probe as absence.
 */
export function judgeProcessTreeSend(
  pid: number,
  error: unknown
): 'sent' | 'target-gone' | 'failed' {
  if (error === undefined || error === null) {
    return 'sent';
  }
  return isPidGone(pid) ? 'target-gone' : 'failed';
}

/** C-locale `ps -o lstart`, for example `Mon Jan  5 09:10:00 2026`. */
const POSIX_LSTART_PATTERN =
  /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;
const POSIX_LSTART_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/**
 * Epoch ms of a C-locale `lstart`, or undefined for anything else. Engine
 * date parsing is lenient enough to read a date out of a foreign locale's
 * words, which would be a wrong identity rather than none.
 */
export function parsePosixLstartMs(lstart: string): number | undefined {
  const match = POSIX_LSTART_PATTERN.exec(lstart);
  const month = match === null ? -1 : POSIX_LSTART_MONTHS.indexOf(match[1]!);
  if (match === null || month < 0) return undefined;
  // `ps` prints local time, as does this constructor.
  const ms = new Date(
    Number(match[6]),
    month,
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5])
  ).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}
