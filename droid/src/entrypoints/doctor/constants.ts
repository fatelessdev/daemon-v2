import { DoctorCategory } from '@/entrypoints/doctor/enums';
import type { DoctorCategoryDefinition } from '@/entrypoints/doctor/types';

/**
 * Time limit for reading the auto-update decision. It is longer than the
 * decision's own 10 s org policy wait, so a slow org load reports pending
 * policy instead of a doctor timeout.
 */
export const AUTO_UPDATE_STATUS_TIMEOUT_MS = 12_000;

/** How long doctor waits for a stopped process family to be confirmed gone. */
export const WORKER_CLEANUP_TIMEOUT_MS = 2_000;

/**
 * Diagnostic commands print a version or a word; more output on stdout or
 * stderr is a failure.
 */
export const DIAGNOSTIC_COMMAND_MAX_OUTPUT_BYTES = 16_384;

/** A slower first `droid --version` start means something scanned droid once. */
export const SELF_LAUNCH_FIRST_RUN_WARN_MS = 5_000;

/** A slower second start means something slows droid every time it starts. */
export const SELF_LAUNCH_SECOND_RUN_WARN_MS = 1_000;

/** How long each other droid on PATH gets to print its version. */
export const DUPLICATE_INSTALL_VERSION_TIMEOUT_MS = 2_000;

/** A slower `git status` makes every Droid turn in the repository slow. */
export const GIT_STATUS_SLOW_MS = 5_000;

/** More untracked files than this usually means a build or dependency folder git does not ignore. */
export const GIT_UNTRACKED_FILES_WARN = 10_000;

export const PROCESS_LIMIT_ID = 'system.processes';
export const PROCESS_LIMIT_LABEL = 'Process limit';

/**
 * Free process and thread slots below which Droid itself can fail to start:
 * one droid runs about 20 threads, and Bun crashes when it cannot start one.
 */
export const PROCESS_HEADROOM_FAIL = 32;

/** Free slots below which the daemon, subagents, and tool processes can use up the rest. */
export const PROCESS_HEADROOM_WARN = 256;

/**
 * Zombies one parent holds at which doctor names it. A parent that waits on its
 * children in launch order can hold this many for a while, so only a count that
 * persists across runs shows it is not reaping, as a container whose PID 1 is
 * not an init.
 */
export const PROCESS_ZOMBIES_WARN = 32;

/** How many bundled binaries the doctor runs at once. */
export const BUNDLED_BINARY_CONCURRENCY = 3;

/** A text report cuts a longer detail short. */
export const MAX_REPORT_DETAIL_LENGTH = 100;

/** Shared names, report order, and cost gates for the doctor CLI. */
export const CATEGORY_DEFINITIONS: readonly DoctorCategoryDefinition[] = [
  {
    category: DoctorCategory.Configuration,
    title: 'Configuration',
    name: 'config',
    option: 'config',
  },
  {
    category: DoctorCategory.Environment,
    title: 'Environment',
    name: 'environment',
  },
  {
    category: DoctorCategory.System,
    title: 'Local system',
    name: 'system',
    option: 'system',
  },
  {
    category: DoctorCategory.Binaries,
    title: 'Bundled binaries',
    name: 'binaries',
    option: 'binaries',
  },
  {
    category: DoctorCategory.Updates,
    title: 'Updates',
    name: 'updates',
    option: 'updates',
  },
  {
    category: DoctorCategory.Filesystem,
    title: 'File system',
    name: 'filesystem',
    option: 'filesystem',
  },
  {
    category: DoctorCategory.Git,
    title: 'Git',
    name: 'git',
    option: 'git',
  },
  {
    category: DoctorCategory.CustomModels,
    title: 'Custom models',
    costReason:
      'it sends custom model requests that can cost provider money and can run credential helpers',
    name: 'custom-models',
    option: 'customModels',
  },
  {
    category: DoctorCategory.Proxy,
    title: 'Proxy',
    name: 'proxy',
    option: 'proxy',
  },
  {
    category: DoctorCategory.Certificates,
    title: 'Certificates',
    name: 'certs',
    option: 'certs',
  },
  {
    category: DoctorCategory.Connectivity,
    title: 'Connectivity',
    name: 'connectivity',
    option: 'connectivity',
  },
  {
    category: DoctorCategory.Auth,
    title: 'Authentication',
    name: 'auth',
    option: 'auth',
  },
  {
    category: DoctorCategory.Daemon,
    title: 'Daemon transport',
    name: 'daemon',
    option: 'daemon',
  },
  {
    category: DoctorCategory.Inference,
    title: 'LLM streaming',
    costReason: 'it sends model requests that use FSC',
    name: 'inference',
    option: 'inference',
  },
  {
    category: DoctorCategory.Mcp,
    title: 'MCP servers',
    costReason:
      'it starts configured third-party MCP servers, including disabled servers',
    name: 'mcp',
    option: 'mcp',
  },
  {
    category: DoctorCategory.Exec,
    title: 'Exec full turn',
    costReason: 'it uses FSC and creates a session',
    name: 'exec',
    option: 'exec',
  },
];
