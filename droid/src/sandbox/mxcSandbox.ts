/**
 * Windows per-command sandbox backend built on Microsoft Execution Containers
 * (MXC). Each command runs in a one-shot BaseContainer launched through
 * `wxc-exec.exe`. Traffic reaches the network only through the SRT HTTP
 * proxy, which applies the same domain policy and prompts as on Linux and
 * macOS.
 *
 * This module is platform-independent so its policy logic can be unit tested
 * anywhere; only the probe and launch run Windows binaries.
 */

import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { connect, createServer, type Socket } from 'net';
import path from 'path';

import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import {
  MXC_REQUESTS_DIR_NAME,
  SANDBOX_RUNTIME_FACTORY_DIR_NAME,
} from '@/sandbox/constants';
import { MxcProbeOutputSchema } from '@/sandbox/schemas';
import type {
  MxcFilesystemInputs,
  MxcFilesystemPolicy,
  MxcNetworkPolicy,
  MxcProbeResult,
  MxcProxyMux,
  MxcRequest,
} from '@/sandbox/types';
import {
  ensureWxcExecBinary,
  getManualWxcExecPath,
  getWxcExecOverridePath,
} from '@/utils/wxcExecEmbedded';

const win = path.win32;

const PROBE_TIMEOUT_MS = 20_000;
/** CreateProcess limit for the full command line, including the program. */
const MAX_WINDOWS_COMMAND_LINE_LENGTH = 32_767;
const STALE_MXC_REQUEST_AGE_MS = 10 * 60 * 1000;
/** Volumes that cannot be listed, such as an empty card reader or a disconnected share. */
const INACCESSIBLE_VOLUME_ERROR_CODES = new Set([
  'EACCES',
  'EPERM',
  'ENOENT',
  'EBUSY',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

/**
 * With allowLocalBinding, every loopback port is reachable (MXC has no
 * per-port loopback rule), including the SRT proxies.
 */
const LOOPBACK_NETWORK: MxcNetworkPolicy = {
  egress: {
    default: 'deny',
    allow: [{ to: [{ cidr: '127.0.0.0/8' }, { cidr: '::1/128' }] }],
  },
  ingress: { default: 'deny', hostLoopback: 'allow' },
};

// =============================================================================
// Binaries
// =============================================================================

/**
 * The runtime to launch: `FACTORY_MXC_BIN_DIR` when set, else the copy
 * bundled into this build (written to disk on first use), else a manual
 * install under the Factory bin directory.
 */
export function getWxcExecPath(): string {
  return (
    getWxcExecOverridePath() ?? ensureWxcExecBinary() ?? getManualWxcExecPath()
  );
}

// =============================================================================
// Probe
// =============================================================================

/**
 * Decide from `wxc-exec --probe` output whether this host can enforce Droid's
 * policy. Requires the BaseContainer tier without DACL augmentation (which
 * would rewrite host ACLs) and with denied-path support (the credential floor
 * is always a denied path).
 */
export function evaluateMxcProbe(
  stdout: string,
  request: MxcRequest
): MxcProbeResult {
  let output: unknown;
  try {
    output = JSON.parse(stdout);
  } catch {
    output = undefined;
  }
  const parsed = MxcProbeOutputSchema.safeParse(output);
  if (!parsed.success) {
    return {
      available: false,
      reason: 'the Windows sandbox runtime returned an unreadable probe result',
      warnings: [],
    };
  }
  const probe = parsed.data;
  const warnings = probe.warnings ?? [];

  if (probe.error) {
    return {
      available: false,
      reason: `the Windows sandbox runtime could not select an isolation tier: ${probe.error}`,
      warnings,
    };
  }
  if (probe.tier !== 'base-container') {
    return {
      available: false,
      reason: `Windows sandboxing needs BaseContainer support (Windows 11 24H2 or later); this host offers ${probe.tier ?? 'no isolation tier'}`,
      warnings,
    };
  }
  if (probe.needsDaclAugmentation === true) {
    return {
      available: false,
      reason:
        'Windows sandboxing would need to modify file permissions on this host',
      warnings,
    };
  }
  if (probe.probes?.baseContainerSupportsDenyPaths !== true) {
    return {
      available: false,
      reason: 'this Windows version cannot deny access to specific paths',
      warnings,
    };
  }

  const needsLoopback = request.network.ingress.hostLoopback === 'allow';
  if (
    (needsLoopback &&
      probe.probes.baseContainerSupportsIngressHostLoopbackAllow !== true) ||
    (request.runtimeConfig !== undefined &&
      probe.probes.baseContainerSupportsIdentitylessLoopbackProxy !== true)
  ) {
    return {
      available: false,
      reason:
        'this Windows version cannot limit network access to the sandbox proxy',
      warnings,
    };
  }

  const ui = probe.probes.uiCapabilities;
  for (const capability of [
    'canBlockClipboardRead',
    'canBlockClipboardWrite',
    'canBlockInputInjection',
  ] as const) {
    if (ui?.[capability] !== true) {
      return {
        available: false,
        reason: `this Windows host cannot enforce ${capability}`,
        warnings,
      };
    }
  }
  return { available: true, warnings };
}

// =============================================================================
// Request files
// =============================================================================

/**
 * Requests carry the child's environment, so they go to wxc-exec in a file
 * rather than on its command line, where process auditing and EDR record them.
 */
export function getMxcRequestDirectory(): string {
  return path.join(
    getFactoryHome(),
    getFactoryDirName(),
    SANDBOX_RUNTIME_FACTORY_DIR_NAME,
    MXC_REQUESTS_DIR_NAME
  );
}

/** Write a request for wxc-exec's `--config`, which it reads once as it starts. */
export function writeMxcRequestFile(request: MxcRequest): string {
  if (request.process.commandLine.length >= MAX_WINDOWS_COMMAND_LINE_LENGTH) {
    throw new MetaError(
      'The command is too long to run in the Windows sandbox'
    );
  }
  const directory = getMxcRequestDirectory();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${randomUUID()}.json`);
  writeFileSync(file, JSON.stringify(request), {
    encoding: 'utf8',
    mode: 0o600,
    flag: 'wx',
  });
  return file;
}

export function removeMxcRequestFile(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch (error) {
    logWarn('[Sandbox] Failed to remove a Windows sandbox request file', {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Remove request files a Droid that was killed left behind. wxc-exec reads
 * its request as it starts, so a file minutes old is no longer needed.
 */
export function removeStaleMxcRequestFiles(now = Date.now()): void {
  const directory = getMxcRequestDirectory();
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(directory, name);
    const stats = lstatSync(file, { throwIfNoEntry: false });
    if (stats?.isFile() && now - stats.mtimeMs > STALE_MXC_REQUEST_AGE_MS) {
      removeMxcRequestFile(file);
    }
  }
}

/** Run `wxc-exec --probe` for a representative request. */
export async function probeMxc(
  wxcExecPath: string,
  request: MxcRequest
): Promise<MxcProbeResult> {
  if (!existsSync(wxcExecPath)) {
    return {
      available: false,
      reason: `the Windows sandbox runtime is not installed (expected ${wxcExecPath})`,
      warnings: [],
    };
  }
  const requestFile = writeMxcRequestFile(request);
  let result: { stdout: string; stderr: string; error: Error | null };
  try {
    result = await new Promise((resolve) => {
      execFile(
        wxcExecPath,
        ['--probe', '--config', requestFile],
        { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, windowsHide: true },
        (error, stdout, stderr) => resolve({ stdout, stderr, error })
      );
    });
  } finally {
    removeMxcRequestFile(requestFile);
  }
  if (result.error) {
    const detail = result.stderr.trim() || result.error.message;
    return {
      available: false,
      reason: `the Windows sandbox runtime probe failed${detail ? `: ${detail}` : ''}`,
      warnings: [],
    };
  }
  return evaluateMxcProbe(result.stdout, request);
}

// =============================================================================
// Filesystem policy
// =============================================================================

function isWindowsPathUnder(child: string, parent: string): boolean {
  const relative = win.relative(parent, child);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${win.sep}`) &&
      !win.isAbsolute(relative))
  );
}

