// Intentionally dependency-free: the TUI e2e harness compiles this file into
// `.tui-test/cache/` and imports it by relative path without resolving the
// `@/` alias, so any aliased import here breaks that suite at runtime.
export function isProcessAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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

/** Shape of `WINDOWS_CREATION_DATE_TOKEN` output: UTC, seven fractional digits. */
const ORDERED_START_TOKEN_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/;

/**
 * Orders two Windows start tokens (UTC round-trip timestamps of fixed width,
 * so they order as strings). Returns undefined when either is not such a
 * token: POSIX `lstart` tokens carry no usable order, and POSIX reparents
 * orphans, so ordering never needs to be established there.
 */
export function compareOrderedStartTokens(
  left: string,
  right: string
): number | undefined {
  if (
    !ORDERED_START_TOKEN_PATTERN.test(left) ||
    !ORDERED_START_TOKEN_PATTERN.test(right)
  ) {
    return undefined;
  }
  if (left === right) return 0;
  return left < right ? -1 : 1;
}
