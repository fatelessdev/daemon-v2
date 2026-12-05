import { execFile, spawn } from 'child_process';
import { access } from 'fs/promises';
import { dirname } from 'path';

import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  buildFactorydCgroupBootstrap,
  canManageFactorydCgroups,
  FACTORYD_CGROUP_BOOTSTRAP_PATH,
  FactorydCgroupReason,
  FactorydCgroupStatus,
  isFactorydCgroupBootstrapLaunch,
  resolveFactorydCgroupReserveBytes,
} from '@factory/runtime/shell';
import { isErrnoException } from '@factory/utils/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { readOptionalFile } from '../utils/read-optional-file';
import { FactorydStartOutcome } from './enums';

const FACTORYD_SERVICE = 'factoryd.service';
const FACTORYD_SERVICE_PATH = `/etc/systemd/system/${FACTORYD_SERVICE}`;
const MANAGED_DROP_IN_NAME = '10-factory-managed.conf';
const SESSION_BUS_SERVICE = 'factory-session-bus.service';
const SESSION_BUS_SERVICE_PATH = `/etc/systemd/system/${SESSION_BUS_SERVICE}`;
const SESSION_BUS_DAEMON_PATH = '/usr/bin/dbus-daemon';
const SESSION_BUS_RUNTIME_DIRECTORY = 'factory-session-bus';
const SESSION_BUS_ADDRESS = `unix:path=/run/${SESSION_BUS_RUNTIME_DIRECTORY}/bus`;

/**
 * The complete {@link SESSION_BUS_SERVICE} unit file. The base image ships this
 * exact content, and the managed self-heal publishes it to computers created
 * before it.
 */
const SESSION_BUS_UNIT = `[Unit]
Description=Factory session D-Bus for tool processes
Documentation=man:dbus-daemon(1)
# factoryd's managed drop-in starts this bus, and PartOf restarts and stops it
# with factoryd. The bus also restarts on its own after a crash, so factoryd
# and the bus agree on the address only because it is a constant; changing it
# needs its own migration.
PartOf=${FACTORYD_SERVICE}

# factoryd exports this bus's address to every tool process. Without one, each
# libdbus client (Chrome, xdg-open) autolaunches its own dbus-daemon, which
# outlives the tool call that started it. The remote desktop runs its own
# session bus for Xfce.
[Service]
Type=notify
NotifyAccess=main
User=factory-user
Group=factory-user
RuntimeDirectory=${SESSION_BUS_RUNTIME_DIRECTORY}
RuntimeDirectoryMode=0700
# Services the bus activates run in this unit, outside factoryd's tool cgroup,
# so the unit caps their memory and an OOM kill ends only the offending process.
MemoryMax=512M
MemorySwapMax=0
OOMPolicy=continue
# A service the bus activates gets the bus's environment, not its caller's, so
# a GUI service (Thunar, activated for org.freedesktop.FileManager1) opens the
# remote desktop's display only if the bus carries it.
Environment=DISPLAY=:1
ExecStart=${SESSION_BUS_DAEMON_PATH} --session --address=${SESSION_BUS_ADDRESS} --nofork --nopidfile --syslog-only
Restart=always
RestartSec=1
`;

const STOCK_EXEC_START =
  'ExecStart=/usr/local/bin/droid daemon --remote-access';
const LEGACY_ISOLATED_EXEC_START = `ExecStart=/bin/sh -c "if [ -r ${FACTORYD_CGROUP_BOOTSTRAP_PATH} ]; then exec /bin/sh ${FACTORYD_CGROUP_BOOTSTRAP_PATH} /usr/local/bin/droid daemon --remote-access; else exec /usr/local/bin/droid daemon --remote-access; fi"`;
const REPORTED_ISOLATED_EXEC_START = LEGACY_ISOLATED_EXEC_START.replace(
  'else exec ',
  `else export FACTORY_DAEMON_CGROUP_STATUS=${FactorydCgroupStatus.Fallback} FACTORY_DAEMON_CGROUP_REASON=${FactorydCgroupReason.BootstrapUnavailable}; exec `
);
const ISOLATED_EXEC_START = REPORTED_ISOLATED_EXEC_START.replace(
  `if [ -r ${FACTORYD_CGROUP_BOOTSTRAP_PATH} ]; then`,
  `if [ -r ${FACTORYD_CGROUP_BOOTSTRAP_PATH} ] && [ -s ${FACTORYD_CGROUP_BOOTSTRAP_PATH} ] && /bin/sh -n ${FACTORYD_CGROUP_BOOTSTRAP_PATH} 2>/dev/null; then`
);
const KNOWN_EXEC_STARTS: readonly string[] = [
  STOCK_EXEC_START,
  LEGACY_ISOLATED_EXEC_START,
  REPORTED_ISOLATED_EXEC_START,
  ISOLATED_EXEC_START,
];

