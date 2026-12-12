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
import { loopCommandNames } from '@factory/droid-core/tools/definitions/cli/constants';
import { droidCommandToolNames } from '@factory/droid-core/tools/definitions/cli/droidCli';
import { expandTilde } from '@factory/runtime/shell/path-expansion';
import { getFactoryDirName } from '@factory/utils/environment';
import { scriptLogPathSegment } from '@factory/utils/messages';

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
  // Deferred tool search & structured JSON verdicts (gated per role via restrictToolIds).
  'tool-search-cli',
  'structured-output-cli',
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

/**
 * The lead's loop tools: Factory 1.27.0's `droid loop` command tools, which
 * replace `loop-cli` (src/droid-commands/loop.ts).
 */
export const AIRGAP_LOOP_TOOL_IDS: readonly string[] = Object.values(
  loopCommandNames
).map((name) => droidCommandToolNames(name).id);

/** A workstream lead's tools. */
export const AIRGAP_LEAD_TOOL_IDS: readonly string[] = [
  'spawn-agent',
  'send-message',
  'list-agents',
  'interrupt-agent',
  'archive-agent',
  'rename-agent',
  // Local watchdog loop (Hackbot v8 ADR-0018).
  ...AIRGAP_LOOP_TOOL_IDS,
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
  /**
   * Hackbot v7: folders bound at their own host path, so the file tools and
   * commands see the same paths. Set either and the session's folder is no
   * longer bound or allowed on its own.
   */
  readOnlyRoots?: string[];
  writableRoots?: string[];
  /** Hackbot v7: each command runs in its own transient scope under this user slice. */
  cgroupSlice?: string;
  /** Hackbot v7: a warm Cargo build folder kept across a role's candidates. */
  cargoTargetDir?: string;
  /** Hackbot v8: active surface (`code` | `web3` | `web` | `mobile`) exported as HB_SURFACE for CLI help filtering and inherited by workstream children. */
  surface?: 'code' | 'web3' | 'web' | 'mobile';
  /** Hackbot v8 transparent web proxy URL (`http://127.0.0.1:<port>`) exported as HTTP_PROXY/HTTPS_PROXY when `allowNetwork` is true. */
  proxyUrl?: string;
  /** Hackbot v8 combined CA bundle path mounted read-only and exported as SSL_CERT_FILE/REQUESTS_CA_BUNDLE/CURL_CA_BUNDLE/NODE_EXTRA_CA_CERTS/AGENT_BROWSER_CA_CERT. */
  proxyCaFile?: string;
  /** Optional NO_PROXY override (empty string for local fixture labs so loopback goes through the proxy). */
  proxyNoProxy?: string;
  /** Optional isolated HB_SOCKET path (defaults to `/run/hackbot/hb.sock`). */
  socketPath?: string;
};

/** What a file tool does to a path. */
export type AirgapAccess = 'read' | 'write';

/** The folders an airgapped session may reach. */
export type AirgapScope = Pick<HbSandbox, 'readOnlyRoots' | 'writableRoots'> & {
  cwd: string;
  sessionId?: string;
};

/** Host-written tool/Script overflow logs under `.factory/artifacts` this session may read. */
export function airgapArtifactReadRoots(
  home: string = os.homedir(),
  sessionId?: string
): string[] {
  const dirNames = new Set<string>(['.factory']);
  try {
    dirNames.add(getFactoryDirName());
  } catch {
    // Pure policy helpers may be called before an app composition root calls createEnvironment().
  }
  const roots: string[] = [];
  for (const dirName of dirNames) {
    const artifactsDir = path.join(home, dirName, 'artifacts');
    roots.push(path.join(artifactsDir, 'tool-outputs'));
    if (sessionId) {
      roots.push(path.join(artifactsDir, 'scripts', scriptLogPathSegment(sessionId)));
    }
  }
  return roots;
}

function hasRoots(scope: Pick<HbSandbox, 'readOnlyRoots' | 'writableRoots'> | undefined): boolean {
  return (scope?.readOnlyRoots?.length ?? 0) + (scope?.writableRoots?.length ?? 0) > 0;
}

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
  '/etc/fonts',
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

