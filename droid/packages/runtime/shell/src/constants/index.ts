import { EnvironmentVariable } from '@factory/environment/constants';

/** Linux's limit on symlinks followed while resolving one path. */
export const MAX_SYMLINK_HOPS = 40;

/** Deadline for the disposable login-shell environment probe. */
export const SHELL_ENV_TIMEOUT_MS = 30_000;

/** Allow buffered output to arrive without waiting on background descendants. */
export const SHELL_ENV_OUTPUT_DRAIN_MS = 100;

/** Bound captured environment and shell-startup output. */
export const SHELL_ENV_MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * Set to `1` by a parent that already loaded the shell environment (or fell
 * back) before spawning the daemon. The daemon removes it at startup so it
 * never reaches the terminals and sessions the daemon spawns.
 */
export const SHELL_ENV_FROM_PARENT_ENV_VAR = 'FACTORY_SHELL_ENV_FROM_PARENT';

/**
 * The daemon leaf's default memory.min, which the tools leaf's cap leaves free
 * under the unit's MemoryMax. It must cover the daemon's whole resident set: the leaf has
 * no swap, so its anon is never reclaimed and fills the protection first, and
 * what is left protects the code pages its event loop faults on. Peak daemon RSS
 * on managed computers measured 0.78-1.40 GB (SBX-1934); below it the unit hits
 * MemoryMax before tools hit their cap, and the kernel stalls the daemon. Swap
 * remains an independent parameter.
 */
export const FACTORYD_CGROUP_MEMORY_RESERVE_BYTES = 1610612736;
/**
 * The lowest reserve an override may set: the pre-SBX-1934 value, which let a
 * daemon at its measured footprint stall. It exists for hosts whose unit
 * MemoryMax is at most twice the default reserve (3 GiB), where the default
 * fails the memory budget and the daemon starts unsplit. A split with a smaller
 * reserve still caps tools in their own leaf below the unit's limit; an unsplit
 * start caps nothing but the unit, so a tool can starve the daemon outright.
 */
export const FACTORYD_CGROUP_MEMORY_RESERVE_FLOOR_BYTES = 536870912;
export const FACTORYD_CGROUP_TOOLS_SWAP_BYTES = 1073741824;
export const FACTORYD_CGROUP_WRITE_BYTES_PER_SECOND = 104857600;
export const FACTORYD_CGROUP_ROOT =
  '/sys/fs/cgroup/system.slice/factoryd.service';
export const FACTORYD_CGROUP_BOOTSTRAP_PATH =
  '/etc/droid/factoryd-cgroup-bootstrap.sh';
export const FACTORYD_CGROUP_PROBE_ARGUMENT = '--cgroup-bootstrap-probe';
/** Bootstraps already on disk compare the probe's whole stdout to this. */
export const FACTORYD_CGROUP_SUPPORT_TOKEN = 'factoryd-cgroup-v1';
export const FACTORYD_CGROUP_LIMITS_ARGUMENT = '--cgroup-bootstrap-limits';
/** How often the memory guard reads available memory. */
export const FACTORYD_MEMORY_GUARD_INTERVAL_MS = 250;

/**
 * Available memory above which the guard never acts: a fast burst with room
 * left is not an emergency. It also bounds the fastest growth the guard can
 * catch: 512 MiB per 250 ms is 2 GiB/s.
 */
export const FACTORYD_MEMORY_GUARD_FLOOR_BYTES = 512 * 1024 * 1024;

/**
 * Under the floor, the guard acts only when memory is falling fast enough to
 * run out within this long. Memory that holds steady does not run out.
 */
export const FACTORYD_MEMORY_GUARD_HORIZON_MS = 1_000;

/**
 * Set in the daemon's environment while its memory guard runs. Droid
 * processes the daemon spawns, such as subprocess session hosts, inherit it
 * and mark the tools they launch, which the guard cannot see from its own
 * process state.
 */
export const FACTORYD_MEMORY_GUARD_ENV = 'FACTORY_DAEMON_MEMORY_GUARD';

const WORKLOAD_CGROUP_VALUE = `"\${${EnvironmentVariable.FACTORY_WORKLOAD_CGROUP}:-}"`;

/**
 * Bash that moves the shell's own pid into the cgroup
 * `FACTORY_WORKLOAD_CGROUP` names, so the tree it goes on to create inherits
 * the membership. `getWorkloadCgroupDir` (`../workloadIsolation`) predicts its
 * outcome; change both together.
 * - Only an absolute path whose `cgroup.procs` already exists is joined, by
 *   append, so the join never creates or truncates a file.
 * - stderr is redirected before `cgroup.procs` is opened, so a failed join
 *   prints nothing into the tool output.
 * - The `:-` expansion survives an inherited `SHELLOPTS=nounset`.
 */
export const WORKLOAD_CGROUP_OVERRIDE_JOIN = `[[ ${WORKLOAD_CGROUP_VALUE} == /* && -f ${WORKLOAD_CGROUP_VALUE}/cgroup.procs ]] && echo $$ 2>/dev/null >> ${WORKLOAD_CGROUP_VALUE}/cgroup.procs || true`;

/**
 * A `/proc/self/mountinfo` record. The kernel delimits mountinfo fields with
 * ASCII space, so any other byte, CR included, is data. A mount's source,
 * between its type and super options, can be empty.
 */
export const MOUNTINFO_LINE =
  /^(\d+) (\d+) [^ ]+ ([^ ]+) ([^ ]+) [^ ]+(?: [^ ]+)*? - ([^ ]+) [^ ]* ([^ ]+)$/;

/**
 * A `/proc/self/cgroup` record. Only LF ends a cgroup path, so trailing
 * spaces belong to the directory name.
 */
export const CGROUP_MEMBERSHIP_LINE = /^(\d+):([^:]*):(\/[^\n]*)$/;
