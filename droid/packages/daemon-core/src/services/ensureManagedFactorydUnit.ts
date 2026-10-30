import { execFile, spawn } from 'child_process';
import { readFile } from 'fs/promises';
import { dirname } from 'path';

import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  buildFactorydCgroupBootstrap,
  canManageFactorydCgroups,
  FACTORYD_CGROUP_BOOTSTRAP_PATH,
  FactorydCgroupStatus,
  FactorydCgroupReason,
} from '@factory/runtime/shell';
import { isErrnoException } from '@factory/utils/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';

const FACTORYD_SERVICE_PATH = '/etc/systemd/system/factoryd.service';
let serviceOwnershipFailure: string | undefined;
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

/**
 * `[Service]` directives the daemon requires on managed computers, in the order
 * they should be inserted when absent.
 *
 * - `NotifyAccess=main` (was `all`): only the daemon's main PID may signal
 *   systemd, so a child can no longer emit `STOPPING=1`/`MAINPID=` and kill or
 *   hijack the daemon. Safe because the daemon now sends sd_notify natively
 *   from its main PID.
 * - `MemoryAccounting=yes` / `MemoryMin=512M`: reclaim-protect the daemon's
 *   working set under memory pressure.
 * - `MemoryHigh=infinity`: avoid throttling the daemon alongside memory-heavy
 *   workers before the hard memory limit is reached.
 * - `MemoryMax=85%` / `MemorySwapMax=50%`: keep daemon workers from exhausting
 *   the managed computer's memory and swap.
 * - `Delegate=yes`: allow the admitted bootstrap to manage child cgroups.
 * - `OOMPolicy=continue`: keep systemd from stopping the unit when a child
 *   process is killed by the memory limit.
 *
 * Keep in sync with the image's factoryd.service (the provider starts it).
 */
const REQUIRED_SERVICE_DIRECTIVES: ReadonlyArray<readonly [string, string]> = [
  ['NotifyAccess', 'main'],
  ['MemoryAccounting', 'yes'],
  ['MemoryMin', '512M'],
  ['MemoryHigh', 'infinity'],
  ['MemoryMax', '85%'],
  ['MemorySwapMax', '50%'],
  ['Delegate', 'yes'],
  ['OOMPolicy', 'continue'],
];

/**
 * Apply the required `[Service]` directives to a factoryd unit file, correcting
 * drifted values and inserting missing ones directly after the `[Service]`
 * header. Pure and idempotent: re-running on already-hardened content reports
 * `changed: false`. Returns the input unchanged if there is no `[Service]`
 * section (i.e. not a unit we recognize).
 */
function hardenFactorydUnit(content: string): {
  content: string;
  changed: boolean;
} {
  const lines = content.split('\n');
  const serviceHeaderIdx = lines.findIndex(
    (line) => line.trim() === '[Service]'
  );
  if (serviceHeaderIdx === -1) {
    return { content, changed: false };
  }

  let changed = false;
  const seen = new Set<string>();

  for (const [i, line] of lines.entries()) {
    const key = line.match(/^([A-Za-z]+)=/)?.[1];
    if (key === undefined) continue;
    const required = REQUIRED_SERVICE_DIRECTIVES.find(([k]) => k === key);
    if (required === undefined) continue;
    seen.add(key);
    const desired = `${key}=${required[1]}`;
    if (lines[i] !== desired) {
      lines[i] = desired;
      changed = true;
    }
  }

  const missing = REQUIRED_SERVICE_DIRECTIVES.filter(([k]) => !seen.has(k)).map(
    ([k, v]) => `${k}=${v}`
  );
  if (missing.length > 0) {
    lines.splice(serviceHeaderIdx + 1, 0, ...missing);
    changed = true;
  }

  return changed
    ? { content: lines.join('\n'), changed }
    : { content, changed };
}

function runSudo(args: string[], input?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('sudo', args, {
      stdio: [input === undefined ? 'ignore' : 'pipe', 'ignore', 'pipe'],
      timeout: 10_000,
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(0, 500);
    });
    child.stdin?.on('error', reject);
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new MetaError('sudo command failed', {
          code: code ?? -1,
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
      ['show', 'factoryd.service', '--property=MainPID', '--value'],
      {
        encoding: 'utf8',
        timeout: 500,
        killSignal: 'SIGKILL',
        maxBuffer: 1024,
      },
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
    // Retry transient first-start registration/query failures off readiness's
    // critical path, with three 500ms query timeouts and two 100ms waits.
    if (attempt < 2)
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 100);
      });
  }
  return false;
}

/**
 * Self-heal the factoryd systemd unit so it carries the hardening directives
 * (see REQUIRED_SERVICE_DIRECTIVES). Provisioning bakes these into new
 * computers; existing ones reach this via auto-update and rewrite their own
 * root-owned unit through passwordless sudo atomic publication + daemon-reload.
 *
 * Does not restart the unit, so live sessions are never interrupted:
 * `NotifyAccess` only gates already-sent readiness, and the resource limits
 * apply to the next natural (re)start. Best-effort: failures are logged,
 * never thrown.
 *
 * Also reconciles admitted workload birth placement for the next start; keep
 * this owner for gate changes even after all images include the hardening.
 */
export async function ensureManagedFactorydUnit(
  unitPath: string = FACTORYD_SERVICE_PATH,
  { cgroupIsolation = false }: { cgroupIsolation?: boolean } = {}
): Promise<void> {
  try {
    let current: string;
    try {
      current = await readFile(unitPath, 'utf8');
    } catch (error) {
      // A missing unit is expected off managed computers and in tests.
      if (isErrnoException(error) && error.code === 'ENOENT') return;
      throw error;
    }

    // This guards every write, including hardening and admission-off rollback.
    if (!(await isManagedFactorydServiceOwner())) return;

    const hardened = hardenFactorydUnit(current);
    let content = hardened.content;
    const execStarts = content
      .split('\n')
      .filter((line) => line.startsWith('ExecStart='));
    // Do not replace custom launchers, multi-command units or drop-in syntax.
    const knownExecStart =
      execStarts.length === 1 &&
      (execStarts[0] === STOCK_EXEC_START ||
        execStarts[0] === LEGACY_ISOLATED_EXEC_START ||
        execStarts[0] === REPORTED_ISOLATED_EXEC_START ||
        execStarts[0] === ISOLATED_EXEC_START);
    if (knownExecStart) {
      const admitted = cgroupIsolation && canManageFactorydCgroups();
      if (admitted) {
        const script = buildFactorydCgroupBootstrap();
        let installed: string | undefined;
        try {
          installed = await readFile(FACTORYD_CGROUP_BOOTSTRAP_PATH, 'utf8');
        } catch (error) {
          if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
          logWarn('Factoryd cgroup bootstrap not yet installed');
        }
        if (installed !== script) {
          // Publish the complete root-owned script before referencing it in the
          // unit; a running shell never reads a partially overwritten version.
          await publishManagedFile(
            FACTORYD_CGROUP_BOOTSTRAP_PATH,
            script,
            '0644'
          );
        }
      }
      content = content.replace(
        execStarts[0]!,
        admitted ? ISOLATED_EXEC_START : STOCK_EXEC_START
      );
    }
    if (content === current) return;

    await publishManagedFile(unitPath, content, `--reference=${unitPath}`);
    await runSudo(['systemctl', 'daemon-reload']);
    logInfo('Hardened factoryd systemd unit', { path: unitPath });
  } catch (error) {
    logException(error, 'Failed to harden factoryd systemd unit', {
      path: unitPath,
    });
  }
}
