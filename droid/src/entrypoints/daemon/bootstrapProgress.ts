import { isDiskFullErrno } from '@factory/utils/errors';

import { DaemonListenMode } from '@/entrypoints/daemon/enums';
import type { DaemonOptions } from '@/entrypoints/daemon/types';
import { isBrokenTerminalWriteError } from '@/utils/terminalWriteErrors';

let enabled = false;
// Until the run module binds the daemon's critical-error path there is no
// host state to shut down, so a stderr failure ends the process like any
// other uncaught startup error.
let failHost: (error: unknown) => void = (error) => {
  throw error;
};

// A closed pipe or a disk too full to hold the stream costs only the lost
// line, so the daemon outlives both, before the host is bound as after. Neither
// is logged: the log and its console echo can need the same stream or disk.
function onStderrError(error: unknown): void {
  if (isBrokenTerminalWriteError(error) || isDiskFullErrno(error)) return;
  failHost(error);
}

/**
 * Progress markers are read after a crash from the stderr a managed parent
 * captures (Electron's daemon-stderr.log, an IPC- or PID-supervised launch),
 * so they are always written there; a manual `droid daemon` sees them only
 * under --debug.
 */
export function configureDaemonBootstrapProgress(
  options: Pick<DaemonOptions, 'debug' | 'listen' | 'livenessFd' | 'parentPid'>
): void {
  enabled =
    options.debug ||
    options.listen === DaemonListenMode.Ipc ||
    options.livenessFd !== undefined ||
    options.parentPid !== undefined;
  // A broken stderr pipe (parent closed the read end) surfaces as an async
  // 'error' event, not a throw from write(), and the first marker is written
  // before the run module loads. Installed here so only the daemon carries
  // this policy; `off` first keeps repeated configuration to one listener.
  process.stderr.off('error', onStderrError).on('error', onStderrError);
}

/** Binds what a non-broken stderr failure does once the daemon host exists. */
export function failDaemonHostOnStderrError(
  handler: (error: unknown) => void
): void {
  failHost = handler;
}

export function daemonBootstrapProgress(step: string): void {
  if (!enabled) return;
  try {
    process.stderr.write(
      `[daemon-bootstrap] ${step} (${new Date().toISOString()})\n`
    );
  } catch {
    // The parent may have closed the pipe already; a lost marker must not
    // take the daemon down.
  }
}