function isUnderAny(candidate: string, roots: readonly string[]): boolean {
  return roots.some((root) => isWindowsPathUnder(candidate, root));
}

function isSamePath(a: string, b: string): boolean {
  return win.relative(a, b) === '';
}

/** The most specific of `roots` that contains `candidate`. */
function closestRoot(
  candidate: string,
  roots: readonly string[]
): string | undefined {
  let closest: string | undefined;
  for (const root of roots) {
    if (
      isWindowsPathUnder(candidate, root) &&
      (closest === undefined || isWindowsPathUnder(root, closest))
    ) {
      closest = root;
    }
  }
  return closest;
}

function uniquePaths(paths: Iterable<string>): string[] {
  const seen = new Map<string, string>();
  for (const p of paths) {
    const key = p.toLowerCase();
    if (!seen.has(key)) seen.set(key, p);
  }
  return [...seen.values()];
}

/** Absolute Windows path, without a trailing recursive glob (`dir/**`). */
function normalizeWindowsPath(p: string): string {
  return win.resolve(p.replace(/[\\/]\*\*$/, ''));
}

/**
 * The path MXC can enforce for a possibly missing target: the target itself
 * when it exists, otherwise its first missing ancestor, whose parent exists.
 * Covering that component blocks creating the target, as SRT does on Linux.
 */
