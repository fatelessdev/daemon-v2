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
const TOOLS_ROOT = '/opt/hb-tools';

/**
 * Hackbot ADR-0011: what Hackbot tells Daemon about a run's sandbox. Source
 * hunters (`code`, `web3`) get the network and their program cache writable;
 * every other airgapped session is offline with it read-only. Host tools are
 * read-only at /opt/hb-tools; nothing of the Operator's home is mounted.
 */
export type HbSandbox = {
  allowNetwork?: boolean;
  cacheDir?: string;
  toolsDir?: string;
  hostsFile?: string;
};

/** System and read-only tools first; what a hunter installed last, so it can never shadow `sh`, `cargo` or `hb`. */
const SANDBOX_PATH = [
  `${TOOLS_ROOT}/bin`,
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/local/sbin',
  '/usr/sbin',
  '/sbin',
  `${CACHE_ROOT}/bin`,
  `${CACHE_ROOT}/cargo/bin`,
  `${CACHE_ROOT}/gobin`,
  `${CACHE_ROOT}/foundry/bin`,
].join(':');

/** Every cache a toolchain knows how to move, inside the program cache. */
const CACHE_ENV: Array<[string, string]> = [
  ['RUSTUP_HOME', `${CACHE_ROOT}/rustup`],
  ['CARGO_HOME', `${CACHE_ROOT}/cargo`],
  ['GOMODCACHE', `${CACHE_ROOT}/gomod`],
  ['GOBIN', `${CACHE_ROOT}/gobin`],
  ['GOCACHE', `${CACHE_ROOT}/gocache`],
  ['FOUNDRY_DIR', `${CACHE_ROOT}/foundry`],
  ['PIP_CACHE_DIR', `${CACHE_ROOT}/pip`],
  ['UV_CACHE_DIR', `${CACHE_ROOT}/uv`],
  ['NPM_CONFIG_CACHE', `${CACHE_ROOT}/npm`],
  ['ZIG_GLOBAL_CACHE_DIR', `${CACHE_ROOT}/zig`],
  ['GRADLE_USER_HOME', `${CACHE_ROOT}/gradle`],
  ['XDG_CACHE_HOME', `${CACHE_ROOT}/xdg`],
];

/** Read-only system folders a command needs to start at all; not all of /etc (its users, the host's name). */
const SYSTEM_RO_BINDS = [
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib32',
  '/lib64',
  '/etc/ssl',
  '/etc/ca-certificates',
  '/etc/ld.so.cache',
  '/etc/alternatives',
  '/etc/localtime',
];
/** What name resolution needs, for a session with the network. */
const NETWORK_RO_BINDS = ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/gai.conf'];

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
  capToken: string | undefined,
  allowNetwork = false
): Array<[string, string]> {
  return [
    ['PATH', SANDBOX_PATH],
    ['HOME', '/tmp'],
    ['HB_SOCKET', HB_SOCKET_PATH],
    ...(capToken
      ? ([['HB_CAP_TOKEN', capToken]] as Array<[string, string]>)
      : []),
    ...CACHE_ENV,
    ...(allowNetwork
      ? []
      : ([
          ['CARGO_NET_OFFLINE', 'true'],
          ['GOPROXY', 'off'],
          ['FOUNDRY_OFFLINE', 'true'],
          ['PIP_NO_INDEX', '1'],
          ['NPM_CONFIG_OFFLINE', 'true'],
        ] as Array<[string, string]>)),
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
 * The bubblewrap argv that runs `command` in the run's sandbox (Hackbot
 * ADR-0011): no network unless Hackbot allowed it for a source hunter, no
 * host environment, the session's folder writable, host tools read-only at
 * /opt/hb-tools, the program cache at /opt/hb-cache (writable only with the
 * network), and nothing of the Operator's home. The Hackbot socket is bound
 * read-write: `connect()` on an AF_UNIX socket needs write access to its
 * inode, so a read-only bind fails with EROFS.
 */
export function buildAirgapBwrapArgv({
  cwd,
  command,
  capToken,
  home: _home = os.homedir(),
  extraReadOnly = [],
  hbSandbox,
}: {
  cwd: string;
  command: readonly string[];
  capToken: string | undefined;
  home?: string;
  extraReadOnly?: readonly string[];
  hbSandbox?: HbSandbox;
}): string[] {
  const allowNetwork = hbSandbox?.allowNetwork === true;
  const argv = [
    resolveBwrap(),
    '--unshare-all',
    ...(allowNetwork ? ['--share-net'] : []),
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
  if (allowNetwork) {
    for (const file of NETWORK_RO_BINDS) argv.push('--ro-bind-try', file, file);
  }
  if (hbSandbox?.toolsDir) argv.push('--ro-bind-try', hbSandbox.toolsDir, TOOLS_ROOT);
  if (hbSandbox?.cacheDir) {
    // Hackbot fills it (toolchain links, folders) before the run; it must exist to be bound.
    fs.mkdirSync(hbSandbox.cacheDir, { recursive: true });
    argv.push(allowNetwork ? '--bind' : '--ro-bind', hbSandbox.cacheDir, CACHE_ROOT);
  } else {
    argv.push('--tmpfs', CACHE_ROOT);
  }
  // Foundry looks for solc in $HOME/.svm, and HOME is /tmp.
  argv.push('--symlink', `${CACHE_ROOT}/svm`, '/tmp/.svm');
  if (hbSandbox?.hostsFile) argv.push('--ro-bind', hbSandbox.hostsFile, '/etc/hosts');
  for (const file of extraReadOnly) argv.push('--ro-bind', file, file);
  argv.push('--bind', cwd, cwd);
  argv.push('--bind-try', HB_SOCKET_PATH, HB_SOCKET_PATH);
  argv.push('--chdir', cwd);
  for (const [name, value] of airgapEnvironment(capToken, allowNetwork)) {
    argv.push('--setenv', name, value);
  }
  argv.push('--', ...command);
  return argv;
}
