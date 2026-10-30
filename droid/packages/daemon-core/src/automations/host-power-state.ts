/**
 * The kernel's view of the host's power state, for schedulers that must not
 * start work the machine is about to freeze.
 *
 * macOS publishes the system's power capabilities on IOPMrootDomain and
 * `pmset -g systemstate` prints that set: a full wake has CPU, Graphics,
 * Audio and Network; a dark wake (Power Nap, TCP keepalive offload, USB) has
 * CPU and Network but no Graphics and puts the machine back to sleep within
 * about a minute. Only darwin has the concept.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';

import { logWarnOnce } from '@factory/logging';

const execFileAsync = promisify(execFile);

/**
 * Upper bound on the `pmset -g systemstate` spawn. The command answers in
 * tens of milliseconds; a hang must not stall a dispatch decision.
 */
const SYSTEMSTATE_PROBE_TIMEOUT_MS = 2_000;

/**
 * The capability words from `pmset -g systemstate` output, or `undefined`
 * when the output has no `Current System Capabilities are:` line. Tolerates
 * the trailing space pmset emits and any ordering or extra tokens.
 */
export function parseSystemStateCapabilities(
  stdout: string
): string[] | undefined {
  const line = /Current System Capabilities are:(.*)/.exec(stdout)?.[1];
  if (line === undefined) {
    return undefined;
  }
  return line.split(/\s+/).filter((word) => word.length > 0);
}

/** Whether a capability set describes a dark wake rather than a full one. */
export function isDarkWakeCapabilitySet(words: readonly string[]): boolean {
  return words.includes('CPU') && !words.includes('Graphics');
}

/**
 * A once-key discriminator so a missing binary (`ENOENT`), a timeout
 * (`SIGTERM`) and a non-zero exit each surface separately.
 */
function describeSpawnFailure(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    if ('code' in error && error.code !== undefined && error.code !== null) {
      return String(error.code);
    }
    if ('signal' in error && typeof error.signal === 'string') {
      return error.signal;
    }
  }
  return 'unknown';
}

/**
 * Ask the kernel for the host's current power capabilities. `undefined`
 * means "unknown": off darwin, when `pmset` fails or times out, or when its
 * output no longer carries the capabilities line. Each distinct failure is
 * warned about once per process; the caller treats unknown as a full wake
 * so the timer-based gate alone decides.
 */
export async function readHostPowerCapabilities(): Promise<
  string[] | undefined
> {
  if (process.platform !== 'darwin') {
    return undefined;
  }
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync('pmset', ['-g', 'systemstate'], {
      timeout: SYSTEMSTATE_PROBE_TIMEOUT_MS,
    }));
  } catch (error) {
    logWarnOnce(
      `host-power-state:${describeSpawnFailure(error)}`,
      '[Automation] Failed to read host system power state',
      { cause: error }
    );
    return undefined;
  }
  const words = parseSystemStateCapabilities(stdout);
  if (words === undefined) {
    logWarnOnce(
      'host-power-state:no-capabilities-line',
      '[Automation] Host power state pmset output has no system capabilities line',
      { state: stdout.split('\n')[0]?.slice(0, 120) ?? '' }
    );
  }
  return words;
}
