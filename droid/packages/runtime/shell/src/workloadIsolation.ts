import {
  accessSync,
  closeSync,
  constants,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';

import { ComputerProviderType } from '@factory/common/api/v0/computers';
import { MachineType } from '@factory/droid-sdk-core/protocol/daemon';
import { EnvironmentVariable } from '@factory/environment';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  getProcessEnvironment,
  getProcessEnvironmentVariable,
  setProcessEnvironmentVariable,
} from '@factory/utils/environment';
import {
  getErrorCode,
  isMissingPathError,
} from '@factory/utils/errors/errorCode';
import { formatShellCommand } from '@factory/utils/git';
import { isOpenComputeProviderType } from '@factory/utils/opencompute';

import {
  FACTORYD_CGROUP_LIMITS_ARGUMENT,
  FACTORYD_CGROUP_MEMORY_RESERVE_BYTES,
  FACTORYD_CGROUP_MEMORY_RESERVE_FLOOR_BYTES,
  FACTORYD_CGROUP_ROOT,
  FACTORYD_CGROUP_TOOLS_SWAP_BYTES,
  FACTORYD_CGROUP_WRITE_BYTES_PER_SECOND,
  FACTORYD_CGROUP_PROBE_ARGUMENT,
  FACTORYD_CGROUP_SUPPORT_TOKEN,
  FACTORYD_MEMORY_GUARD_ENV,
  FACTORYD_MEMORY_GUARD_FLOOR_BYTES,
  FACTORYD_MEMORY_GUARD_HORIZON_MS,
  FACTORYD_MEMORY_GUARD_INTERVAL_MS,
} from './constants';
import {
  ExecutableProbeStatus,
  FactorydCgroupStatus,
  FactorydCgroupReason,
  FactorydToolsIsolation,
} from './enums';

import type {
  ExecutableProbeResult,
  FactorydCgroupRuntimeConfig,
  FactorydMemoryGuardOptions,
  FactorydToolsIsolationOptions,
  FactorydWorkload,
  WorkloadSpawnOptions,
} from './types';

let runtimeConfig: Readonly<FactorydCgroupRuntimeConfig> = {};
let workloadPlacementFailure: string | undefined;
/**
 * Makes a tool the kernel's, or the memory guard's, first OOM victim. The
 * maximum, because going below a score the runtime set needs privilege:
 * Kubernetes gives every process of a Burstable pod a positive score (871 on
 * OpenCompute's Kata Computers), and a lower write fails, leaving the tool
 * level with the daemon.
 */
const WORKLOAD_OOM_SCORE_ADJ = `{ printf "1000\\n" > '/proc/self/oom_score_adj'; } 2>/dev/null || :`;
const TOOLS_MEMORY_EVENT_KEYS: readonly string[] = [
  'high',
  'max',
  'oom',
  'oom_kill',
];

/** Seed from the host application's environment composition root. */
export function setFactorydCgroupRuntimeConfig(
  config: FactorydCgroupRuntimeConfig
): void {
  runtimeConfig = { ...config };
  workloadPlacementFailure = undefined;
}

/** The isolation a Computer's host-verified provider admits, if any. */
export function resolveFactorydToolsIsolation({
  providerType,
  machineType,
  gateEnabled,
  override,
}: FactorydToolsIsolationOptions): FactorydToolsIsolation | undefined {
  if (
    process.platform !== 'linux' ||
    machineType !== MachineType.Computer ||
    override === '0' ||
    (override !== '1' && !gateEnabled)
  )
    return undefined;
  if (providerType === ComputerProviderType.E2B)
    return FactorydToolsIsolation.Cgroup;
  if (isOpenComputeProviderType(providerType))
    return FactorydToolsIsolation.Guard;
  return undefined;
}

function shellQuote(value: string): string {
  return formatShellCommand([value]);
}

