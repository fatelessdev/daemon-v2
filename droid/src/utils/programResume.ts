import { ownsTerminalForeground } from '@factory/runtime/host';
import { isInstalledDroidBinary } from '@factory/utils/updater';

import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import { AgentProcessHostKind } from '@/runtime/agent/enums';
import { ST } from '@/utils/constants';
import {
  dropProgramResumeToken,
  programResumeMac,
} from '@/utils/programResumeToken';

/**
 * OSC 7577 Program Resume Protocol writer: tells the terminal how to bring
 * this Droid back after the terminal restarts, and when not to.
 * https://www.superlogical.com/rex/docs/build/program-resume
 */

const OSC = '\u001b]7577;';
// The total length every terminal accepts, prefix and ST included. Every
// character sent is ASCII (digits, base64, hex), so string length is bytes.
const MAX_SEQUENCE_LENGTH = 2048;
const CONTROL_CHARACTER = /\p{Cc}/u;

function signed(body: string): string | undefined {
  const mac = programResumeMac(body);
  return mac === undefined ? undefined : `${OSC}${body}:mac=${mac}${ST}`;
}

function base64(element: string): string {
  return Buffer.from(element).toString('base64');
}

function isReportable(element: string): boolean {
  return element.isWellFormed() && !CONTROL_CHARACTER.test(element);
}

/**
 * The complete sequence reporting `argv`, or the clear when `argv` is
 * undefined or cannot be reported, so that an earlier command is not resumed
 * in its place. Undefined when no token is held.
 */
export function formatProgramResumeSequence({
  pid,
  time,
  argv,
}: {
  pid: number;
  time: number;
  argv: readonly [string, ...string[]] | undefined;
}): string | undefined {
  const head = `pid=${pid}:time=${time}`;
  const report = argv?.every(isReportable)
    ? signed(`${head}:argv=${argv.map(base64).join(',')}`)
    : undefined;
  return report !== undefined && report.length <= MAX_SEQUENCE_LENGTH
    ? report
    : signed(`${head}:clear=1`);
}

function write(args: readonly string[] | undefined): void {
  const host = getAgentProcessHost();
  // Only the installed binary resumes as itself: a development runtime, or
  // the copy an update keeps for its children, would bring back another
  // program.
  if (
    host.kind !== AgentProcessHostKind.OwnedProcess ||
    !host.stdout.isTTY ||
    !isInstalledDroidBinary(host)
  ) {
    return;
  }
  const sequence = formatProgramResumeSequence({
    pid: host.osPid,
    time: Math.floor(Date.now() / 1000),
    argv: args && [host.execPath, ...args],
  });
  // The record is the foreground program's, so a job in the background
  // stays silent. fd 1 is `host.stdout`, where the record goes.
  if (sequence !== undefined && ownsTerminalForeground(1)) {
    host.stdout.write(sequence);
  }
}

/** Reports that this binary, run with `args`, resumes what the TUI shows. */
export function reportProgramResume(args: readonly string[]): void {
  write(args);
}

/**
 * Removes the record for good, when the user ends this Droid or another
 * process takes over its terminal.
 */
export function endProgramResume(): void {
  write(undefined);
  dropProgramResumeToken();
}
