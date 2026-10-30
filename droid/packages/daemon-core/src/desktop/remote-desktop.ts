import { execFile } from 'child_process';
import { access, constants as fsConstants } from 'fs/promises';
import { createConnection } from 'net';

import {
  DaemonDesktopState,
  DaemonDesktopUnavailableReason,
  MachineType,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logInfo, logWarn } from '@factory/logging';
import { isErrnoException } from '@factory/utils/errors';

import {
  DESKTOP_ENSURE_TIMEOUT_MS,
  DESKTOP_HELPER_PATH,
  DESKTOP_HOST,
  DESKTOP_PORT_POLL_INTERVAL_MS,
  DESKTOP_SERVICE_UNIT,
  DESKTOP_VNC_PORT,
  DESKTOP_WEBSOCKET_PATH,
  DESKTOP_WEBSOCKET_PORT,
} from './constants';

import type { RemoteDesktopSystem } from './types';
import type { DaemonDesktopResult } from '@factory/droid-sdk-core/protocol/daemon';

const SYSTEMCTL_QUERY_TIMEOUT_MS = 5_000;
const PORT_PROBE_TIMEOUT_MS = 1_000;
const MAX_LOGGED_STDERR_LENGTH = 200;

const nodeRemoteDesktopSystem: RemoteDesktopSystem = {
  run: (file, args, timeoutMs) =>
    new Promise((resolve) => {
      execFile(
        file,
        [...args],
        { timeout: timeoutMs },
        (error, stdout, stderr) => {
          const exitCode =
            error === null
              ? 0
              : typeof error.code === 'number'
                ? error.code
                : -1;
          resolve({ exitCode, stdout: String(stdout), stderr: String(stderr) });
        }
      );
    }),
  isExecutable: async (path) => {
    try {
      await access(path, fsConstants.X_OK);
      return true;
    } catch (error) {
      // Absent or not executable: this image has no desktop.
      if (
        isErrnoException(error) &&
        (error.code === 'ENOENT' || error.code === 'EACCES')
      ) {
        return false;
      }
      logWarn('[Desktop] Failed to check the desktop helper', {
        cause: error,
        path,
      });
      return false;
    }
  },
  canConnect: (host, port) =>
    new Promise((resolve) => {
      const socket = createConnection({ host, port });
      const finish = (connected: boolean) => {
        socket.destroy();
        resolve(connected);
      };
      socket.setTimeout(PORT_PROBE_TIMEOUT_MS, () => finish(false));
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    }),
  sleep: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    }),
  now: () => Date.now(),
};

const DESKTOP_ENDPOINT = {
  vncPort: DESKTOP_VNC_PORT,
  webSocketPort: DESKTOP_WEBSOCKET_PORT,
  webSocketPath: DESKTOP_WEBSOCKET_PATH,
} as const;

function runningResult(): DaemonDesktopResult {
  return { state: DaemonDesktopState.Running, ...DESKTOP_ENDPOINT };
}

function unavailableResult(
  reason: DaemonDesktopUnavailableReason
): DaemonDesktopResult {
  return {
    state: DaemonDesktopState.Unavailable,
    reason,
    ...DESKTOP_ENDPOINT,
  };
}

/**
 * The image's desktop install cannot change while the daemon runs, so each
 * host is checked once. Keyed by system so test hosts do not share results.
 */
const desktopSupportByHost = new WeakMap<
  RemoteDesktopSystem,
  Promise<boolean>
>();

async function checkHostDesktopSupport(
  system: RemoteDesktopSystem
): Promise<boolean> {
  if (!(await system.isExecutable(DESKTOP_HELPER_PATH))) return false;
  const loadState = await system.run(
    'systemctl',
    ['show', DESKTOP_SERVICE_UNIT, '--property=LoadState', '--value'],
    SYSTEMCTL_QUERY_TIMEOUT_MS
  );
  if (loadState.exitCode !== 0) {
    // systemd may not be reachable yet early in boot; ask again next time.
    desktopSupportByHost.delete(system);
    return false;
  }
  return loadState.stdout.trim() === 'loaded';
}