/** A filesystem probe, never an inference from FACTORY_MACHINE_TYPE. */
export function canManageFactorydCgroups(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const membership = readFileSync('/proc/self/cgroup', 'utf8').trim();
    if (
      !/^0::\/system\.slice\/factoryd\.service(?:\/daemon)?$/.test(membership)
    )
      return false;
    if (readFileSync('/proc/1/comm', 'utf8').trim() !== 'systemd') return false;
    const controllers = readFileSync(
      `${FACTORYD_CGROUP_ROOT}/cgroup.controllers`,
      'utf8'
    ).split(/\s+/);
    if (
      !['memory', 'io', 'cpu'].every((controller) =>
        controllers.includes(controller)
      )
    )
      return false;
    accessSync(
      `${FACTORYD_CGROUP_ROOT}/cgroup.subtree_control`,
      constants.W_OK
    );
    accessSync(`${FACTORYD_CGROUP_ROOT}/cgroup.procs`, constants.W_OK);
    return true;
  } catch (error) {
    logWarn('Factoryd cgroup capability unavailable', {
      reason: getErrorCode(error) ?? 'unknown',
    });
    return false;
  }
}

/**
 * The daemon reserve for this host: the daemon leaf's memory.min and the unit's
 * MemoryMin. `FACTORY_DAEMON_CGROUP_RESERVE_BYTES` overrides it for a host whose
 * daemon carries far more sessions than a computer's. It is not derived from
 * the measured daemon footprint: that reserve would grow with daemon leaks,
 * silently shrink tools, and still be one restart stale.
 */
export function resolveFactorydCgroupReserveBytes(
  override: string | undefined
): number {
  const bytes = /^[1-9]\d*$/.test(override ?? '') ? Number(override) : 0;
  return Number.isSafeInteger(bytes) &&
    bytes >= FACTORYD_CGROUP_MEMORY_RESERVE_FLOOR_BYTES
    ? bytes
    : FACTORYD_CGROUP_MEMORY_RESERVE_BYTES;
}

/**
 * The bootstrap's only source of limits. It asks the binary it is about to exec,
 * so a changed value applies at the restart that installs that binary.
 */
export function formatFactorydCgroupLimits(
  reserveOverride: string | undefined
): string {
  return `reserve=${resolveFactorydCgroupReserveBytes(reserveOverride)} swap=${FACTORYD_CGROUP_TOOLS_SWAP_BYTES} wbps=${FACTORYD_CGROUP_WRITE_BYTES_PER_SECOND}`;
}

/**
 * Runs as the unit's main shell, not a child of the already-started daemon.
 * Do not add `set -e`: even failed rollback must reach the final exec.
 */