function toEnforceablePath(
  target: string,
  exists: (p: string) => boolean
): string {
  let current = target;
  while (!exists(current)) {
    const parent = win.dirname(current);
    if (parent === current || exists(parent)) return current;
    current = parent;
  }
  return current;
}

/** Local drive roots (C:\ through Z:\) that exist on this host. */
export function listDriveRoots(
  exists: (p: string) => boolean = existsSync
): string[] {
  const roots: string[] = [];
  for (let code = 'C'.charCodeAt(0); code <= 'Z'.charCodeAt(0); code++) {
    const root = `${String.fromCharCode(code)}:\\`;
    if (exists(root)) roots.push(root);
  }
  return roots;
}

/**
 * The entries of a volume root, without symlinks whose targets are missing
 * (MXC refuses to start with one in its policy). `[]` for a volume that cannot
 * be listed, such as an empty removable drive.
 */
export function listVolumeRootChildren(root: string): string[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    const code = getErrorCode(error);
    if (code !== undefined && INACCESSIBLE_VOLUME_ERROR_CODES.has(code)) {
      return [];
    }
    throw new MetaError('Failed to list a writable drive for the sandbox', {
      cause: error,
    });
  }
  return entries
    .map((entry) => ({ entry, child: win.join(root, entry.name) }))
    .filter(
      ({ entry, child }) =>
        !entry.isSymbolicLink() ||
        statSync(child, { throwIfNoEntry: false }) !== undefined
    )
    .map(({ child }) => child);
}

function isVolumeRoot(p: string): boolean {
  return win.dirname(p) === p;
}

/**
 * Translate Droid's filesystem policy to MXC paths with the precedence SRT
 * gives it on Linux:
 * - denyWrite wins over writable roots.
 * - A writable folder at or under a denyRead stays readable and writable, as
 *   SRT re-binds write folders over a denyRead's tmpfs. A deny strictly
 *   inside a writable root still applies, and so does a deny on a writable
 *   file, which SRT masks with /dev/null.
 * - A deny on a volume root covers the volume's entries, as SRT applies a `/`
 *   deny to each top-level entry, so a write grant on the same volume root
 *   does not outrank it.
 * - allowRead is not an OS-level exception, as on macOS and Linux.
 * - The credential floor always wins.
 * MXC applies the most specific entry, and the strictest one when entries
 * name the same path.
 */
