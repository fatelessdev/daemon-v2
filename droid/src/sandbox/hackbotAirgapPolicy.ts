/**
 * Daemon (Hackbot ADR-0003): what the `hackbot-airgap` sandbox profile
 * allows, as pure rules: the tool tiers, the paths file tools may reach, and
 * the bubblewrap command line. `hackbotAirgap.ts` applies them to the
 * session at hand.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { MissionV2SessionKind } from '@factory/common/session';
import { expandTilde } from '@factory/runtime/shell/path-expansion';

export const HACKBOT_AIRGAP_PROFILE = 'hackbot-airgap';

/** The base tier every airgapped session may use. */
export const AIRGAP_BASE_TOOL_IDS: readonly string[] = [
  'read-cli',
  'edit-cli',
  'create-cli',
  'apply-patch-cli',
  'grep_tool_cli',
  'glob-search-cli',
  'ls-cli',
  'execute-cli',
  'script-cli',
  'wait-for-script-cli',
  'skill',
  'todo_write',
  // Searched from the daemon host, never from inside bubblewrap; FetchUrl
  // stays out, so no page body reaches an airgapped run.
  'web_search',
];

/**
 * Deferred tools an airgapped session gets with full schema from the first
 * turn. Its allowlist may leave ToolSearch out, and a headless run should not
 * spend a turn loading the one tool that reaches the outside.
 */
const AIRGAP_UNDEFERRED_TOOL_IDS: ReadonlySet<string> = new Set(['web_search']);

/** Whether `tool` stays behind ToolSearch in this session's catalog. */
export function staysDeferred(
  tool: { id: string; deferred?: boolean },
  airgapped: boolean
): boolean {
  return (
    tool.deferred === true &&
    !(airgapped && AIRGAP_UNDEFERRED_TOOL_IDS.has(tool.id))
  );
}

/**
 * Our build: whether WebSearch runs from this machine (local-web) instead of
 * Factory's `/api/tools/web-search`. Airgap keeps Droid off Factory's
 * servers; a `hackbot-airgap` session (factory-deviations row 232) and a
 * daemon with no Factory sign-in (custom models only) have no route there.
 */
export function shouldSearchWebLocally({
  airgappedSession,
  airgapEnabled,
  hasFactoryAuth,
}: {
  airgappedSession: boolean;
  airgapEnabled: boolean;
  hasFactoryAuth: boolean;
}): boolean {
  return airgappedSession || airgapEnabled || !hasFactoryAuth;
}

/** Task subagents, allowed only when the caller lists them. */
export const AIRGAP_SUBAGENT_TOOL_IDS: readonly string[] = [
  'task-cli',
  'task-output-cli',
  'task-stop-cli',
];

/** A workstream lead's tools. */
export const AIRGAP_LEAD_TOOL_IDS: readonly string[] = [
  'spawn-agent',
  'send-message',
  'list-agents',
  'interrupt-agent',
  'archive-agent',
  'rename-agent',
];

/** A workstream agent's tools: it only reports back to its lead. */
export const AIRGAP_AGENT_TOOL_IDS: readonly string[] = ['send-message'];

export const HB_SOCKET_PATH = '/run/hackbot/hb.sock';

const CACHE_ROOT = '/opt/hb-cache';

const SANDBOX_PATH = [
  `${CACHE_ROOT}/cargo/bin`,
  `${CACHE_ROOT}/foundry/bin`,
  `${CACHE_ROOT}/gobin`,
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
].join(':');

/** Read-only system folders a command needs to start at all. */
const SYSTEM_RO_BINDS = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/etc'];

/** Home-relative roots no file tool may touch, inside the folder or not. */
const DENY_HOME_ROOTS = [
  '.daemon',
  '.local/share/hackbot',
  'hackbot/var',
  '.factory',
  '.ssh',
  '.aws',
  '.gnupg',
  '.config',
  '.docker',
  '.kube',
];

/** Credential files refused wherever they are. */
const DENY_BASENAMES = new Set([
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.npmrc',
  '.pypirc',
  '.pgpass',
  'ipc-token',
  'ipc-token-agent',
]);

/**
 * The airgapped session's allowlist: never empty, and never wider than the
 * tiers its role allows. An empty request gets the base tier plus the role's
 * workstream tier; Task subagents are only there when asked for.
 */
export function resolveAirgapRestrictToolIds(
  requested: readonly string[],
  missionKind: MissionV2SessionKind | undefined
): string[] {
  const roleTier =
    missionKind === MissionV2SessionKind.Orchestrator
      ? AIRGAP_LEAD_TOOL_IDS
      : missionKind === MissionV2SessionKind.Agent
        ? AIRGAP_AGENT_TOOL_IDS
        : [];
  const fallback = [...AIRGAP_BASE_TOOL_IDS, ...roleTier];
  if (requested.length === 0) return fallback;
  const ceiling = new Set([
    ...AIRGAP_BASE_TOOL_IDS,
    ...AIRGAP_SUBAGENT_TOOL_IDS,
    ...roleTier,
  ]);
  const allowed = [...new Set(requested)].filter((id) => ceiling.has(id));
  // Nothing in the request survives: still closed, never open.
  return allowed.length > 0 ? allowed : fallback;
}