export function buildFactorydCgroupBootstrap(): string {
  return [
    '#!/bin/sh',
    '# Managed by factoryd. SBX-1542 / G (1G-Hmax).',
    `cg=${shellQuote(FACTORYD_CGROUP_ROOT)}`,
    "proc='/proc'",
    "sysblock='/sys/dev/block'",
    `export FACTORY_DAEMON_CGROUP_STATUS=${FactorydCgroupStatus.Disabled}`,
    `reason=${FactorydCgroupReason.Disabled}; moved=0; enabled=0; created_daemon=0; created_tools=0; device=`,
    'setup() {',
    `  reason=${FactorydCgroupReason.Disabled}`,
    `  [ "\${FACTORY_DAEMON_CGROUP_ISOLATION-}" != 0 ] || return 1`,
    `  reason=${FactorydCgroupReason.BinaryCapability}`,
    // Old binaries reject these unknown options without starting a daemon.
    `  [ "$(/usr/bin/timeout -k 1 5 "$1" daemon ${FACTORYD_CGROUP_PROBE_ARGUMENT} 2>/dev/null)" = ${shellQuote(FACTORYD_CGROUP_SUPPORT_TOKEN)} ] || return 1`,
    `  limits=$(/usr/bin/timeout -k 1 5 "$1" daemon ${FACTORYD_CGROUP_LIMITS_ARGUMENT} 2>/dev/null) || return 1`,
    `  reserve=\${limits#reserve=}; swap=\${reserve#* swap=}; wbps=\${swap#* wbps=}; reserve=\${reserve%% *}; swap=\${swap%% *}`,
    '  [ "$limits" = "reserve=$reserve swap=$swap wbps=$wbps" ] || return 1',
    // A leading zero would make shell arithmetic read the value as octal.
    `  for limit in "$reserve" "$swap" "$wbps"; do case "$limit" in ""|0*|*[!0-9]*) return 1;; esac; [ "$limit" -le ${Number.MAX_SAFE_INTEGER} ] || return 1; done`,
    `  reason=${FactorydCgroupReason.Capability}`,
    '  IFS= read -r membership < "$proc/self/cgroup" || return 1',
    '  [ "$membership" = "0::/system.slice/factoryd.service" ] || return 1',
    '  IFS= read -r init < "$proc/1/comm" || return 1',
    '  [ "$init" = systemd ] || return 1',
    '  [ -w "$cg/cgroup.procs" ] && [ -w "$cg/cgroup.subtree_control" ] || return 1',
    '  IFS= read -r controllers < "$cg/cgroup.controllers" || return 1',
    '  for controller in memory cpu io; do case " $controllers " in *" $controller "*) ;; *) return 1;; esac; done',
    // We only roll back controllers and leaves that this invocation owns.
    '  IFS= read -r subtree < "$cg/cgroup.subtree_control"; [ -z "$subtree" ] || return 1',
    '  [ ! -e "$cg/daemon" ] && [ ! -e "$cg/tools" ] || return 1',
    '  while IFS= read -r pid; do [ "$pid" = "$$" ] || return 1; done < "$cg/cgroup.procs"',
    `  reason=${FactorydCgroupReason.MemoryBudget}`,
    '  IFS= read -r parent_max < "$cg/memory.max" || return 1',
    '  case "$parent_max" in ""|*[!0-9]*) return 1;; esac',
    '  [ "$parent_max" -gt "$((reserve * 2))" ] || return 1',
    '  tools_max=$((parent_max - reserve))',
    `  reason=${FactorydCgroupReason.BlockDevice}`,
    '  while read -r id parent candidate root mountpoint rest; do [ "$mountpoint" = / ] && device=$candidate; done < "$proc/self/mountinfo"',
    '  case "$device" in ""|*[!0-9:]*) return 1;; esac',
    '  device_path=$(readlink -f "$sysblock/$device") || return 1',
    '  [ -r "$device_path/dev" ] || return 1',
    `  if [ -r "$device_path/partition" ]; then device_path=\${device_path%/*}; IFS= read -r device < "$device_path/dev" || return 1; fi`,
    '  [ ! -d "$device_path/dm" ] || return 1',
    '  [ ! -d "$device_path/md" ] || return 1',
    '  case "$device" in ""|*[!0-9:]*) return 1;; esac',
    // G was measured with only a root-filesystem swapfile. Do not guess on
    // LVM/overlay/other devices or silently omit throttling an extra swap disk.
    '  swapfiles=0',
    '  while read -r file type size used priority; do',
    '    [ "$file" = Filename ] && continue',
    '    [ "$file" = /swapfile ] && [ "$type" = file ] || return 1',
    '    swapfiles=$((swapfiles + 1))',
    '  done < "$proc/swaps"',
    '  [ "$swapfiles" = 1 ] || return 1',
    '  [ "$(stat -c %d /)" = "$(stat -c %d /swapfile)" ] || return 1',
    `  reason=${FactorydCgroupReason.PlacementWrite}`,
    '  mkdir "$cg/daemon" || return 1; created_daemon=1',
    '  mkdir "$cg/tools" || return 1; created_tools=1',
    '  printf "%s\\n" "$$" > "$cg/daemon/cgroup.procs" || return 1; moved=1',
    '  enabled=1; printf "%s\\n" "+memory +cpu +io" > "$cg/cgroup.subtree_control" || return 1',
    `  reason=${FactorydCgroupReason.LimitWrite}`,
    '  printf "%s\\n" "$reserve" > "$cg/daemon/memory.min" || return 1',
    '  printf "0\\n" > "$cg/daemon/memory.swap.max" || return 1',
    '  printf "0\\n" > "$cg/tools/memory.min" || return 1',
    '  printf "0\\n" > "$cg/tools/memory.low" || return 1',
    '  printf "%s\\n" "$tools_max" > "$cg/tools/memory.max" || return 1',
    '  printf "%s\\n" "$tools_max" > "$cg/tools/memory.high" || return 1',
    '  printf "%s\\n" "$swap" > "$cg/tools/memory.swap.max" || return 1',
    '  printf "%s wbps=%s\\n" "$device" "$wbps" > "$cg/tools/io.max" || return 1',
    `  export FACTORY_DAEMON_CGROUP_STATUS=${FactorydCgroupStatus.Active}`,
    `  reason=${FactorydCgroupReason.Ready}`,
    '}',
    'rollback() {',
    '  rollback_failed=0',
    '  if [ "$enabled" = 1 ]; then',
    '    printf "0\\n" > "$cg/daemon/memory.min" || rollback_failed=1',
    '    printf "max\\n" > "$cg/daemon/memory.swap.max" || rollback_failed=1',
    '    for knob in memory.max memory.high memory.swap.max; do printf "max\\n" > "$cg/tools/$knob" || rollback_failed=1; done',
    '    printf "%s wbps=max\\n" "$device" > "$cg/tools/io.max" || rollback_failed=1',
    '    printf "%s\\n" "-memory -cpu -io" > "$cg/cgroup.subtree_control" || rollback_failed=1',
    '  fi',
    '  if [ "$moved" = 1 ]; then printf "%s\\n" "$$" > "$cg/cgroup.procs" || rollback_failed=1; fi',
    '  [ "$created_tools" = 0 ] || rmdir "$cg/tools" || rollback_failed=1',
    '  [ "$created_daemon" = 0 ] || rmdir "$cg/daemon" || rollback_failed=1',
    `  export FACTORY_DAEMON_CGROUP_STATUS=${FactorydCgroupStatus.Fallback}`,
    `  [ "$rollback_failed" = 0 ] || export FACTORY_DAEMON_CGROUP_STATUS=${FactorydCgroupStatus.Degraded}`,
    '}',
    'if setup "$@" 2>/dev/null; then :; else rollback 2>/dev/null; fi',
    'export FACTORY_DAEMON_CGROUP_REASON=$reason',
    'printf "factoryd cgroup placement: %s (%s)\\n" "$FACTORY_DAEMON_CGROUP_STATUS" "$reason" >&2',
    'exec "$@"',
    '',
  ].join('\n');
}

