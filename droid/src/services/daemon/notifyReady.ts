import { EnvironmentVariable, getSystemdEnv } from '@factory/environment';
import { logInfo, logWarn, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';

import { SystemdNotifyState } from '@/services/daemon/enums';
import { sendNotifyDatagram } from '@/services/daemon/notifySocket';

function encodeState(state: SystemdNotifyState): string {
  switch (state) {
    case SystemdNotifyState.Ready:
      return 'READY=1';
    case SystemdNotifyState.Stopping:
      return 'STOPPING=1';
    case SystemdNotifyState.Reloading:
      return 'RELOADING=1';
    default: {
      const exhaustiveCheck: never = state;
      throw new MetaError('Unhandled SystemdNotifyState', {
        state: exhaustiveCheck,
      });
    }
  }
}

/**
 * Returns true when the process was launched under a systemd unit with
 * `Type=notify` (i.e. NOTIFY_SOCKET is set). Callers should guard their
 * notification calls with this so the relationship between
 * "configured for systemd" and "we'll emit a state" is explicit at the
 * call site rather than hidden inside the helper.
 */
export function isSystemdNotifyEnabled(): boolean {
  return !!getSystemdEnv(EnvironmentVariable.NOTIFY_SOCKET);
}

/**
 * Emit a systemd `sd_notify` message to `$NOTIFY_SOCKET`.
 *
 * When the daemon's systemd unit uses `Type=notify`, `systemctl start`
 * blocks until the daemon writes `READY=1` to the notification socket
 * passed via the `NOTIFY_SOCKET` environment variable. This lets us
 * gate provisioning steps (e.g. install-deps) on the daemon being
 * actually registered with the relay rather than just having been
 * forked.
 *
 * The datagram is sent directly from this (the daemon main) process via a
 * native `AF_UNIX`/`SOCK_DGRAM` socket -- not by shelling out to
 * `systemd-notify(1)`. Sending from a child PID is exactly what forced the
 * unit to `NotifyAccess=all`, letting any cgroup child kill the daemon.
 * A main-process sender lets the unit move to `NotifyAccess=main`.
 *
 * Caller is expected to guard with `isSystemdNotifyEnabled()` so it's
 * obvious at the call site that nothing happens off-systemd. We still
 * defensively no-op when the env var is missing as a belt-and-braces
 * measure.
 *
 * Warn-only on failure: failing to notify must never crash a healthy daemon.
 */
export async function systemdNotify(
  state: SystemdNotifyState
): Promise<boolean> {
  // Read the captured NOTIFY_SOCKET rather than process.env: the daemon strips
  // the systemd vars from process.env at boot (captureAndStripSystemdEnv) so
  // children can't inherit them, keeping the value only in the private holder.
  const socketPath = getSystemdEnv(EnvironmentVariable.NOTIFY_SOCKET);
  if (!socketPath) return false;

  const encoded = encodeState(state);
  try {
    await sendNotifyDatagram(socketPath, encoded);
    logInfo('[Daemon] sd_notify sent', { state: encoded });
    Metrics.addToCounter(Metric.DAEMON_SD_NOTIFY_COUNT, 1, {
      outcome: 'success',
      type: encoded,
    });
    return true;
  } catch (error) {
    // Load-bearing for boot: a failed READY=1 degrades to a TimeoutStartSec
    // activation timeout, so count failures to keep a broken native send
    // observable rather than silent.
    logWarn('[Daemon] sd_notify failed', {
      state: encoded,
      cause: error,
    });
    Metrics.addToCounter(Metric.DAEMON_SD_NOTIFY_COUNT, 1, {
      outcome: 'failure',
      type: encoded,
    });
    return false;
  }
}

export async function notifyReady(): Promise<boolean> {
  return await systemdNotify(SystemdNotifyState.Ready);
}

export async function notifyStopping(): Promise<void> {
  await systemdNotify(SystemdNotifyState.Stopping);
}
