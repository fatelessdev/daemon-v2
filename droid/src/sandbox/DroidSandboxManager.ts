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
import { dirname, basename, join, resolve } from 'path';

import {
  SandboxOperationType,
  SandboxViolationReason,
  SandboxViolationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { SandboxMode } from '@factory/droid-sdk-core/protocol/settings';
import {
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
} from '@factory/runtime/cli/home';
import { COMPUTER_IDENTITY_DIRNAME } from '@factory/runtime/host/constants';
import {
  ORG_SETTINGS_DISK_CACHE_RELATIVE_PATHS,
  SETTINGS_LOCAL_FILE_NAME,
  USER_SETTINGS_FILE_NAMES,
} from '@factory/runtime/settings/constants';
import { getFactoryDirName } from '@factory/utils/environment';
import { domainMatchesPattern } from '@factory/utils/settings';

import { getRuntimeAuthConfig } from '@/environment';
import {
  getAgentEnvironmentVariable,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import { SANDBOX_RUNTIME_FACTORY_DIR_NAME } from '@/sandbox/constants';
import type {
  SandboxConfig,
  SandboxViolation,
  PlatformSupportResult,
  DependencyCheckResult,
} from '@/sandbox/types';
import { EXIT_SPOOL_DIR_NAME } from '@/services/exitCourier/constants';
import { ensureApplySeccompBinary } from '@/utils/applySeccompEmbedded';
import { getRipgrepPath } from '@/utils/grep-utils';

import type {
  SandboxManager as SandboxManagerType,
  SandboxRuntimeConfig,
} from '@anthropic-ai/sandbox-runtime';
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
  // WorkOS auth provider: required for account-based login and token refresh
  // when FACTORY_API_KEY is not set. Without these, a sandboxed CLI relying on
  // a WorkOS session cannot authenticate.
  'api.workos.com',
  'auth.workos.com',
];
const MAX_VIOLATIONS = 500;

/**
 * Check if a path is under (a child of, or equal to) a given directory.
 */
function isPathUnder(filePath: string, dirPath: string): boolean {
  // Normalize: ensure dirPath ends without trailing slash for comparison
  const normalizedDir = dirPath.endsWith('/') ? dirPath.slice(0, -1) : dirPath;

  // Exact match
  if (filePath === normalizedDir) return true;

  // Child path: filePath starts with dirPath + /
  return filePath.startsWith(`${normalizedDir}/`);
}

/** Selects the SEA-bundled helper, never executable code from the workspace. */
export function getSecureSeccompConfig(): { applyPath: string } | undefined {
  if (process.platform !== 'linux') {
    return undefined;
  }

  return { applyPath: ensureApplySeccompBinary() };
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
 * sealed whole-process child by its supervisor, which holds settings.json to
 * the sandbox policy the next seal reads. The exit spool is here too: its
 * courier attaches credentials and signals processes on a spool's word.
 */
const TRUSTED_CONFIG_FACTORY_FILES = [
  AUTH_DEPLOYMENT_SELECTION_FILENAME,
  ...USER_SETTINGS_FILE_NAMES,
  SETTINGS_LOCAL_FILE_NAME,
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

const ORG_MANAGED_SETTINGS_LOCAL_PATH_ENV =
  'FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH';

/**
 * Upstream SRT's TMPDIR override, despite the Claude-specific name.
 * There is no equivalent SRT config field.
 */
const SRT_TMPDIR_ENV = 'CLAUDE_CODE_TMPDIR';

/** Bound on manual symlink-target resolution to avoid symlink loops. */
const MAX_SYMLINK_RESOLUTION_DEPTH = 40;

/**
 * Absolute operational-state paths within the Factory home that are always
 * writable for a sandboxed process (the writable allowlist).
 */
export function getOperationalFactoryPaths(): string[] {
  return FACTORY_HOME_OPERATIONAL_SUBPATHS.map((name) =>
    getFactoryHomeOperationalPath(name)
  );
}

/**
 * Absolute credential paths within the Factory home that are always deny-read
 * (and non-writable) for a sandboxed process.
 */
export function getCredentialFactoryPaths(): string[] {
  const factoryDir = join(getFactoryHome(), getFactoryDirName());
  return CREDENTIAL_FACTORY_FILES.map((name) => join(factoryDir, name));
}

/**
 * Absolute trusted/executable config paths within the Factory home that are
 * always deny-write for a sandboxed process (the non-overridable write floor).
 * Includes the org managed-settings snapshot: the whole-process seal reads it
 * pre-auth as the org sandbox policy, so a confined command that could
 * rewrite it would choose the next launch's policy. Sealed children persist
 * it through the supervisor instead. Nothing on this floor may live under an
 * operational (always-writable) root: there the OS layer can only pin the
 * file's inode, and a host-side rewrite detaches the pin.
 */
export function getTrustedConfigFactoryPaths(): string[] {
  const factoryDir = join(getFactoryHome(), getFactoryDirName());
  return [
    ...TRUSTED_CONFIG_FACTORY_FILES.map((name) => join(factoryDir, name)),
    ...ORG_SETTINGS_DISK_CACHE_RELATIVE_PATHS.map((segments) =>
      join(factoryDir, ...segments)
    ),
  ];
}

/**
 * The external org-managed settings file path
 * (`FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH`), if configured. This enterprise
 * policy file can live outside the Factory home and must never be writable by a
 * sandboxed process (non-overridable).
 */
function getExternalManagedSettingsPath(): string | null {
  return process.env[ORG_MANAGED_SETTINGS_LOCAL_PATH_ENV]?.trim() || null;
}

/**
 * The complete non-overridable deny-write floor: what the manager denies at
 * both layers regardless of settings, and what a sealed whole-process child
 * write-probes at launch to confirm the OS layer enforces it.
 */
export function getFactoryDenyWriteFloorPaths(): string[] {
  const externalManaged = getExternalManagedSettingsPath();
  return [
    ...getCredentialFactoryPaths(),
    ...getTrustedConfigFactoryPaths(),
    ...(externalManaged ? [externalManaged] : []),
  ];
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
   * config, and the external org-managed settings file.
   */
  private resolvedFactoryDenyWrite: string[] = [];

  /** Non-overridable deny-read floor: credential files. */
  private resolvedFactoryDenyRead: string[] = [];

  /** Reference to the SRT SandboxManager singleton for querying dynamic proxy ports */
  private srtManager: typeof SandboxManagerType | null = null;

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

    // Build SRT config from the stored (factory-home-filtered) config.
    const srtConfig = this.translateToSrtConfig(this.config!);

    // Import SRT dynamically to avoid issues when it's not available
    const { SandboxManager } = await import('@anthropic-ai/sandbox-runtime');
    await SandboxManager.initialize(srtConfig, async (params) => {
      const reason = this.getNetworkViolationReason(params.host);
      if (reason === undefined) return true;
      if (reason === SandboxViolationReason.DenyList) return false;
      return (await sandboxAskCallback?.(params)) ?? false;
    });
    this.srtManager = SandboxManager;
    this.active = true;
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
    this.srtManager = null;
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
   *      config, and the external org-managed settings file.
   *   2. User/project denyWrite (promptable; the user may remove it).
   *   3. Operational home subpaths, the cwd, and configured allowWrite paths are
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

    // 3. Operational home subpaths, the cwd, and allowWrite paths are writable.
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
   * Wrap a command with OS-level sandbox restrictions via SRT.
   * Returns unchanged when no SRT manager is active.
   */
  async wrapCommand(command: string): Promise<string> {
    if (!this.config?.enabled || !this.active || !this.srtManager) {
      return command;
    }

    return this.srtManager!.wrapWithSandbox(command);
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
    if (!this.srtManager) {
      for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'] as const) {
        const value = process.env[key];
        if (value) {
          env[key] = value;
        }
      }
      return env;
    }

    // Use SRT's dynamically assigned HTTP proxy port
    const httpPort = this.srtManager?.getProxyPort();
    if (httpPort != null) {
      const proxyUrl = `http://127.0.0.1:${httpPort}`;
      env.HTTP_PROXY = proxyUrl;
      env.HTTPS_PROXY = proxyUrl;
    }

    // Use SRT's dynamically assigned SOCKS proxy port if available
    const socksPort = this.srtManager?.getSocksProxyPort();
    if (socksPort != null) {
      env.ALL_PROXY = `socks5://127.0.0.1:${socksPort}`;
    }

    return env;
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

    const prefix = resolvedRoot.endsWith('/')
      ? resolvedRoot
      : `${resolvedRoot}/`;

    const deny: string[] = [];
    for (const denyPath of denyRead) {
      if (denyPath.startsWith(prefix)) {
        if (isPathUnderAny(denyPath, allowRead)) continue;
        deny.push(escapeGlobMetacharacters(denyPath.slice(prefix.length)));
      }
    }

    const denyFloor: string[] = [];
    for (const floorPath of this.resolvedFactoryDenyRead) {
      if (floorPath.startsWith(prefix)) {
        denyFloor.push(
          escapeGlobMetacharacters(floorPath.slice(prefix.length))
        );
      }
    }

    const allow: string[] = [];
    for (const allowPath of allowRead) {
      if (allowPath.startsWith(prefix)) {
        // The credential floor is non-overridable: never let an allowRead
        // carve-out re-include a credential file.
        if (isPathUnderAny(allowPath, this.resolvedFactoryDenyRead)) continue;
        allow.push(escapeGlobMetacharacters(allowPath.slice(prefix.length)));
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
    return !this.active || Boolean(this.srtManager);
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

    // Update SRT config if active
    if (this.active && this.srtManager) {
      const srtConfig = this.translateToSrtConfig(this.config);
      this.srtManager.updateConfig(srtConfig);
    }
  }

  /**
   * Add a directory to the allowWrite list at runtime.
   * Used by "Allow always" for file write violations.
   * Uses SRT's updateConfig to apply changes without restarting proxies.
   */
  async addAllowWritePath(dirPath: string): Promise<void> {
    if (!this.config) return;
    if (!this.canUpdateRuntimeConfig()) return;

    // Add to config
    if (!this.config.filesystem.allowWrite.includes(dirPath)) {
      this.config.filesystem.allowWrite.push(dirPath);
    }

    // Update SRT config if active
    if (this.active && this.srtManager) {
      const srtConfig = this.translateToSrtConfig(this.config);
      this.srtManager.updateConfig(srtConfig);
    }
  }

  /**
   * Remove a path from the denyWrite list at runtime.
   * Used by "Remove from deny list" for denyWrite violations.
   * Uses SRT's updateConfig to apply changes without restarting proxies.
   */
  async removeDenyWritePath(filePath: string): Promise<void> {
    if (!this.config) return;
    if (!this.canUpdateRuntimeConfig()) return;

    this.config.filesystem.denyWrite = this.config.filesystem.denyWrite.filter(
      (entry) => entry !== filePath && !filePath.startsWith(`${entry}/`)
    );

    if (this.active && this.srtManager) {
      const srtConfig = this.translateToSrtConfig(this.config);
      this.srtManager.updateConfig(srtConfig);
    }
  }

  /**
   * Add a path to the allowRead list at runtime.
   * Used by "Allow always" for read violations inside denied regions.
   * Uses SRT's updateConfig to apply changes without restarting proxies.
   */
  async addAllowReadPath(dirPath: string): Promise<void> {
    if (!this.config) return;
    if (!this.canUpdateRuntimeConfig()) return;

    if (!this.config.filesystem.allowRead.includes(dirPath)) {
      this.config.filesystem.allowRead.push(dirPath);
    }

    if (this.active && this.srtManager) {
      const srtConfig = this.translateToSrtConfig(this.config);
      this.srtManager.updateConfig(srtConfig);
    }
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
  async shutdown(): Promise<void> {
    if (this.active && this.srtManager) {
      await this.srtManager.reset();
      this.active = false;
      this.srtManager = null;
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
    this.srtManager = null;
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
      return realpathSync(absolute);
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
          const resolvedAncestor = realpathSync(parent);
          return resolve(resolvedAncestor, ...tailSegments);
        } catch {
          current = parent;
        }
      }
    }
  }

  /**
   * Return a shell-false spawn descriptor for a command, preserving extra
   * inherited stdio descriptors through SRT's platform-specific wrapper.
   * Returns the unwrapped descriptor when no SRT manager is active
   * (mirrors wrapCommand).
   */
  async wrapCommandArgv(
    command: string,
    directArgv: readonly string[]
  ): Promise<{ argv: string[]; env: NodeJS.ProcessEnv }> {
    if (!this.config?.enabled || !this.active || !this.srtManager) {
      return {
        argv: [...directArgv],
        env: process.env,
      };
    }

    return this.srtManager!.wrapWithSandboxArgv(command);
  }

  private setConfig(config: SandboxConfig, cwd?: string): void {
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
    this.resolvedFactoryDenyWrite = getFactoryDenyWriteFloorPaths().map((p) =>
      this.resolvePath(p)
    );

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
      filesystem: {
        allowWrite: [...config.filesystem.allowWrite],
        allowRead: [...config.filesystem.allowRead],
        denyWrite: [...config.filesystem.denyWrite],
        denyRead: [...config.filesystem.denyRead],
      },
    };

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
   * Translate Droid SandboxConfig to SRT's SandboxRuntimeConfig.
   */
  private translateToSrtConfig(config: SandboxConfig): SandboxRuntimeConfig {
    // Always-writable roots (cwd + the operational Factory home subpaths) are
    // writable for SRT; the rest of the writable set comes from the configured
    // allowWrite list.
    const allAllowWrite = [
      ...this.getAlwaysWritableRoots(),
      ...config.filesystem.allowWrite,
    ];
    // Deduplicate
    const uniqueAllowWrite = [...new Set(allAllowWrite)];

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
        allowWrite: uniqueAllowWrite,
        // Non-overridable deny-write floor (credentials, trusted config,
        // external org-managed settings), prepended. Seatbelt emits deny rules
        // after allow rules (last-match-wins), so the floor wins over allowWrite
        // including the cwd root.
        denyWrite: [
          ...new Set([
            ...getFactoryDenyWriteFloorPaths(),
            ...this.resolvedFactoryDenyWrite,
            ...config.filesystem.denyWrite,
          ]),
        ],
        // Non-overridable deny-read floor (credentials), matching checkReadAccess.
        denyRead: [
          ...new Set([
            ...getCredentialFactoryPaths(),
            ...this.resolvedFactoryDenyRead,
            ...config.filesystem.denyRead,
          ]),
        ],
      },
      ripgrep: {
        command: getRipgrepPath() ?? 'rg',
      },
      seccomp: getSecureSeccompConfig(),
      // Whole-process mode wraps the interactive Ink TUI. The macOS seatbelt
      // profile only permits the /dev/ptmx and /dev/ttysN ioctls behind
      // allowPty; without it isatty()/tcgetattr() are denied, stdout.isTTY
      // reads false, and Ink renders a single static frame that never repaints.
      allowPty: config.mode === SandboxMode.WholeProcess,
    };
  }
}