/**
 * Whether this process came through factoryd's bootstrap `ExecStart`, whose
 * every branch reports a placement status; the stock command reports none.
 */
export function isFactorydCgroupBootstrapLaunch(): boolean {
  return Boolean(runtimeConfig.status);
}

export function isFactorydWorkloadRoutingActive(): boolean {
  if (
    process.platform !== 'linux' ||
    runtimeConfig.status !== FactorydCgroupStatus.Active
  )
    return false;
  try {
    // Routing remains enabled until restart even if rollout admission changes.
    // Otherwise fresh tools would contaminate the no-swap daemon leaf.
    return (
      readFileSync('/proc/self/cgroup', 'utf8').trim() ===
      '0::/system.slice/factoryd.service/daemon'
    );
  } catch (error) {
    logWarn('Factoryd workload membership unavailable', {
      reason: getErrorCode(error) ?? 'unknown',
    });
    return false;
  }
}

/** Controllers cgroup v2 can enable in a threaded subtree. */
const THREADED_CONTROLLERS: readonly string[] = [
  'cpu',
  'cpuset',
  'perf_event',
  'pids',
];

function readOptionalCgroupFile(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Whether `WORKLOAD_CGROUP_OVERRIDE_JOIN` (`./constants`) moves a shell into `dir`: its test
 * passes (`cgroup.procs` is a regular file, links followed), the write is
 * permitted, and the kernel accepts the process. A cgroup v2 domain that
 * enables a domain controller for its children takes no processes (the
 * no-internal-process rule fails the write with EBUSY), and neither does an
 * invalid domain. The root cgroup and v1 hierarchies have no `cgroup.type`.
 */
function joinsWorkloadCgroup(dir: string): boolean {
  const procs = `${dir}/cgroup.procs`;
  try {
    if (!statSync(procs).isFile()) return false;
    accessSync(procs, constants.W_OK);
    const type = readOptionalCgroupFile(`${dir}/cgroup.type`);
    if (type === 'domain invalid') return false;
    if (type !== 'domain') return true;
    return (readOptionalCgroupFile(`${dir}/cgroup.subtree_control`) ?? '')
      .split(/\s+/)
      .every(
        (controller) =>
          controller === '' || THREADED_CONTROLLERS.includes(controller)
      );
  } catch (error) {
    if (getErrorCode(error) !== undefined) return false;
    throw error;
  }
}

/**
 * The cgroup directory tool commands are routed into, if any: the
 * `FACTORY_WORKLOAD_CGROUP` override when `WORKLOAD_CGROUP_OVERRIDE_JOIN`
 * would place a shell there, as written, else factoryd's `tools` leaf when
 * workload routing is active.
 */
export function getWorkloadCgroupDir(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  const configured = getProcessEnvironmentVariable(
    EnvironmentVariable.FACTORY_WORKLOAD_CGROUP
  );
  if (configured?.startsWith('/') && joinsWorkloadCgroup(configured))
    return configured;
  return isFactorydWorkloadRoutingActive()
    ? `${FACTORYD_CGROUP_ROOT}/tools`
    : undefined;
}

/**
 * Marks `script` as a tool: the tools cgroup when routing is active, and the
 * OOM score the memory guard selects by. The prelude executes before sandbox
 * entry, workload code, or liveness watchers.
 */
export function withWorkloadCgroup(script: string): string {
  if (!isFactorydWorkloadRoutingActive())
    return getProcessEnvironmentVariable(FACTORYD_MEMORY_GUARD_ENV) === '1'
      ? `${WORKLOAD_OOM_SCORE_ADJ}\n${script}`
      : script;
  try {
    // Probe from the parent without moving it or changing workload descriptors.
    closeSync(
      openSync(`${FACTORYD_CGROUP_ROOT}/tools/cgroup.procs`, constants.O_WRONLY)
    );
    workloadPlacementFailure = undefined;
  } catch (error) {
    const reason = getErrorCode(error) ?? 'unknown';
    if (workloadPlacementFailure !== reason)
      logWarn('Factoryd workload cgroup placement unavailable', { reason });
    workloadPlacementFailure = reason;
  }
  return [
    // Redirection errors must be caught in a group (dash may otherwise abort).
    `if { printf '%s\\n' "$$" > ${shellQuote(`${FACTORYD_CGROUP_ROOT}/tools/cgroup.procs`)}; } 2>/dev/null; then`,
    `  ${WORKLOAD_OOM_SCORE_ADJ}`,
    'fi',
    script,
  ].join('\n');
}

/**
 * Probes `command` the way POSIX `execvp` searches, distinguishing a resolved
 * executable file (`Found`), confirmed absence across every search candidate
 * (`Missing`), and permission or non-file lookup failures (`Inaccessible`).
 */
export function probeExecutable(
  command: string,
  { cwd = process.cwd(), env = getProcessEnvironment() }: WorkloadSpawnOptions
): ExecutableProbeResult {
  if (!command) {
    return { status: ExecutableProbeStatus.Missing };
  }
  // Joined as text, never normalized: the kernel follows a symlink before
  // applying `..`, so `link/../tool` can exist while `tool` does not.
  const fromCwd = (file: string) =>
    file.startsWith('/') ? file : `${cwd}/${file}`;
  // Linux execvp uses this default only when PATH is absent, not empty.
  const candidates = command.includes('/')
    ? [fromCwd(command)]
    : (env.PATH ?? '/usr/bin:/bin')
        .split(':')
        .map((directory) =>
          fromCwd(directory ? `${directory}/${command}` : command)
        );
  let sawInaccessible = false;
  let inaccessibleCode: string | undefined;
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) {
        return { status: ExecutableProbeStatus.Found, path: candidate };
      }
      sawInaccessible = true;
      inaccessibleCode ??= 'EACCES';
    } catch (error) {
      if (error instanceof Error) {
        if (!isMissingPathError(error)) {
          sawInaccessible = true;
          inaccessibleCode ??= getErrorCode(error);
        }
        continue;
      }
      throw error;
    }
  }
  return sawInaccessible
    ? {
        status: ExecutableProbeStatus.Inaccessible,
        ...(inaccessibleCode !== undefined ? { code: inaccessibleCode } : {}),
      }
    : { status: ExecutableProbeStatus.Missing };
}