/** Pure resolution of Hackbot's per-session Stop and PreCompact hooks. */
export function resolveHackbotSessionHooks(
  eventName: string,
  source: {
    getSandboxProfile(): string | undefined;
    getHbStopHook(): { command: string; timeout?: number } | undefined;
    getHbPreCompactHook?: () => { command: string; timeout?: number } | undefined;
  }
): Array<{ type: 'command'; command: string; timeout?: number }> {
  if (source.getSandboxProfile() !== HACKBOT_AIRGAP_PROFILE) return [];
  const hook =
    eventName === 'Stop'
      ? source.getHbStopHook()
      : eventName === 'PreCompact'
        ? source.getHbPreCompactHook?.()
        : undefined;
  if (!hook) return [];
  return [
    {
      type: 'command',
      command: hook.command,
      ...(hook.timeout !== undefined && { timeout: hook.timeout }),
    },
  ];
}

/** The airgap's allowlist: never empty, and never wider than the tiers its role allows. */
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
 * Why `access` to `target` is refused to an airgapped session, or `null`
 * when it is allowed. Without roots, reads and writes stay inside the
 * session's folder. With roots (Hackbot v7), reads stay inside a read-only
 * or writable root and writes inside a writable root. The deny roots and
 * credential files are refused even there, except a deny root the allowing
 * root lies under (a target folder inside `~/hackbot/var`).
 */