/**
 * True only on a Computer whose image installed both the desktop helper and
 * its systemd unit. A missing unit is the normal case everywhere else.
 */
export async function isRemoteDesktopSupported(
  machineType: MachineType,
  system: RemoteDesktopSystem = nodeRemoteDesktopSystem
): Promise<boolean> {
  if (machineType !== MachineType.Computer) return false;
  let supported = desktopSupportByHost.get(system);
  if (!supported) {
    supported = checkHostDesktopSupport(system);
    desktopSupportByHost.set(system, supported);
  }
  return supported;
}

export class RemoteDesktopController {
  private readonly machineType: MachineType;

  private readonly system: RemoteDesktopSystem;

  private ensureInFlight: Promise<DaemonDesktopResult> | null = null;

  constructor(
    machineType: MachineType,
    system: RemoteDesktopSystem = nodeRemoteDesktopSystem
  ) {
    this.machineType = machineType;
    this.system = system;
  }

  /** Reports whether the desktop accepts connections; never starts it. */
  async status(): Promise<DaemonDesktopResult> {
    if (!(await isRemoteDesktopSupported(this.machineType, this.system))) {
      return unavailableResult(DaemonDesktopUnavailableReason.NotSupported);
    }
    return (await this.system.canConnect(DESKTOP_HOST, DESKTOP_VNC_PORT))
      ? runningResult()
      : unavailableResult(DaemonDesktopUnavailableReason.NotRunning);
  }

  /**
   * Starts the desktop service unless VNC already accepts connections, then
   * waits for the port. Concurrent callers (several open tabs) share one
   * attempt.
   */
  ensure(): Promise<DaemonDesktopResult> {
    this.ensureInFlight ??= this.startAndWaitForPort().finally(() => {
      this.ensureInFlight = null;
    });
    return this.ensureInFlight;
  }

  private async startAndWaitForPort(): Promise<DaemonDesktopResult> {
    const startedAt = this.system.now();
    const deadline = startedAt + DESKTOP_ENSURE_TIMEOUT_MS;

    if (!(await isRemoteDesktopSupported(this.machineType, this.system))) {
      return unavailableResult(DaemonDesktopUnavailableReason.NotSupported);
    }

    if (await this.system.canConnect(DESKTOP_HOST, DESKTOP_VNC_PORT)) {
      return runningResult();
    }

    // A no-op when the unit is already active or still starting.
    logInfo('[Desktop] Starting remote desktop service');
    const start = await this.system.run(
      'sudo',
      ['-n', 'systemctl', 'start', DESKTOP_SERVICE_UNIT],
      Math.max(deadline - this.system.now(), 1)
    );
    if (start.exitCode !== 0) {
      logWarn('[Desktop] Failed to start remote desktop service', {
        failureReason: DaemonDesktopUnavailableReason.StartFailed,
        exitCode: start.exitCode,
        stderr: start.stderr.trim().slice(0, MAX_LOGGED_STDERR_LENGTH),
        durationMs: this.system.now() - startedAt,
      });
      return unavailableResult(DaemonDesktopUnavailableReason.StartFailed);
    }

    for (;;) {
      if (await this.system.canConnect(DESKTOP_HOST, DESKTOP_VNC_PORT)) {
        return runningResult();
      }
      const remainingMs = deadline - this.system.now();
      if (remainingMs <= 0) break;
      await this.system.sleep(
        Math.min(DESKTOP_PORT_POLL_INTERVAL_MS, remainingMs)
      );
    }

    logWarn('[Desktop] Remote desktop did not accept connections in time', {
      failureReason: DaemonDesktopUnavailableReason.Timeout,
      port: DESKTOP_VNC_PORT,
      durationMs: this.system.now() - startedAt,
    });
    return unavailableResult(DaemonDesktopUnavailableReason.Timeout);
  }
}