/**
 * `systemctl show -p ExecStart --value` prints the command systemd has
 * loaded, after every drop-in, as
 * `{ path=<argv0> ; argv[]=<argv joined by spaces> ; ... }`. The bootstrap
 * script has no quotes or escapes, so its one `-c` argument prints verbatim,
 * and the trailing ` ; ` ends `argv[]`.
 */
const ISOLATED_EXEC_START_LOADED = `{ path=/bin/sh ; argv[]=/bin/sh -c ${ISOLATED_EXEC_START.slice('ExecStart=/bin/sh -c "'.length, -1)} ; `;

/**
 * The drop-in that carries every value the daemon manages on factoryd's unit.
 * systemd parses it after the main unit file, so its single-value directives
 * and `Environment=` assignments supersede the main file's in any quoting or
 * escaping. `EnvironmentFile=` values and drop-ins that sort later, such as
 * `20-local.conf`, still override it. `Wants=` and `After=` accumulate
 * across files, so an empty assignment elsewhere keeps the bus dependency.
 *
 * - `NotifyAccess=main` (was `all`): only the daemon's main PID may signal
 *   systemd, so a child can no longer emit `STOPPING=1`/`MAINPID=` and kill or
 *   hijack the daemon. Safe because the daemon now sends sd_notify natively
 *   from its main PID.
 * - `MemoryAccounting=yes` / `MemoryMin=<reserve>`: reclaim-protect the
 *   daemon's working set under host memory pressure. A descendant's effective
 *   memory.min is capped by its ancestors', so the unit must protect at least
 *   the daemon leaf's reserve; both come from one resolved value.
 * - `MemoryHigh=infinity`: avoid throttling the daemon alongside memory-heavy
 *   workers before the hard memory limit is reached.
 * - `MemoryMax=85%` / `MemorySwapMax=50%`: keep daemon workers from exhausting
 *   the managed computer's memory and swap.
 * - `Delegate=yes`: allow the admitted bootstrap to manage child cgroups.
 * - `OOMPolicy=continue`: keep systemd from stopping the unit when a child
 *   process is killed by the memory limit.
 * - `Restart=always` / `RestartSec=1`: an idle auto-update exits 0 and
 *   relies on systemd to start the updated binary. E2B computers created
 *   before 2026-06-30 still say `Restart=on-failure` in the main unit, which
 *   left factoryd stopped after every such update until the next wake.
 * - With `sessionBus`, factoryd wants and orders after the session bus and
 *   gives its address to every tool process. Without dbus-daemon this file
 *   carries no bus lines and the bus unit is not published. An address the
 *   operator set and a bus unit already on disk stay as they are.
 *
 * The base image ships this file rendered with the default reserve and the
 * session bus, so a fresh computer's first start needs no rewrite.
 */
function renderManagedDropIn({
  reserveBytes,
  sessionBus,
}: {
  reserveBytes: number;
  sessionBus: boolean;
}): string {
  return [
    '# Written by droid daemon, which overwrites any edit. Put overrides in a',
    '# drop-in that sorts after this one, such as 20-local.conf.',
    ...(sessionBus
      ? [
          '[Unit]',
          `Wants=${SESSION_BUS_SERVICE}`,
          `After=${SESSION_BUS_SERVICE}`,
          '',
        ]
      : []),
    '[Service]',
    'NotifyAccess=main',
    'MemoryAccounting=yes',
    `MemoryMin=${reserveBytes}`,
    'MemoryHigh=infinity',
    'MemoryMax=85%',
    'MemorySwapMax=50%',
    'Delegate=yes',
    'OOMPolicy=continue',
    'Restart=always',
    'RestartSec=1',
    ...(sessionBus
      ? [`Environment=DBUS_SESSION_BUS_ADDRESS=${SESSION_BUS_ADDRESS}`]
      : []),
    '',
  ].join('\n');
}

