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

/** G / 1G-Hmax defaults, SBX-1542. Swap remains an independent parameter. */
export const FACTORYD_CGROUP_MEMORY_RESERVE_BYTES = 536870912;
export const FACTORYD_CGROUP_TOOLS_SWAP_BYTES = 1073741824;
export const FACTORYD_CGROUP_WRITE_BYTES_PER_SECOND = 104857600;
export const FACTORYD_CGROUP_ROOT =
  '/sys/fs/cgroup/system.slice/factoryd.service';
export const FACTORYD_CGROUP_BOOTSTRAP_PATH =
  '/etc/droid/factoryd-cgroup-bootstrap.sh';
export const FACTORYD_CGROUP_PROBE_ARGUMENT = '--cgroup-bootstrap-probe';
export const FACTORYD_CGROUP_SUPPORT_TOKEN = 'factoryd-cgroup-v1';