/**
 * The executable file a POSIX spawn of `command` runs, searched the way
 * execvp searches, or `undefined` when there is none. A launcher that runs
 * the command through a shell checks this first: the shell turns a missing
 * command into exit 127 instead of the spawner's native ENOENT.
 */
export function resolveExecutable(
  command: string,
  options: WorkloadSpawnOptions
): string | undefined {
  const result = probeExecutable(command, options);
  return result.status === ExecutableProbeStatus.Found
    ? result.path
    : undefined;
}

/** Preserve argv, PID, stdio/IPC descriptors and process-group ownership. */
export function wrapWorkloadCommand(
  command: string,
  args: readonly string[],
  spawnOptions?: WorkloadSpawnOptions
): { command: string; args: string[] } {
  const script = withWorkloadCgroup('exec "$@"');
  if (script === 'exec "$@"') return { command, args: [...args] };
  if (spawnOptions && resolveExecutable(command, spawnOptions) === undefined) {
    // Let the original spawner surface its native error. A false negative may
    // run unplaced; keep the bypass observable without exposing the
    // executable, environment, working directory, or arguments.
    logInfo('Factoryd workload placement skipped after executable preflight', {
      reason: 'executable-unresolved',
    });
    return { command, args: [...args] };
  }
  return {
    command: '/bin/sh',
    args: ['-c', script, 'factory-workload', command, ...args],
  };
}