export function buildMxcFilesystemPolicy(
  inputs: MxcFilesystemInputs,
  exists: (p: string) => boolean = existsSync,
  listChildren: (root: string) => string[] = listVolumeRootChildren,
  isDirectory: (p: string) => boolean = (p) =>
    statSync(p, { throwIfNoEntry: false })?.isDirectory() === true
): MxcFilesystemPolicy {
  const enforceable = (paths: readonly string[]) =>
    uniquePaths(
      paths.map((p) => toEnforceablePath(normalizeWindowsPath(p), exists))
    );
  const credentialDenied = enforceable(inputs.credentialDenyRead);
  const denyWrite = inputs.denyWrite.map(normalizeWindowsPath);
  const configuredRoots = uniquePaths(
    inputs.writableRoots.map(normalizeWindowsPath)
  ).filter(
    (p) =>
      exists(p) &&
      !credentialDenied.some((d) => isSamePath(d, p)) &&
      !isUnderAny(p, denyWrite)
  );
  const reboundRoots = configuredRoots.filter(
    (root) => !isVolumeRoot(root) && isDirectory(root)
  );
  const userDenied = enforceable(inputs.denyRead).filter(
    (d) => !reboundRoots.some((root) => isSamePath(root, d))
  );
  const deniedPaths = uniquePaths([...credentialDenied, ...userDenied]);

  const grantedRoots = configuredRoots.filter(
    (root) => !deniedPaths.some((d) => isSamePath(d, root))
  );
  // MXC does not extend a write grant on a volume root (`D:\`) to its
  // contents, so each current entry is granted as well, as Codex does.
  // Entries created at the top of the volume later are not writable.
  const writableRoots = uniquePaths(
    grantedRoots.flatMap((root) =>
      isVolumeRoot(root)
        ? [
            root,
            ...listChildren(root).filter(
              (p) =>
                exists(p) &&
                !deniedPaths.some((d) => isSamePath(d, p)) &&
                !isUnderAny(p, denyWrite)
            ),
          ]
        : [root]
    )
  );

  // Paths outside every writable root are already read-only. Beneath a deny
  // that is closer than any grant, a read-only entry would re-open reads, and
  // the deny already blocks writes.
  const protectedInsideWritable = denyWrite
    .filter((p) => isUnderAny(p, writableRoots))
    .map((p) => toEnforceablePath(p, exists))
    .filter((p) => {
      const deny = closestRoot(p, deniedPaths);
      if (deny === undefined) return true;
      const grant = closestRoot(p, writableRoots);
      return (
        grant !== undefined &&
        isWindowsPathUnder(grant, deny) &&
        !isSamePath(grant, deny)
      );
    });

  return {
    readwritePaths: writableRoots,
    readonlyPaths: uniquePaths([
      // The same path as a write grant would make it read-only.
      ...inputs.readableRoots.filter(
        (root) => !writableRoots.some((w) => isSamePath(w, root))
      ),
      ...protectedInsideWritable.filter(exists),
    ]),
    // MXC ignores read-only entries for missing paths. Denying them prevents
    // creation; there is no existing content whose read access must be kept.
    deniedPaths: uniquePaths([
      ...deniedPaths,
      ...protectedInsideWritable.filter((p) => !exists(p)),
    ]),
  };
}

/**
 * Startup, editor, and git config paths at the top of a writable root that
 * stay read-only: SRT's dangerous files and directories, plus `.git/hooks`
 * and `.git/config`. Nested copies are not discovered, as in Codex.
 */
