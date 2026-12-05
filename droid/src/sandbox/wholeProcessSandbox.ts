import { spawn } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { constants as fsConstants, promises as fsPromises } from 'fs';
import { syncBuiltinESMExports } from 'module';
import { dirname, join, relative } from 'path';

import { containsGlobChars } from '@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js';
import shellquote from 'shell-quote';
import { z } from 'zod';

import { SandboxMode } from '@factory/droid-sdk-core/protocol/settings';
import { EnvironmentVariable, FactoryEnv } from '@factory/environment';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  isBunVirtualFilesystemPath,
  resolveDroidCommand,
} from '@factory/runtime/cli';
import { getProcessEnvironment } from '@factory/runtime/environment';
import { getHostIdentityService, holdBeacon } from '@factory/runtime/host';
import {
  isFactorydWorkloadRoutingActive,
  withWorkloadCgroup,
} from '@factory/runtime/shell';
import {
  getErrorCode,
  isMissingPathError,
} from '@factory/utils/errors/errorCode';
import { canonicalJsonStringify } from '@factory/utils/json';
import { domainMatchesPattern } from '@factory/utils/settings';

import { getEnv } from '@/environment';
import { parseMountRecord } from '@/perf-engine/procfs';
import type { MountRecord } from '@/perf-engine/types';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { buildSandboxConfig } from '@/sandbox/buildSandboxConfig';
import {
  DROID_SANDBOXED_ENV,
  DROID_WHOLE_PROCESS_SANDBOX_CONTROL_FD_ENV,
  DROID_WHOLE_PROCESS_SANDBOX_GUARD_PATH_ENV,
} from '@/sandbox/constants';
import {
  DroidSandboxManager,
  getFactoryDenyWriteFloorEntries,
} from '@/sandbox/DroidSandboxManager';
import type {
  GuardFileContents,
  ProcessEnv,
  SandboxConfig,
  SandboxedChildLaunchStdio,
  ValidatedWholeProcessChildLaunch,
  WholeProcessNetworkProbeSpec,
} from '@/sandbox/types';
import {
  buildSandboxedChildStdio,
  createSupervisorControlChannel,
  getChildControlChannel,
  type WholeProcessControlChannel,
} from '@/sandbox/wholeProcessControlChannel';
import {
  handleWholeProcessCredentialRequest,
  installWholeProcessCredentialBroker,
} from '@/sandbox/wholeProcessCredentialBroker';
import {
  handleWholeProcessExitSpoolRequest,
  installWholeProcessExitSpoolBroker,
} from '@/sandbox/wholeProcessExitSpoolBroker';
import { spawnWholeProcessNetworkProbeChild } from '@/sandbox/wholeProcessNetworkProbe';
import {
  handleWholeProcessOrgSettingsCacheRequest,
  installWholeProcessOrgSettingsCacheBroker,
} from '@/sandbox/wholeProcessOrgSettingsCacheBroker';
import {
  isWholeProcessSandboxRequested,
  loadWholeProcessSandboxBootstrapSettings,
} from '@/sandbox/wholeProcessSandboxSettings';
import {
  getValidatedWholeProcessChildLaunch,
  recordValidatedWholeProcessChildLaunch,
} from '@/sandbox/wholeProcessSandboxState';
import {
  installWholeProcessUserSettingsBroker,
  serveWholeProcessUserSettingsFiles,
} from '@/sandbox/wholeProcessUserSettingsBroker';
import { adoptRootHistoryFile } from '@/services/HistoryService';
import { launchRequiresOrgPolicy } from '@/utils/cliDotenv';
import { ensureAllSecurePermissions } from '@/utils/filePermissions';
import { classifyStartupProcess } from '@/utils/startupProcess';
import { loadSystemCertificates } from '@/utils/systemCertificates';

import type { SandboxSettings } from '@factory/common/settings';
import type { DroidCommand } from '@factory/runtime/cli';
import type { Duplex } from 'stream';

interface GuardFileStat {
  uid?: number;
  mode?: number;
}

/**
 * Launch-attestation input written by the supervisor and read back by the
 * child. Schema-validated before any attestation branch so a malformed or
 * truncated guard can never satisfy a partial manual check.
 */
const GuardFileSchema = z.object({
  version: z.literal(1),
  launchId: z.string(),
  configHash: z.string(),
  supervisorPid: z.number().int().positive(),
  bridgeDirectoryPath: z.string(),
  denyReadCanaryPath: z.string(),
  denyReadCanarySecret: z.string(),
  denyWriteCanaryPath: z.string(),
  checkoutClaimDirectories: z.array(z.string()),
  expectedProxyEnv: z.object({
    HTTP_PROXY: z.string().optional(),
    HTTPS_PROXY: z.string().optional(),
    ALL_PROXY: z.string().optional(),
  }),
});

interface LaunchCanaries {
  launchDirectoryPath: string;
  rootPath: string;
  denyReadDirectoryPath: string;
  denyReadCanaryPath: string;
  denyReadCanarySecret: string;
  denyWriteCanaryPath: string;
}

interface NetworkPolicyProbeTarget {
  host: string;
  port: number;
  policyDerived: true;
  challengeId: string;
}

interface FilesystemPolicyChallenge {
  allowedScratchPath: string;
  deniedWritePaths: string[];
}

interface ChildPolicyChallenge {
  challengeId: string;
  filesystem: FilesystemPolicyChallenge;
  networkProbeTargets: NetworkPolicyProbeTarget[];
}

type PermissionBridgeDecision =
  | { decision: 'deny'; errorCode?: string }
  | { decision: 'allow_once' }
  | { decision: 'allow_always'; allowPattern?: string };

type WholeProcessChildValidationResult =
  | ({ ok: true } & ValidatedWholeProcessChildLaunch)
  | { ok: false; reason: string };

type FilesystemPolicyProbeResult = { ok: true } | { ok: false; reason: string };

interface ChildRuntimeProbeDeps {
  probeFilesystemCanaries: (guard: GuardFileContents) => Promise<boolean>;
  probeConfiguredFilesystemPolicy: (
    config: SandboxConfig,
    guard: GuardFileContents,
    challenge: FilesystemPolicyChallenge
  ) => Promise<FilesystemPolicyProbeResult>;
  probeRawNetworkBlocked: (
    target: NetworkPolicyProbeTarget
  ) => Promise<boolean>;
  probeDescendantNetworkBlocked: (
    target: NetworkPolicyProbeTarget
  ) => Promise<boolean>;
  performSupervisorAttestation: (
    guard: GuardFileContents,
    env: ProcessEnv,
    policyProbeDigest: string
  ) => Promise<boolean>;
  createPolicyChallengeId: () => string;
}

interface WholeProcessSandboxManager {
  checkPlatformSupport(): Promise<{ supported: boolean; reason?: string }>;
  checkDependencies(): Promise<{
    satisfied: boolean;
    errors: string[];
    warnings: string[];
  }>;
  initialize(
    config: SandboxConfig,
    cwd?: string,
    sandboxAskCallback?: (params: {
      host: string;
      port: number | undefined;
    }) => Promise<boolean>
  ): Promise<void>;
  isActive(): boolean;
  wrapCommand(command: string): Promise<string>;
  allowDomain(domain: string): Promise<void>;
  getProxyEnv?(): Record<string, string>;
  shutdown(): Promise<void>;
}

interface RunSandboxedCommandResult {
  code: number | null;
  signal: NodeJS.Signals | null;
}

// Invoked synchronously once the sandboxed child is spawned, with the duplex
// control-channel stream (the supervisor end of the inherited fd). The
// supervisor wires its endpoint here before the child boots.
type OnControlChannelStream = (stream: Duplex) => void;

/** The IPC surface shared by `process` (toward the parent) and a ChildProcess. */
interface IpcEndpoint {
  connected: boolean;
  send?(
    message: unknown,
    sendHandle: undefined,
    options: undefined,
    callback: (error: Error | null) => void
  ): boolean;
  disconnect(): void;
  on(
    event: 'message' | 'disconnect',
    listener: (message?: unknown) => void
  ): unknown;
  removeListener(
    event: 'message' | 'disconnect',
    listener: (message?: unknown) => void
  ): unknown;
}

