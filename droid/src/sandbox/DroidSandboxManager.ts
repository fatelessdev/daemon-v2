/**
 * DroidSandboxManager wraps @anthropic-ai/sandbox-runtime (SRT) to provide
 * application-level file/network access checks and OS-level command sandboxing
 * for the Droid CLI.
 *
 * This is the core sandbox manager. It does NOT handle settings resolution,
 * service lifecycle, or TUI integration — those are handled by SandboxService.
 */

import { existsSync, lstatSync, readlinkSync, realpathSync } from 'fs';
import { mkdir } from 'fs/promises';
import { isIP } from 'net';
import {
  dirname,
  basename,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'path';

import {
  containsGlobChars,
  DANGEROUS_FILES,
  generateProxyEnvVars,
  getDangerousDirectories,
  getDefaultWritePaths,
  normalizePathForSandbox,
  removeTrailingGlobSuffix,
} from '@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js';
import { whichSync } from '@anthropic-ai/sandbox-runtime/dist/utils/which.js';

import { FACTORY_PREM_BASE_URLS } from '@factory/common/shared/constants';
import {
  SandboxOperationType,
  SandboxViolationReason,
  SandboxViolationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { SandboxMode } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  API_KEY_IDENTITY_SEED_DIRNAME,
  AUTH_DEPLOYMENT_SELECTION_FILENAME,
  getCustomerPremOrigin,
} from '@factory/runtime/auth';
import {
  MCP_OAUTH_FILE_DATA_FILE_NAME,
  MCP_OAUTH_FILE_KEY_FILE_NAME,
} from '@factory/runtime/auth/mcp-oauth/constants';
import { getFactoryHome } from '@factory/runtime/cli';
import {
  FACTORY_HOME_OPERATIONAL_SUBPATHS,
  getFactoryHomeOperationalPath,
  SESSION_HOSTS_SUBPATH,
} from '@factory/runtime/cli/home';
import { sealHolderShellPrelude } from '@factory/runtime/host';
import { COMPUTER_IDENTITY_DIRNAME } from '@factory/runtime/host/constants';
import {
  ORG_SETTINGS_DISK_CACHE_RELATIVE_PATHS,
  USER_SETTINGS_FILE_NAMES,
} from '@factory/runtime/settings/constants';
import { findGitRoot } from '@factory/runtime/shell';
import { isPathEqualOrDescendant } from '@factory/runtime/shell/path-comparison';
import { getFactoryDirName } from '@factory/utils/environment';
import { formatShellCommand } from '@factory/utils/git';
import { domainMatchesPattern } from '@factory/utils/settings';

import { getRuntimeAuthConfig } from '@/environment';
import {
  getAgentEnvironmentVariable,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import { SANDBOX_RUNTIME_FACTORY_DIR_NAME } from '@/sandbox/constants';
import {
  buildGitSafeDirectoryEnv,
  buildMxcFilesystemPolicy,
  buildMxcNetwork,
  buildMxcProcessEnv,
  buildMxcRequest,
  collectMandatoryWriteProtections,
  getMxcRequestDirectory,
  getWxcExecPath,
  listDriveRoots,
  parseEnvAssignments,
  probeMxc,
  removeMxcRequestFile,
  removeStaleMxcRequestFiles,
  startMxcProxyMux,
  writeMxcRequestFile,
} from '@/sandbox/mxcSandbox';
import type {
  DenyWriteFloorEntry,
  MxcProxyMux,
  MxcRequest,
  SandboxLaunch,
  SandboxLaunchRequest,
  SandboxConfig,
  SandboxViolation,
  PlatformSupportResult,
  DependencyCheckResult,
} from '@/sandbox/types';
import { machineHoldsSessions } from '@/services/daemon/sessionHostExclusion';
import { EXIT_SPOOL_DIR_NAME } from '@/services/exitCourier/constants';
import {
  ensureSessionEnvRoots,
  getSessionEnvStageSide,
  sourcesSessionEnv,
} from '@/services/sessionEnv';
import type { SessionEnvRoots } from '@/services/types';
import { ensureApplySeccompBinary } from '@/utils/applySeccompEmbedded';
import { getRipgrepPath } from '@/utils/grep-utils';
import { quoteWindowsArg, quoteWindowsCommandLine } from '@/utils/windowsShell';

import type {
  SandboxManager as SandboxManagerType,
  SandboxRuntimeConfig,
} from '@anthropic-ai/sandbox-runtime';
import type * as SrtSandboxUtils from '@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js';
import type { SandboxSettings } from '@factory/common/settings';

// =============================================================================
// Constants
// =============================================================================

const DEFAULT_FACTORY_DOMAINS = [
  'api.factory.ai',
  'dev.api.factory.ai',
  'staging.api.factory.ai',
  'preprod.api.factory.ai',
  'app.factory.ai',
  'dev.app.factory.ai',
  'staging.app.factory.ai',
  'preprod.app.factory.ai',
  'telemetry.factory.ai',
  'dev.telemetry.factory.ai',
  'relay.factory.ai',
  'relay-dev.factory.ai',
  'relay.eu.factory.ai',
  'relay-dev.eu.factory.ai',
  'api.eu.factory.ai',
  'dev.api.eu.factory.ai',
  'staging.api.eu.factory.ai',
  'preprod.api.eu.factory.ai',
  'downloads.factory.ai',
  'test.api.factory.ai',
  'test.factory.ai',
  ...FACTORY_PREM_BASE_URLS.map((url) => new URL(url).hostname),
  // WorkOS auth provider: required for account-based login and token refresh
  // when FACTORY_API_KEY is not set. Without these, a sandboxed CLI relying on
  // a WorkOS session cannot authenticate.
  'api.workos.com',
  'auth.workos.com',
];
const MAX_VIOLATIONS = 500;
/**
 * The socat listeners SRT's Linux wrapper starts inside the command's network
 * namespace, bridged to the host proxies over the bound sockets. The wrapper
 * calls its env producer with these, not with the host ports.
 */
const LINUX_BRIDGE_HTTP_PORT = 3128;
const LINUX_BRIDGE_SOCKS_PORT = 1080;

/**
 * Resolve a path to the spelling the volume stores. The JavaScript
 * `realpathSync` follows links but keeps every other component as typed, so
 * on case-insensitive macOS volumes and on NTFS, where 8.3 short names and
 * `\\?\` prefixes also name the same file, one file has several spellings
 * and a check against the configured one misses the others. Linux volumes are
 * case-sensitive and have no short names. Read per call so the platform
 * decides at the time of the check.
 */
function realpathOnDisk(path: string): string {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? realpathSync.native(path)
    : realpathSync(path);
}

/**
 * Check if a path is under (a child of, or equal to) a given directory.
 */
function isPathUnder(filePath: string, dirPath: string): boolean {
  const child = relative(dirPath, filePath);
  return (
    child === '' ||
    (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`))
  );
}

/** Selects the SEA-bundled helper, never executable code from the workspace. */
export function getSecureSeccompConfig(): { applyPath: string } | undefined {
  if (process.platform !== 'linux') {
    return undefined;
  }

  return { applyPath: ensureApplySeccompBinary() };
}

/**
 * SRT checks bwrap and socat against this process's PATH but, unless given
 * paths, runs them by bare name inside the wrapped command, where a child
 * env without PATH (the Script worker's) falls back to bash's default PATH.
 * Pinning SRT's own resolution makes the check and every spawn agree.
 */
function getLinuxSandboxBinaries(): Pick<
  SandboxRuntimeConfig,
  'bwrapPath' | 'socatPath'
> {
  if (process.platform !== 'linux') return {};
  return {
    bwrapPath: whichSync('bwrap') ?? undefined,
    socatPath: whichSync('socat') ?? undefined,
  };
}

// =============================================================================
// Pure Helper Functions (no `this` usage)
// =============================================================================

/**
 * Check if a path is under any of the given directory paths.
 */
function isPathUnderAny(filePath: string, paths: string[]): boolean {
  return paths.some((p) => isPathUnder(filePath, p));
}

/**
 * Backslash-escape ripgrep glob metacharacters
 */
function escapeGlobMetacharacters(path: string): string {
  return path.replace(/[\\*?[\]{}]/g, '\\$&');
}

/** Remove surrounding square brackets from an IPv6 literal. */
function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/**
 * Validate a hostname before allowlist matching, mirroring SRT's `isValidHost`.
 */
function isValidHostname(host: string): boolean {
  if (!host || host.length > 255) return false;

  const bare = stripBrackets(host);

  // Reject IPv6 zone identifiers (e.g. `fe80::1%eth0`); `isIP` accepts a
  // permissive zone charset that could otherwise pass a wildcard suffix check.
  if (bare.includes('%')) return false;

  if (isIP(bare)) return true;

  // DNS label charset; underscore permitted for records like `_dmarc`.
  return /^[A-Za-z0-9._-]+$/.test(bare);
}

/**
 * Canonicalize a validated host so the app-level allowlist comparison agrees
 * with what `getaddrinfo()` would dial and with SRT's `canonicalizeHost`.
 */
function canonicalizeHostname(host: string): string | null {
  try {
    const bare = stripBrackets(host);
    const bracketed = isIP(bare) === 6 ? `[${bare}]` : bare;
    const out = new URL(`http://${bracketed}/`).hostname;
    return stripBrackets(out).replace(/\.$/, '');
  } catch {
    return null;
  }
}

/**
 * An internationalized hostname: non-ASCII labels mixed only with DNS label
 * characters, so URL parsing cannot truncate it at a delimiter such as `/`.
 */
function isUnicodeHostname(host: string): boolean {
  return (
    /\P{ASCII}/u.test(host) && /^(?:[A-Za-z0-9._-]|\P{ASCII})+$/u.test(host)
  );
}

/**
 * Canonicalize a configured domain pattern like a requested host, so entries
 * such as `Blocked.Example.` match in both this manager and SRT, which compare
 * patterns verbatim. Unicode entries are converted to their punycode form,
 * which is what clients send on the wire. Entries that are not plain hosts are
 * only trimmed and lowercased.
 */
function canonicalizeDomainPattern(pattern: string): string {
  const trimmed = pattern.trim().toLowerCase();
  const isWildcard = trimmed.startsWith('*.');
  const host = isWildcard ? trimmed.slice(2) : trimmed;
  const canonical =
    isValidHostname(host) || isUnicodeHostname(host)
      ? canonicalizeHostname(host)
      : null;
  if (!canonical || !isValidHostname(canonical)) {
    return trimmed;
  }
  return isWildcard ? `*.${canonical}` : canonical;
}

/**
 * Extract the domain (hostname) from a URL.
 */
function extractDomain(urlString: string): string | null {
  try {
    const url = new URL(urlString);
    return url.hostname;
  } catch {
    // If not a valid URL, try treating it as a plain domain
    return urlString.split('/')[0] || null;
  }
}

// =============================================================================
// DroidSandboxManager
// =============================================================================

/**
 * Credential files within the Factory home that must never be read or written
 * by a sandboxed process. Reads are denied non-overridably (a user/org
 * `allowRead` cannot re-permit them)
 */
const CREDENTIAL_FACTORY_FILES = [
  // Credential stores, brokered by the supervisor in whole-process mode.
  'auth.v2.file',
  'auth.v2.key',
  'auth.v2.keyring',
  // Encrypted credential update the credential file could not take.
  'auth.v2.pending',
  'auth.encrypted',
  // Long-term Noise NK responder key. The whole directory is denied so the
  // atomic-write staging file is covered along with the final file.
  COMPUTER_IDENTITY_DIRNAME,
  // Includes encrypted customer records, fallback keys, and refresh locks.
  'prem-auth',
  // Legacy BYOK config (custom models may embed provider api_key)
  'config.json',
  // MCP OAuth credential store (see McpOAuthCredentialStore)
  MCP_OAUTH_FILE_DATA_FILE_NAME,
  MCP_OAUTH_FILE_KEY_FILE_NAME,
] as const;

/**
 * Trusted/executable configuration within the Factory home that must never be
 * written by a sandboxed process. These files are not secrets (reads are
 * allowed), but tampering with them yields code execution, persistence, or TLS
 * interception. The settings files the CLI itself writes are committed for a
 * sealed whole-process child by its supervisor, which holds the settings
 * files to the sandbox policy the next seal reads. The exit spool is here
 * too: its courier attaches credentials and signals processes on a spool's
 * word.
 */
const TRUSTED_CONFIG_FACTORY_FILES = [
  AUTH_DEPLOYMENT_SELECTION_FILENAME,
  // Routes a restarted daemon's first turn before its whoami lands; a key
  // hash plus whoami facts, so readable, but authoring it steers routing.
  // The whole directory is denied so the atomic-write staging file is
  // covered along with the final file.
  API_KEY_IDENTITY_SEED_DIRNAME,
  ...USER_SETTINGS_FILE_NAMES,
  'org-managed-settings.json',
  'host.json',
  'computer.json',
  // Directories
  'certs',
  'bin',
  'tools',
  SANDBOX_RUNTIME_FACTORY_DIR_NAME,
  EXIT_SPOOL_DIR_NAME,
] as const;

/**
 * Names SRT keeps read-only in writable folders, since what is written there
 * runs outside the sandbox later: shell startup and git files, and editor and
 * agent config folders. `.git/hooks` and `.git/config` are protected too.
 */
const MANDATORY_WRITE_PROTECTED_NAMES = [
  ...DANGEROUS_FILES,
  ...getDangerousDirectories(),
];
const MANDATORY_WRITE_PROTECTED_RUNS = [
  ...getDangerousDirectories(),
  '.git/hooks',
].map((name) => name.split('/'));
const MANDATORY_WRITE_PROTECTED_FILES = new Set<string>(DANGEROUS_FILES);

/**
 * Whether `resolvedPath` is one of SRT's protected paths at any depth, as
 * SRT matches them on macOS. Compared in lowercase, as SRT does.
 */
function isMandatoryWriteProtected(resolvedPath: string): boolean {
  const segments = resolvedPath.toLowerCase().split(/[\\/]+/);
  const last = segments.length - 1;
  if (MANDATORY_WRITE_PROTECTED_FILES.has(segments[last]!)) return true;
  if (segments[last - 1] === '.git' && segments[last] === 'config') return true;
  return MANDATORY_WRITE_PROTECTED_RUNS.some((run) =>
    segments.some((_, start) =>
      run.every((name, offset) => segments[start + offset] === name)
    )
  );
}

const ORG_MANAGED_SETTINGS_LOCAL_PATH_ENV =
  'FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH';

/**
 * Upstream SRT's TMPDIR override, despite the Claude-specific name.
 * There is no equivalent SRT config field.
 */
const SRT_TMPDIR_ENV = 'CLAUDE_CODE_TMPDIR';

interface MxcBackend {
  wxcExecPath: string;
  /** The one proxy port MXC commands can reach; absent without an SRT HTTP proxy. */
  proxyMux?: MxcProxyMux;
  /** SRT's Windows config; its group name is only used by srt-win. */
  srtWindowsConfig: NonNullable<SandboxRuntimeConfig['windows']>;
  /** SRT's proxy variables, shared with macOS and Linux. */
  srtUtils: typeof SrtSandboxUtils;
}

/** The OS layer that confines launched processes. */
interface SandboxBackend {
  srt: typeof SandboxManagerType;
  /** Windows only: SRT runs just the network proxies; MXC runs each command. */
  mxc?: MxcBackend;
}

/** The filesystem rules every OS backend enforces, before its own encoding. */
interface OsFilesystemPolicy {
  allowWrite: string[];
  denyWrite: string[];
  /** Non-overridable: allowRead never re-opens these. */
  credentialDenyRead: string[];
  /** allowRead is an application-level exception only, never sent to the OS. */
  denyRead: string[];
}

/** Bound on manual symlink-target resolution to avoid symlink loops. */
const MAX_SYMLINK_RESOLUTION_DEPTH = 40;

/**
 * Absolute operational-state paths within the Factory home that are always
 * writable for a sandboxed process (the writable allowlist). Where this
 * process holds the sessions it hosts, so does a Droid process a sandboxed
 * command starts, which writes their holds.
 */
export function getOperationalFactoryPaths(): string[] {
  const paths = FACTORY_HOME_OPERATIONAL_SUBPATHS.map((name) =>
    getFactoryHomeOperationalPath(name)
  );
  return machineHoldsSessions()
    ? [
        ...paths,
        join(getFactoryHome(), getFactoryDirName(), SESSION_HOSTS_SUBPATH),
      ]
    : paths;
}

function getFactoryDirEntries(
  segmentLists: readonly (readonly string[])[]
): DenyWriteFloorEntry[] {
  const factoryDir = join(getFactoryHome(), getFactoryDirName());
  return segmentLists.map((segments) => ({
    label: segments.join('/'),
    path: join(factoryDir, ...segments),
  }));
}

function getCredentialFactoryEntries(): DenyWriteFloorEntry[] {
  return [
    ...getFactoryDirEntries(CREDENTIAL_FACTORY_FILES.map((name) => [name])),
    // Windows sandbox requests, which hold other launches' environments.
    // Only the Windows backend writes them.
    ...(process.platform === 'win32'
      ? [{ label: 'windows-sandbox-requests', path: getMxcRequestDirectory() }]
      : []),
  ];
}

/**
 * Absolute credential paths within the Factory home that are always deny-read
 * (and non-writable) for a sandboxed process.
 */
export function getCredentialFactoryPaths(): string[] {
  return getCredentialFactoryEntries().map((entry) => entry.path);
}

/**
 * Trusted/executable config paths within the Factory home that are always
 * deny-write for a sandboxed process (the non-overridable write floor).
 * Includes the org managed-settings snapshot: the whole-process seal reads it
 * pre-auth as the org sandbox policy, so a confined command that could
 * rewrite it would choose the next launch's policy. Sealed children persist
 * it through the supervisor instead. Nothing on this floor may live under an
 * operational (always-writable) root: there the OS layer can only pin the
 * file's inode, and a host-side rewrite detaches the pin.
 */
function getTrustedConfigFactoryEntries(): DenyWriteFloorEntry[] {
  return getFactoryDirEntries([
    ...TRUSTED_CONFIG_FACTORY_FILES.map((name) => [name]),
    ...ORG_SETTINGS_DISK_CACHE_RELATIVE_PATHS,
  ]);
}

/**
 * The external org-managed settings file path
 * (`FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH`), if configured. This enterprise
 * policy file can live outside the Factory home and must never be writable by a
 * sandboxed process (non-overridable).
 */
function getExternalManagedSettingsPath(): string | null {
  return process.env[ORG_MANAGED_SETTINGS_LOCAL_PATH_ENV] || null;
}

/**
 * The complete non-overridable deny-write floor: what the manager denies at
 * both layers regardless of settings, and what a sealed whole-process child
 * write-probes at launch to confirm the OS layer enforces it. An entry that
 * does not exist is probed by creating it, and only a refused create proves
 * it denied. A create under a missing parent fails with ENOENT, which proves
 * nothing, so the launch goes ahead only when the entry is a place the kernel
 * vouches for, plus plain names, under no directory a sealed process can
 * write.
 */
export function getFactoryDenyWriteFloorEntries(): DenyWriteFloorEntry[] {
  const externalManaged = getExternalManagedSettingsPath();
  return [
    ...getCredentialFactoryEntries(),
    ...getTrustedConfigFactoryEntries(),
    ...(externalManaged
      ? [{ label: 'external-org-managed-settings', path: externalManaged }]
      : []),
  ];
}

export function getFactoryDenyWriteFloorPaths(): string[] {
  return getFactoryDenyWriteFloorEntries().map((entry) => entry.path);
}

export class DroidSandboxManager {
  private config: SandboxConfig | null = null;

  private cwd: string = getAgentWorkingDirectory();

  private active = false;

  private violations: SandboxViolation[] = [];

  private effectiveAllowedDomains: string[] = [];

  private resolvedCwd: string | null = null;

  /** Operational home subpaths that are always writable (the allow-write floor). */
  private resolvedFactoryAllowWrite: string[] = [];

  /**
   * Non-overridable deny-write floor: credential files, trusted/executable
   * config, the external org-managed settings file, and under a per-command
   * policy the session environment roots.
   */
  private resolvedFactoryDenyWrite: string[] = [];

  /** Non-overridable deny-read floor: credential files. */
  private resolvedFactoryDenyRead: string[] = [];

  /** The verified session environment roots of the policy in force. */
  private sessionEnvRoots: SessionEnvRoots | null = null;

  /** Set while this process owns a running SRT runtime. */
  private backend: SandboxBackend | null = null;

  /** Windows only: request files of launches not yet released. */
  private readonly mxcRequestFiles = new Set<string>();

  /**
   * Removes the request files this process still holds. Runs on process exit
   * too, since a launch may outlive its owner's release, and only
   * `droid exec`'s JSON-RPC runner shuts the sandbox down before exiting.
   */
  private readonly removeMxcRequestFiles = (): void => {
    for (const file of this.mxcRequestFiles) removeMxcRequestFile(file);
    this.mxcRequestFiles.clear();
  };

  private shutdownInFlight: Promise<void> | null = null;

  // ==========================================================================
  // Initialization
  // ==========================================================================

  /**
   * Initialize the sandbox manager with a resolved config.
   * Translates Droid SandboxConfig to SRT's SandboxRuntimeConfig and
   * initializes the SRT SandboxManager singleton.
   *
   * @param config - Resolved sandbox config
   * @param cwd - Override for current working directory
   * @param sandboxAskCallback - Optional callback for SRT domain prompts during Execute
   */
  async initialize(
    config: SandboxConfig,
    cwd?: string,
    sandboxAskCallback?: (params: {
      host: string;
      port: number | undefined;
    }) => Promise<boolean>
  ): Promise<void> {
    this.setConfig(config, cwd);

    if (!config.enabled) {
      return;
    }

    // SRT skips absent bind sources. Create only the operational write floor
    // before sealing, so fresh homes retain writable logs, sessions, etc.
    for (const directory of this.resolvedFactoryAllowWrite) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
    }

    // SRT defaults TMPDIR to /tmp/claude without creating it; a sealed process
    // cannot mkdir it under the read-only root. Use our pre-created writable
    // temp root rather than an arbitrary inherited override.
    // Keep this set: SRT reads it on every command wrap, not just initialize().
    // Exporting TMPDIR inside the command is too late for shell startup files.
    getOwnedProcessHost().setEnv(
      SRT_TMPDIR_ENV,
      getFactoryHomeOperationalPath('temp')
    );

    // Import SRT dynamically to avoid issues when it's not available
    const srt = await import('@anthropic-ai/sandbox-runtime');
    const { SandboxManager } = srt;

    const srtWindowsConfig =
      process.platform === 'win32'
        ? { groupName: srt.DEFAULT_WINDOWS_GROUP_NAME, backend: 'mxc' as const }
        : undefined;

    // Build SRT config from the stored (factory-home-filtered) config.
    const srtConfig = this.translateToSrtConfig(this.config!, srtWindowsConfig);

    await SandboxManager.initialize(srtConfig, async (params) => {
      const reason = this.getNetworkViolationReason(params.host);
      if (reason === undefined) return true;
      if (reason === SandboxViolationReason.DenyList) return false;
      return (await sandboxAskCallback?.(params)) ?? false;
    });
    let mxc: MxcBackend | undefined;
    if (srtWindowsConfig) {
      const { allowUnixSockets, allowAllUnixSockets } = this.config!.network;
      if (allowUnixSockets?.length || allowAllUnixSockets) {
        logWarn(
          '[Sandbox] The Windows sandbox does not apply unix socket settings'
        );
      }
      // Probed after SRT starts so the request names the real proxy port.
      try {
        mxc = {
          wxcExecPath: this.getTrustedWxcExecPath(),
          srtWindowsConfig,
          srtUtils:
            await import('@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js'),
        };
        const httpProxyPort = SandboxManager.getProxyPort();
        if (httpProxyPort != null) {
          mxc.proxyMux = await startMxcProxyMux({
            httpProxyPort,
            socksProxyPort: SandboxManager.getSocksProxyPort() ?? undefined,
          });
        }
        await this.probeWindowsSandbox(SandboxManager, mxc);
      } catch (error) {
        await mxc?.proxyMux?.close();
        await SandboxManager.reset();
        throw error;
      }
    }
    this.backend = { srt: SandboxManager, ...(mxc ? { mxc } : {}) };
    this.active = true;
    if (mxc) {
      process.removeListener('exit', this.removeMxcRequestFiles);
      process.on('exit', this.removeMxcRequestFiles);
    }
  }

  /**
   * Activate application-level sandbox policy for a process that has already
   * been re-execed into the whole-process OS sandbox by the supervisor.
   *
   * This intentionally does not initialize SRT again: the host-side supervisor
   * owns proxy/bridge lifetime while this child process only needs local policy
   * checks and status surfaces to remain enabled.
   */
  activateAlreadySandboxed(config: SandboxConfig, cwd?: string): void {
    this.setConfig(config, cwd);
    this.active = config.enabled;
  }

  /**
   * Initialize policy checks without starting another SRT runtime.
   *
   * Used by subagent children that are already inside the parent's OS sandbox.
   * The child still needs application-level file/network checks for its own
   * tool calls, but must not recursively initialize SRT.
   */
  initializePolicyOnly(config: SandboxConfig, cwd?: string): void {
    this.setConfig(config, cwd);
    this.active = false;
    this.backend = null;
  }

  /**
   * Where a process sealed under `config` can write: the sandbox runtime's
   * own default write paths and the roots this manager hands it, each
   * resolved as the runtime resolves it. A root holding a pattern stands for
   * the directory above its first pattern character. This restates how the
   * runtime assembles its write allowances, because the runtime's own list
   * reads state a sealed child never sets up: re-read `getFsWriteConfig` in
   * `sandbox-manager.js` and `generateWriteRules` in
   * `macos-sandbox-utils.js` whenever `@anthropic-ai/sandbox-runtime` moves.
   */
  static getOsWriteRoots(config: SandboxConfig): string[] {
    const manager = new DroidSandboxManager();
    manager.resolvePolicy(config);
    return [
      ...getDefaultWritePaths(),
      ...manager.resolveOsFilesystemPolicy(manager.config!).allowWrite,
    ].map((root) => {
      const resolved = normalizePathForSandbox(removeTrailingGlobSuffix(root));
      const pattern = resolved
        .split('')
        .findIndex((char) => containsGlobChars(char));
      return pattern === -1
        ? resolved
        : dirname(resolved.slice(0, pattern + 1));
    });
  }

  // ==========================================================================
  // File Access Checks (Application-Level)
  // ==========================================================================

  /**
   * Check if a file access operation is allowed.
   *
   * @param filePath - Absolute or relative path to check
   * @param operation - 'read' or 'write'
   * @returns SandboxViolation if blocked, null if allowed
   */
  checkFileAccess(
    filePath: string,
    operation: SandboxOperationType.Read | SandboxOperationType.Write
  ): SandboxViolation | null {
    // No checks when sandbox is disabled
    if (!this.config?.enabled) {
      return null;
    }

    // Resolve the path to absolute, following symlinks where possible
    const resolvedPath = this.resolvePath(filePath);

    if (operation === SandboxOperationType.Read) {
      return this.checkReadAccess(resolvedPath);
    }

    return this.checkWriteAccess(resolvedPath);
  }

  /**
   * Check read access in precedence order:
   *   1. Non-overridable deny-read floor (credential files): never readable.
   *   2. User/project layer: an allowRead carve-out overrides denyRead.
   *
   * Non-credential paths (including inside the Factory home) are readable
   * unless a user/project denyRead covers them.
   */
  private checkReadAccess(resolvedPath: string): SandboxViolation | null {
    const classification = this.classifyRead(resolvedPath);
    if (classification === 'allow') return null;

    const violation: SandboxViolation = {
      type: SandboxViolationType.FilesystemRead,
      reason: SandboxViolationReason.DenyList,
      path: resolvedPath,
      operation: SandboxOperationType.Read,
      message: `Sandbox: read denied to ${resolvedPath}`,
      timestamp: Date.now(),
      // The credential floor is non-overridable (non-promptable); a user
      // denyRead is promptable, so its `promptable` field is omitted.
      ...(classification === 'denyFloor' ? { promptable: false } : {}),
    };
    this.recordViolation(violation);
    return violation;
  }

  /**
   * Pure, non-recording read-policy decision for an already-resolved path.
   * Shared by {@link checkReadAccess} (which builds and records a violation)
   * and {@link checkDirectoryReadPolicy} (which only needs the decision).
   *
   * `scopedAllowReadPaths` are tool-call-scoped grants (e.g. an Allow Once
   * approval) that override a user denyRead just like a persisted allowRead
   * carve-out, but never the non-overridable credential floor.
   */
  private classifyRead(
    resolvedPath: string,
    scopedAllowReadPaths: string[] = []
  ): 'allow' | 'denyFloor' | 'denyUser' {
    if (!this.config?.enabled) return 'allow';

    // 1. Non-overridable deny-read floor (credentials).
    if (isPathUnderAny(resolvedPath, this.resolvedFactoryDenyRead)) {
      return 'denyFloor';
    }

    // 2. User/project layer: allowRead carve-outs and tool-call-scoped grants
    // override denyRead.
    const { denyRead, allowRead } = this.config.filesystem;
    if (
      isPathUnderAny(resolvedPath, denyRead) &&
      !isPathUnderAny(resolvedPath, allowRead) &&
      !isPathUnderAny(resolvedPath, scopedAllowReadPaths)
    ) {
      return 'denyUser';
    }

    return 'allow';
  }

  /**
   * Batch, non-recording read-policy projection for one directory's exact
   * entries. The directory identity is resolved once (pinning it against a
   * symlink-swap TOCTOU) and only symlink entries are resolved individually; no
   * violations are recorded. `scopedAllowReadPaths` are tool-call-scoped grants
   * (e.g. an Allow Once approval) that authorize entries under them but never
   * override the credential floor. Returns the canonical directory (render entry
   * metadata relative to it) and the denied entry names; vanished entries fail
   * closed.
   */
  checkDirectoryReadPolicy(
    directoryPath: string,
    entryNames: string[],
    scopedAllowReadPaths: string[] = []
  ): { canonicalDirectory: string; deniedEntries: Set<string> } {
    const canonicalDirectory = this.resolvePath(directoryPath);
    const deniedEntries = new Set<string>();
    if (!this.config?.enabled) {
      return { canonicalDirectory, deniedEntries };
    }

    const resolvedScopedAllow = scopedAllowReadPaths.map((p) =>
      this.resolvePath(p)
    );

    for (const name of entryNames) {
      const entryPath = join(canonicalDirectory, name);
      let resolvedEntry = entryPath;
      try {
        if (lstatSync(entryPath).isSymbolicLink()) {
          // Follow only symlinks; the parent is already canonical, so a plain
          // entry maps directly to its resolved path.
          resolvedEntry = this.resolvePath(entryPath);
        }
      } catch {
        // Entry vanished between enumeration and check → fail closed.
        deniedEntries.add(name);
        continue;
      }
      if (this.classifyRead(resolvedEntry, resolvedScopedAllow) !== 'allow') {
        deniedEntries.add(name);
      }
    }

    return { canonicalDirectory, deniedEntries };
  }

  /**
   * Check write access in precedence order:
   *   1. Non-overridable deny-write floor: credential files, trusted/executable
   *      config, the external org-managed settings file, and under a
   *      per-command policy the session environment roots.
   *   2. User/project denyWrite (promptable; the user may remove it).
   *   3. SRT's protected startup, git, and editor paths (promptable), which a
   *      sandboxed command cannot write either.
   *   4. Operational home subpaths, the cwd, and configured allowWrite paths are
   *      writable; everything else is denied (promptable).
   *
   * All deny rules are checked before any allow rule, matching the OS layer
   * (Seatbelt deny-always-wins). The floor is non-overridable; user denyWrite is
   * honored as configured, including for paths inside the Factory home.
   */
  private checkWriteAccess(resolvedPath: string): SandboxViolation | null {
    const { allowWrite, denyWrite } = this.config!.filesystem;

    // 1. Non-overridable deny-write floor.
    if (isPathUnderAny(resolvedPath, this.resolvedFactoryDenyWrite)) {
      return this.recordWriteDeny(
        resolvedPath,
        SandboxViolationReason.DenyList,
        false
      );
    }

    // 2. User/project denyWrite (promptable).
    if (isPathUnderAny(resolvedPath, denyWrite)) {
      return this.recordWriteDeny(
        resolvedPath,
        SandboxViolationReason.DenyList,
        true
      );
    }

    // 3. SRT's protected paths (promptable).
    if (isMandatoryWriteProtected(resolvedPath)) {
      return this.recordWriteDeny(
        resolvedPath,
        SandboxViolationReason.DenyList,
        true
      );
    }

    // 4. Operational home subpaths, the cwd, and allowWrite paths are writable.
    if (isPathUnderAny(resolvedPath, this.resolvedFactoryAllowWrite)) {
      return null;
    }
    if (isPathUnder(resolvedPath, this.resolvedCwd ?? this.cwd)) {
      return null;
    }
    if (isPathUnderAny(resolvedPath, allowWrite)) {
      return null;
    }

    // Everything else is denied (promptable).
    return this.recordWriteDeny(
      resolvedPath,
      SandboxViolationReason.NotAllowed,
      true
    );
  }

  /**
   * Build, record, and return a filesystem-write violation. `promptable` is
   * false for non-overridable Factory-controlled denials and true for
   * user/project denials the user could relax.
   */
  private recordWriteDeny(
    resolvedPath: string,
    reason: SandboxViolationReason,
    promptable: boolean
  ): SandboxViolation {
    const violation: SandboxViolation = {
      type: SandboxViolationType.FilesystemWrite,
      reason,
      path: resolvedPath,
      operation: SandboxOperationType.Write,
      message: `Sandbox: write denied to ${resolvedPath}`,
      timestamp: Date.now(),
      ...(promptable ? {} : { promptable: false }),
    };
    this.recordViolation(violation);
    return violation;
  }

  // ==========================================================================
  // Network Access Checks (Application-Level)
  // ==========================================================================

  /**
   * Check if network access to a URL is allowed.
   *
   * @param url - The URL to check
   * @returns SandboxViolation if blocked, null if allowed
   */
  checkNetworkAccess(url: string): SandboxViolation | null {
    // No checks when sandbox is disabled
    if (!this.config?.enabled) {
      return null;
    }

    const domain = extractDomain(url);
    if (!domain) {
      return null;
    }

    const reason = this.getNetworkViolationReason(domain);
    if (reason === undefined) {
      return null;
    }

    const violation: SandboxViolation = {
      type: SandboxViolationType.Network,
      reason,
      domain,
      operation: SandboxOperationType.Network,
      message: `Sandbox: network access denied to ${domain}`,
      timestamp: Date.now(),
      ...(reason === SandboxViolationReason.DenyList
        ? { promptable: false }
        : {}),
    };
    this.recordViolation(violation);
    return violation;
  }

  /**
   * Evaluate network policy in order: explicit denies, then explicit allows,
   * then the default access (allow when allowedDomains contains '*').
   * Returns undefined when the domain is allowed.
   */
  private getNetworkViolationReason(
    domain: string
  ): SandboxViolationReason | undefined {
    if (!isValidHostname(domain)) {
      return SandboxViolationReason.NotAllowed;
    }
    const canonicalDomain = canonicalizeHostname(domain);
    if (canonicalDomain === null) {
      return SandboxViolationReason.NotAllowed;
    }
    if (
      this.config?.network.deniedDomains?.some((pattern) =>
        domainMatchesPattern(canonicalDomain, pattern)
      )
    ) {
      return SandboxViolationReason.DenyList;
    }
    const allowByDefault = this.effectiveAllowedDomains.includes('*');
    if (
      this.effectiveAllowedDomains.some(
        (pattern) =>
          pattern !== '*' && domainMatchesPattern(canonicalDomain, pattern)
      )
    ) {
      return undefined;
    }
    return allowByDefault ? undefined : SandboxViolationReason.NotAllowed;
  }

  // ==========================================================================
  // Command Wrapping (OS-Level Sandboxing via SRT)
  // ==========================================================================

  /**
   * Wrap the whole-process supervisor's re-exec of Droid with SRT. Every
   * other process starts through {@link prepareLaunch}.
   */
  async wrapCommand(command: string): Promise<string> {
    if (!this.config?.enabled || !this.active || !this.backend) {
      return command;
    }
    return this.backend.srt.wrapWithSandbox(command);
  }

  /**
   * What to spawn for `request` under the active OS backend, which picks the
   * encoding: a shell command for SRT, an MXC request for Windows. Returns
   * the request unchanged when this process runs no sandbox runtime.
   */
  async prepareLaunch(request: SandboxLaunchRequest): Promise<SandboxLaunch> {
    const backend = this.config?.enabled && this.active ? this.backend : null;
    if (!backend) {
      return {
        file: request.file,
        args: [...request.args],
        cwd: request.cwd,
        env: request.env,
        windowsVerbatimArguments: request.windowsVerbatimArguments ?? false,
      };
    }
    this.confirmSessionEnvRoots();
    if (backend.mxc) {
      const requestFile = writeMxcRequestFile(
        this.compileMxcRequest(backend.srt, backend.mxc, request)
      );
      this.mxcRequestFiles.add(requestFile);
      return {
        file: backend.mxc.wxcExecPath,
        args: ['--config', requestFile],
        cwd: request.cwd,
        // Only wxc-exec sees this; the container gets the request's env.
        env: request.env,
        // Only the command inside MXC uses verbatim cmd.exe syntax.
        windowsVerbatimArguments: false,
        release: () => {
          if (this.mxcRequestFiles.delete(requestFile)) {
            removeMxcRequestFile(requestFile);
          }
        },
      };
    }

    // A shell script runs in SRT's own shell, so no shell is added. SRT looks
    // the shell up on Droid's PATH, so only an absolute shell is handed over.
    const [command, binShell] =
      request.isShellScript &&
      isAbsolute(request.file) &&
      request.args.length === 2 &&
      request.args[0] === '-c'
        ? [request.args[1]!, request.file]
        : [formatShellCommand([request.file, ...request.args]), undefined];
    let customConfig: Partial<SandboxRuntimeConfig> | undefined;
    if (
      request.writablePaths?.length ||
      request.sessionEnvStage !== undefined
    ) {
      const { filesystem } = this.translateToSrtConfig(this.config!);
      customConfig = {
        filesystem: {
          ...filesystem,
          allowWrite: [
            ...filesystem.allowWrite,
            ...(request.writablePaths ?? []),
          ],
          denyWrite: this.resolveLaunchDenyWrite(request.sessionEnvStage),
        },
      };
    }
    const wrapped = await backend.srt.wrapWithSandbox(
      command,
      binShell,
      customConfig
    );
    // The outer shell runs on the host, outside the sandbox. sh, unlike
    // bash, does not source $BASH_ENV first.
    return {
      file: '/bin/sh',
      args: [
        '-c',
        // Linux runs the command in a PID namespace, where the pid a process
        // sees itself by is not the one the host knows. Where sessions are
        // held, a Droid process the command starts names its seal holder in
        // its lock records and checkout claims instead, which the shell
        // exports first.
        process.platform === 'linux' && machineHoldsSessions()
          ? `${sealHolderShellPrelude()}${wrapped}`
          : wrapped,
      ],
      cwd: request.cwd,
      env: request.env,
      windowsVerbatimArguments: false,
    };
  }

  /**
   * The runtime that launches every Windows command, refused when a
   * sandboxed command could replace it.
   */
  private getTrustedWxcExecPath(): string {
    const wxcExecPath = getWxcExecPath();
    const resolved = this.resolvePath(wxcExecPath);
    const policy = this.resolveOsFilesystemPolicy(this.config!);
    if (
      isPathUnderAny(resolved, policy.allowWrite) &&
      !isPathUnderAny(resolved, policy.denyWrite)
    ) {
      throw new MetaError(
        'The Windows sandbox runtime is in a folder sandboxed commands can write',
        { path: resolved }
      );
    }
    return wxcExecPath;
  }

  /**
   * Probe MXC with a request shaped like a real command, so the result covers
   * the denied paths and network rules Droid sends.
   */
  private async probeWindowsSandbox(
    srt: typeof SandboxManagerType,
    mxc: MxcBackend
  ): Promise<void> {
    removeStaleMxcRequestFiles();
    const request = this.compileMxcRequest(srt, mxc, {
      file: 'cmd.exe',
      args: ['/d', '/c', 'exit 0'],
      cwd: this.resolvedCwd ?? this.cwd,
      env: process.env,
    });
    const probe = await probeMxc(mxc.wxcExecPath, request);
    for (const warning of probe.warnings) {
      logWarn('[Sandbox] Windows sandbox probe warning', { cause: warning });
    }
    if (!probe.available) {
      throw new MetaError(probe.reason);
    }
  }

  /**
   * SRT's proxy variables for a command whose only way out is the proxy mux.
   * Windows names are case-insensitive, so lowercase twins are dropped.
   */
  private static getMxcProxyEnv(
    srt: typeof SandboxManagerType,
    mxc: MxcBackend
  ): Record<string, string> {
    const port = mxc.proxyMux?.port;
    const env = parseEnvAssignments(
      mxc.srtUtils.generateProxyEnvVars(
        port,
        srt.getSocksProxyPort() != null ? port : undefined
      )
    );
    return Object.fromEntries(
      Object.entries(env).filter(
        ([key]) => key === key.toUpperCase() || !(key.toUpperCase() in env)
      )
    );
  }

  /**
   * Puts the roots back in place, before a launch, as the directories the
   * policy denies: a SessionStart command may write its side's stage root,
   * and the sandbox leaves an empty file where a denied path is missing. A
   * root that moved or now aliases another could turn one side's stage grant
   * into one over the other side's stages or the saved parts.
   */
  private confirmSessionEnvRoots(): void {
    const roots = this.sessionEnvRoots;
    if (!roots) return;
    const current = ensureSessionEnvRoots();
    if (
      current.savedRoot !== roots.savedRoot ||
      current.stageRoots.org !== roots.stageRoots.org ||
      current.stageRoots.member !== roots.stageRoots.member
    ) {
      throw new MetaError('Session environment roots changed');
    }
  }

  /**
   * The deny-write list one launch runs under. A SessionStart command's env
   * output runs in its session's later commands anyway, so its launch gets
   * the list without the floor's entry for its own side's stage root and may
   * write that root, the same side's other in-flight stages included. The
   * other side's stage root stays denied, so a member's command cannot write
   * what is saved as an org command's part; so do the saved parts, and a
   * stage root the user denies.
   */
  private resolveLaunchDenyWrite(
    sessionEnvStage: string | undefined
  ): string[] {
    if (sessionEnvStage === undefined) {
      return this.resolveOsFilesystemPolicy(this.config!).denyWrite;
    }
    const roots = this.sessionEnvRoots;
    if (!roots) {
      throw new MetaError('Session environment roots were not verified');
    }
    return this.resolveOsFilesystemPolicy(
      this.config!,
      roots.stageRoots[getSessionEnvStageSide(sessionEnvStage)]
    ).denyWrite;
  }

  private compileMxcRequest(
    srt: typeof SandboxManagerType,
    mxc: MxcBackend,
    launch: SandboxLaunchRequest
  ): MxcRequest {
    const policy = this.resolveOsFilesystemPolicy(this.config!);
    const protectionRoots = new Set<string>();
    for (const writable of [
      this.resolvedCwd ?? this.cwd,
      ...this.config!.filesystem.allowWrite,
    ]) {
      const root = this.resolvePath(writable.replace(/[\\/]\*\*$/, ''));
      // Missing roots are not granted by buildMxcFilesystemPolicy either.
      if (!existsSync(root)) continue;
      protectionRoots.add(lstatSync(root).isDirectory() ? root : dirname(root));
    }
    const protections = [...protectionRoots].flatMap((root) =>
      collectMandatoryWriteProtections(root, MANDATORY_WRITE_PROTECTED_NAMES)
    );
    const temp = getFactoryHomeOperationalPath('temp');
    const commandLine = launch.windowsVerbatimArguments
      ? [quoteWindowsArg(launch.file), ...launch.args].join(' ')
      : quoteWindowsCommandLine([launch.file, ...launch.args]);
    return buildMxcRequest({
      commandLine,
      cwd: launch.cwd,
      env: buildMxcProcessEnv(launch.env, {
        ...buildGitSafeDirectoryEnv(
          launch.env,
          findGitRoot(this.resolvePath(launch.cwd))
        ),
        ...DroidSandboxManager.getMxcProxyEnv(srt, mxc),
        // The host temp dir is not writable inside the sandbox.
        TEMP: temp,
        TMP: temp,
        TMPDIR: temp,
      }),
      network: buildMxcNetwork({
        proxyPort: mxc.proxyMux?.port,
        allowLocalBinding: this.config!.network.allowLocalBinding ?? false,
      }),
      filesystem: buildMxcFilesystemPolicy({
        writableRoots: [...policy.allowWrite, ...(launch.writablePaths ?? [])],
        readableRoots: listDriveRoots(),
        denyRead: policy.denyRead,
        credentialDenyRead: policy.credentialDenyRead,
        denyWrite: [...policy.denyWrite, ...protections],
      }),
    });
  }

  // ==========================================================================
  // Proxy Environment
  // ==========================================================================

  /**
   * Get proxy environment variables for child processes.
   * Returns HTTP_PROXY and HTTPS_PROXY pointing to SRT's localhost proxy.
   * Also returns ALL_PROXY (SOCKS5) when SRT has a SOCKS proxy running.
   * Returns an empty record if sandbox is not active or no proxy port is available.
   */
  getProxyEnv(): Record<string, string> {
    if (!this.config?.enabled || !this.active) {
      const inheritedEnv: Record<string, string> = {};
      for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) {
        const value = getAgentEnvironmentVariable(key);
        if (value) {
          inheritedEnv[key] = value;
        }
      }
      return inheritedEnv;
    }

    const env: Record<string, string> = {};

    // In whole-process child mode, SRT injected proxy variables into the
    // process environment while the supervisor owns the SRT manager instance.
    // Surface those values for child spawns without trying to query a local
    // SandboxManager singleton that does not exist in the child.
    const backend = this.backend;
    if (!backend) {
      for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'] as const) {
        const value = process.env[key];
        if (value) {
          env[key] = value;
        }
      }
      return env;
    }

    if (backend.mxc?.proxyMux) {
      const { HTTP_PROXY, HTTPS_PROXY, ALL_PROXY } =
        DroidSandboxManager.getMxcProxyEnv(backend.srt, backend.mxc);
      return {
        ...(HTTP_PROXY ? { HTTP_PROXY } : {}),
        ...(HTTPS_PROXY ? { HTTPS_PROXY } : {}),
        ...(ALL_PROXY ? { ALL_PROXY } : {}),
      };
    }

    // Use SRT's dynamically assigned HTTP proxy port
    const httpPort = backend.srt.getProxyPort();
    if (httpPort != null) {
      const proxyUrl = `http://127.0.0.1:${httpPort}`;
      env.HTTP_PROXY = proxyUrl;
      env.HTTPS_PROXY = proxyUrl;
    }

    // Use SRT's dynamically assigned SOCKS proxy port if available
    const socksPort = backend.srt.getSocksProxyPort();
    if (socksPort != null) {
      env.ALL_PROXY = `socks5://127.0.0.1:${socksPort}`;
    }

    return env;
  }

  /**
   * The names of the variables the sandbox sets for a command started
   * through {@link prepareLaunch}, for the session's parts not to reassign;
   * none on Windows, where no command sources a part. SRT's wrapper sets its
   * variables in the command's shell, so they are taken from the wrapper's
   * own producer called with the wrapper's own inputs. On Linux the wrapper
   * binds SRT's two bridge sockets into the network namespace and points the
   * producer at the bridges' fixed listener ports, then adds the host-port
   * diagnostics; it sets nothing without both sockets. On macOS the producer
   * gets the host ports. Names only: the Linux values point at the bridges,
   * not at the ports this process sees. Empty when a launch comes back
   * unchanged.
   */
  getWrappedCommandEnvNames(): string[] {
    const backend = this.config?.enabled && this.active ? this.backend : null;
    if (!backend || backend.mxc) return [];
    const linux = process.platform === 'linux';
    if (
      linux &&
      !(
        backend.srt.getLinuxHttpSocketPath() &&
        backend.srt.getLinuxSocksSocketPath()
      )
    ) {
      return [];
    }
    const httpPort = backend.srt.getProxyPort();
    const socksPort = backend.srt.getSocksProxyPort();
    const names = generateProxyEnvVars(
      linux ? LINUX_BRIDGE_HTTP_PORT : httpPort,
      linux ? LINUX_BRIDGE_SOCKS_PORT : socksPort,
      backend.srt.getMitmCA()?.certPath
    ).map((entry) => entry.slice(0, entry.indexOf('=')));
    if (linux) {
      if (httpPort !== undefined) {
        names.push('CLAUDE_CODE_HOST_HTTP_PROXY_PORT');
      }
      if (socksPort !== undefined) {
        names.push('CLAUDE_CODE_HOST_SOCKS_PROXY_PORT');
      }
    }
    return names;
  }

  /**
   * Get denyRead paths that are subtrees of the given root path,
   * excluding any subtrees fully covered by allowRead carve-outs.
   * Returns paths relative to rootPath for use as ripgrep --glob exclusions.
   *
   * If the root itself is inside a denied region (and not covered by allowRead),
   * returns `['**']` to signal "exclude everything" as a defense-in-depth guard.
   * The pre-check in sandboxPreCheck.ts already catches this case, but this
   * ensures the subtree method is also correct if called independently.
   */
  getDenyReadSubtrees(rootPath: string): string[] {
    return this.getReadSubtreeGlobs(rootPath).deny;
  }

  /**
   * Get allowRead paths that are subtrees of the given root path.
   * Returns paths relative to rootPath for use as ripgrep re-include globs.
   */
  getAllowReadSubtrees(rootPath: string): string[] {
    return this.getReadSubtreeGlobs(rootPath).allow;
  }

  /**
   * Combined deny/allow subtree computation. Resolves rootPath once and returns
   * the user deny exclusions, allowRead re-includes, and the non-overridable
   * credential floor exclusions as relative paths.
   *
   * `denyFloor` mirrors the credential read floor enforced for direct reads in
   * `checkReadAccess`, so recursive search (Grep/Glob) cannot descend into
   * credential files. Callers must apply `denyFloor` last (after `allow`) so it
   * cannot be re-included by an `allowRead` carve-out.
   */
  getReadSubtreeGlobs(rootPath: string): {
    deny: string[];
    allow: string[];
    denyFloor: string[];
  } {
    if (!this.config) return { deny: [], allow: [], denyFloor: [] };
    const { denyRead, allowRead } = this.config.filesystem;
    const resolvedRoot = this.resolvePath(rootPath);

    // Defense-in-depth: if the root itself is inside the non-overridable
    // credential floor, exclude everything regardless of allowRead.
    if (isPathUnderAny(resolvedRoot, this.resolvedFactoryDenyRead)) {
      return { deny: ['**'], allow: [], denyFloor: [] };
    }

    // Defense-in-depth: if the root itself is inside a user denied region
    // and not covered by an allowRead carve-out, exclude everything.
    if (isPathUnderAny(resolvedRoot, denyRead)) {
      if (!isPathUnderAny(resolvedRoot, allowRead)) {
        return { deny: ['**'], allow: [], denyFloor: [] };
      }
    }

    const subtreeGlob = (filePath: string): string | undefined => {
      if (!isPathUnder(filePath, resolvedRoot)) return undefined;
      const subtree = relative(resolvedRoot, filePath);
      return subtree
        ? escapeGlobMetacharacters(subtree.split(sep).join('/'))
        : undefined;
    };

    const deny: string[] = [];
    for (const denyPath of denyRead) {
      const glob = subtreeGlob(denyPath);
      if (glob !== undefined) {
        if (isPathUnderAny(denyPath, allowRead)) continue;
        deny.push(glob);
      }
    }

    const denyFloor: string[] = [];
    for (const floorPath of this.resolvedFactoryDenyRead) {
      const glob = subtreeGlob(floorPath);
      if (glob !== undefined) denyFloor.push(glob);
    }

    const allow: string[] = [];
    for (const allowPath of allowRead) {
      const glob = subtreeGlob(allowPath);
      if (glob !== undefined) {
        // The credential floor is non-overridable: never let an allowRead
        // carve-out re-include a credential file.
        if (isPathUnderAny(allowPath, this.resolvedFactoryDenyRead)) continue;
        allow.push(glob);
      }
    }

    return { deny, allow, denyFloor };
  }

  // ==========================================================================
  // Runtime Config Updates
  // ==========================================================================

  private canUpdateRuntimeConfig(): boolean {
    // Whole-process children activate local policy without owning the SRT
    // manager. Runtime mutations must be applied by the supervisor-owned SRT
    // instance; mutating only local state would make app-level checks diverge
    // from OS-level enforcement.
    return !this.active || Boolean(this.backend);
  }

  /** Push the mutated config to the running SRT runtime, if any. */
  private applyRuntimeConfig(): void {
    if (this.active && this.backend && this.config) {
      this.backend.srt.updateConfig(this.translateToSrtConfig(this.config));
    }
  }

  /**
   * Add a domain to the allowed domains list at runtime.
   * Uses SRT's updateConfig to apply changes without restarting proxies.
   */
  async allowDomain(domain: string): Promise<void> {
    if (!this.config) return;
    if (!this.canUpdateRuntimeConfig()) return;

    // Add to our effective domains list
    if (!this.effectiveAllowedDomains.includes(domain)) {
      this.effectiveAllowedDomains.push(domain);
    }

    // Add to config
    if (!this.config.network.allowedDomains.includes(domain)) {
      this.config.network.allowedDomains.push(domain);
    }

    this.applyRuntimeConfig();
  }

  /**
   * Add a directory to the allowWrite list at runtime.
   * Used by "Allow always" for file write violations.
   * Uses SRT's updateConfig to apply changes without restarting proxies.
   */
  async addAllowWritePath(dirPath: string): Promise<void> {
    if (!this.config) return;
    if (!this.canUpdateRuntimeConfig()) return;

    const resolved = this.resolvePath(dirPath);
    if (!this.config.filesystem.allowWrite.includes(resolved)) {
      this.config.filesystem.allowWrite.push(resolved);
    }

    this.applyRuntimeConfig();
  }

  /**
   * Remove a path from the denyWrite list at runtime.
   * Used by "Remove from deny list" for denyWrite violations.
   * Uses SRT's updateConfig to apply changes without restarting proxies.
   */
  async removeDenyWritePath(filePath: string): Promise<void> {
    if (!this.config) return;
    if (!this.canUpdateRuntimeConfig()) return;

    const resolved = this.resolvePath(filePath);
    this.config.filesystem.denyWrite = this.config.filesystem.denyWrite.filter(
      (entry) => !isPathEqualOrDescendant(resolved, entry)
    );

    this.applyRuntimeConfig();
  }

  /**
   * Add a path to the allowRead list at runtime.
   * Used by "Allow always" for read violations inside denied regions.
   * Uses SRT's updateConfig to apply changes without restarting proxies.
   */
  async addAllowReadPath(dirPath: string): Promise<void> {
    if (!this.config) return;
    if (!this.canUpdateRuntimeConfig()) return;

    const resolved = this.resolvePath(dirPath);
    if (!this.config.filesystem.allowRead.includes(resolved)) {
      this.config.filesystem.allowRead.push(resolved);
    }

    this.applyRuntimeConfig();
  }

  // ==========================================================================
  // Lifecycle
  // ==========================================================================

  /**
   * Whether the sandbox manager has been initialized and SRT is running.
   */
  isActive(): boolean {
    return this.active;
  }

  /**
   * Shut down the sandbox manager and clean up SRT resources.
   */
  shutdown(): Promise<void> {
    this.shutdownInFlight ??= this.shutdownBackend().finally(() => {
      this.shutdownInFlight = null;
    });
    return this.shutdownInFlight;
  }

  private async shutdownBackend(): Promise<void> {
    // The backend stays set until SRT has reset: an active manager without
    // one is a whole-process child, whose launches run unwrapped.
    const backend = this.backend;
    await backend?.mxc?.proxyMux?.close();
    this.removeMxcRequestFiles();
    if (backend) {
      await backend.srt.reset();
      if (this.backend === backend) {
        this.backend = null;
        this.active = false;
        // Launches prepared while SRT reset still hold their files.
        if (this.mxcRequestFiles.size === 0) {
          process.removeListener('exit', this.removeMxcRequestFiles);
        }
      }
    }
  }

  /**
   * Full reset: shutdown + clear all state.
   */
  async reset(): Promise<void> {
    await this.shutdown();
    this.config = null;
    this.violations = [];
    this.effectiveAllowedDomains = [];
    this.resolvedCwd = null;
    this.resolvedFactoryAllowWrite = [];
    this.resolvedFactoryDenyWrite = [];
    this.resolvedFactoryDenyRead = [];
    this.sessionEnvRoots = null;
  }

  // ==========================================================================
  // Platform & Dependency Checks
  // ==========================================================================

  /**
   * Check if the current platform supports sandboxing.
   */
  async checkPlatformSupport(): Promise<PlatformSupportResult> {
    try {
      const { SandboxManager } = await import('@anthropic-ai/sandbox-runtime');
      if (SandboxManager.isSupportedPlatform()) {
        return { supported: true };
      }
      return {
        supported: false,
        reason: `Unsupported platform: ${process.platform}`,
      };
    } catch {
      return {
        supported: false,
        reason: 'Failed to load @anthropic-ai/sandbox-runtime',
      };
    }
  }

  /**
   * Check if required dependencies are available.
   */
  async checkDependencies(): Promise<DependencyCheckResult> {
    try {
      const { SandboxManager } = await import('@anthropic-ai/sandbox-runtime');
      const rgPath = getRipgrepPath() ?? 'rg';
      const result = SandboxManager.checkDependencies({
        command: rgPath,
      });
      const errors = [...result.errors];
      // macOS whole-process and per-command sandboxing both shell out to the
      // system seatbelt binary. The SRT does not verify its presence, so gate
      // explicitly rather than failing deep inside command execution.
      if (
        process.platform === 'darwin' &&
        !existsSync('/usr/bin/sandbox-exec')
      ) {
        errors.push('macOS sandbox binary not found at /usr/bin/sandbox-exec');
      }
      const hasSecureSeccomp = Boolean(getSecureSeccompConfig());
      return {
        satisfied: errors.length === 0,
        errors,
        warnings: hasSecureSeccomp
          ? result.warnings.filter((warning) => !/seccomp|unix/i.test(warning))
          : result.warnings,
      };
    } catch (error) {
      return {
        satisfied: false,
        errors: [
          `Failed to check dependencies: ${error instanceof Error ? error.message : String(error)}`,
        ],
        warnings: [],
      };
    }
  }

  // ==========================================================================
  // Violation Tracking
  // ==========================================================================

  /**
   * Record a violation, capping the array to avoid unbounded memory growth.
   */
  private recordViolation(violation: SandboxViolation): void {
    if (this.violations.length >= MAX_VIOLATIONS) {
      this.violations.shift();
    }
    this.violations.push(violation);
  }

  /**
   * Get all recorded violations.
   */
  getViolations(): SandboxViolation[] {
    return [...this.violations];
  }

  /**
   * Return the current sandbox settings represented by this manager.
   *
   * This snapshot intentionally uses the mutable runtime config so scoped
   * permission changes (for example allow-always grants) propagate to child
   * processes instead of being lost to stale settings reloads.
   */
  getSandboxSettingsSnapshot(): SandboxSettings | null {
    if (!this.config) {
      return null;
    }

    return {
      enabled: this.config.enabled,
      mode: this.config.mode,
      filesystem: {
        allowWrite: [...this.config.filesystem.allowWrite],
        allowRead: [...this.config.filesystem.allowRead],
        denyWrite: [...this.config.filesystem.denyWrite],
        denyRead: [...this.config.filesystem.denyRead],
      },
      network: {
        allowedDomains: [...this.config.network.allowedDomains],
        deniedDomains: [...(this.config.network.deniedDomains ?? [])],
        allowUnixSockets: this.config.network.allowUnixSockets,
        allowAllUnixSockets: this.config.network.allowAllUnixSockets,
        allowLocalBinding: this.config.network.allowLocalBinding,
        httpProxyPort: this.config.network.httpProxyPort,
        socksProxyPort: this.config.network.socksProxyPort,
      },
    };
  }

  /**
   * Clear all recorded violations.
   */
  clearViolations(): void {
    this.violations = [];
  }

  // ==========================================================================
  // Internal Helpers
  // ==========================================================================

  /**
   * Resolve a file path to absolute, following symlinks when possible.
   * Walks up the directory tree to find the nearest existing ancestor and
   * resolves symlinks from there (e.g. /tmp/a/b/c → /private/tmp/a/b/c on macOS).
   */
  private resolvePath(filePath: string, symlinkDepth = 0): string {
    const absolute = resolve(this.cwd, filePath);
    try {
      return realpathOnDisk(absolute);
    } catch {
      // `realpathSync` fails when the leaf does not exist yet. If the leaf is
      // itself a symlink to a not-yet-existing target, resolve the link target
      // so deny-list checks match the real write target: writing through the
      // symlink creates (and thus must be evaluated against) the target, not
      // the link. Without this, a symlink inside the writable Factory home
      // pointing at a protected-but-absent path would bypass the carve-out.
      if (symlinkDepth < MAX_SYMLINK_RESOLUTION_DEPTH) {
        try {
          if (lstatSync(absolute).isSymbolicLink()) {
            const target = resolve(dirname(absolute), readlinkSync(absolute));
            return this.resolvePath(target, symlinkDepth + 1);
          }
        } catch {
          // Not a symlink (or unreadable) — fall through to the ancestor walk.
        }
      }

      // Walk up to find the nearest existing ancestor with resolved symlinks
      let current = absolute;
      const tailSegments: string[] = [];

      while (true) {
        const parent = dirname(current);
        tailSegments.unshift(basename(current));
        if (parent === current) {
          // Reached filesystem root without finding an existing path
          return absolute;
        }
        try {
          const resolvedAncestor = realpathOnDisk(parent);
          return resolve(resolvedAncestor, ...tailSegments);
        } catch {
          current = parent;
        }
      }
    }
  }

  private setConfig(config: SandboxConfig, cwd?: string): void {
    // What every Execute command sources, and where each side stages it
    // before it is saved: a command that could write any of them would run
    // code in later, possibly unsandboxed, commands. Verified as the policy
    // is applied, so the floor denies exactly the directories that were
    // checked, each as a whole, so files droid adds later stay read-only
    // too. A whole-process sandbox denies them to droid as well, which
    // stages and saves nothing while it runs inside one. Windows has no
    // such roots.
    this.sessionEnvRoots =
      config.enabled && sourcesSessionEnv() ? ensureSessionEnvRoots() : null;
    this.resolvePolicy(config, cwd);

    // Effective allowed domains: explicit Factory control-plane defaults plus
    // user-configured domains (no Factory wildcard, so mediated tools such as
    // WebSearch still get sandbox review).
    const origin = getCustomerPremOrigin(getRuntimeAuthConfig());
    const defaults = origin
      ? [new URL(origin).hostname]
      : DEFAULT_FACTORY_DOMAINS;
    this.effectiveAllowedDomains = [
      ...defaults,
      ...config.network.allowedDomains.filter((d) => !defaults.includes(d)),
    ];
  }

  // Only reads the disk: the sealed child's launch check runs it through
  // getOsWriteRoots, so anything that creates or changes files belongs in
  // setConfig.
  private resolvePolicy(config: SandboxConfig, cwd?: string): void {
    this.cwd = cwd ?? getAgentWorkingDirectory();
    this.resolvedCwd = this.resolvePath(this.cwd);
    this.resolvedFactoryAllowWrite = getOperationalFactoryPaths().map((p) =>
      this.resolvePath(p)
    );
    // Non-overridable deny floors (mirrored at the OS layer): credentials are
    // denied for read and write; trusted config and the external org-managed
    // settings file are additionally deny-write.
    this.resolvedFactoryDenyRead = getCredentialFactoryPaths().map((p) =>
      this.resolvePath(p)
    );
    this.resolvedFactoryDenyWrite = [
      ...getFactoryDenyWriteFloorPaths().map((p) => this.resolvePath(p)),
      ...(this.sessionEnvRoots
        ? [
            this.sessionEnvRoots.savedRoot,
            ...Object.values(this.sessionEnvRoots.stageRoots),
          ]
        : []),
    ];

    // Clone so runtime permission grants (allowWrite/allowRead mutations) don't
    // leak back into the caller's settings object.
    this.config = {
      ...config,
      network: {
        ...config.network,
        allowedDomains: [...config.network.allowedDomains],
        deniedDomains: [
          ...new Set(
            (config.network.deniedDomains ?? []).map(canonicalizeDomainPattern)
          ),
        ],
      },
      // Resolved with the resolver every check uses, so a configured path and
      // a requested path for the same file compare equal.
      filesystem: {
        ...config.filesystem,
        allowWrite: config.filesystem.allowWrite.map((p) =>
          this.resolvePath(p)
        ),
        allowRead: config.filesystem.allowRead.map((p) => this.resolvePath(p)),
        denyWrite: config.filesystem.denyWrite.map((p) => this.resolvePath(p)),
        denyRead: config.filesystem.denyRead.map((p) => this.resolvePath(p)),
      },
    };
  }

  /**
   * Roots used to build the SRT (OS-layer) allowWrite list: the working
   * directory plus the operational Factory home subpaths. The deny-write floor
   * in {@link translateToSrtConfig} still protects credentials and trusted
   * config via Seatbelt's last-match-wins ordering.
   */
  private getAlwaysWritableRoots(): string[] {
    return [
      ...new Set([
        this.cwd,
        this.resolvedCwd ?? this.cwd,
        ...getOperationalFactoryPaths(),
        ...this.resolvedFactoryAllowWrite,
      ]),
    ];
  }

  /**
   * The filesystem rules both OS backends enforce: always-writable roots (the
   * cwd and the operational Factory home subpaths) plus allowWrite, and the
   * non-overridable floors ahead of the user's denies.
   */
  private resolveOsFilesystemPolicy(
    config: SandboxConfig,
    liftedFloorDenyWrite?: string
  ): OsFilesystemPolicy {
    return {
      allowWrite: [
        ...new Set([
          ...this.getAlwaysWritableRoots(),
          ...config.filesystem.allowWrite,
          // Seatbelt's rule for a directory covers the directory itself, so
          // there the entries are named by pattern. Under bubblewrap the
          // directory is a mount point, which its process cannot remove, and one
          // that is missing is not mounted, so cannot be made. The runtime reads
          // `*`, `?`, `[` and `]` anywhere in a path as a pattern and has no way
          // to write one literally, so a directory whose path holds one is not
          // granted: its pattern would name other paths. A sealed launch in a
          // checkout under such a path then cannot write its claim, and fails
          // at startup where a launch that takes no claim starts.
          ...(config.filesystem.allowWriteEntries ?? [])
            .filter((directory) => !containsGlobChars(directory))
            .map((directory) =>
              process.platform === 'darwin' ? `${directory}/*` : directory
            ),
        ]),
      ],
      denyWrite: [
        ...new Set([
          ...getFactoryDenyWriteFloorPaths(),
          ...this.resolvedFactoryDenyWrite.filter(
            (p) => p !== liftedFloorDenyWrite
          ),
          ...config.filesystem.denyWrite,
        ]),
      ],
      credentialDenyRead: [
        ...new Set([
          ...getCredentialFactoryPaths(),
          ...this.resolvedFactoryDenyRead,
        ]),
      ],
      denyRead: config.filesystem.denyRead,
    };
  }

  /**
   * Translate Droid SandboxConfig to SRT's SandboxRuntimeConfig.
   */
  private translateToSrtConfig(
    config: SandboxConfig,
    windows = this.backend?.mxc?.srtWindowsConfig
  ): SandboxRuntimeConfig {
    const policy = this.resolveOsFilesystemPolicy(config);
    return {
      network: {
        // SRT cannot match a bare '*'; hosts outside these lists reach the
        // callback passed to SandboxManager.initialize(), which applies it.
        allowedDomains: this.effectiveAllowedDomains.filter(
          (domain) => domain !== '*'
        ),
        deniedDomains: config.network.deniedDomains ?? [],
        allowUnixSockets: config.network.allowUnixSockets,
        allowAllUnixSockets: config.network.allowAllUnixSockets,
        allowLocalBinding: config.network.allowLocalBinding,
        httpProxyPort: config.network.httpProxyPort,
        socksProxyPort: config.network.socksProxyPort,
      },
      filesystem: {
        allowWrite: policy.allowWrite,
        // Seatbelt emits deny rules after allow rules (last-match-wins), so
        // the deny-write floor wins over allowWrite, including the cwd root.
        denyWrite: policy.denyWrite,
        denyRead: [
          ...new Set([...policy.credentialDenyRead, ...policy.denyRead]),
        ],
      },
      ripgrep: {
        command: getRipgrepPath() ?? 'rg',
      },
      seccomp: getSecureSeccompConfig(),
      ...getLinuxSandboxBinaries(),
      // Whole-process mode wraps the interactive Ink TUI. The macOS seatbelt
      // profile only permits the /dev/ptmx and /dev/ttysN ioctls behind
      // allowPty; without it isatty()/tcgetattr() are denied, stdout.isTTY
      // reads false, and Ink renders a single static frame that never repaints.
      allowPty: config.mode === SandboxMode.WholeProcess,
      ...(windows ? { windows } : {}),
    };
  }
}
