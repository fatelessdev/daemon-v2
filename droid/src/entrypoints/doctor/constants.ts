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
    category: DoctorCategory.Updates,
    title: 'Updates',
    name: 'updates',
    option: 'updates',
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
