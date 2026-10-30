import {
  accessSync,
  closeSync,
  constants,
  openSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { resolve } from 'node:path';

import { ComputerProviderType } from '@factory/common/api/v0/computers';
import { MachineType } from '@factory/droid-sdk-core/protocol/daemon';
import { logInfo, logWarn } from '@factory/logging';
import { getProcessEnvironment } from '@factory/utils/environment';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { formatShellCommand } from '@factory/utils/git';

import {
  FACTORYD_CGROUP_MEMORY_RESERVE_BYTES,
  FACTORYD_CGROUP_ROOT,
  FACTORYD_CGROUP_TOOLS_SWAP_BYTES,
  FACTORYD_CGROUP_WRITE_BYTES_PER_SECOND,
  FACTORYD_CGROUP_PROBE_ARGUMENT,
  FACTORYD_CGROUP_SUPPORT_TOKEN,
} from './constants';
import { FactorydCgroupStatus, FactorydCgroupReason } from './enums';

import type {
  FactorydCgroupAdmissionOptions,
  FactorydCgroupRuntimeConfig,
} from './types';

let runtimeConfig: Readonly<FactorydCgroupRuntimeConfig> = {};
let workloadPlacementFailure: string | undefined;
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

export function isFactorydCgroupIsolationAdmitted({
  providerType,
  machineType,
  gateEnabled,
  override,
}: FactorydCgroupAdmissionOptions): boolean {
  return (
    process.platform === 'linux' &&
    providerType === ComputerProviderType.E2B &&
    machineType === MachineType.Computer &&
    override !== '0' &&
    (override === '1' || gateEnabled)
  );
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
    `reserve=${FACTORYD_CGROUP_MEMORY_RESERVE_BYTES}`,
    `swap=${FACTORYD_CGROUP_TOOLS_SWAP_BYTES}`,
    `wbps=${FACTORYD_CGROUP_WRITE_BYTES_PER_SECOND}`,
    `export FACTORY_DAEMON_CGROUP_STATUS=${FactorydCgroupStatus.Disabled}`,
    `reason=${FactorydCgroupReason.Disabled}; moved=0; enabled=0; created_daemon=0; created_tools=0; device=`,
    'setup() {',
    `  reason=${FactorydCgroupReason.Disabled}`,
    `  [ "\${FACTORY_DAEMON_CGROUP_ISOLATION-}" != 0 ] || return 1`,
    `  reason=${FactorydCgroupReason.Capability}`,
    // Old binaries reject this unknown option without starting a daemon.
    `  [ "$(/usr/bin/timeout -k 1 5 "$1" daemon ${FACTORYD_CGROUP_PROBE_ARGUMENT} 2>/dev/null)" = ${shellQuote(FACTORYD_CGROUP_SUPPORT_TOKEN)} ] || { reason=${FactorydCgroupReason.BinaryCapability}; return 1; }`,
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

/** Prelude executes before sandbox entry, workload code, or liveness watchers. */
export function withWorkloadCgroup(script: string): string {
  if (!isFactorydWorkloadRoutingActive()) return script;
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
    '  { printf "500\\n" > \'/proc/self/oom_score_adj\'; } 2>/dev/null || :',
    'fi',
    script,
  ].join('\n');
}

/** Preserve argv, PID, stdio/IPC descriptors and process-group ownership. */
export function wrapWorkloadCommand(
  command: string,
  args: string[],
  spawnOptions?: {
    cwd?: string;
    env?: Readonly<Record<string, string | undefined>>;
  }
): { command: string; args: string[] } {
  const script = withWorkloadCgroup('exec "$@"');
  if (script === 'exec "$@"') return { command, args };
  if (spawnOptions) {
    const cwd = resolve(spawnOptions.cwd ?? process.cwd());
    const env = spawnOptions.env ?? getProcessEnvironment();
    // Linux execvp uses this default only when PATH is absent, not empty.
    const candidates = command.includes('/')
      ? [resolve(cwd, command)]
      : (env.PATH ?? '/usr/bin:/bin')
          .split(':')
          .map((directory) => resolve(cwd, directory, command));
    const executable = candidates.some((candidate) => {
      try {
        accessSync(candidate, constants.X_OK);
        return statSync(candidate).isFile();
      } catch (error) {
        // Let the original spawner surface its native error below.
        if (error instanceof Error) return false;
        throw error;
      }
    });
    if (!executable) {
      // A false negative may run unplaced; keep the bypass observable without
      // exposing the executable, environment, working directory, or arguments.
      logInfo(
        'Factoryd workload placement skipped after executable preflight',
        {
          reason: 'executable-unresolved',
        }
      );
      return { command, args };
    }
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
          logInfo('Factoryd tools memory event', { reason: key, count: delta });
      }
    }
    previous = current;
  }, 10_000);
  timer.unref();
  return () => clearInterval(timer);
}