export function airgapPathDenial(
  target: string,
  access: AirgapAccess,
  scope: AirgapScope,
  home: string = os.homedir()
): string | null {
  const real = realTarget(expandTilde(target));
  let root: string | undefined;
  let artifactReadRoot = false;
  if (access === 'read') {
    const matchedArtifactRoot = airgapArtifactReadRoots(home, scope.sessionId)
      .map(realTarget)
      .find((dir) => isWithin(real, dir));
    if (matchedArtifactRoot !== undefined) {
      root = matchedArtifactRoot;
      artifactReadRoot = true;
    }
  }
  const outsideHint = (baseDir: string | undefined): string =>
    isWithin(real, realTarget('/tmp')) && (!baseDir || !isWithin(baseDir, realTarget('/tmp')))
      ? ' (host /tmp is blocked for file tools; use your writable notes/scratch directory for Read/Write — shell /tmp maps to <notes>/.tmp)'
      : '';
  if (root === undefined && hasRoots(scope)) {
    const writable = (scope.writableRoots ?? []).map(realTarget);
    const readOnly = (scope.readOnlyRoots ?? []).map(realTarget);
    root = writable.find((dir) => isWithin(real, dir));
    if (root === undefined) {
      const readOnlyRoot = readOnly.find((dir) => isWithin(real, dir));
      if (readOnlyRoot === undefined) {
        return `${real} is outside this run's folders${outsideHint(writable[0] ?? scope.cwd)}`;
      }
      if (access === 'write') {
        return `${real} is in a read-only target (${readOnlyRoot})`;
      }
      root = readOnlyRoot;
    }
  } else if (root === undefined) {
    root = realTarget(scope.cwd);
    if (!isWithin(real, root)) {
      return `${real} is outside this run's folder ${root}${outsideHint(root)}`;
    }
  }
  if (!artifactReadRoot) {
    for (const relative of DENY_HOME_ROOTS) {
      const denied = realTarget(path.join(home, relative));
      if (isWithin(real, denied) && !isWithin(root, denied)) {
        return `${real} is under ${denied}`;
      }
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
  allowNetwork = false,
  {
    session,
    cargoTargetDir,
    surface,
    proxyUrl,
    proxyCaFile,
    proxyNoProxy,
    socketPath,
  }: {
    session?: AirgapSessionIdentity;
    cargoTargetDir?: string;
    surface?: HbSandbox['surface'];
    proxyUrl?: string;
    proxyCaFile?: string;
    proxyNoProxy?: string;
    socketPath?: string;
  } = {}
): Array<[string, string]> {
  const optional = (name: string, value: string | null | undefined): Array<[string, string]> =>
    value ? [[name, value]] : [];
  const noProxy = proxyNoProxy !== undefined ? proxyNoProxy : '127.0.0.1,localhost,::1';
  // Chromium implicitly bypasses loopback unless `<-loopback>` is set via AGENT_BROWSER_PROXY_BYPASS.
  const agentBrowserBypass = noProxy === '' ? '<-loopback>' : noProxy;
  const proxyEnv: Array<[string, string]> =
    allowNetwork && proxyUrl
      ? [
          ['HTTP_PROXY', proxyUrl],
          ['HTTPS_PROXY', proxyUrl],
          ['ALL_PROXY', proxyUrl],
          ['http_proxy', proxyUrl],
          ['https_proxy', proxyUrl],
          ['all_proxy', proxyUrl],
          ['NO_PROXY', noProxy],
          ['no_proxy', noProxy],
          ['HB_PROXY_URL', proxyUrl],
          ['AGENT_BROWSER_PROXY', proxyUrl],
          ['AGENT_BROWSER_PROXY_BYPASS', agentBrowserBypass],
          ...(proxyCaFile
            ? ([
                ['SSL_CERT_FILE', proxyCaFile],
                ['REQUESTS_CA_BUNDLE', proxyCaFile],
                ['CURL_CA_BUNDLE', proxyCaFile],
                ['NODE_EXTRA_CA_CERTS', proxyCaFile],
                ['AGENT_BROWSER_CA_CERT', proxyCaFile],
              ] as Array<[string, string]>)
            : []),
        ]
      : [];
  return [
    ['PATH', SANDBOX_PATH],
    ['HOME', '/tmp'],
    ['CURL_HOME', '/tmp'],
    ['PYTHONUNBUFFERED', '1'],
    ['HB_SOCKET', socketPath || HB_SOCKET_PATH],
    ...optional('HB_CAP_TOKEN', capToken),
    ...optional('HB_SURFACE', surface),
    // Subagents carry their lead's token; these tell Hackbot which one called.
    ...optional('HB_SESSION_ID', session?.id),
    ...optional('HB_SESSION_TITLE', session?.title),
    ...CACHE_ENV,
    ...optional('CARGO_TARGET_DIR', cargoTargetDir),
    ...proxyEnv,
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
function resolveSystemBinary(name: string): string {
  for (const dir of ['/usr/bin', '/bin', '/usr/local/bin']) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

/** The session a sandboxed command runs for, as Hackbot is told it. */
export type AirgapSessionIdentity = { id?: string | null; title?: string | null };

/**
 * What `systemd-run --user` needs from the host to reach the user manager;
 * the Script worker starts with an empty environment.
 */
export function airgapScopeEnvironment(
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'].flatMap((name) =>
      env[name] ? [[name, env[name]]] : []
    )
  );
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
  session,
}: {
  cwd: string;
  command: readonly string[];
  capToken: string | undefined;
  home?: string;
  extraReadOnly?: readonly string[];
  hbSandbox?: HbSandbox;
  session?: AirgapSessionIdentity;
}): string[] {
  const allowNetwork = hbSandbox?.allowNetwork === true;
  const realCwd = realTarget(cwd);
  const cwdWritable =
    !hasRoots(hbSandbox) ||
    (hbSandbox?.writableRoots ?? []).some((dir) => isWithin(realCwd, realTarget(dir)));
  let sandboxTmpDir: string | undefined;
  if (cwdWritable && fs.existsSync(cwd)) {
    const candidate = path.join(path.resolve(cwd), '.tmp');
    let mkdirOk = true;
    try {
      fs.mkdirSync(candidate);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        mkdirOk = false;
      }
    }
    if (mkdirOk) {
      try {
        const stat = fs.lstatSync(candidate);
        const uid = process.getuid?.();
        if (
          stat.isDirectory() &&
          !stat.isSymbolicLink() &&
          (uid === undefined || stat.uid === uid) &&
          realTarget(candidate) === path.join(realCwd, '.tmp')
        ) {
          sandboxTmpDir = candidate;
          // Disable curl URL globbing globally so query params like `?a[0]=1` never fail with exit code 3.
          const curlrcPath = path.join(sandboxTmpDir, '.curlrc');
          try {
            const fd = fs.openSync(
              curlrcPath,
              fs.constants.O_WRONLY |
                fs.constants.O_CREAT |
                fs.constants.O_EXCL |
                (fs.constants.O_NOFOLLOW ?? 0),
              0o600
            );
            try {
              fs.writeFileSync(fd, 'globoff\n', 'utf8');
            } finally {
              fs.closeSync(fd);
            }
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code !== 'EEXIST' && code !== 'ELOOP') {
              throw err;
            }
          }
        }
      } catch {
        sandboxTmpDir = undefined;
      }
    }
  }
  const argv = [
    // The scope gives Hackbot's build runner one cgroup per command to cap;
    // systemd-run execs bubblewrap in place, so --die-with-parent still
    // follows the shell. With systemd's default OOMPolicy=stop, a compiler
    // killed at its cap stops the whole scope, hb build with it, and the
    // agent never hears why; the policy can't be changed once it runs.
    ...(hbSandbox?.cgroupSlice
      ? [
          resolveSystemBinary('systemd-run'),
          '--user',
          '--scope',
          '--collect',
          '--quiet',
          `--slice=${hbSandbox.cgroupSlice}`,
          '--property=OOMPolicy=continue',
          '--',
        ]
      : []),
    resolveSystemBinary('bwrap'),
    '--unshare-all',
    ...(allowNetwork ? ['--share-net'] : []),
    '--die-with-parent',
    '--new-session',
    '--clearenv',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    ...(sandboxTmpDir ? ['--bind', sandboxTmpDir, '/tmp'] : ['--tmpfs', '/tmp']),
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
  if (hasRoots(hbSandbox)) {
    // A later mount hides an earlier one over the same path, so the roots go
    // outermost first and each nested root keeps its own access. The
    // session's folder is one of the roots, never bound again on its own.
    const mounts = [
      ...(hbSandbox?.readOnlyRoots ?? []).map((dir) => ['--ro-bind', dir] as const),
      ...(hbSandbox?.writableRoots ?? []).map((dir) => ['--bind', dir] as const),
    ].sort(([, a], [, b]) => path.resolve(a).split(path.sep).length - path.resolve(b).split(path.sep).length);
    for (const [flag, dir] of mounts) argv.push(flag, dir, dir);
  } else {
    argv.push('--bind', cwd, cwd);
  }
  if (hbSandbox?.cargoTargetDir) {
    fs.mkdirSync(hbSandbox.cargoTargetDir, { recursive: true });
    argv.push('--bind', hbSandbox.cargoTargetDir, hbSandbox.cargoTargetDir);
  }
  if (sandboxTmpDir) {
    // Bind <cwd>/.tmp onto itself so it is a mountpoint inside the sandbox and
    // cannot be renamed or replaced with a symlink. If cwd is deeper than its
    // writable root, a sandbox could still swap an intermediate directory; in
    // Hackbot's setup cwd is the root itself (already a mountpoint), so this is
    // accepted.
    argv.push('--bind', sandboxTmpDir, sandboxTmpDir);
  }
  if (allowNetwork && hbSandbox?.proxyCaFile) {
    argv.push('--ro-bind-try', hbSandbox.proxyCaFile, hbSandbox.proxyCaFile);
  }
  const sockPath = hbSandbox?.socketPath || HB_SOCKET_PATH;
  argv.push('--bind-try', sockPath, sockPath);
  argv.push('--chdir', cwd);
  for (const [name, value] of airgapEnvironment(capToken, allowNetwork, {
    session,
    cargoTargetDir: hbSandbox?.cargoTargetDir,
    surface: hbSandbox?.surface,
    proxyUrl: hbSandbox?.proxyUrl,
    proxyCaFile: hbSandbox?.proxyCaFile,
    proxyNoProxy: hbSandbox?.proxyNoProxy,
    socketPath: hbSandbox?.socketPath,
  })) {
    argv.push('--setenv', name, value);
  }
  argv.push('--', ...command);
  return argv;
}
