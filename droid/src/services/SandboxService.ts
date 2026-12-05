/**
 * SandboxService — singleton service managing OS-level sandbox for the Droid CLI.
 *
 * Reads sandbox settings from the resolved settings hierarchy, creates and
 * manages a DroidSandboxManager, and exposes a public API for tool executors.
 *
 * Initialization distinguishes policy-disabled from sandbox-unavailable. If
 * sandboxing is enabled but SRT/runtime setup fails, the service remains enabled
 * and fail-closes side-effect checks rather than continuing unsandboxed.
 */

import { type Span } from '@opentelemetry/api';

import {
  SandboxOperationType,
  SandboxViolationType,
  type SandboxStatus,
} from '@factory/droid-sdk-core/protocol/droid';
import { SandboxMode } from '@factory/droid-sdk-core/protocol/settings';
import { logInfo, logWarn, Metric, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { OtelTracing, SpanAttribute, SpanName } from '@factory/logging/tracing';
import {
  getProcessEnvironment,
  getProcessEnvironmentVariable,
} from '@factory/runtime/environment';

import {
  getAgentScopedService,
  getAgentRuntimeScope,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { buildSandboxConfig } from '@/sandbox/buildSandboxConfig';
import { DROID_SANDBOXED_ENV } from '@/sandbox/constants';
import { DroidSandboxManager } from '@/sandbox/DroidSandboxManager';
import type {
  SandboxLaunch,
  SandboxLaunchRequest,
  SandboxReinitialization,
  SandboxViolation,
} from '@/sandbox/types';
import {
  computeWholeProcessPolicyHash,
  validateWholeProcessSandboxChildRuntime,
} from '@/sandbox/wholeProcessSandbox';
import {
  getValidatedWholeProcessChildLaunch,
  recordValidatedWholeProcessChildLaunch,
} from '@/sandbox/wholeProcessSandboxState';

import type { SandboxSettings } from '@factory/common/settings';

// =============================================================================
// SandboxService
// =============================================================================

export class SandboxService {
  /** The manager that confines launches, or none. Written only by {@link publish}. */
  private manager: DroidSandboxManager | null = null;

  private initialized = false;

  private enabled = false;

  private mode: SandboxMode | null = null;

  private unavailableReason: string | null = null;

  private initializationSettled: Promise<void> = Promise.resolve();

  private launchPolicyGeneration = 0;

  /** Settles when every requested reload has finished, in request order. */
  private reloadsSettled: Promise<void> = Promise.resolve();

  // Launch-independent hash of the whole-process policy active in this process.
  // Used on reload to detect whether a changed policy would need a restart.
  private wholeProcessPolicyHash: string | null = null;

  private savedAskCallback?: (params: {
    host: string;
    port: number | undefined;
  }) => Promise<boolean>;

  private reinitListeners = new Set<
    (change: SandboxReinitialization) => void | Promise<void>
  >();

  /**
   * Subscribe to sandbox reinitialization. Fired after {@link reinitialize}
   * changes the effective sandbox state so dependents (e.g. already-spawned
   * stdio MCP servers) can re-apply confinement. Returns an unsubscribe fn.
   */
  onReinitialized(
    listener: (change: SandboxReinitialization) => void | Promise<void>
  ): () => void {
    this.reinitListeners.add(listener);
    return () => this.reinitListeners.delete(listener);
  }

  private getEnforcementState(): string {
    return `${this.enabled}:${this.initialized ? this.mode : null}:${this.manager !== null}`;
  }

  /**
   * Changes on every {@link publish}. Every initialization, and every
   * reinitialization that changes anything, publishes its manager (or none),
   * so a process launched before one is never mistaken for one launched
   * after it. A reload that keeps sandboxing off publishes nothing.
   */
  get launchGeneration(): number {
    return this.launchPolicyGeneration;
  }

  /** Assign the manager, moving {@link launchGeneration} with it. */
  private publish(manager: DroidSandboxManager | null): void {
    this.manager = manager;
    this.launchPolicyGeneration += 1;
  }

  private async notifyReinitialized(priorEnforcement: string): Promise<void> {
    const change: SandboxReinitialization = {
      enforcementChanged: priorEnforcement !== this.getEnforcementState(),
    };
    for (const listener of this.reinitListeners) {
      try {
        await listener(change);
      } catch (error) {
        logWarn('[SandboxService] Reinitialization listener failed', {
          cause: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Initialize the sandbox service from resolved sandbox settings.
   *
   * @param settings - The resolved sandbox settings (from settings.general.sandbox).
   *                   Pass undefined/null to skip sandbox entirely.
   * @param sandboxAskCallback - Optional callback for SRT domain prompts during Execute.
   *                             Called when SRT's proxy encounters an unknown domain.
   */
  /**
   * Emit both the init counter and the owned span attributes for one init
   * outcome. Centralizing the pair keeps the two channels from disagreeing on
   * the reported mode (which previously labeled null-mode failures as
   * per-command on the span while the counter reported the requested mode).
   */
  private recordInitOutcome(
    span: Span,
    outcome: 'enabled' | 'inherited' | 'unavailable' | 'failed',
    mode: SandboxMode
  ): void {
    Metrics.addToCounter(Metric.SANDBOX_CLI_INIT_COUNT, 1, {
      outcome,
      name: mode,
    });
    span.setAttributes({
      [SpanAttribute.SANDBOX_INIT_OUTCOME]: outcome,
      [SpanAttribute.SANDBOX_MODE]: mode,
    });
  }

  initialize(
    settings: SandboxSettings | undefined | null,
    sandboxAskCallback?: (params: {
      host: string;
      port: number | undefined;
    }) => Promise<boolean>
  ): Promise<void> {
    if (settings?.enabled) {
      // A detached startup caller may render before initialization settles.
      // Publish the intended policy immediately so any synchronous check that
      // bypasses the first-tool join fails closed rather than reading "off."
      this.publish(null);
      this.enabled = true;
      this.initialized = true;
      this.mode = settings.mode ?? SandboxMode.PerCommand;
      this.unavailableReason = 'sandbox initialization is still in progress';
    }

    const initialization = this.initializeOnce(
      settings,
      sandboxAskCallback
    ).catch((error) => {
      if (settings?.enabled) {
        this.publish(null);
        this.enabled = true;
        this.initialized = true;
        this.mode = settings.mode ?? SandboxMode.PerCommand;
        this.unavailableReason =
          error instanceof Error ? error.message : String(error);
      }
      throw error;
    });
    this.initializationSettled = initialization;
    return initialization;
  }

  private async initializeOnce(
    settings: SandboxSettings | undefined | null,
    sandboxAskCallback?: (params: {
      host: string;
      port: number | undefined;
    }) => Promise<boolean>
  ): Promise<void> {
    if (sandboxAskCallback) {
      this.savedAskCallback = sandboxAskCallback;
    }

    // Skip if no settings or not enabled. No span here: this is the ordinary
    // "sandbox off" path, not an init outcome worth an enforcement trace.
    if (!settings?.enabled) {
      logInfo('[SandboxService] Sandbox not enabled, skipping initialization');
      this.publish(null);
      this.enabled = false;
      this.initialized = false;
      this.mode = null;
      this.unavailableReason = null;
      this.wholeProcessPolicyHash = null;
      return;
    }

    if (getAgentRuntimeScope()) {
      throw new MetaError(
        'Sandboxing requires a separate agent process (start a new session to get one)'
      );
    }

    // Wrap in an owned span so init outcomes are always attached to a span;
    // entrypoints call initialize() outside any ambient span, so attributes set
    // via setActiveSpanAttributes would otherwise be dropped on every boot.
    return OtelTracing.trace(SpanName.SANDBOX_INIT, async (span) => {
      if (settings.mode === SandboxMode.WholeProcess) {
        // Prefer the authoritative validation ensureWholeProcessSandbox() ran at
        // bootstrap. Re-running it here would re-execute the raw-network probe
        // through node:net, which installWholeProcessNetworkRuntime() has since
        // monkey-patched to throw for non-loopback hosts — a legitimate child
        // would then fail with guard_validation_error instead of activating.
        // Fall back to a full validation only when bootstrap did not validate
        // this process (net is unpatched on that path), preserving fail-closed.
        const validatedLaunch = getValidatedWholeProcessChildLaunch();
        const expectedPolicyHash = computeWholeProcessPolicyHash(settings);
        if (
          validatedLaunch &&
          validatedLaunch.policyHash !== expectedPolicyHash
        ) {
          // The bootstrap seal covered the local hierarchy plus the cached
          // org sandbox overlay; the fully merged settings still resolve to
          // a different policy (org policy changed server-side since the
          // cache was written, or a principal switch invalidated it).
          // Enforcement of the merged policy is impossible in a running
          // sealed process, so fail closed until restart — mirroring
          // reinitialize()'s policy-change handling — instead of activating
          // a manager that reports the stricter policy as enforced. Restart
          // genuinely converges: the identity-checked refresh rewrote the
          // org disk cache during this run, and the next bootstrap seals
          // with it.
          this.publish(null);
          this.enabled = true;
          this.mode = SandboxMode.WholeProcess;
          this.initialized = true;
          this.wholeProcessPolicyHash = null;
          this.unavailableReason =
            'whole-process sandbox policy differs from the policy enforced at launch; restart required to apply it';
          logWarn(
            '[SandboxService] Merged sandbox policy differs from the policy validated at launch; enforcement is unavailable and side-effecting work will fail closed until restart'
          );
          this.recordInitOutcome(span, 'unavailable', SandboxMode.WholeProcess);
          return;
        }
        const childValidation = validatedLaunch
          ? ({ ok: true } as const)
          : await validateWholeProcessSandboxChildRuntime(
              getProcessEnvironment(),
              {},
              settings
            );
        if (childValidation.ok) {
          // When this process validated via the fallback path above (bootstrap
          // did not populate the launch cache), record its launch identity so
          // trusted-descendant control channels (Task subagents, ACP children)
          // can attach instead of throwing on a null cache.
          if (!validatedLaunch && 'launchId' in childValidation) {
            // This fallback validated against the fully merged settings, so
            // the merged policy hash is exactly what it proved.
            recordValidatedWholeProcessChildLaunch({
              launchId: childValidation.launchId,
              configHash: childValidation.configHash,
              policyHash: expectedPolicyHash,
            });
          }
          const config = buildSandboxConfig(settings);
          const manager = new DroidSandboxManager();
          manager.activateAlreadySandboxed(config);
          this.publish(manager);
          this.enabled = true;
          this.mode = SandboxMode.WholeProcess;
          this.initialized = true;
          this.unavailableReason = null;
          this.wholeProcessPolicyHash = expectedPolicyHash;
          logInfo(
            '[SandboxService] Initialized in whole-process sandbox child',
            {
              state: this.mode,
              isEnabled: this.enabled,
            }
          );
          this.recordInitOutcome(span, 'enabled', SandboxMode.WholeProcess);
          return;
        }

        // Fail-closed: whole-process was requested but this is not a validated
        // sandbox child, so init cannot proceed and both paths below rethrow.
        this.recordInitOutcome(span, 'failed', SandboxMode.WholeProcess);

        if (getProcessEnvironmentVariable(DROID_SANDBOXED_ENV) === '1') {
          throw new MetaError(
            'Invalid whole-process sandbox recursion guard. Refusing to continue with spoofed sandbox state.',
            { reason: childValidation.reason ?? 'unknown' }
          );
        }

        throw new Error(
          'Whole-process sandbox was requested but this process was not started by the sandbox supervisor.'
        );
      }

      const mode = settings.mode ?? SandboxMode.PerCommand;

      try {
        const manager = new DroidSandboxManager();
        const config = buildSandboxConfig(settings);

        // Initialize the manager (starts SRT proxies, optionally with domain ask callback)
        await manager.initialize(config, undefined, sandboxAskCallback);

        this.publish(manager);
        this.enabled = true;
        this.mode = mode;
        this.initialized = true;
        this.unavailableReason = null;

        if (!manager.isActive()) {
          this.publish(null);
          this.unavailableReason = 'sandbox runtime did not become active';
          logWarn(
            '[SandboxService] Sandbox runtime unavailable after startup',
            {
              cause: this.unavailableReason,
            }
          );
          this.recordInitOutcome(span, 'unavailable', mode);
          return;
        }

        logInfo('[SandboxService] Initialized successfully', {
          state: this.mode,
          isEnabled: this.enabled,
        });
        this.recordInitOutcome(span, 'enabled', mode);
      } catch (error) {
        // Non-fatal to process startup, but fail-closed for side-effecting work.
        logWarn(
          '[SandboxService] Failed to initialize sandbox — sandbox-required work will fail closed',
          {
            cause: error instanceof Error ? error.message : String(error),
          }
        );
        this.publish(null);
        this.enabled = true;
        this.mode = mode;
        this.initialized = true;
        this.unavailableReason =
          error instanceof Error ? error.message : String(error);
        // No failureReason label: raw error messages are high-cardinality and
        // can leak local paths/env into telemetry. The full cause is in the
        // logWarn above.
        this.recordInitOutcome(span, 'failed', mode);
      }
    });
  }

  /**
   * Joins the latest startup/reload initialization before the first tool
   * executor is invoked. Rejections propagate so required sandbox policy
   * fails closed instead of allowing an unsandboxed execution.
   */
  waitForInitialization(): Promise<void> {
    return this.initializationSettled;
  }

  /**
   * Reinitialize the sandbox with updated settings, preserving the ask callback.
   * Called after org settings reload to apply new policies. Each reload runs
   * after the previous one, shutdown included, so the latest settings are the
   * ones left published.
   */
  reinitialize(settings: SandboxSettings | undefined | null): Promise<void> {
    const reload = this.reloadsSettled.then(() =>
      this.reinitializeNow(settings)
    );
    this.reloadsSettled = reload.catch(() => undefined);
    return reload;
  }

  private async reinitializeNow(
    settings: SandboxSettings | undefined | null
  ): Promise<void> {
    // Startup initialization is detached from render, but a session CWD
    // change may request a rescaled policy before it settles. Serialize here
    // so the older launch-directory manager cannot publish after the newer
    // session-directory manager and overwrite it.
    await this.waitForInitialization().catch(() => undefined);

    const priorEnforcement = this.getEnforcementState();
    const currentlyWholeProcess = this.mode === SandboxMode.WholeProcess;
    const nextRequiresWholeProcess =
      settings?.enabled === true && settings.mode === SandboxMode.WholeProcess;

    // Whole-process enforcement is established at process launch by the
    // supervisor and cannot be applied or re-applied to a running process.
    if (currentlyWholeProcess) {
      // Any changed effective policy needs a restart; fail closed meanwhile.
      const nextPolicyHash =
        settings?.enabled === true
          ? computeWholeProcessPolicyHash(settings)
          : null;
      const policyUnchanged =
        this.wholeProcessPolicyHash !== null &&
        nextPolicyHash === this.wholeProcessPolicyHash;

      if (policyUnchanged) {
        logInfo(
          '[SandboxService] Ignoring sandbox reinitialize for active whole-process sandbox; policy unchanged, restart required to change policy'
        );
        return;
      }

      this.enabled = true;
      this.initialized = true;
      this.mode = SandboxMode.WholeProcess;
      this.wholeProcessPolicyHash = null;
      this.unavailableReason =
        'whole-process sandbox policy changed; restart required to apply it';
      await this.unpublishManager();
      logWarn(
        '[SandboxService] Reloaded sandbox policy differs from the active whole-process guard; enforcement is unavailable and side-effecting work will fail closed until restart',
        { cause: this.unavailableReason }
      );
      await this.notifyReinitialized(priorEnforcement);
      return;
    }

    if (nextRequiresWholeProcess) {
      // The reloaded org policy now requires whole-process, but this process
      // was not supervisor-launched, so it cannot be promoted live:
      // initialize() would throw and SettingsService would catch it, leaving
      // enforcement disabled (fail-open). Instead mark the sandbox unavailable
      // so side-effecting work fails closed until the user restarts under the
      // supervisor.
      this.enabled = true;
      this.initialized = true;
      this.mode = SandboxMode.WholeProcess;
      this.wholeProcessPolicyHash = null;
      this.unavailableReason =
        'whole-process sandbox requires a restart to take effect';
      await this.unpublishManager();
      logWarn(
        '[SandboxService] Reloaded policy requires whole-process sandbox, which cannot be applied to a running process; enforcement is unavailable and side-effecting work will fail closed until restart',
        { cause: this.unavailableReason }
      );
      await this.notifyReinitialized(priorEnforcement);
      return;
    }

    // A reload that keeps sandboxing off changes no launch input, so it
    // keeps the launch generation, and every worker parked under it.
    if (!this.enabled && !settings?.enabled) return;

    const wasEnabled = this.enabled;
    const priorMode = this.mode;

    // If the sandbox was active, stay "enabled but unavailable" during the async
    // reload (checks fail closed with no manager) instead of flipping
    // enabled=false, which would let a concurrent tool slip through the disabled
    // early return. If it wasn't active there is nothing to protect.
    this.enabled = wasEnabled;
    this.initialized = wasEnabled;
    this.mode = wasEnabled ? priorMode : null;
    this.unavailableReason = wasEnabled ? 'sandbox policy is reloading' : null;
    this.wholeProcessPolicyHash = null;
    // Shut down the existing manager (including the SRT process-wide singleton)
    // before re-creating so updated org policies are actually applied. initialize()
    // owns failure handling and fail-closes (enabled with no manager) on error.
    await this.unpublishManager();

    try {
      await this.initialize(settings, this.savedAskCallback);
    } catch (error) {
      // Fail closed if `initialize` throws: policy intended-on, runtime
      // unavailable, so the state is well-defined before listeners run.
      this.publish(null);
      this.enabled = true;
      this.mode = settings?.mode ?? SandboxMode.PerCommand;
      this.initialized = true;
      this.unavailableReason =
        error instanceof Error ? error.message : String(error);
      logWarn(
        '[SandboxService] Failed to reinitialize sandbox — failing closed',
        { cause: this.unavailableReason }
      );
    }

    // Only notify when sandboxing is involved on either side, so disabled→disabled
    // reinits (e.g. cwd changes) don't needlessly re-spawn MCP servers.
    if (wasEnabled || this.enabled) {
      await this.notifyReinitialized(priorEnforcement);
    }
  }

  // ===========================================================================
  // Public API
  // ===========================================================================

  /**
   * Whether sandbox policy is enabled. If true while runtime is unavailable,
   * side-effecting operations fail closed.
   */
  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Get the current sandbox mode, or null if not initialized.
   */
  getMode(): SandboxMode | null {
    if (!this.initialized) return null;
    return this.mode;
  }

  getStatus(): SandboxStatus {
    return {
      enabled: this.isEnabled(),
      mode: this.getMode() ?? undefined,
    };
  }

  /**
   * Stop serving the manager before shutting it down, so a check or launch
   * during the shutdown fails closed instead of reaching a manager that is
   * releasing its runtime. Callers set the state the missing manager stands
   * for first: the generation this publishes is what a launch reads to name
   * the policy it ran under, so it must not be seen with the state before.
   */
  private async unpublishManager(): Promise<void> {
    const manager = this.manager;
    this.publish(null);
    await manager?.shutdown();
  }

  /**
   * Whether sandboxing is required but its runtime is unavailable, including
   * while initialization is in flight. Sandboxed work fails closed until an
   * initialization publishes a manager.
   */
  isUnavailable(): boolean {
    return this.enabled && !this.manager;
  }

  private getUnavailableMessage(operation: string): string {
    const reason = this.unavailableReason ?? 'sandbox runtime is unavailable';
    return `Sandbox unavailable: ${reason}; refusing ${operation} without sandbox protection`;
  }

  private makeUnavailableFileViolation(
    filePath: string,
    operation: SandboxOperationType.Read | SandboxOperationType.Write
  ): SandboxViolation {
    return {
      type:
        operation === SandboxOperationType.Read
          ? SandboxViolationType.FilesystemRead
          : SandboxViolationType.FilesystemWrite,
      path: filePath,
      operation,
      message: this.getUnavailableMessage(`${operation} access to ${filePath}`),
      timestamp: Date.now(),
      promptable: false,
    };
  }

  private makeUnavailableNetworkViolation(url: string): SandboxViolation {
    let domain = url;
    try {
      domain = new URL(url).hostname;
    } catch {
      // Keep the original URL-ish value for malformed inputs.
    }
    return {
      type: SandboxViolationType.Network,
      domain,
      operation: SandboxOperationType.Network,
      message: this.getUnavailableMessage(`network access to ${domain}`),
      timestamp: Date.now(),
      promptable: false,
    };
  }

  /**
   * Check if a file access operation is allowed.
   * Returns a SandboxViolation if blocked, null if allowed.
   * Returns a non-promptable violation if sandboxing is required but unavailable.
   */
  checkFileAccess(
    filePath: string,
    operation: SandboxOperationType.Read | SandboxOperationType.Write
  ): SandboxViolation | null {
    if (this.isUnavailable()) {
      return this.makeUnavailableFileViolation(filePath, operation);
    }
    if (!this.manager) return null;
    try {
      return this.manager.checkFileAccess(filePath, operation);
    } catch (error) {
      this.unavailableReason =
        error instanceof Error ? error.message : String(error);
      this.publish(null);
      return this.makeUnavailableFileViolation(filePath, operation);
    }
  }

  /**
   * Batch, non-recording read-policy check for a directory's exact entries (for
   * filtering a whole listing, e.g. LS). Fails closed (every entry denied) when
   * sandboxing is required but the runtime is unavailable. `scopedAllowReadPaths`
   * are tool-call-scoped grants (e.g. an Allow Once approval) that authorize
   * entries under them but never override the credential floor.
   */
  checkDirectoryReadPolicy(
    directoryPath: string,
    entryNames: string[],
    scopedAllowReadPaths: string[] = []
  ): { canonicalDirectory: string; deniedEntries: Set<string> } {
    if (this.isUnavailable()) {
      return {
        canonicalDirectory: directoryPath,
        deniedEntries: new Set(entryNames),
      };
    }
    if (!this.manager) {
      return { canonicalDirectory: directoryPath, deniedEntries: new Set() };
    }
    try {
      return this.manager.checkDirectoryReadPolicy(
        directoryPath,
        entryNames,
        scopedAllowReadPaths
      );
    } catch (error) {
      this.unavailableReason =
        error instanceof Error ? error.message : String(error);
      this.publish(null);
      return {
        canonicalDirectory: directoryPath,
        deniedEntries: new Set(entryNames),
      };
    }
  }

  /**
   * Check if network access to a URL is allowed.
   * Returns a SandboxViolation if blocked, null if allowed.
   * Returns a non-promptable violation if sandboxing is required but unavailable.
   */
  checkNetworkAccess(url: string): SandboxViolation | null {
    if (this.isUnavailable()) {
      return this.makeUnavailableNetworkViolation(url);
    }
    if (!this.manager) return null;
    try {
      return this.manager.checkNetworkAccess(url);
    } catch (error) {
      this.unavailableReason =
        error instanceof Error ? error.message : String(error);
      this.publish(null);
      return this.makeUnavailableNetworkViolation(url);
    }
  }

  /**
   * What to spawn (shell:false) for a process with its final cwd and
   * environment. The active OS backend chooses how to confine it; without
   * one the request comes back unchanged. Throws if sandboxing is required
   * but unavailable.
   */
  async prepareLaunch(request: SandboxLaunchRequest): Promise<SandboxLaunch> {
    if (this.isUnavailable()) {
      throw new Error(this.getUnavailableMessage('command execution'));
    }
    if (this.manager) return this.manager.prepareLaunch(request);
    return {
      file: request.file,
      args: [...request.args],
      cwd: request.cwd,
      env: request.env,
      windowsVerbatimArguments: request.windowsVerbatimArguments ?? false,
    };
  }

  /**
   * Get proxy environment variables for child processes.
   * Returns HTTP_PROXY and HTTPS_PROXY pointing to SRT's localhost proxy.
   * Returns an empty record if sandbox is not initialized or no proxy port is configured.
   */
  getProxyEnv(): Record<string, string> {
    if (!this.manager) return {};
    return this.manager.getProxyEnv();
  }

  /** @see DroidSandboxManager.getWrappedCommandEnvNames */
  getWrappedCommandEnvNames(): string[] {
    if (!this.manager) return [];
    return this.manager.getWrappedCommandEnvNames();
  }

  /**
   * Return the effective sandbox settings snapshot used for child processes.
   * Returns null when sandboxing is disabled or unavailable so callers can
   * fail closed instead of launching side-effecting children unsandboxed.
   */
  getSandboxSettingsSnapshot(): SandboxSettings | null {
    if (!this.enabled || !this.manager) return null;
    const snapshot = this.manager.getSandboxSettingsSnapshot();
    if (!snapshot) return null;
    return {
      ...snapshot,
      mode: this.getMode() ?? snapshot.mode,
    };
  }

  /**
   * Get denyRead paths that are subtrees of the given root path.
   * Used by Grep/Glob to exclude denied directories from recursive searches.
   * Returns relative paths suitable for ripgrep --glob exclusions.
   */
  getDenyReadSubtrees(rootPath: string): string[] {
    if (!this.manager) return [];
    return this.manager.getDenyReadSubtrees(rootPath);
  }

  /**
   * Get both deny exclusions and allowRead re-includes for a root path.
   * Resolves the path once, avoiding duplicate realpathSync syscalls.
   */
  getReadSubtreeGlobs(rootPath: string): {
    deny: string[];
    allow: string[];
    denyFloor: string[];
  } {
    if (!this.manager) return { deny: [], allow: [], denyFloor: [] };
    return this.manager.getReadSubtreeGlobs(rootPath);
  }

  /**
   * Get all recorded violations.
   * Returns empty array if sandbox is not initialized.
   */
  getViolations(): SandboxViolation[] {
    if (!this.manager) return [];
    return this.manager.getViolations();
  }

  /**
   * Clear all recorded violations.
   * No-op if sandbox is not initialized.
   */
  clearViolations(): void {
    if (!this.manager) return;
    this.manager.clearViolations();
  }

  /**
   * Add a domain to the allowed domains list at runtime.
   * No-op if sandbox is not initialized.
   */
  async allowDomain(domain: string): Promise<void> {
    if (!this.manager) return;
    return this.manager.allowDomain(domain);
  }

  /**
   * Add a directory to the allowWrite list at runtime.
   * Used by "Allow always" for file write violations.
   * No-op if sandbox is not initialized.
   */
  async addAllowWritePath(dirPath: string): Promise<void> {
    if (!this.manager) return;
    return this.manager.addAllowWritePath(dirPath);
  }

  /**
   * Remove a path from the denyWrite list at runtime.
   * Used by "Remove from deny list" for denyWrite violations.
   * No-op if sandbox is not initialized.
   */
  async removeDenyWritePath(filePath: string): Promise<void> {
    if (!this.manager) return;
    return this.manager.removeDenyWritePath(filePath);
  }

  /**
   * Add a path to the allowRead list at runtime.
   * Used by "Allow always" for read violations inside denied regions.
   * No-op if sandbox is not initialized.
   */
  async addAllowReadPath(dirPath: string): Promise<void> {
    if (!this.manager) return;
    return this.manager.addAllowReadPath(dirPath);
  }

  /**
   * Get allowRead paths that are subtrees of the given root path.
   * Used by Grep/Glob to re-include allowed paths within denied directories.
   * Returns relative paths suitable for ripgrep --glob re-includes.
   */
  getAllowReadSubtrees(rootPath: string): string[] {
    if (!this.manager) return [];
    return this.manager.getAllowReadSubtrees(rootPath);
  }

  /**
   * Shut down the sandbox manager and clean up resources.
   * No-op if sandbox is not initialized.
   */
  async shutdown(): Promise<void> {
    await this.unpublishManager();
    this.enabled = false;
    this.initialized = false;
    this.mode = null;
    this.unavailableReason = null;
    this.initializationSettled = Promise.resolve();
  }
}

// =============================================================================
// Singleton
// =============================================================================

let sandboxServiceInstance: SandboxService | null = null;
const sandboxServiceDescriptor = createAgentServiceDescriptor({
  name: 'SandboxService',
  lifecycle: 'cwd',
  create: () => new SandboxService(),
  dispose: async (service: SandboxService) => {
    await service.shutdown();
  },
});

/**
 * Get the SandboxService singleton. Creates the instance on first call.
 * The service must be initialized via `initialize()` before use.
 */
export function getSandboxService(): SandboxService {
  const scoped = getAgentScopedService(sandboxServiceDescriptor);
  if (scoped) {
    return scoped;
  }
  if (!sandboxServiceInstance) {
    sandboxServiceInstance = new SandboxService();
  }
  return sandboxServiceInstance;
}

/**
 * Reset the singleton for testing purposes.
 */
export function resetSandboxServiceForTesting(): void {
  sandboxServiceInstance = null;
}