/**
 * `current` with its one recognized `ExecStart` set to the bootstrap when
 * `admitted`, the stock command otherwise; this is the only edit the self-heal
 * makes to the main unit file. Custom launchers, resets, and multi-command
 * units keep their command.
 *
 * `bootstrap` is true only when the rendered main file names the bootstrap,
 * which must be installed before the unit is published; whether systemd will
 * run it is read from systemd after the reload.
 */
function renderFactorydExecStart(
  current: string,
  admitted: boolean
): { unit: string; bootstrap: boolean } {
  const lines = current.split('\n');
  const [execStart, ...otherExecStarts] = lines.filter((line) =>
    line.startsWith('ExecStart=')
  );
  if (
    execStart === undefined ||
    otherExecStarts.length > 0 ||
    !KNOWN_EXEC_STARTS.includes(execStart)
  )
    return { unit: current, bootstrap: false };
  lines[lines.indexOf(execStart)] = admitted
    ? ISOLATED_EXEC_START
    : STOCK_EXEC_START;
  return { unit: lines.join('\n'), bootstrap: admitted };
}

const SYSTEMCTL_SHOW_OPTIONS = {
  encoding: 'utf8',
  timeout: 500,
  killSignal: 'SIGKILL',
} as const;
let serviceOwnershipFailure: string | undefined;

function isMissing(error: unknown): boolean {
  return isErrnoException(error) && error.code === 'ENOENT';
}

async function hasSessionBusDaemon(): Promise<boolean> {
  try {
    await access(SESSION_BUS_DAEMON_PATH);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

function runSudo(args: string[], input?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('sudo', args, {
      stdio: [input === undefined ? 'ignore' : 'pipe', 'ignore', 'pipe'],
      timeout: 10_000,
      // SIGTERM stays systemd's: relaunchManagedFactoryd reads it as the
      // accepted restart's stop.
      killSignal: 'SIGKILL',
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(0, 500);
    });
    child.stdin?.on('error', reject);
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new MetaError('sudo command failed', {
          code: code ?? -1,
          signal,
          reason: stderr.slice(0, 500),
        })
      );
    });
    if (input !== undefined) {
      child.stdin?.end(input);
    }
  });
}

async function publishManagedFile(
  filePath: string,
  content: string,
  mode: string
): Promise<void> {
  const stagedPath = `${filePath}.next`;
  // Keep incomplete bytes private even when the existing unit is mode 0600.
  await runSudo(['install', '-m', '0600', '/dev/null', stagedPath]);
  await runSudo(['tee', stagedPath], content);
  await runSudo(['chmod', mode, stagedPath]);
  // GNU sync with a path (without -f) fsyncs that file, not the filesystem.
  // Persist complete bytes before rename, then persist the directory entry.
  await runSudo(['sync', stagedPath]);
  await runSudo(['mv', stagedPath, filePath]);
  await runSudo(['sync', dirname(filePath)]);
}

function readManagedFactorydMainPid(): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      'systemctl',
      ['show', FACTORYD_SERVICE, '--property=MainPID', '--value'],
      SYSTEMCTL_SHOW_OPTIONS,
      (error, stdout) => {
        const value = stdout.trim();
        if (error || !/^[1-9]\d*$/.test(value)) {
          const reason = error
            ? (getErrorCode(error) ?? 'query-failed')
            : 'invalid-main-pid';
          if (serviceOwnershipFailure !== reason)
            logWarn('Factoryd service ownership unavailable', { reason });
          serviceOwnershipFailure = reason;
          resolve(undefined);
          return;
        }
        serviceOwnershipFailure = undefined;
        resolve(value);
      }
    );
  });
}

async function isManagedFactorydServiceOwner(): Promise<boolean> {
  // A computer machine type or inherited service environment does not make a
  // second daemon the unit owner. Query systemd's actual main PID instead.
  for (let attempt = 0; attempt < 3; attempt++) {
    const mainPid = await readManagedFactorydMainPid();
    if (mainPid !== undefined) return mainPid === String(process.pid);
    // Retry transient first-start registration/query failures, with three
    // 500ms query timeouts and two 100ms waits.
    if (attempt < 2)
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 100);
      });
  }
  return false;
}