export function collectMandatoryWriteProtections(
  cwd: string,
  dangerousNames: readonly string[],
  exists: (p: string) => boolean = existsSync
): string[] {
  const protectedPaths = dangerousNames.map((name) => win.resolve(cwd, name));
  // A worktree's `.git` is a file, and a missing `.git` must stay creatable
  // for `git init`.
  const dotGit = win.resolve(cwd, '.git');
  if (exists(win.join(dotGit, 'HEAD'))) {
    protectedPaths.push(win.join(dotGit, 'hooks'), win.join(dotGit, 'config'));
  }
  return protectedPaths;
}

// =============================================================================
// Process
// =============================================================================

/**
 * Build the container's environment. MXC uses it verbatim (nothing from the
 * host leaks in) and refuses to start without LOCALAPPDATA. Windows names are
 * case-insensitive, so later entries replace earlier ones regardless of case,
 * and an undefined override removes the variable.
 */
export function buildMxcProcessEnv(
  env: NodeJS.ProcessEnv,
  overrides: Record<string, string | undefined>,
  hostEnv: NodeJS.ProcessEnv = process.env
): string[] {
  const entries = new Map<string, string>();
  const set = (key: string, value: string | undefined) => {
    if (!key || key.includes('=') || key.includes('\0')) return;
    const id = key.toUpperCase();
    entries.delete(id);
    if (value === undefined || value.includes('\0')) return;
    entries.set(id, `${key}=${value}`);
  };
  for (const [key, value] of Object.entries(env)) set(key, value);
  for (const [key, value] of Object.entries(overrides)) set(key, value);
  for (const required of ['LOCALAPPDATA', 'SystemRoot', 'SystemDrive']) {
    if (entries.has(required.toUpperCase())) continue;
    const hostKey = Object.keys(hostEnv).find(
      (key) => key.toUpperCase() === required.toUpperCase()
    );
    set(required, hostKey ? hostEnv[hostKey] : undefined);
  }
  return [...entries.values()];
}

/**
 * Git config that trusts the repository a command starts in and the
 * repositories nested under it. The container runs as its own identity, so Git
 * would otherwise refuse the user's repositories as owned by someone else.
 * Entries go after any the environment already carries.
 */
export function buildGitSafeDirectoryEnv(
  env: NodeJS.ProcessEnv,
  gitRoot: string | null
): Record<string, string> {
  if (!gitRoot) return {};
  const countKey = Object.keys(env).find(
    (key) => key.toUpperCase() === 'GIT_CONFIG_COUNT'
  );
  const existing = Number(countKey ? env[countKey] : 0);
  let count = Number.isSafeInteger(existing) && existing > 0 ? existing : 0;
  // Git compares safe.directory against its own forward-slash form of the path.
  const root = gitRoot.replaceAll('\\', '/');
  const entries: Record<string, string> = {};
  for (const directory of [root, `${root}/*`]) {
    entries[`GIT_CONFIG_KEY_${count}`] = 'safe.directory';
    entries[`GIT_CONFIG_VALUE_${count}`] = directory;
    count += 1;
  }
  entries.GIT_CONFIG_COUNT = String(count);
  return entries;
}

// =============================================================================
// Network
// =============================================================================

/** SOCKS4 and SOCKS5 open with their version byte; HTTP opens with a letter. */
const SOCKS_FIRST_BYTES = new Set([0x04, 0x05]);
const PROXY_MUX_FIRST_BYTE_TIMEOUT_MS = 10_000;
/** How long a connection one side has ended may sit idle. */
const PROXY_MUX_HALF_CLOSED_IDLE_MS = 60_000;

/**
 * Serve SRT's HTTP and SOCKS proxies on one loopback port. MXC lets a
 * container reach only the single host proxy port it names, so without this
 * SOCKS clients (SSH, database tools, ALL_PROXY users) have no way out.
 * Domain filtering stays in SRT's proxies; this only forwards bytes.
 */