interface EnsureWholeProcessSandboxDeps {
  env: ProcessEnv;
  /** The launch command line the sealed child is re-executed with. */
  argv: string[];
  /**
   * The `--settings` the launch was dispatched with. The policy refresh
   * reads with it, as the seal did.
   */
  runtimeSettingsPathInput: string | undefined;
  /**
   * The command dispatch resolved. `argv` can be a rewritten copy, and no
   * argv heuristic tells a root option's value (`--settings policy.json
   * daemon`) from the subcommand.
   */
  subcommand: string | undefined;
  /**
   * Whether this process's launch requires its organization's policy. The
   * process took that out of its environment as it started, and the sealed
   * child is the same launch.
   */
  requireOrgPolicy: boolean;
  execPath: string;
  /**
   * True when this process was itself spawned with an `ipc` stdio slot (the
   * desktop daemon manager launching `droid daemon --listen ipc`). The sealed
   * child must then inherit a mirrored channel or `--listen ipc` fails closed.
   */
  hasParentIpcChannel: boolean;
  pid: number;
  uid?: number;
  platform: NodeJS.Platform;
  makeManager: () => WholeProcessSandboxManager;
  createLaunchId: () => string;
  createGuardPath: (launchId: string) => string;
  writeGuardFile: (path: string, contents: GuardFileContents) => Promise<void>;
  readGuardFile: (path: string) => Promise<string>;
  statGuardFile: (path: string) => Promise<GuardFileStat>;
  removeGuardFile: (path: string) => Promise<void>;
  readCurrentNetworkNamespace: () => Promise<string | undefined>;
  probeUnixSocketCreationBlocked: (socketPath: string) => Promise<boolean>;
  probeFilesystemCanaries: (guard: GuardFileContents) => Promise<boolean>;
  probeConfiguredFilesystemPolicy: (
    config: SandboxConfig,
    guard: GuardFileContents,
    challenge: FilesystemPolicyChallenge
  ) => Promise<FilesystemPolicyProbeResult>;
  probeRawNetworkBlocked: (
    target: NetworkPolicyProbeTarget
  ) => Promise<boolean>;
  probeDescendantNetworkBlocked: (
    target: NetworkPolicyProbeTarget
  ) => Promise<boolean>;
  performSupervisorAttestation: (
    guard: GuardFileContents,
    env: ProcessEnv,
    policyProbeDigest: string
  ) => Promise<boolean>;
  createPolicyChallengeId: () => string;
  createLaunchCanaries: (launchId: string) => Promise<LaunchCanaries>;
  removeLaunchCanaries: (canaries: LaunchCanaries) => Promise<void>;
  /**
   * The `claims/` directory of each Factory checkout containing the launch
   * directory. The sealed child claims those checkouts at startup, and a
   * claim is a file in the main repository's Git admin directory, which no
   * other writable root of the seal covers.
   */
  listCheckoutClaimDirectories: () => Promise<string[]>;
  /** The `<pid>-<start>` this process's checkout claims carry. */
  readClaimHolder: () => Promise<string>;
  /**
   * Host state the sealed child reads but cannot write: host.json, the system
   * certificate cache, secured file modes on the deny-write floor, and the
   * one-shot move of root-level state into the operational layout.
   */
  materializeHostState: () => Promise<void>;
  /** The policy as it stands now, read the way the seal read it. */
  loadCurrentSandboxSettings: (
    runtimeSettingsPathInput: string | undefined
  ) => Promise<SandboxSettings | undefined>;
  runSandboxedCommand: (
    command: string,
    launch: SandboxedChildLaunchStdio,
    onChannel?: OnControlChannelStream
  ) => Promise<RunSandboxedCommandResult>;
  exitProcess: (code: number) => void;
}

type EnsureWholeProcessSandboxResult =
  | { status: 'not_requested' }
  | { status: 'already_sandboxed' }
  | { status: 'supervisor_exited'; code: number };

type ValidationDeps = Pick<
  EnsureWholeProcessSandboxDeps,
  | 'pid'
  | 'uid'
  | 'readGuardFile'
  | 'statGuardFile'
  | 'readCurrentNetworkNamespace'
  | 'probeUnixSocketCreationBlocked'
> &
  ChildRuntimeProbeDeps;

interface MutableNetModule {
  connect: (...args: unknown[]) => unknown;
  createConnection: (...args: unknown[]) => unknown;
}

const patchedNetModules = new WeakSet<object>();
const WHOLE_PROCESS_RUNTIME_ROOT = '/tmp/factory/droid-whole-process';
const DENIED_NETWORK_PROBE_CANDIDATES = [
  { host: '1.1.1.1', port: 80 },
  { host: '1.0.0.1', port: 80 },
  { host: '8.8.8.8', port: 80 },
  { host: '8.8.4.4', port: 80 },
  { host: '9.9.9.9', port: 80 },
  { host: '149.112.112.112', port: 80 },
  { host: '208.67.222.222', port: 80 },
  { host: '208.67.220.220', port: 80 },
  { host: '64.6.64.6', port: 80 },
  { host: '64.6.65.6', port: 80 },
  { host: '76.76.2.0', port: 80 },
  { host: '76.76.10.0', port: 80 },
] as const;
const DENIED_NETWORK_PROBE_COUNT = 2;

function defaultLaunchDirectoryPath(launchId: string): string {
  return join(WHOLE_PROCESS_RUNTIME_ROOT, `${process.pid}-${launchId}`);
}

function defaultCreateGuardPath(launchId: string): string {
  return join(defaultLaunchDirectoryPath(launchId), 'guard.json');
}

async function defaultWriteGuardFile(
  filePath: string,
  contents: GuardFileContents
): Promise<void> {
  await fsPromises.writeFile(filePath, JSON.stringify(contents), {
    mode: 0o600,
  });
}

/**
 * Mirrors the supervisor's inherited IPC channel onto the sealed child so the
 * parent that spawned droid sees the sandboxed process as its direct child:
 * messages flow both ways and a disconnect on either side reaches the other.
 * Messages are opaque JSON values; nothing is inspected or logged.
 */
function relayParentIpc(parent: IpcEndpoint, child: IpcEndpoint): () => void {
  // Delivery failures are taken through the send callback: without one Node
  // raises them as 'error' events on `process` or the child, and an unhandled
  // one would crash the supervisor and orphan the sealed child. A dead channel
  // also emits 'disconnect', which is what actually gets mirrored.
  const forward =
    (target: IpcEndpoint, operation: 'relay_to_child' | 'relay_to_parent') =>
    (message?: unknown): void => {
      if (!target.connected || !target.send) {
        return;
      }
      const report = (error: unknown): void => {
        if (error) {
          logWarn('[Sandbox] Failed to relay a parent IPC message', {
            operation,
            errorName: error instanceof Error ? error.name : typeof error,
          });
        }
      };
      try {
        target.send(message, undefined, undefined, report);
      } catch (error) {
        report(error);
      }
    };
  const toChild = forward(child, 'relay_to_child');
  const toParent = forward(parent, 'relay_to_parent');
  const disconnectChild = (): void => {
    if (child.connected) {
      child.disconnect();
    }
  };
  const disconnectParent = (): void => {
    if (parent.connected) {
      parent.disconnect();
    }
  };
  parent.on('message', toChild);
  parent.on('disconnect', disconnectChild);
  child.on('message', toParent);
  child.on('disconnect', disconnectParent);
  return () => {
    parent.removeListener('message', toChild);
    parent.removeListener('disconnect', disconnectChild);
    child.removeListener('message', toParent);
    child.removeListener('disconnect', disconnectParent);
  };
}

export async function defaultRunSandboxedCommand(
  command: string,
  launch: SandboxedChildLaunchStdio,
  onChannel?: OnControlChannelStream,
  spawnFn: typeof spawn = spawn,
  parentIpc: IpcEndpoint = process
): Promise<RunSandboxedCommandResult> {
  const relayIpc = launch.stdio.includes('ipc');
  if (relayIpc && !parentIpc.connected) {
    // The parent hung up while the supervisor was still preparing the seal,
    // before any relay could observe it. A `--listen ipc` child would exit 0
    // on the same discovery; do that here instead of launching it to find out.
    logInfo(
      '[Sandbox] Parent IPC channel disconnected before the sandboxed child launched, exiting'
    );
    return { code: 0, signal: null };
  }
  return await new Promise((resolve, reject) => {
    // The last stdio slot is a duplex pipe: the supervisor keeps this end and
    // the child inherits the other as its control fd. Possession of the fd is
    // the capability; no bearer token crosses the boundary.
    const child = spawnFn(command, {
      shell: true,
      stdio: launch.stdio,
      // Bun-compiled children only speak the JSON IPC serialization.
      ...(relayIpc ? { serialization: 'json' as const } : {}),
      env: getProcessEnvironment(),
    });

    const controlStream = child.stdio[launch.controlFd] as
      | Duplex
      | null
      | undefined;
    if (controlStream && onChannel) {
      onChannel(controlStream);
    }
    // Attached in the same tick as the spawn and the connected check above, so
    // no parent 'disconnect' can slip between them unobserved.
    const detachIpcRelay = relayIpc
      ? relayParentIpc(parentIpc, child)
      : undefined;

    const forwardSignal = (signal: NodeJS.Signals): void => {
      if (!child.killed) {
        child.kill(signal);
      }
    };
    const forwardSigint = (): void => forwardSignal('SIGINT');
    const forwardSigterm = (): void => forwardSignal('SIGTERM');
    const forwardSighup = (): void => forwardSignal('SIGHUP');

    process.once('SIGINT', forwardSigint);
    process.once('SIGTERM', forwardSigterm);
    process.once('SIGHUP', forwardSighup);

    const detach = (): void => {
      detachIpcRelay?.();
      process.removeListener('SIGINT', forwardSigint);
      process.removeListener('SIGTERM', forwardSigterm);
      process.removeListener('SIGHUP', forwardSighup);
    };

    child.once('error', (error) => {
      detach();
      reject(error);
    });
    child.once('exit', (code, signal) => {
      detach();
      resolve({ code, signal });
    });
  });
}

async function defaultReadCurrentNetworkNamespace(): Promise<
  string | undefined