/**
 * Whether systemd's loaded configuration is behind the files on disk: one of
 * `units` (factoryd first) is older than its unit files, or factoryd has not
 * loaded `dropInPath`. The first drop-in created for a unit can stay unloaded
 * while systemd reports `NeedDaemonReload=no`. Undefined when the query
 * fails or its output is incomplete, which authorizes nothing.
 */
function readNeedsReload(
  units: readonly string[],
  dropInPath: string
): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    execFile(
      'systemctl',
      ['show', ...units, '--property=NeedDaemonReload,DropInPaths'],
      SYSTEMCTL_SHOW_OPTIONS,
      (error, stdout) => {
        // systemctl prints one block per unit, in argument order.
        const blocks = (error ? '' : stdout.trim())
          .split('\n\n')
          .map((block) => {
            const lines = block.split('\n');
            return (name: string) =>
              lines
                .find((line) => line.startsWith(`${name}=`))
                ?.slice(name.length + 1);
          });
        const needsReload = blocks.map((property) =>
          property('NeedDaemonReload')
        );
        const dropIns = blocks[0]?.('DropInPaths');
        if (
          blocks.length === units.length &&
          dropIns !== undefined &&
          !needsReload.includes(undefined)
        ) {
          resolve(
            needsReload.includes('yes') ||
              !dropIns.split(' ').includes(dropInPath)
          );
          return;
        }
        logWarn('Factoryd unit state unavailable', {
          reason: error
            ? (getErrorCode(error) ?? 'query-failed')
            : 'invalid-output',
        });
        resolve(undefined);
      }
    );
  });
}

/**
 * Whether the factoryd command systemd has loaded, after every drop-in, is
 * {@link ISOLATED_EXEC_START}. A drop-in that resets `ExecStart` supersedes
 * the main unit file, and only this command reports a placement status on
 * every branch. False when the query fails, which authorizes nothing.
 */
function isIsolatedExecStartLoaded(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      'systemctl',
      ['show', FACTORYD_SERVICE, '--property=ExecStart', '--value'],
      SYSTEMCTL_SHOW_OPTIONS,
      (error, stdout) => {
        if (error)
          logWarn('Factoryd loaded command unavailable', {
            reason: getErrorCode(error) ?? 'query-failed',
          });
        resolve(!error && stdout.startsWith(ISOLATED_EXEC_START_LOADED));
      }
    );
  });
}

/**
 * Self-heal factoryd's systemd configuration through the files the daemon
 * owns: the managed drop-in ({@link renderManagedDropIn}), the session bus unit
 * where dbus-daemon is installed, and the admitted birth-placement bootstrap.
 * The main unit file is edited only by {@link renderFactorydExecStart}; every
 * other line in it is the operator's. Existing computers reach this via
 * auto-update and publish their root-owned files through passwordless sudo
 * atomic publication. A daemon-reload follows whenever systemd has not loaded
 * what is on disk, so a file published by a pass that failed before reloading
 * is loaded by the next pass.
 *
 * systemd applies resource-limit changes to the running cgroups during the
 * daemon-reload; environment and `ExecStart` changes take effect at the
 * affected service's next start. An admitted pass in a daemon that systemd
 * launched without the bootstrap, when the command systemd has loaded after
 * every drop-in is the bootstrap, resolves {@link FactorydStartOutcome.Relaunch}:
 * that start should be brought forward with {@link relaunchManagedFactoryd}.
 * The pass never restarts factoryd itself, because it outlives the daemon's
 * lifetime. Every other pass resolves {@link FactorydStartOutcome.Serve}.
 * Best-effort: failures are logged, never thrown.
 *
 * Also reconciles admitted workload birth placement for the next start; keep
 * this owner for gate changes even after all images include the hardening.
 */