export async function startMxcProxyMux({
  httpProxyPort,
  socksProxyPort,
}: {
  httpProxyPort: number;
  socksProxyPort: number | undefined;
}): Promise<MxcProxyMux> {
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };
  // Half-open on both legs: a client that ends its request still reads the
  // response, as it would talking to the proxy directly. pipe() forwards each
  // end to the other side.
  const server = createServer({ allowHalfOpen: true }, (client) => {
    track(client);
    client.on('error', () => client.destroy());
    const timer = setTimeout(
      () => client.destroy(),
      PROXY_MUX_FIRST_BYTE_TIMEOUT_MS
    );
    timer.unref();
    client.once('data', (first: Buffer) => {
      clearTimeout(timer);
      client.pause();
      const target = SOCKS_FIRST_BYTES.has(first[0]!)
        ? socksProxyPort
        : httpProxyPort;
      if (target === undefined) {
        client.destroy();
        return;
      }
      const upstream = connect({
        port: target,
        host: '127.0.0.1',
        allowHalfOpen: true,
      });
      track(upstream);
      upstream.on('error', () => upstream.destroy());
      upstream.once('close', (hadError) => {
        if (hadError) client.destroy();
      });
      client.once('close', (hadError) => {
        if (hadError) upstream.destroy();
      });
      // After one side ends, nothing else closes a peer that never does.
      let idleTimed = false;
      const timeIdleAfterEnd = () => {
        if (idleTimed) return;
        idleTimed = true;
        for (const socket of [client, upstream]) {
          socket.setTimeout(PROXY_MUX_HALF_CLOSED_IDLE_MS, () => {
            client.destroy();
            upstream.destroy();
          });
        }
      };
      client.once('end', timeIdleAfterEnd);
      upstream.once('end', timeIdleAfterEnd);
      upstream.write(first);
      client.pipe(upstream);
      upstream.pipe(client);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.unref();
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new MetaError('The Windows sandbox proxy did not bind a port');
  }
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** `NAME=value` entries, as SRT's `generateProxyEnvVars` returns them. */
export function parseEnvAssignments(
  assignments: readonly string[]
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const assignment of assignments) {
    const separator = assignment.indexOf('=');
    if (separator > 0) {
      env[assignment.slice(0, separator)] = assignment.slice(separator + 1);
    }
  }
  return env;
}

/**
 * The network part of a request. By default the proxy mux is the only way
 * out: named as MXC's host proxy, it is the one loopback port the command can
 * reach. MXC accepts a host proxy only with inbound traffic and host loopback
 * allowed, which also admits inbound connections from the private network
 * (MXC docs/backends/process-container/networking.md). MXC passes any
 * protocol to that port, not only HTTP.
 */
export function buildMxcNetwork({
  proxyPort,
  allowLocalBinding,
}: {
  proxyPort: number | undefined;
  allowLocalBinding: boolean;
}): Pick<MxcRequest, 'network' | 'runtimeConfig'> {
  if (allowLocalBinding) return { network: LOOPBACK_NETWORK };
  if (proxyPort === undefined) {
    return {
      network: {
        egress: { default: 'deny' },
        ingress: { default: 'deny', hostLoopback: 'deny' },
      },
    };
  }
  return {
    network: {
      egress: { default: 'deny' },
      ingress: { default: 'allow', hostLoopback: 'allow' },
    },
    runtimeConfig: { networkProxy: `http://127.0.0.1:${proxyPort}` },
  };
}

export function buildMxcRequest({
  commandLine,
  cwd,
  env,
  filesystem,
  network,
}: {
  commandLine: string;
  cwd: string;
  env: string[];
  filesystem: MxcFilesystemPolicy;
  network: Pick<MxcRequest, 'network' | 'runtimeConfig'>;
}): MxcRequest {
  return {
    version: '1.0.0',
    containment: 'processcontainer',
    lifecycle: { destroyOnExit: true, preservePolicy: false },
    process: { commandLine, cwd, env },
    filesystem,
    ...network,
    ui: { disable: false, clipboard: 'none', injection: false },
    fallback: { allowDaclMutation: false },
  };
}