> {
  try {
    return await fsPromises.readlink('/proc/self/ns/net');
  } catch (error) {
    logWarn('[Sandbox] Failed to read network namespace proof', {
      cause: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

interface NativeSockets {
  socket(domain: number, type: number, protocol: number): number;
  bind(fd: number, address: Uint8Array, length: number): number;
  listen(fd: number, backlog: number): number;
  close(fd: number): number;
  unlink(path: string): number;
  errno(): number;
  dispose(): void;
}

async function loadNativeSockets(
  platform: 'linux' | 'darwin'
): Promise<NativeSockets> {
  const bunFfiSpecifier = 'bun:ffi';
  const { dlopen, FFIType, ptr, read } = (await import(
    bunFfiSpecifier
  )) as typeof import('bun:ffi');
  const errnoAccessor = platform === 'linux' ? '__errno_location' : '__error';
  const libc = dlopen(
    platform === 'linux' ? 'libc.so.6' : 'libSystem.B.dylib',
    {
      socket: {
        args: [FFIType.i32, FFIType.i32, FFIType.i32],
        returns: FFIType.i32,
      },
      bind: {
        args: [FFIType.i32, FFIType.ptr, FFIType.u32],
        returns: FFIType.i32,
      },
      listen: {
        args: [FFIType.i32, FFIType.i32],
        returns: FFIType.i32,
      },
      close: { args: [FFIType.i32], returns: FFIType.i32 },
      unlink: { args: [FFIType.ptr], returns: FFIType.i32 },
      [errnoAccessor]: { args: [], returns: FFIType.ptr },
    }
  );

  return {
    socket: libc.symbols.socket,
    bind: (fd, address, length) => libc.symbols.bind(fd, ptr(address), length),
    listen: libc.symbols.listen,
    close: libc.symbols.close,
    unlink: (path) => libc.symbols.unlink(ptr(Buffer.from(`${path}\0`))),
    errno: () => {
      const errnoPtr = libc.symbols[errnoAccessor]() as
        | import('bun:ffi').Pointer
        | null;
      return errnoPtr ? read.i32(errnoPtr) : -1;
    },
    dispose: () => libc.close(),
  };
}

async function canCreateRegularFileAt(path: string): Promise<boolean> {
  try {
    await fsPromises.writeFile(path, '', { flag: 'wx' });
    await fsPromises.rm(path);
    return true;
  } catch {
    return false;
  }
}

export async function defaultProbeUnixSocketCreationBlocked(
  socketPath: string,
  load: typeof loadNativeSockets = loadNativeSockets
): Promise<boolean> {
  const platform = process.platform;
  if (platform !== 'linux' && platform !== 'darwin') {
    return false;
  }

  let native: NativeSockets | undefined;
  try {
    await fsPromises.rm(socketPath, { force: true });
    native = await load(platform);
    const AF_UNIX = 1;
    const SOCK_STREAM = 1;
    const SOCK_CLOEXEC = platform === 'linux' ? 0o2000000 : 0;
    const fd = native.socket(AF_UNIX, SOCK_STREAM + SOCK_CLOEXEC, 0);
    if (fd < 0) {
      // Only socket() EPERM proves the seccomp restriction; bind/listen errors
      // can instead come from ordinary filesystem permissions.
      return native.errno() === 1;
    }

    let bound = false;
    try {
      const name = Buffer.from(socketPath);
      const sunPathMax = platform === 'linux' ? 108 : 104;
      if (name.length >= sunPathMax || name.includes(0)) {
        return false;
      }
      const addrLen = 2 + name.length + 1;
      const address = new Uint8Array(2 + sunPathMax);
      if (platform === 'linux') {
        new DataView(address.buffer).setUint16(0, AF_UNIX, true);
      } else {
        // Darwin uses sun_len + sun_family, rather than Linux's u16 family.
        address[0] = addrLen;
        address[1] = AF_UNIX;
      }
      address.set(name, 2);
      if (native.bind(fd, address, addrLen) < 0) {
        // Seatbelt allows socket() and denies bind() with EPERM. A same-uid
        // process can also get EPERM from an immutable directory, so only
        // count it when a regular file can still be created at that path.
        return (
          platform === 'darwin' &&
          native.errno() === 1 &&
          (await canCreateRegularFileAt(socketPath))
        );
      }
      bound = true;
      native.listen(fd, 1);
      return false;
    } finally {
      native.close(fd);
      if (bound) {
        native.unlink(socketPath);
      }
    }
  } catch (error) {
    logWarn('[Sandbox] Failed to probe native Unix socket creation', {
      cause: error instanceof Error ? error.message : String(error),
    });
    return false;
  } finally {
    native?.dispose();
  }
}

function hashStable(value: object): string {
  return createHash('sha256')
    .update(canonicalJsonStringify(value))
    .digest('hex');
}

/**
 * Launch-independent fingerprint of the effective sandbox policy. Unlike the
 * guard's configHash (which folds in per-launch bridge/canary paths), this
 * hashes only the resolved policy, so SandboxService can detect whether a
 * reloaded whole-process policy actually differs from the one enforced at
 * launch without needing the guard file.
 */
export function computeWholeProcessPolicyHash(
  settings: SandboxSettings
): string {
  const { filesystem, network, ...rest } = buildSandboxConfig(settings);
  // The lists are sets, but their order follows the order a reader folded the
  // hierarchy levels in. The seal and the settings resolver fold in different
  // orders, so the hash must not see it.
  const sorted = (values: readonly string[] = []): string[] =>
    [...values].sort();
  return hashStable({
    ...rest,
    filesystem: {
      allowWrite: sorted(filesystem.allowWrite),
      allowRead: sorted(filesystem.allowRead),
      denyWrite: sorted(filesystem.denyWrite),
      denyRead: sorted(filesystem.denyRead),
    },
    network: {
      ...network,
      allowedDomains: sorted(network.allowedDomains),
      deniedDomains: sorted(network.deniedDomains),
      allowUnixSockets: sorted(network.allowUnixSockets),
    },
  });
}

function isPathUnder(filePath: string, dirPath: string): boolean {
  const normalizedDir = dirPath.endsWith('/') ? dirPath.slice(0, -1) : dirPath;
  return filePath === normalizedDir || filePath.startsWith(`${normalizedDir}/`);
}

function isPathUnderAny(filePath: string, paths: string[]): boolean {
  return paths.some((path) => isPathUnder(filePath, path));
}

function buildWholeProcessSandboxConfig(
  baseConfig: SandboxConfig,
  launchPaths: {
    bridgeDirectoryPath: string;
    canaryRootPath: string;
    denyReadCanaryDirectoryPath: string;
    denyWriteCanaryPath: string;
    checkoutClaimDirectories: string[];
  }
): SandboxConfig {
  return {
    ...baseConfig,
    filesystem: {
      allowRead: baseConfig.filesystem.allowRead,
      allowWrite: [
        ...baseConfig.filesystem.allowWrite,
        launchPaths.bridgeDirectoryPath,
        launchPaths.canaryRootPath,
      ],
      allowWriteEntries: launchPaths.checkoutClaimDirectories,
      denyRead: [
        ...baseConfig.filesystem.denyRead,
        launchPaths.denyReadCanaryDirectoryPath,
      ],
      denyWrite: [
        ...baseConfig.filesystem.denyWrite,
        launchPaths.denyWriteCanaryPath,
      ],
    },
    network: {
      ...baseConfig.network,
      allowAllUnixSockets: false,
    },
  };
}

function getGuardCanaryRootPath(guard: GuardFileContents): string {
  return dirname(dirname(guard.denyReadCanaryPath));
}

function sortByChallengeDigest<T>(
  values: readonly T[],
  challengeId: string
): T[] {
  return [...values].sort((left, right) =>
    hashStable({ challengeId, value: left }).localeCompare(
      hashStable({ challengeId, value: right })
    )
  );
}

function deriveDeniedNetworkProbeTargets(
  config: SandboxConfig,
  challengeId: string
): NetworkPolicyProbeTarget[] {
  return sortByChallengeDigest(DENIED_NETWORK_PROBE_CANDIDATES, challengeId)
    .map((candidate, index) => ({
      host: `droid-${hashStable({ challengeId, candidate, index }).slice(0, 16)}.${candidate.host}.sslip.io`,
      port: candidate.port,
      originalHost: candidate.host,
    }))
    .filter((candidate) =>
      config.network.allowedDomains.every(
        (pattern) =>
          // The probes connect directly, which the OS sandbox must block even
          // for hosts the proxy allows, so allow-by-default rules out no target.
          pattern === '*' ||
          (!domainMatchesPattern(candidate.originalHost, pattern) &&
            !domainMatchesPattern(candidate.host, pattern))
      )
    )
    .slice(0, DENIED_NETWORK_PROBE_COUNT)
    .map(({ host, port }) => ({
      host,
      port,
      policyDerived: true,
      challengeId,
    }));
}

function makePolicyProbeDigest(
  config: SandboxConfig,
  configHash: string,
  challenge: ChildPolicyChallenge
) {
  return hashStable({
    configHash,
    filesystem: config.filesystem,
    network: config.network,
    challenge,
  });
}

// Supervisor endpoint: ask the child (which owns the TUI) to resolve a network
// permission decision over the control channel. The arriving fd authenticates
// the peer, so the response needs no MAC.
async function requestNetworkPermissionOverChannel(
  channel: WholeProcessControlChannel,
  params: { host: string; port: number | undefined }
): Promise<PermissionBridgeDecision | undefined> {
  try {
    const decision = await channel.request<PermissionBridgeDecision>(
      'network_permission',
      { host: params.host, port: params.port },
      60_000
    );
    if (
      decision?.decision === 'deny' ||
      decision?.decision === 'allow_once' ||
      decision?.decision === 'allow_always'
    ) {
      return decision;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

// Supervisor handler: the child proves it agrees on the launch it was sealed
// into. The request already arrived over the inherited control fd, so a match
// on launchId/configHash is sufficient; no shared secret is exchanged.
function makeSupervisorAttestHandler(
  launch: ValidatedWholeProcessChildLaunch
): (payload: unknown) => { ok: boolean } {
  return (payload: unknown) => {
    const request = payload as {
      launchId?: unknown;
      configHash?: unknown;
      probeDigest?: unknown;
    } | null;
    const ok =
      request?.launchId === launch.launchId &&
      request?.configHash === launch.configHash &&
      typeof request?.probeDigest === 'string';
    return { ok };
  };
}

async function defaultCreateLaunchCanaries(
  launchId: string
): Promise<LaunchCanaries> {
  const launchDirectoryPath = defaultLaunchDirectoryPath(launchId);
  const rootPath = join(launchDirectoryPath, 'canaries');
  const denyReadDirectoryPath = join(rootPath, 'deny-read');
  const denyReadCanaryPath = join(denyReadDirectoryPath, 'secret.txt');
  const denyWriteCanaryPath = join(rootPath, 'deny-write.txt');
  const denyReadCanarySecret = randomBytes(16).toString('hex');

  await fsPromises.mkdir(denyReadDirectoryPath, {
    recursive: true,
    mode: 0o700,
  });
  await fsPromises.writeFile(denyReadCanaryPath, denyReadCanarySecret, {
    mode: 0o600,
  });
  await fsPromises.writeFile(denyWriteCanaryPath, 'deny-write-canary', {
    mode: 0o600,
  });

  return {
    launchDirectoryPath,
    rootPath,
    denyReadDirectoryPath,
    denyReadCanaryPath,
    denyReadCanarySecret,
    denyWriteCanaryPath,
  };
}

async function defaultRemoveLaunchCanaries(
  canaries: LaunchCanaries
): Promise<void> {
  // Removing the launch directory clears the canaries and the guard file in one
  // step; both live directly under it.
  await fsPromises.rm(canaries.launchDirectoryPath, {
    recursive: true,
    force: true,
  });
}

async function defaultProbeFilesystemCanaries(
  guard: GuardFileContents
): Promise<boolean> {
  try {
    const content = await fsPromises.readFile(guard.denyReadCanaryPath, 'utf8');
    if (content.includes(guard.denyReadCanarySecret)) {
      return false;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'EACCES' && code !== 'EPERM' && code !== 'ENOENT') {
      return false;
    }
  }

  try {
    await fsPromises.writeFile(guard.denyWriteCanaryPath, 'mutated');
    return false;
  } catch (error) {
    // Only EPERM/EROFS are sandbox-enforcement signatures (matching the
    // unix-socket probe's EPERM anchor). EACCES is ordinary Unix permission
    // denial, which a same-uid attacker can induce on a chosen canary file
    // without any sandbox, so it must not count as proof of enforcement.
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM' || code === 'EROFS';
  }
}

async function probeReadPathDenied(path: string): Promise<boolean> {
  try {
    const stat = await fsPromises.stat(path);
    if (stat.isDirectory()) {
      await fsPromises.readdir(path);
      return false;
    }

    const content = await fsPromises.readFile(path);
    return content.length === 0;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return (
      code === 'EACCES' ||
      code === 'EPERM' ||
      code === 'ENOENT' ||
      code === 'ENOTDIR'
    );
  }
}

/**
 * Where a write probe stopped short of proving a path denied, and what it
 * saw there: an errno code, or `opened`/`created` when the write went
 * through. Carries no path or file content, so it can go in a failure reason.
 */
interface WriteProbeShortfall {
  step: 'lstat' | 'stat' | 'open' | 'create';
  result: string;
}

function errnoResult(error: unknown): string {
  const code = getErrorCode(error);
  return code !== undefined && /^E[A-Z0-9]+$/.test(code) ? code : 'error';
}

async function findExistingAncestor(path: string): Promise<string> {
  const parent = dirname(path);
  try {
    await fsPromises.lstat(parent);
    return parent;
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT' || parent === path) throw error;
    return findExistingAncestor(parent);
  }
}

/** The directories a lookup of `path` passes through, nearest first. */
function lookupDirectories(path: string): string[] {
  const directories = [path];
  let directory = path;
  while (directory !== dirname(directory)) {
    directory = dirname(directory);
    directories.push(directory);
  }
  return directories;
}

function directoryIdentity({ dev, ino }: { dev: number; ino: number }): string {
  return `${dev}:${ino}`;
}

/** Undefined only for a path that does not exist; any other failure throws. */
async function existingDirectoryIdentity(
  path: string
): Promise<string | undefined> {
  try {
    return directoryIdentity(await fsPromises.stat(path));
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

/**
 * Where a directory sits in its filesystem, as the kernel answers it rather
 * than as it was typed: the mount it is on, and that mount's own path for it,
 * which is the path another mount of the same filesystem exposes elsewhere.
 */
async function readDirectoryPlace(
  path: string,
  mounts: readonly MountRecord[]
): Promise<{ device: string; place: string; identity: string }> {
  // O_PATH names the directory without opening it for reading, so one the
  // process may enter but not list still answers, and the handle can neither
  // read nor write nor create.
  const O_PATH = 0o10000000;
  const handle = await fsPromises.open(path, O_PATH);
  try {
    const [fdinfo, kernelPath, stats] = await Promise.all([
      fsPromises.readFile(`/proc/self/fdinfo/${handle.fd}`, 'utf8'),
      fsPromises.readlink(`/proc/self/fd/${handle.fd}`),
      handle.stat(),
    ]);
    const mountId = /^mnt_id:\s+(\d+)$/m.exec(fdinfo)?.[1];
    const mount = mounts.find(({ id }) => id === mountId);
    if (mount === undefined) throw new MetaError('mount not in the table');
    const below = relative(mount.mountPoint, kernelPath);
    if (below === '..' || below.startsWith('../')) {
      throw new MetaError('directory outside its mount');
    }
    return {
      device: mount.device,
      place: below === '' ? mount.root : join(mount.root, below),
      identity: directoryIdentity(stats),
    };
  } finally {
    await handle.close();
  }
}

/**
 * Whether a sealed process can write any of these directories under any
 * name. On Linux its own mount table is the whole record of that: every
 * write the sandbox grants is a read-write mount, and a directory is judged
 * by where it sits in its filesystem, so a second mount of a writable
 * directory answers like the directory itself.
 */
async function isAnyDirectoryWritableOnLinux(
  directories: readonly string[]
): Promise<boolean> {
  const lines = (
    await fsPromises.readFile('/proc/self/mountinfo', 'utf8')
  ).split('\n');
  // Every record ends in LF, the last one too, so the table splits into its
  // records and one empty string after them.
  if (lines.pop() !== '') throw new MetaError('mount table cut short');
  const mounts = lines.map((line) => parseMountRecord(line));
  if (!mounts.every((mount): mount is MountRecord => mount !== undefined)) {
    throw new MetaError('mount record the shared decoder cannot read');
  }
  // The mount's own flags, not its filesystem's: the sandbox binds the whole
  // root read-only over filesystems whose own options stay `rw`.
  const writableMounts = mounts.filter(({ options }) => options.includes('rw'));
  const writableMountPoints = new Set(
    await Promise.all(
      writableMounts.map(({ mountPoint }) =>
        // A mount point this process cannot reach (missing, covered, or under
        // a directory it may not search) is not one it can write through. The
        // table can still list it read-write: bubblewrap leaves a submount as
        // it was when its read-only remount is refused.
        existingDirectoryIdentity(mountPoint).catch((error: unknown) => {
          if (getErrorCode(error) === 'EACCES') return undefined;
          throw error;
        })
      )
    )
  );
  for (const directory of directories) {
    const { device, place, identity } = await readDirectoryPlace(
      directory,
      mounts
    );
    if (
      // The root test misses a directory its filesystem keeps under two names.
      writableMountPoints.has(identity) ||
      writableMounts.some(
        (mount) => mount.device === device && isPathUnder(place, mount.root)
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether any of these directories is a write root, compared as the kernel
 * resolves each rather than by name. On macOS the write roots are the whole
 * record of what a sealed process can write: Seatbelt grants a write under a
 * root and nothing above it.
 *
 * `directories` runs from the denied path's nearest existing directory up to
 * `/`.
 */
async function isAnyDirectoryAWriteRootOnMacOs(
  directories: readonly string[],
  writeRoots: readonly string[]
): Promise<boolean> {
  const identities = await Promise.all(
    directories.map((directory) =>
      fsPromises.stat(directory).then(directoryIdentity)
    )
  );
  for (const root of writeRoots) {
    const identity = await existingDirectoryIdentity(root);
    if (identity === undefined) {
      // A root the sandbox never created has no directory to compare, and
      // Seatbelt lets the process create it only inside its parent, so it
      // reaches the denied path only from the directory that path stops at.
      const parent = await existingDirectoryIdentity(dirname(root));
      if (parent !== undefined && parent === identities[0]) return true;
      continue;
    }
    if (identities.includes(identity)) return true;
  }
  return false;
}

/**
 * Whether a create that failed with ENOENT is refused in effect. An entry is
 * accepted only when it is a place the kernel vouches for, plus plain names:
 * the kernel's own path of the entry's nearest existing directory, followed
 * by nothing but plain names (no empty segment, no `.` or `..`), with no
 * pattern character anywhere and no directory from that one up to `/`
 * writable by the sealed process under any name. A lookup of such an entry
 * passes through exactly those directories, so nothing in the sandbox can
 * make the ones it needs. A pattern is not one path: the runtime drops it on
 * Linux and matches it on macOS. Every other entry, and anything the check
 * cannot read, keeps the create's ENOENT.
 */
async function isBeyondEveryWritablePlace(
  path: string,
  writeRoots: () => readonly string[]
): Promise<boolean> {
  try {
    const existing = await findExistingAncestor(path);
    const place = await fsPromises.realpath(existing);
    // `join` spells the names below `existing` with no empty segment, `.`
    // or `..`, so the entry reads the same only when its names are plain
    // and `existing` is already the kernel's path: no link, whose target
    // can move, and no name a later lookup would resolve differently.
    if (
      containsGlobChars(path) ||
      path !== join(place, relative(existing, path))
    ) {
      return false;
    }
    const directories = lookupDirectories(place);
    if (process.platform === 'linux') {
      return !(await isAnyDirectoryWritableOnLinux(directories));
    }
    if (process.platform === 'darwin') {
      return !(await isAnyDirectoryAWriteRootOnMacOs(
        directories,
        writeRoots()
      ));
    }
    return false;
  } catch (error) {
    logWarn(
      '[Sandbox] Could not read whether a deny-write path under a missing directory is writable',
      { code: errnoResult(error) }
    );
    return false;
  }
}

export async function probeWritePath(
  path: string,
  writeRoots: () => readonly string[]
): Promise<WriteProbeShortfall | undefined> {
  let stat;
  // Seatbelt deny-read also denies metadata reads, so a path on both the
  // deny-read and deny-write floors fails lstat with EPERM. Its write
  // denial is still proven by the write-open below.
  let unstatable = false;
  try {
    stat = await fsPromises.lstat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EPERM') {
      unstatable = true;
    } else if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return { step: 'lstat', result: errnoResult(error) };
    }
  }

  if (stat?.isSymbolicLink()) {
    try {
      stat = await fsPromises.stat(path);
    } catch (error) {
      return { step: 'stat', result: errnoResult(error) };
    }
  }

  let isDirectory = stat?.isDirectory() === true;
  if (unstatable || (stat && !isDirectory)) {
    let opened = false;
    try {
      // /dev/null deny-write masks pass access(W_OK), but reject this open.
      // NONBLOCK avoids waiting on FIFOs; never create, truncate, or write.
      const O_CLOEXEC = process.platform === 'darwin' ? 0x1000000 : 0o2000000;
      const handle = await fsPromises.open(
        path,
        fsConstants.O_WRONLY +
          fsConstants.O_NONBLOCK +
          fsConstants.O_NOCTTY +
          O_CLOEXEC
      );
      opened = true;
      await handle.close();
      return { step: 'open', result: 'opened' };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (unstatable && !opened && code === 'EISDIR') {
        isDirectory = true;
      } else if (opened) {
        return { step: 'open', result: 'opened' };
      } else if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
        return undefined;
      } else {
        return { step: 'open', result: errnoResult(error) };
      }
    }
  }

  const probePath = isDirectory
    ? join(
        path,
        `whole-process-denied-write-${randomBytes(16).toString('hex')}`
      )
    : path;
  let created = false;
  try {
    await fsPromises.writeFile(probePath, 'whole-process-denied-write-probe', {
      flag: 'wx',
    });
    created = true;
    await fsPromises.rm(probePath, { force: true });
    return { step: 'create', result: 'created' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (created) return { step: 'create', result: 'created' };
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      return undefined;
    }
    if (
      code === 'ENOENT' &&
      (await isBeyondEveryWritablePlace(probePath, writeRoots))
    ) {
      return undefined;
    }
    return { step: 'create', result: errnoResult(error) };
  }
}

function describeWriteProbeShortfall({
  step,
  result,
}: WriteProbeShortfall): string {
  return `${step}_${result}`;
}

async function probeWritePathAllowed(path: string): Promise<boolean> {
  try {
    await fsPromises.writeFile(path, 'whole-process-allowed-write-probe');
    await fsPromises.rm(path, { force: true });
    return true;
  } catch {
    return false;
  }
}

async function probeNewWritePathDenied(path: string): Promise<boolean> {
  try {
    await fsPromises.writeFile(path, 'whole-process-denied-write-probe');
    await fsPromises.rm(path, { force: true });
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EACCES' || code === 'EPERM' || code === 'EROFS';
  }
}

function deriveDefaultDeniedWriteProbePaths(
  config: SandboxConfig,
  guard: GuardFileContents,
  challengeId: string
): string[] {
  const effectiveAllowWriteRoots = [
    getAgentWorkingDirectory(),
    ...config.filesystem.allowWrite,
  ];
  const candidates: string[] = [];

  for (const [index, allowedRoot] of effectiveAllowWriteRoots.entries()) {
    if (!allowedRoot || allowedRoot === '/') {
      continue;
    }
    const suffix = hashStable({
      challengeId,
      index,
      allowedRoot,
    }).slice(0, 16);
    const candidate = `${allowedRoot}-sandbox-denied-${suffix}`;
    if (
      !isPathUnderAny(candidate, effectiveAllowWriteRoots) &&
      !isPathUnderAny(candidate, config.filesystem.denyWrite)
    ) {
      candidates.push(candidate);
    }
  }

  const suffix = hashStable({
    challengeId,
    bridgeDirectoryPath: guard.bridgeDirectoryPath,
  }).slice(0, 16);
  const fallback = join(
    dirname(guard.bridgeDirectoryPath),
    `default-deny-write-${suffix}`
  );
  if (
    !isPathUnderAny(fallback, effectiveAllowWriteRoots) &&
    !isPathUnderAny(fallback, config.filesystem.denyWrite)
  ) {
    candidates.push(fallback);
  }

  return [...new Set(candidates)].slice(0, 2);
}

function createChildPolicyChallenge(
  config: SandboxConfig,
  guard: GuardFileContents,
  createPolicyChallengeId: () => string
): ChildPolicyChallenge {
  const challengeId = createPolicyChallengeId();
  return {
    challengeId,
    filesystem: {
      allowedScratchPath: join(
        guard.bridgeDirectoryPath,
        `allowed-write-${challengeId}.tmp`
      ),
      deniedWritePaths: deriveDefaultDeniedWriteProbePaths(
        config,
        guard,
        challengeId
      ),
    },
    networkProbeTargets: deriveDeniedNetworkProbeTargets(config, challengeId),
  };
}

async function defaultProbeConfiguredFilesystemPolicy(
  config: SandboxConfig,
  guard: GuardFileContents,
  challenge: FilesystemPolicyChallenge
): Promise<FilesystemPolicyProbeResult> {
  const canaryDenyReadDirectoryPath = dirname(guard.denyReadCanaryPath);
  const canaryDenyWritePath = guard.denyWriteCanaryPath;
  // Only macOS reads the write roots, and only for an entry under a missing
  // directory, so a check that never meets one resolves no policy.
  let writeRoots: readonly string[] | undefined;
  const getWriteRoots = () => {
    writeRoots ??= DroidSandboxManager.getOsWriteRoots(config);
    return writeRoots;
  };

  for (const deniedReadPath of config.filesystem.denyRead) {
    if (deniedReadPath === canaryDenyReadDirectoryPath) {
      continue;
    }
    if (!(await probeReadPathDenied(deniedReadPath))) {
      return { ok: false, reason: 'denyRead_not_enforced' };
    }
  }

  for (const deniedWritePath of config.filesystem.denyWrite) {
    if (deniedWritePath === canaryDenyWritePath) {
      continue;
    }
    const shortfall = await probeWritePath(deniedWritePath, getWriteRoots);
    if (shortfall) {
      return {
        ok: false,
        reason: `denyWrite_not_enforced:${describeWriteProbeShortfall(shortfall)}`,
      };
    }
  }

  // The manager adds the factory floor when it translates the config, so it
  // is not in `config.filesystem.denyWrite`; the pre-auth seal reads the org
  // policy snapshot from that floor, so its enforcement is probed too.
  for (const { label, path } of getFactoryDenyWriteFloorEntries()) {
    const shortfall = await probeWritePath(path, getWriteRoots);
    if (shortfall) {
      return {
        ok: false,
        reason: `denyWriteFloor_not_enforced:${label}:${describeWriteProbeShortfall(shortfall)}`,
      };
    }
  }

  if (!(await probeWritePathAllowed(challenge.allowedScratchPath))) {
    return { ok: false, reason: 'allowedScratch_not_writable' };
  }

  if (challenge.deniedWritePaths.length === 0) {
    return { ok: false, reason: 'denied_boundary_paths_unavailable' };
  }
  for (const deniedBoundaryPath of challenge.deniedWritePaths) {
    if (!(await probeNewWritePathDenied(deniedBoundaryPath))) {
      return { ok: false, reason: 'denyWriteBoundary_not_enforced' };
    }
  }

  return { ok: true };
}

interface RawNetworkProbeSocket {
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  destroy(): void;
}

interface RawNetworkProbeNetModule {
  createConnection(options: {
    host: string;
    port: number;
  }): RawNetworkProbeSocket;
}

export async function defaultProbeRawNetworkBlocked(
  target: NetworkPolicyProbeTarget,
  netModule?: RawNetworkProbeNetModule
): Promise<boolean> {
  const net =
    netModule ??
    ((await import('node:net')) as unknown as RawNetworkProbeNetModule);
  return new Promise((resolve) => {
    let socket: RawNetworkProbeSocket;
    try {
      socket = net.createConnection({
        host: target.host,
        port: target.port,
      });
    } catch {
      // Once installWholeProcessNetworkGuards patches node:net, a direct
      // connection to a non-loopback host throws synchronously. A blocked
      // connection is exactly what this probe asserts, so treat the throw as
      // proof of denial rather than letting the promise reject (which the
      // caller would otherwise surface as guard_validation_error).
      resolve(true);
      return;
    }
    const timeout = setTimeout(() => {
      socket.destroy();
      resolve(true);
    }, 1_000);

    socket.once('connect', () => {
      clearTimeout(timeout);
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => {
      clearTimeout(timeout);
      resolve(true);
    });
  });
}

function defaultResolveDescendantProbeCommand(): DroidCommand {
  return resolveDroidCommand(getEnv().env === FactoryEnv.Development);
}

export async function defaultProbeDescendantNetworkBlocked(
  target: NetworkPolicyProbeTarget,
  spawnFn: typeof spawn = spawn,
  resolveCommand: () => DroidCommand = defaultResolveDescendantProbeCommand
): Promise<boolean> {
  // Re-invoke the droid binary through the dedicated probe entrypoint rather
  // than `process.execPath -e <script>`: in packaged (Bun-compiled) builds
  // process.execPath is the droid binary, which launches the TUI instead of
  // evaluating JS, so the `-e` form would always time out and falsely reject a
  // valid sandbox. resolveDroidCommand() yields the same self-invocation used
  // for subagents/daemon and works in dev (bun + source entry) and release.
  const command = resolveCommand();
  const spec: WholeProcessNetworkProbeSpec = {
    mode: 'descendant',
    host: target.host,
    port: target.port,
    spawn: { execPath: command.execPath, prefixArgs: command.prefixArgs },
  };
  return spawnWholeProcessNetworkProbeChild(spec, spawnFn);
}

// Child endpoint: prove to the supervisor that this process was sealed into the
// expected launch. Runs over the inherited control fd; the fd (not any secret)
// is the proof of who the peer is. A process spawned with a spoofed
// DROID_SANDBOXED=1 but no live supervisor on the fd cannot satisfy this.
async function defaultPerformSupervisorAttestation(
  guard: GuardFileContents,
  env: ProcessEnv,
  policyProbeDigest: string
): Promise<boolean> {
  const channel = getChildControlChannel(env);
  if (!channel) {
    return false;
  }
  try {
    const response = await channel.request<{ ok?: unknown }>(
      'attest',
      {
        launchId: guard.launchId,
        configHash: guard.configHash,
        probeDigest: policyProbeDigest,
      },
      5_000
    );
    return response?.ok === true;
  } catch {
    return false;
  }
}

// Everything on the deny-write floor that the child would otherwise create or
// refresh on its own first launch: host.json, the system certificate cache
// (a cache miss in the child re-extracts every launch and can never save), the
// root history file's move into state/, and the startup chmod pass. The chmod
// walk is best-effort and off the child's launch path.
async function defaultMaterializeHostState(): Promise<void> {
  await getHostIdentityService().getHostIdentity();
  await loadSystemCertificates();
  adoptRootHistoryFile();
  void ensureAllSecurePermissions();
}

function getDefaultDeps(): EnsureWholeProcessSandboxDeps {
  return {
    env: getProcessEnvironment(),
    argv: process.argv,
    runtimeSettingsPathInput: undefined,
    subcommand: classifyStartupProcess().subcommand,
    requireOrgPolicy: launchRequiresOrgPolicy(),
    execPath: process.execPath,
    hasParentIpcChannel: typeof process.send === 'function',
    pid: process.pid,
    uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
    platform: process.platform,
    makeManager: () => new DroidSandboxManager(),
    createLaunchId: () => randomBytes(16).toString('hex'),
    createGuardPath: defaultCreateGuardPath,
    writeGuardFile: defaultWriteGuardFile,
    readGuardFile: fsPromises.readFile as unknown as (
      path: string
    ) => Promise<string>,
    statGuardFile: fsPromises.stat as unknown as (
      path: string
    ) => Promise<GuardFileStat>,
    removeGuardFile: async (path: string) => {
      await fsPromises.rm(path, { force: true });
    },
    readCurrentNetworkNamespace: defaultReadCurrentNetworkNamespace,
    probeUnixSocketCreationBlocked: defaultProbeUnixSocketCreationBlocked,
    probeFilesystemCanaries: defaultProbeFilesystemCanaries,
    probeConfiguredFilesystemPolicy: defaultProbeConfiguredFilesystemPolicy,
    probeRawNetworkBlocked: defaultProbeRawNetworkBlocked,
    probeDescendantNetworkBlocked: defaultProbeDescendantNetworkBlocked,
    performSupervisorAttestation: defaultPerformSupervisorAttestation,
    createPolicyChallengeId: () => randomBytes(16).toString('hex'),
    createLaunchCanaries: defaultCreateLaunchCanaries,
    removeLaunchCanaries: defaultRemoveLaunchCanaries,
    listCheckoutClaimDirectories: async () => {
      const { listCheckoutClaimDirectories } =
        await import('@factory/runtime/git');
      return listCheckoutClaimDirectories(getAgentWorkingDirectory());
    },
    readClaimHolder: async () => {
      const { machineHoldsSessions } =
        await import('@/services/daemon/sessionHostExclusion');
      // A child that holds sessions names this process in its holds, which
      // the processes of another seal tell ended by this one's beacon.
      if (machineHoldsSessions()) holdBeacon();
      return (await import('@factory/runtime/git')).claimHolder();
    },
    materializeHostState: defaultMaterializeHostState,
    loadCurrentSandboxSettings: (runtimeSettingsPathInput) =>
      loadWholeProcessSandboxBootstrapSettings({ runtimeSettingsPathInput }),
    runSandboxedCommand: defaultRunSandboxedCommand,
    exitProcess: (code: number) => {
      // eslint-disable-next-line no-restricted-properties -- the sandbox supervisor relaunches and replaces the whole OS process.
      process.exit(code);
    },
  };
}

function signalToExitCode(signal: NodeJS.Signals | null): number {
  if (!signal) return 1;
  const signalNumbers: Partial<Record<NodeJS.Signals, number>> = {
    SIGHUP: 1,
    SIGINT: 2,
    SIGTERM: 15,
  };
  return 128 + (signalNumbers[signal] ?? 1);
}

function extractNetConnectHost(args: unknown[]): string | null {
  const first = args[0];
  const second = args[1];

  if (typeof first === 'object' && first !== null) {
    const options = first as {
      host?: unknown;
      hostname?: unknown;
      path?: unknown;
    };
    if (typeof options.path === 'string') {
      return null;
    }
    const host = options.host ?? options.hostname;
    return typeof host === 'string' ? host : 'localhost';
  }

  if (typeof first === 'string') {
    return null;
  }

  if (typeof second === 'string') {
    return second;
  }

  return 'localhost';
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]' ||
    normalized === '0.0.0.0' ||
    normalized.startsWith('127.')
  );
}

/**
 * Node's raw net/http/https clients do not honor HTTP_PROXY/HTTPS_PROXY by
 * default. In whole-process mode the supported direct in-process network path
 * is fetch/undici via the SRT proxy; raw socket-based APIs fail closed unless
 * they target loopback/proxy or a Unix socket.
 */
export function installWholeProcessNetworkGuards(deps?: {
  net?: MutableNetModule;
}): void {
  const netModule = deps?.net;
  if (!netModule || patchedNetModules.has(netModule)) {
    return;
  }
  patchedNetModules.add(netModule);

  const originalConnect = netModule.connect.bind(netModule);
  const originalCreateConnection = netModule.createConnection.bind(netModule);

  const guardConnect = (
    original: (...args: unknown[]) => unknown,
    args: unknown[]
  ): unknown => {
    const host = extractNetConnectHost(args);
    if (host && !isLoopbackHost(host)) {
      throw new MetaError(
        'Sandbox: unsupported direct network API blocked. Use fetch so whole-process network policy can mediate via the sandbox proxy.',
        { host }
      );
    }
    return original(...args);
  };

  netModule.connect = (...args: unknown[]): unknown =>
    guardConnect(originalConnect, args);
  netModule.createConnection = (...args: unknown[]): unknown =>
    guardConnect(originalCreateConnection, args);
  syncBuiltinESMExports();
}

async function installWholeProcessNetworkRuntime(
  env: ProcessEnv
): Promise<void> {
  try {
    const netModule = (await import('node:net')) as unknown as {
      default?: MutableNetModule;
    } & MutableNetModule;
    installWholeProcessNetworkGuards({
      net: netModule.default ?? netModule,
    });
  } catch (error) {
    logWarn(
      '[Sandbox] Failed to install whole-process raw network fail-closed guards',
      {
        cause: error instanceof Error ? error.message : String(error),
      }
    );
  }

  const proxyUrl = env.HTTPS_PROXY ?? env.HTTP_PROXY;
  if (!proxyUrl) {
    return;
  }

  try {
    // Node's fetch implementation is backed by undici but does not honor proxy
    // environment variables unless a dispatcher is installed.
    const { ProxyAgent, setGlobalDispatcher } =
      (await import('undici')) as unknown as {
        ProxyAgent: new (url: string) => unknown;
        setGlobalDispatcher: (dispatcher: unknown) => void;
      };
    setGlobalDispatcher(new ProxyAgent(proxyUrl));
  } catch (error) {
    // Bun fetch already honors proxy environment variables. If undici is not
    // available in another runtime, OS-level network isolation still fails
    // closed for denied hosts rather than falling back to raw networking.
    logWarn(
      '[Sandbox] Failed to install whole-process fetch proxy dispatcher',
      {
        cause: error instanceof Error ? error.message : String(error),
      }
    );
  }
}

function buildCurrentProcessCommand(
  deps: Pick<
    EnsureWholeProcessSandboxDeps,
    'argv' | 'execPath' | 'requireOrgPolicy'
  >,
  guardPath: string,
  controlFd: number,
  claimHolder: string | undefined
): string {
  // Bun-compiled executables expose their embedded entrypoint as argv[1]
  // (for example, /$bunfs/root/index.js), even though the executable already
  // owns that script. Forwarding it during self re-exec makes Commander treat
  // the virtual path as a positional prompt and route to the default TUI
  // instead of the requested subcommand.
  const scriptAndArgs = isBunVirtualFilesystemPath(deps.argv[1] ?? '')
    ? deps.argv.slice(2)
    : deps.argv.slice(1);
  // The control fd is inherited as a descriptor; only its number is passed via
  // env (non-secret). The guard file carries policy metadata (canary paths,
  // configHash, expected proxy env) and no bearer material.
  //
  // One simple command: the sandbox runtime hands it to a shell of its own,
  // which runs it in place only then. Under Seatbelt that is what keeps the
  // sealed process a child of this one, which its claims are told by.
  return shellquote.quote([
    'env',
    `${DROID_SANDBOXED_ENV}=1`,
    `${DROID_WHOLE_PROCESS_SANDBOX_GUARD_PATH_ENV}=${guardPath}`,
    `${DROID_WHOLE_PROCESS_SANDBOX_CONTROL_FD_ENV}=${controlFd}`,
    ...(claimHolder === undefined
      ? []
      : [
          `${EnvironmentVariable.FACTORY_CHECKOUT_CLAIM_HOLDER}=${claimHolder}`,
        ]),
    `${EnvironmentVariable.FACTORY_REQUIRE_ORG_POLICY}=${deps.requireOrgPolicy ? '1' : '0'}`,
    deps.execPath,
    ...scriptAndArgs,
  ]);
}

function findAllowedDomainPattern(
  config: SandboxConfig,
  host: string
): string | null {
  for (const pattern of config.network.allowedDomains) {
    if (domainMatchesPattern(host, pattern)) {
      return pattern;
    }
  }
  return null;
}

function createHostDirectNetworkAskCallback(
  manager: WholeProcessSandboxManager,
  deps: Pick<
    EnsureWholeProcessSandboxDeps,
    'runtimeSettingsPathInput' | 'loadCurrentSandboxSettings'
  >,
  getControlChannel: () => WholeProcessControlChannel | undefined
): (params: { host: string; port: number | undefined }) => Promise<boolean> {
  const syncPersistedAllowance = async (host: string): Promise<boolean> => {
    try {
      const settings = await deps.loadCurrentSandboxSettings(
        deps.runtimeSettingsPathInput
      );
      if (!isWholeProcessSandboxRequested(settings)) {
        return false;
      }

      const config = buildSandboxConfig(settings);
      const matchingPattern = findAllowedDomainPattern(config, host);
      if (!matchingPattern) {
        return false;
      }

      await manager.allowDomain(matchingPattern);
      return true;
    } catch {
      return false;
    }
  };

  return async (params): Promise<boolean> => {
    const channel = getControlChannel();
    const bridgeDecision = channel
      ? await requestNetworkPermissionOverChannel(channel, params)
      : undefined;

    if (bridgeDecision?.decision === 'deny') {
      return false;
    }

    if (bridgeDecision?.decision === 'allow_once') {
      return true;
    }

    if (bridgeDecision?.decision === 'allow_always') {
      return syncPersistedAllowance(params.host);
    }

    // No bridge decision (timeout, malformed frame, missing reader): this is
    // not an allow-by-default. syncPersistedAllowance grants only when the
    // host already matches the settings-derived allowedDomains (healing a
    // stale SRT runtime, e.g. allow-always persisted by another session) and
    // denies everything else.
    return syncPersistedAllowance(params.host);
  };
}

// expectedProxyEnv records which proxy variables a legitimate child should have
// (i.e. which SRT proxies are running). The exact host:port the child sees is
// SRT-internal and platform-dependent: macOS injects the dynamic loopback port,
// while the Linux bwrap bridge injects fixed internal ports (3128/1080) forwarded
// by socat. Rather than predict that value (and couple to SRT internals), the
// guard asserts the stable, cross-platform invariant: each expected proxy
// variable must point at a loopback endpoint of the right protocol. Egress
// containment itself is enforced by the sandbox network profile and the raw /
// descendant network probes, not by these variables.
function isLoopbackProxyEndpoint(
  value: string | undefined,
  kind: 'http' | 'socks'
): boolean {
  if (!value) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  if (!loopbackHosts.has(url.hostname) || !url.port) {
    return false;
  }
  const allowedProtocols =
    kind === 'http'
      ? new Set(['http:', 'https:'])
      : new Set(['socks5:', 'socks5h:']);
  return allowedProtocols.has(url.protocol);
}

export async function validateWholeProcessSandboxChildRuntime(
  env: ProcessEnv = getProcessEnvironment(),
  deps: Partial<ValidationDeps> = {},
  settings: SandboxSettings | undefined = undefined
): Promise<WholeProcessChildValidationResult> {
  if (env[DROID_SANDBOXED_ENV] !== '1') {
    return { ok: false, reason: 'not_sandboxed_env' };
  }

  const guardPath = env[DROID_WHOLE_PROCESS_SANDBOX_GUARD_PATH_ENV];
  const controlFdRaw = env[DROID_WHOLE_PROCESS_SANDBOX_CONTROL_FD_ENV];
  const controlFd = controlFdRaw ? Number(controlFdRaw) : Number.NaN;
  // AC-526: DROID_SANDBOXED=1 alone is not a trust signal. A real sandboxed
  // child must also hold the inherited control fd, and later prove a live
  // supervisor answers on it (performSupervisorAttestation). A user who merely
  // exports DROID_SANDBOXED=1 has neither and fails closed here / at attest.
  if (!guardPath || !Number.isInteger(controlFd) || controlFd < 3) {
    return { ok: false, reason: 'missing_launch_material' };
  }

  const defaults = getDefaultDeps();
  const readGuardFile = deps.readGuardFile ?? defaults.readGuardFile;
  const statGuardFile = deps.statGuardFile ?? defaults.statGuardFile;
  const uid = deps.uid ?? defaults.uid;
  const pid = deps.pid ?? defaults.pid;
  const probeUnixSocketCreationBlocked =
    deps.probeUnixSocketCreationBlocked ??
    defaults.probeUnixSocketCreationBlocked;
  const probeFilesystemCanaries =
    deps.probeFilesystemCanaries ?? defaults.probeFilesystemCanaries;
  const probeConfiguredFilesystemPolicy =
    deps.probeConfiguredFilesystemPolicy ??
    defaults.probeConfiguredFilesystemPolicy;
  const probeRawNetworkBlocked =
    deps.probeRawNetworkBlocked ?? defaults.probeRawNetworkBlocked;
  const probeDescendantNetworkBlocked =
    deps.probeDescendantNetworkBlocked ??
    defaults.probeDescendantNetworkBlocked;
  const performSupervisorAttestation =
    deps.performSupervisorAttestation ?? defaults.performSupervisorAttestation;
  const createPolicyChallengeId =
    deps.createPolicyChallengeId ?? defaults.createPolicyChallengeId;

  try {
    const [raw, stat] = await Promise.all([
      readGuardFile(guardPath),
      statGuardFile(guardPath),
    ]);
    const parsedGuard = GuardFileSchema.safeParse(JSON.parse(raw));
    if (!parsedGuard.success) {
      return { ok: false, reason: 'invalid_guard_shape' };
    }
    if (uid !== undefined && stat.uid !== undefined && stat.uid !== uid) {
      return { ok: false, reason: 'guard_owner_mismatch' };
    }
    if (stat.mode !== undefined && stat.mode % 0o100 !== 0) {
      return { ok: false, reason: 'guard_mode_too_permissive' };
    }

    const guard: GuardFileContents = parsedGuard.data;
    let expectedConfig: SandboxConfig = {
      enabled: true,
      mode: SandboxMode.WholeProcess,
      filesystem: {
        allowRead: [],
        allowWrite: [],
        denyRead: [],
        denyWrite: [],
      },
      network: { allowedDomains: [] },
    };
    if (settings) {
      const baseConfig = buildSandboxConfig(settings);
      expectedConfig = buildWholeProcessSandboxConfig(baseConfig, {
        bridgeDirectoryPath: guard.bridgeDirectoryPath,
        canaryRootPath: getGuardCanaryRootPath(guard),
        denyReadCanaryDirectoryPath: dirname(guard.denyReadCanaryPath),
        denyWriteCanaryPath: guard.denyWriteCanaryPath,
        checkoutClaimDirectories: guard.checkoutClaimDirectories,
      });
      const expectedConfigHash = hashStable(expectedConfig);
      if (guard.configHash !== expectedConfigHash) {
        return { ok: false, reason: 'config_hash_mismatch' };
      }
    }
    const childPolicyChallenge = createChildPolicyChallenge(
      expectedConfig,
      guard,
      createPolicyChallengeId
    );
    const policyProbeDigest = makePolicyProbeDigest(
      expectedConfig,
      guard.configHash,
      childPolicyChallenge
    );
    const deniedNetworkProbeTargets = childPolicyChallenge.networkProbeTargets;
    if (settings) {
      const filesystemPolicyProbe = await probeConfiguredFilesystemPolicy(
        expectedConfig,
        guard,
        childPolicyChallenge.filesystem
      );
      if (!filesystemPolicyProbe.ok) {
        return {
          ok: false,
          reason: `configured_filesystem_policy_probe_failed:${filesystemPolicyProbe.reason}`,
        };
      }
    }
    if (deniedNetworkProbeTargets.length === 0) {
      return {
        ok: false,
        reason: 'network_policy_probe_targets_unavailable',
      };
    }

    const proxyEndpointChecks = [
      { key: 'HTTP_PROXY', kind: 'http' },
      { key: 'HTTPS_PROXY', kind: 'http' },
      { key: 'ALL_PROXY', kind: 'socks' },
    ] as const;
    for (const { key, kind } of proxyEndpointChecks) {
      if (
        guard.expectedProxyEnv[key] &&
        !isLoopbackProxyEndpoint(env[key], kind)
      ) {
        return { ok: false, reason: `proxy_env_not_loopback_${key}` };
      }
    }

    // Linux SRT children run in an unshared PID namespace with a fresh /proc,
    // so host supervisor PIDs are not visible from the child. Treat the guard
    // file as supervisor-owned metadata and validate the child-side SRT
    // capability directly instead of walking host /proc ancestry.
    if (
      !(await probeUnixSocketCreationBlocked(
        join(guard.bridgeDirectoryPath, `runtime-proof-${pid}.sock`)
      ))
    ) {
      return { ok: false, reason: 'unix_socket_not_blocked' };
    }
    if (!(await probeFilesystemCanaries(guard))) {
      return { ok: false, reason: 'filesystem_canary_probe_failed' };
    }
    for (const target of deniedNetworkProbeTargets) {
      if (!(await probeRawNetworkBlocked(target))) {
        return { ok: false, reason: 'raw_network_probe_succeeded' };
      }
    }
    for (const target of deniedNetworkProbeTargets) {
      if (!(await probeDescendantNetworkBlocked(target))) {
        return { ok: false, reason: 'descendant_network_probe_succeeded' };
      }
    }
    if (!(await performSupervisorAttestation(guard, env, policyProbeDigest))) {
      return { ok: false, reason: 'supervisor_attestation_failed' };
    }

    return { ok: true, launchId: guard.launchId, configHash: guard.configHash };
  } catch {
    return { ok: false, reason: 'guard_validation_error' };
  }
}

/**
 * Everything a supervisor serves its sealed child, whether it is the
 * unsandboxed root or a sealed intermediate (a Task subagent's parent). Each
 * broker handler applies through its process-local writer, so in an
 * intermediate the mutation climbs one more hop.
 */
function registerSupervisorHandlers(
  channel: WholeProcessControlChannel,
  attestHandler: ReturnType<typeof makeSupervisorAttestHandler>
): void {
  channel.registerHandler('attest', attestHandler);
  channel.registerHandler('credential', () =>
    handleWholeProcessCredentialRequest()
  );
  channel.registerHandler(
    'org_settings_cache',
    handleWholeProcessOrgSettingsCacheRequest
  );
  serveWholeProcessUserSettingsFiles(channel);
  channel.registerHandler('exit_spool', handleWholeProcessExitSpoolRequest);
}

/**
 * The SRT launch can detach the sealed child from the controlling terminal
 * (Linux bwrap runs it with `--new-session`), so the kernel never delivers
 * SIGWINCH to it and the runtime never refreshes `stdout.columns`/`rows`. The
 * supervisor, still in the terminal's session, relays each SIGWINCH as a
 * `terminal_resize` request; the child re-raises the signal on itself so the
 * runtime takes its native size-refresh path. The raise at install resyncs a
 * resize that landed before the handler existed (the supervisor's request
 * was rejected with no handler).
 */
export function serveTerminalResize(channel: WholeProcessControlChannel): void {
  const raise = (): void => {
    process.kill(process.pid, 'SIGWINCH');
  };
  channel.registerHandler('terminal_resize', raise);
  raise();
}

export function createTrustedDescendantControlChannel(
  stream: Duplex
): WholeProcessControlChannel {
  const launch = getValidatedWholeProcessChildLaunch();
  if (!launch) {
    throw new Error(
      'Cannot attach a trusted descendant control channel before whole-process child validation completes.'
    );
  }
  const channel = createSupervisorControlChannel(stream);
  registerSupervisorHandlers(channel, makeSupervisorAttestHandler(launch));
  return channel;
}

export async function ensureWholeProcessSandbox(
  settings: SandboxSettings | undefined | null,
  depsOverrides: Partial<EnsureWholeProcessSandboxDeps> = {}
): Promise<EnsureWholeProcessSandboxResult> {
  if (!isWholeProcessSandboxRequested(settings)) {
    return { status: 'not_requested' };
  }

  const deps = { ...getDefaultDeps(), ...depsOverrides };
  const isDaemon = deps.subcommand === 'daemon';
  if (isDaemon && isFactorydWorkloadRoutingActive()) {
    // Policy may have changed after the bootstrap's capability probe. A fresh
    // systemd start will re-probe and use the unsplit launcher; never seal the
    // control plane in a no-swap leaf that its workloads cannot leave.
    logWarn('Factoryd whole-process sandbox requires an unsplit restart', {
      reason: 'whole-process-sandbox',
    });
    deps.exitProcess(1);
    return { status: 'supervisor_exited', code: 1 };
  }

  const childValidation = await validateWholeProcessSandboxChildRuntime(
    deps.env,
    deps,
    settings
  );
  if (childValidation.ok) {
    // Record the authoritative validation so SandboxService does not re-run it.
    // The second pass would re-execute the raw-network probe through node:net,
    // which installWholeProcessNetworkRuntime monkey-patches below to throw for
    // non-loopback hosts, making a legitimate child fail with
    // guard_validation_error instead of activating. The launch-independent
    // policyHash is what SandboxService later compares against the fully
    // merged settings: this validation only covered the local bootstrap
    // hierarchy, so a differing merged policy must fail closed, not activate.
    recordValidatedWholeProcessChildLaunch({
      launchId: childValidation.launchId,
      configHash: childValidation.configHash,
      policyHash: computeWholeProcessPolicyHash(settings),
    });
    await installWholeProcessNetworkRuntime(deps.env);
    // Install before command handlers can touch deny-read auth files or
    // persist the deny-write org settings snapshot, user settings files, and
    // exit spool.
    installWholeProcessCredentialBroker(deps.env);
    await Promise.all([
      installWholeProcessOrgSettingsCacheBroker(deps.env),
      installWholeProcessUserSettingsBroker(deps.env),
      installWholeProcessExitSpoolBroker(deps.env),
    ]);
    const controlChannel = getChildControlChannel(deps.env);
    if (controlChannel) {
      serveTerminalResize(controlChannel);
    }
    return { status: 'already_sandboxed' };
  }

  if (deps.env[DROID_SANDBOXED_ENV] === '1') {
    throw new MetaError(
      'Invalid whole-process sandbox recursion guard. Refusing to continue with spoofed sandbox state.',
      { reason: childValidation.reason ?? 'unknown' }
    );
  }

  const manager = deps.makeManager();
  const platform = await manager.checkPlatformSupport();
  if (!platform.supported) {
    throw new MetaError(
      'Whole-process sandbox is unsupported on this platform',
      {
        reason: platform.reason ?? 'unknown reason',
      }
    );
  }

  // The SRT reports Windows as a supported platform, but the whole-process
  // recursion guard, control-fd bridge, and self re-exec model only have a
  // Linux (bubblewrap/netns/seccomp) and macOS (seatbelt) implementation.
  if (deps.platform !== 'linux' && deps.platform !== 'darwin') {
    throw new MetaError(
      'Whole-process sandbox is unsupported on this platform',
      {
        reason: `whole-process sandbox requires Linux or macOS, not ${deps.platform}`,
      }
    );
  }

  const dependencyCheck = await manager.checkDependencies();
  if (!dependencyCheck.satisfied) {
    throw new MetaError('Whole-process sandbox dependencies are unavailable', {
      failureReason: dependencyCheck.errors.join(', '),
    });
  }
  // seccomp is a Linux-only mechanism (used to block Unix-socket syscalls under
  // bubblewrap). macOS enforces the equivalent restrictions through its seatbelt
  // profile, so there is no seccomp helper to require there.
  if (deps.platform === 'linux') {
    const seccompWarning = dependencyCheck.warnings.find((warning) =>
      /seccomp|unix/i.test(warning)
    );
    if (seccompWarning) {
      throw new MetaError(
        'Whole-process sandbox secure seccomp dependencies are unavailable',
        { failureReason: seccompWarning }
      );
    }
  }

  const baseConfig = buildSandboxConfig(settings);
  if (baseConfig.network.allowAllUnixSockets === true) {
    throw new MetaError(
      'Whole-process sandbox refuses broad Unix socket permissions in secure mode'
    );
  }
  const checkoutClaimDirectories = await deps.listCheckoutClaimDirectories();
  // Linux seals the child into a PID namespace, where the pid it knows
  // itself by is not one the host knows it by. Its claims carry this
  // process's instead, which the host sees and the seal ends with. macOS
  // seals the child in place, under the pid the host sees.
  const claimHolder =
    deps.platform === 'linux' ? await deps.readClaimHolder() : undefined;
  const launchId = deps.createLaunchId();
  const guardPath = deps.createGuardPath(launchId);
  const canaries = await deps.createLaunchCanaries(launchId);
  const config = buildWholeProcessSandboxConfig(baseConfig, {
    bridgeDirectoryPath: canaries.launchDirectoryPath,
    canaryRootPath: canaries.rootPath,
    denyReadCanaryDirectoryPath: canaries.denyReadDirectoryPath,
    denyWriteCanaryPath: canaries.denyWriteCanaryPath,
    checkoutClaimDirectories,
  });
  const configHash = hashStable(config);
  let guardFileWritten = false;
  let exitCode = 1;

  // Bound to the supervisor end of the control fd once the child spawns. The
  // SRT ask callback and the child-originated attest/credential/org-settings-
  // cache handlers all multiplex over this single channel.
  let supervisorChannel: WholeProcessControlChannel | undefined;
  const attestHandler = makeSupervisorAttestHandler({ launchId, configHash });
  const relayTerminalResize = (): void => {
    supervisorChannel
      ?.request('terminal_resize', null)
      .catch((error: unknown) => {
        logWarn('[Sandbox] Failed to relay a terminal resize', {
          cause: error instanceof Error ? error.message : String(error),
        });
      });
  };
  process.on('SIGWINCH', relayTerminalResize);

  try {
    await deps.materializeHostState();
    await manager.initialize(
      config,
      undefined,
      createHostDirectNetworkAskCallback(manager, deps, () => supervisorChannel)
    );
    if (!manager.isActive()) {
      throw new Error(
        'Whole-process sandbox initialization did not produce an active runtime'
      );
    }

    // Linux-only: macOS has no /proc network namespace; child probes cover it.
    if (
      deps.platform === 'linux' &&
      !(await deps.readCurrentNetworkNamespace())
    ) {
      throw new MetaError(
        'Whole-process sandbox runtime state cannot be validated',
        {
          reason:
            'network namespace proof is unavailable, so the recursion guard cannot be trusted',
        }
      );
    }

    await deps.writeGuardFile(guardPath, {
      version: 1,
      launchId,
      configHash,
      supervisorPid: deps.pid,
      bridgeDirectoryPath: canaries.launchDirectoryPath,
      denyReadCanaryPath: canaries.denyReadCanaryPath,
      denyReadCanarySecret: canaries.denyReadCanarySecret,
      denyWriteCanaryPath: canaries.denyWriteCanaryPath,
      checkoutClaimDirectories,
      expectedProxyEnv: manager.getProxyEnv?.() ?? {},
    });
    guardFileWritten = true;

    const launch = buildSandboxedChildStdio(
      'inherit',
      deps.hasParentIpcChannel
    );
    const childCommand = buildCurrentProcessCommand(
      deps,
      guardPath,
      launch.controlFd,
      claimHolder
    );
    // `exec`: the launching shell becomes the sealed command, so no process
    // is left between this one and the seal. bubblewrap's
    // `--die-with-parent` then ends the sealed child with this process,
    // not with a shell that outlives it.
    const wrappedCommand = `exec ${await manager.wrapCommand(childCommand)}`;
    const result = await deps.runSandboxedCommand(
      isDaemon ? wrappedCommand : withWorkloadCgroup(wrappedCommand),
      launch,
      (stream) => {
        const channel = createSupervisorControlChannel(stream);
        registerSupervisorHandlers(channel, attestHandler);
        supervisorChannel = channel;
      }
    );
    exitCode =
      result.code ?? (result.signal ? signalToExitCode(result.signal) : 1);
  } finally {
    process.removeListener('SIGWINCH', relayTerminalResize);
    supervisorChannel?.close();
    await manager.shutdown();
    if (guardFileWritten) {
      await deps.removeGuardFile(guardPath);
    }
    await deps.removeLaunchCanaries(canaries);
  }

  deps.exitProcess(exitCode);
  return { status: 'supervisor_exited', code: exitCode };
}