export async function ensureManagedFactorydUnit(
  unitPath: string = FACTORYD_SERVICE_PATH,
  {
    cgroupIsolation = false,
    reserveOverride,
  }: {
    cgroupIsolation?: boolean;
    reserveOverride?: string;
  } = {}
): Promise<FactorydStartOutcome> {
  try {
    const current = await readOptionalFile(unitPath);
    // A missing unit is expected off managed computers and in tests.
    if (current === null) return FactorydStartOutcome.Serve;

    // This guards every write, including hardening and admission-off rollback.
    if (!(await isManagedFactorydServiceOwner()))
      return FactorydStartOutcome.Serve;

    const sessionBus = await hasSessionBusDaemon();
    const { unit, bootstrap } = renderFactorydExecStart(
      current,
      cgroupIsolation && canManageFactorydCgroups()
    );
    const dropInPath = `${unitPath}.d/${MANAGED_DROP_IN_NAME}`;
    const dropIn = renderManagedDropIn({
      reserveBytes: resolveFactorydCgroupReserveBytes(reserveOverride),
      sessionBus,
    });
    // Publish each complete root-owned file before the unit that references
    // it; a running shell never reads a partially overwritten bootstrap.
    if (bootstrap) {
      const script = buildFactorydCgroupBootstrap();
      const installed = await readOptionalFile(FACTORYD_CGROUP_BOOTSTRAP_PATH);
      if (installed === null)
        logWarn('Factoryd cgroup bootstrap not yet installed');
      if (installed !== script)
        await publishManagedFile(
          FACTORYD_CGROUP_BOOTSTRAP_PATH,
          script,
          '0644'
        );
    }
    if (
      sessionBus &&
      (await readOptionalFile(SESSION_BUS_SERVICE_PATH)) !== SESSION_BUS_UNIT
    )
      await publishManagedFile(
        SESSION_BUS_SERVICE_PATH,
        SESSION_BUS_UNIT,
        '0644'
      );
    if ((await readOptionalFile(dropInPath)) !== dropIn) {
      await runSudo(['install', '-d', '-m', '0755', dirname(dropInPath)]);
      await publishManagedFile(dropInPath, dropIn, '0644');
    }
    if (unit !== current)
      await publishManagedFile(unitPath, unit, `--reference=${unitPath}`);

    // Reload from systemd's state rather than from this pass's publication: a
    // pass can fail after publishing and before reloading.
    const needsReload = await readNeedsReload(
      sessionBus ? [FACTORYD_SERVICE, SESSION_BUS_SERVICE] : [FACTORYD_SERVICE],
      dropInPath
    );
    // Without a known reload, systemd may still hold the stock ExecStart, and
    // relaunching into it would relaunch again on every start.
    if (needsReload === undefined) return FactorydStartOutcome.Serve;
    if (needsReload) {
      await runSudo(['systemctl', 'daemon-reload']);
      logInfo('Reconciled factoryd systemd units', { path: unitPath });
    }
    if (!bootstrap || isFactorydCgroupBootstrapLaunch())
      return FactorydStartOutcome.Serve;
    // The main file's command is the loaded one only until a later drop-in
    // resets it; a relaunch into any other command reports no status and would
    // relaunch again on every start.
    return (await isIsolatedExecStartLoaded())
      ? FactorydStartOutcome.Relaunch
      : FactorydStartOutcome.Serve;
  } catch (error) {
    logException(error, 'Failed to reconcile factoryd systemd units', {
      path: unitPath,
    });
    return FactorydStartOutcome.Serve;
  }
}

/**
 * Queue one factoryd restart, into the bootstrap a unit pass resolved
 * {@link FactorydStartOutcome.Relaunch} for. Resolves Relaunch once systemd
 * accepted the request, and the caller must open no transport; Serve when it
 * failed, since no replacement is coming. systemd merges the restart into a
 * pending start job, so a client blocked on `systemctl start` returns when the
 * relaunched daemon reports ready. The session bus restarts with factoryd
 * through `PartOf` and is never restarted here.
 */
export async function relaunchManagedFactoryd(): Promise<FactorydStartOutcome> {
  try {
    await runSudo(['systemctl', 'restart', '--no-block', FACTORYD_SERVICE]);
  } catch (error) {
    // The accepted restart's stop signals factoryd's whole control group,
    // this request included, often before the request exits.
    if (!(error instanceof MetaError && error.metadata?.signal === 'SIGTERM')) {
      logException(error, 'Failed to relaunch factoryd');
      return FactorydStartOutcome.Serve;
    }
  }
  logInfo('Relaunching factoryd into its birth-placement bootstrap');
  return FactorydStartOutcome.Relaunch;
}