function caseSensitivePaths(): boolean {
  return process.platform !== 'win32' && process.platform !== 'darwin';
}

function isWithin(child: string, parent: string): boolean {
  const a = caseSensitivePaths() ? child : child.toLowerCase();
  const b = caseSensitivePaths() ? parent : parent.toLowerCase();
  const relative = path.relative(b, a);
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  );
}

/** The real path, resolving symlinks through the deepest existing ancestor. */
function realTarget(target: string): string {
  const resolved = path.resolve(target);
  let existing = resolved;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(existing);
      return rest.length > 0 ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return resolved;
      rest.push(path.basename(existing));
      existing = parent;
    }
  }
}

/**
 * Why `target` is refused to an airgapped session working in `cwd`, or
 * `null` when it is allowed. Both reads and writes stay inside `cwd`; the
 * deny roots and credential files are refused even there, except a root the
 * session's own folder lies under (a run folder inside `~/hackbot/var`).
 */
export function airgapPathDenial(
  target: string,
  cwd: string,
  home: string = os.homedir()
): string | null {
  const real = realTarget(expandTilde(target));
  const root = realTarget(cwd);
  if (!isWithin(real, root)) {
    return `${real} is outside this run's folder ${root}`;
  }
  for (const relative of DENY_HOME_ROOTS) {
    const denied = realTarget(path.join(home, relative));
    if (isWithin(real, denied) && !isWithin(root, denied)) {
      return `${real} is under ${denied}`;
    }
  }
  const credential = path
    .relative(root, real)
    .split(path.sep)
    .find((segment) =>
      DENY_BASENAMES.has(caseSensitivePaths() ? segment : segment.toLowerCase())
    );
  if (credential) return `${real} is a credential file (${credential})`;
  return null;
}

/** The fixed environment an airgapped command sees, and nothing else. */
export function airgapEnvironment(
  capToken: string | undefined
): Array<[string, string]> {
  return [
    ['PATH', SANDBOX_PATH],
    ['HOME', '/tmp'],
    ['HB_SOCKET', HB_SOCKET_PATH],
    ...(capToken
      ? ([['HB_CAP_TOKEN', capToken]] as Array<[string, string]>)
      : []),
    ['RUSTUP_HOME', `${CACHE_ROOT}/rustup`],
    ['CARGO_HOME', `${CACHE_ROOT}/cargo`],
    ['CARGO_NET_OFFLINE', 'true'],
    ['GOMODCACHE', `${CACHE_ROOT}/gomod`],
    ['GOCACHE', '/tmp/go-cache'],
    ['GOPROXY', 'off'],
    ['FOUNDRY_DIR', `${CACHE_ROOT}/foundry`],
    ['FOUNDRY_OFFLINE', 'true'],
  ];
}

/**
 * The Script worker is spawned with a scrubbed environment that has no
 * `PATH`, so bubblewrap is named by its full path when it can be found.
 */
function resolveBwrap(): string {
  for (const candidate of [
    '/usr/bin/bwrap',
    '/bin/bwrap',
    '/usr/local/bin/bwrap',
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'bwrap';
}

/**
 * The bubblewrap argv that runs `command` with no network, no host
 * environment, the session's folder as the only writable host path, and the
 * toolchain caches read-only at neutral paths. The Hackbot socket is bound
 * read-write: `connect()` on an AF_UNIX socket needs write access to its
 * inode, so a read-only bind fails with EROFS.
 */
export function buildAirgapBwrapArgv({
  cwd,
  command,
  capToken,
  home = os.homedir(),
  extraReadOnly = [],
}: {
  cwd: string;
  command: readonly string[];
  capToken: string | undefined;
  home?: string;
  extraReadOnly?: readonly string[];
}): string[] {
  const argv = [
    resolveBwrap(),
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--clearenv',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
  ];
  for (const dir of SYSTEM_RO_BINDS) argv.push('--ro-bind-try', dir, dir);
  const caches: Array<[string, string]> = [
    [path.posix.join(home, '.rustup'), `${CACHE_ROOT}/rustup`],
    [path.posix.join(home, '.cargo'), `${CACHE_ROOT}/cargo`],
    [path.posix.join(home, 'go/pkg/mod'), `${CACHE_ROOT}/gomod`],
    [path.posix.join(home, 'go/bin'), `${CACHE_ROOT}/gobin`],
    [path.posix.join(home, '.foundry'), `${CACHE_ROOT}/foundry`],
    // Offline forge reads its pre-fetched solc builds from $HOME/.svm, and
    // HOME is /tmp here (Hackbot ADR-0010).
    [path.posix.join(home, '.svm'), '/tmp/.svm'],
  ];
  for (const [source, dest] of caches) {
    argv.push('--ro-bind-try', source, dest);
  }
  for (const file of extraReadOnly) argv.push('--ro-bind', file, file);
  argv.push('--bind', cwd, cwd);
  argv.push('--bind-try', HB_SOCKET_PATH, HB_SOCKET_PATH);
  argv.push('--chdir', cwd);
  for (const [name, value] of airgapEnvironment(capToken)) {
    argv.push('--setenv', name, value);
  }
  argv.push('--', ...command);
  return argv;
}