export function readFactorydToolsMemoryEvents():
  | Record<string, number>
  | undefined {
  try {
    const text = readFileSync(
      `${FACTORYD_CGROUP_ROOT}/tools/memory.events`,
      'utf8'
    );
    const counters: Record<string, number> = {};
    for (const line of text.trim().split('\n')) {
      const [key, raw] = line.trim().split(/\s+/);
      if (key && TOOLS_MEMORY_EVENT_KEYS.includes(key)) {
        const value = Number(raw);
        if (Number.isSafeInteger(value) && value >= 0) counters[key] = value;
      }
    }
    return TOOLS_MEMORY_EVENT_KEYS.every((key) => counters[key] !== undefined)
      ? counters
      : undefined;
  } catch (error) {
    logWarn('Factoryd tools memory events read failed', {
      reason: getErrorCode(error) ?? 'unknown',
    });
    return undefined;
  }
}

/** Both enforcers report a stopped tool as this one event, told apart by `state`. */
function logToolsMemoryEvent(event: {
  state: FactorydToolsIsolation;
  reason: string;
  count: number;
  size?: number;
}): void {
  logInfo('Factoryd tools memory event', event);
}

/** Aggregate counters only: shared tools events cannot identify a victim PID. */
export function startFactorydCgroupMonitor(): () => void {
  if (process.platform !== 'linux' || !runtimeConfig.status) return () => {};
  const active = isFactorydWorkloadRoutingActive();
  const status = active
    ? FactorydCgroupStatus.Active
    : runtimeConfig.status === FactorydCgroupStatus.Active
      ? FactorydCgroupStatus.PlacementMismatch
      : runtimeConfig.status;
  const allowedStatuses: readonly string[] =
    Object.values(FactorydCgroupStatus);
  const allowedReasons: readonly string[] = Object.values(FactorydCgroupReason);
  logInfo('Factoryd cgroup placement', {
    state: allowedStatuses.includes(status) ? status : 'unknown',
    reason: allowedReasons.includes(runtimeConfig.reason ?? '')
      ? runtimeConfig.reason
      : 'unknown',
  });
  if (!active) return () => {};
  let previous = readFactorydToolsMemoryEvents();
  const timer = setInterval(() => {
    const current = readFactorydToolsMemoryEvents();
    if (!current) {
      logWarn('Factoryd tools memory events unavailable');
      clearInterval(timer);
      return;
    }
    if (previous) {
      for (const key of TOOLS_MEMORY_EVENT_KEYS) {
        const delta = (current[key] ?? 0) - (previous[key] ?? 0);
        if (delta > 0)
          logToolsMemoryEvent({
            state: FactorydToolsIsolation.Cgroup,
            reason: key,
            count: delta,
          });
      }
    }
    previous = current;
  }, 10_000);
  timer.unref();
  return () => clearInterval(timer);
}

function readMemAvailableBytes(): number {
  const match = /^MemAvailable:\s+(\d+) kB$/m.exec(
    readFileSync('/proc/meminfo', 'utf8')
  );
  if (!match) throw new MetaError('/proc/meminfo has no MemAvailable');
  return Number(match[1]) * 1024;
}

interface MemoryReading {
  available: number;
  atMs: number;
}

/**
 * Whether the pod is about to reach its limit: under the floor, and losing
 * memory at a rate that would exhaust it within the horizon, or already out.
 * The rate is over the time that really passed, since a busy event loop can
 * run a check late.
 */
function isRunningOut(
  previous: MemoryReading,
  current: MemoryReading
): boolean {
  const lost = previous.available - current.available;
  return (
    current.available < FACTORYD_MEMORY_GUARD_FLOOR_BYTES &&
    (lost * FACTORYD_MEMORY_GUARD_HORIZON_MS) /
      (current.atMs - previous.atMs) >=
      current.available
  );
}

/**
 * The largest process this daemon may stop that the prelude marked a tool:
 * one the kernel would prefer over the daemon. Sessions inherit the daemon's
 * own score, so only a higher one marks a tool. Kernel threads and zombies
 * report no VmRSS; another user's process cannot be signalled.
 */
function findLargestWorkload(): FactorydWorkload | undefined {
  const uid = process.getuid?.();
  const daemonScore = Number(readFileSync('/proc/self/oom_score_adj', 'utf8'));
  let largest: FactorydWorkload | undefined;
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    try {
      if (
        Number(readFileSync(`/proc/${entry}/oom_score_adj`, 'utf8')) <=
        daemonScore
      )
        continue;
      const status = readFileSync(`/proc/${entry}/status`, 'utf8');
      const rss = /^VmRSS:\s+(\d+) kB$/m.exec(status);
      const owner = /^Uid:\s+(\d+)/m.exec(status);
      if (!rss || Number(owner?.[1]) !== uid) continue;
      const rssBytes = Number(rss[1]) * 1024;
      if (!largest || rssBytes > largest.rssBytes)
        largest = { pid: Number(entry), rssBytes };
    } catch (error) {
      // A process that exited since the listing, or that procfs hides from
      // this user, is not one the guard can stop; the rest still are.
      if (getErrorCode(error) !== undefined) continue;
      throw error;
    }
  }
  return largest;
}

/**
 * A userspace OOM killer for Computers whose kernel enforces no tools cap.
 * gVisor accounts cgroup memory without enforcing it and ignores
 * `oom_score_adj`, so the sandbox's memory limit kills whichever process
 * holds the most pages, the daemon included. The guard acts only at that
 * edge: when the pod is about to run out it stops the largest tool first, as
 * E2B's kernel prefers tools by `oom_score_adj` when the unit runs out, and
 * reports it as the same event. While memory remains or holds steady, no tool
 * is stopped, however large.
 */
export function startFactorydMemoryGuard({
  admitted,
}: FactorydMemoryGuardOptions): () => void {
  if (process.platform !== 'linux') return () => {};
  setProcessEnvironmentVariable(FACTORYD_MEMORY_GUARD_ENV, '1');
  logInfo('Factoryd memory guard started', {
    threshold: FACTORYD_MEMORY_GUARD_FLOOR_BYTES,
  });
  let previous: MemoryReading | undefined;
  let timer: NodeJS.Timeout | undefined;
  const stop = () => {
    clearInterval(timer);
    setProcessEnvironmentVariable(FACTORYD_MEMORY_GUARD_ENV, undefined);
  };
  timer = setInterval(() => {
    if (!admitted()) {
      previous = undefined;
      return;
    }
    let victim: FactorydWorkload | undefined;
    try {
      const current = {
        available: readMemAvailableBytes(),
        atMs: performance.now(),
      };
      if (previous && isRunningOut(previous, current))
        victim = findLargestWorkload();
      previous = current;
    } catch (error) {
      // Every read fails with an errno code; only a meminfo without
      // MemAvailable throws without one.
      logWarn('Factoryd memory guard unavailable', {
        reason: getErrorCode(error) ?? 'meminfo-format',
      });
      stop();
      return;
    }
    if (!victim) return;
    try {
      process.kill(victim.pid, 'SIGKILL');
    } catch (error) {
      if (getErrorCode(error) !== 'ESRCH')
        logWarn('Factoryd memory guard kill failed', {
          reason: getErrorCode(error) ?? 'unknown',
        });
      return;
    }
    logToolsMemoryEvent({
      state: FactorydToolsIsolation.Guard,
      reason: 'oom_kill',
      count: 1,
      size: victim.rssBytes,
    });
  }, FACTORYD_MEMORY_GUARD_INTERVAL_MS);
  timer.unref();
  return stop;
}
