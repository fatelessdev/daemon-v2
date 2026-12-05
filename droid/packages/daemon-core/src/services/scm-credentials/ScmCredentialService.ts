import { unwatchFile, watchFile } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  COMPUTER_PREM_API_PATH,
  COMPUTER_SCM_CREDENTIALS_FETCH_TIMEOUT_MS,
  ComputerScmCredentialReadiness,
  ComputerScmCredentialSchema,
  ComputerScmCredentialStatus,
  ComputerScmCredentialsRelayResponseSchema,
  ComputerScmCredentialsResponseSchema,
  SCM_CREDENTIAL_SYNC_REQUEST_HOME_PATH,
} from '@factory/common/api/v0/computers';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { canonicalizePremOrigin } from '@factory/runtime/auth';

import { ScmConfigConflictReason, ScmConfigTarget } from './enums';
import {
  getScmCredentialTargets,
  installScmCredentials,
  writeScmCredentialStatus,
} from './nativeConfig';

import type { FactoryApiClient } from '../ApiClient';
import type {
  InstallScmCredentialsParams,
  InstallScmCredentialsResult,
  InstallableScmCredential,
  ScmConfigConflict,
  ScmCredentialServiceOptions,
  ScmCredentialServiceStatus,
  ScmCredentialStatusFile,
} from './types';
import type { ComputerScmCredentialReport } from '@factory/common/api/v0/computers';
import type { IntegrationType } from '@factory/common/integrations';
import type { ZodType } from 'zod';

type ScmCredentialSnapshot = ReturnType<
  typeof ComputerScmCredentialsRelayResponseSchema.parse
>;

function readHostConfigEntries<T>(
  schema: ZodType<T>,
  entries: readonly unknown[] | undefined
) {
  const readable: T[] = [];
  let skippedCount = 0;
  for (const entry of entries ?? []) {
    const parsed = schema.safeParse(entry);
    if (parsed.success) readable.push(parsed.data);
    else skippedCount += 1;
  }
  return {
    entries: entries === undefined ? undefined : readable,
    skippedCount,
  };
}

const RETRY_INITIAL_MS = 15_000;
const RETRY_MAX_MS = 5 * 60_000;
/**
 * Fraction shaved off the server's suggested delay. Jitter only ever shortens
 * the wait so a refresh never lands after the expiry margin the server chose.
 */
const REFRESH_JITTER_RATIO = 0.1;
/** Minimum spacing between syncs started by `requestSync`. */
const REQUESTED_SYNC_COOLDOWN_MS = 10_000;
/** Bounds for the server's suggested delay, which readers do not trust. */
const MIN_REFRESH_AFTER_SECONDS = 60;
const MAX_REFRESH_AFTER_SECONDS = 60 * 60;

/**
 * Expiry of one installed credential. Credentials are identified by their
 * header scope when they have one (Azure DevOps organizations share a host),
 * and by host otherwise.
 */
interface InstalledCredential {
  host: string;
  targets: readonly ScmConfigTarget[];
  authenticationScope?: string;
  expiresAt?: number;
}

function credentialKey(host: string, authenticationScope?: string): string {
  return authenticationScope ?? host;
}

function isUnexpired(
  credential: InstalledCredential | undefined,
  now: number
): boolean {
  // Unknown (for example after a restart) counts as still usable.
  return credential?.expiresAt === undefined || credential.expiresAt > now;
}

/**
 * Returns the origin the computer's API key may be sent to, or throws when
 * the configured value is not HTTPS (HTTP only for local development).
 */
function resolvePremOrigin(premOrigin: string | undefined): string {
  if (!premOrigin) {
    throw new MetaError('Prem origin for SCM credentials is not configured');
  }
  try {
    return canonicalizePremOrigin(premOrigin);
  } catch (error) {
    // The rejected value is not logged; it may be anything the env held.
    throw new MetaError('Prem origin for SCM credentials is invalid', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
}

/**
 * Keeps a daemon-managed computer's native SCM configuration (git credential
 * store, `gh`, `glab`) in sync with the owner's connected integrations.
 *
 * Fetches the credential snapshot on start, then again after the server's
 * `refreshAfterSeconds`, which already accounts for the earliest known token
 * expiry. Failures back off exponentially and preserve installed credentials
 * only while their known lifetimes allow. Runs are strictly sequential: the
 * next one is scheduled only after the previous finishes. After every run the
 * outcome is written to a status file that provisioning waits on before cloning.
 */
export class ScmCredentialService {
  private readonly apiClient: Pick<FactoryApiClient, 'request'>;

  private readonly computerId: string;

  private readonly homeDir: string;

  private readonly premOrigin: string | undefined;

  private readonly environment: Promise<Record<string, string>> | undefined;

  private readonly install: (
    params: InstallScmCredentialsParams
  ) => Promise<InstallScmCredentialsResult>;

  private readonly writeStatus: (
    homeDir: string,
    status: ScmCredentialStatusFile
  ) => Promise<void>;

  private readonly random: () => number;

  private readonly onCredentialsChanged: (() => void) | undefined;

  private readonly syncRequestPath: string;

  private readonly onSyncRequestChanged = () => this.requestSync();

  private timer: ReturnType<typeof setTimeout> | null = null;

  private nextRunAt: number | null = null;

  private lastStartedAt: number | null = null;

  private inFlight: Promise<void> | null = null;

  private syncRequested = false;

  private running = false;

  private abortController: AbortController | null = null;

  /** Installed credentials by `credentialKey`, with provider expiry when known. */
  private readonly installed = new Map<string, InstalledCredential>();

  /** False until a sync has reported which hosts carry Factory entries. */
  private installedHostsKnown = false;

  private childEnvironment: Record<string, string> = {};

  private withdrawInheritedGhHost = false;

  private status: ScmCredentialServiceStatus = {
    readiness: ComputerScmCredentialReadiness.Pending,
    installedHosts: [],
    unavailableIntegrations: [],
    conflicts: [],
    consecutiveFailures: 0,
  };

  constructor(options: ScmCredentialServiceOptions) {
    this.apiClient = options.apiClient;
    this.computerId = options.computerId;
    this.homeDir = options.homeDir;
    this.premOrigin = options.premOrigin;
    this.environment = options.environment;
    this.install = options.install ?? installScmCredentials;
    this.writeStatus = options.writeStatus ?? writeScmCredentialStatus;
    this.random = options.random ?? Math.random;
    this.onCredentialsChanged = options.onCredentialsChanged;
    this.syncRequestPath = join(
      options.homeDir,
      SCM_CREDENTIAL_SYNC_REQUEST_HOME_PATH
    );
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    watchFile(
      this.syncRequestPath,
      { persistent: false, interval: 1_000 },
      this.onSyncRequestChanged
    );
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.running = false;
    unwatchFile(this.syncRequestPath, this.onSyncRequestChanged);
    this.syncRequested = false;
    this.clearTimer();
    this.abortController?.abort();
    await this.inFlight;
  }

  /**
   * Syncs soon, so an integration connected or removed since the last run
   * takes effect without waiting for the scheduled refresh. Coalesces with a
   * run in flight and starts at most one requested run per cooldown.
   */
  requestSync(): void {
    if (!this.running) return;
    if (this.inFlight !== null) {
      this.syncRequested = true;
      return;
    }
    const delayMs = this.cooldownRemainingMs();
    if (this.nextRunAt !== null && this.nextRunAt <= Date.now() + delayMs) {
      return;
    }
    this.clearTimer();
    this.schedule(delayMs);
  }

  /** Read at launch time, not from the daemon's one-shot login-shell snapshot. */
  getChildEnvironment(
    inherited?: Readonly<Record<string, string>>
  ): Record<string, string> {
    const resetInherited =
      this.withdrawInheritedGhHost &&
      inherited?.GH_HOST &&
      inherited.GH_HOST === inherited.FACTORY_SCM_GH_HOST;
    return {
      ...(resetInherited ? { GH_HOST: '', FACTORY_SCM_GH_HOST: '' } : {}),
      ...this.childEnvironment,
    };
  }

  /** Summary sent to the backend; hosts and conflict details stay local. */
  getReport(): ComputerScmCredentialReport {
    const { status } = this;
    return {
      readiness: status.readiness,
      ...(status.lastSyncedAt !== undefined
        ? { lastSyncedAt: status.lastSyncedAt }
        : {}),
      installedHostCount: status.installedHosts.length,
      unavailableIntegrations: [...status.unavailableIntegrations].sort(),
      conflictCount: status.conflicts.length,
      consecutiveFailures: status.consecutiveFailures,
    };
  }

  private cooldownRemainingMs(): number {
    if (this.lastStartedAt === null) return 0;
    return Math.max(
      0,
      this.lastStartedAt + REQUESTED_SYNC_COOLDOWN_MS - Date.now()
    );
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextRunAt = null;
  }

  private schedule(delayMs: number): void {
    this.nextRunAt = Date.now() + delayMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.nextRunAt = null;
      this.lastStartedAt = Date.now();
      this.inFlight = this.sync().finally(() => {
        this.inFlight = null;
      });
    }, delayMs);
    this.timer.unref?.();
  }

  private async sync(): Promise<void> {
    let syncRequestId: string | undefined;
    let nextDelayMs: number;
    const previous = this.status;
    try {
      // Capture before fetching, never at installation completion: an older
      // in-flight snapshot must not acknowledge a newly resumed computer.
      syncRequestId = await readFile(this.syncRequestPath, 'utf8').catch(
        (error: unknown) => {
          if (
            error instanceof Error &&
            'code' in error &&
            error.code === 'ENOENT'
          )
            return undefined;
          throw error;
        }
      );
      if (!this.running) return;
      const snapshot = await this.fetchSnapshot();
      if (!this.running) return;
      const previousFailures = this.status.consecutiveFailures;
      const failedTargets = await this.apply(snapshot);
      if (failedTargets > 0) {
        // Other targets were installed; retry the failed ones with backoff.
        const consecutiveFailures = previousFailures + 1;
        this.status = { ...this.status, consecutiveFailures };
        nextDelayMs = this.retryDelayMs(consecutiveFailures);
      } else {
        const refreshAfterSeconds = Math.min(
          MAX_REFRESH_AFTER_SECONDS,
          Math.max(MIN_REFRESH_AFTER_SECONDS, snapshot.refreshAfterSeconds)
        );
        nextDelayMs = Math.round(
          refreshAfterSeconds *
            1000 *
            (1 - REFRESH_JITTER_RATIO * this.random())
        );
      }
    } catch (error) {
      if (!this.running) return;
      const consecutiveFailures = this.status.consecutiveFailures + 1;
      try {
        await this.expireKnownCredentials();
      } catch (cleanupError) {
        logWarn('[Daemon] Failed to remove expired SCM credentials', {
          errorName:
            cleanupError instanceof Error ? cleanupError.name : 'UnknownError',
          failureReason: 'scm_credential_expiry_cleanup_failed',
        });
      }
      if (!this.running) return;
      this.status = {
        ...this.status,
        readiness: ComputerScmCredentialReadiness.Failed,
        consecutiveFailures,
      };
      nextDelayMs = this.retryDelayMs(consecutiveFailures);
      logWarn('[Daemon] Failed to sync computer SCM credentials', {
        attempt: consecutiveFailures,
        cause: error,
        durationMs: nextDelayMs,
        failureReason: 'scm_credential_sync_failed',
      });
    }
    if (!this.running) return;
    await this.recordStatus(syncRequestId);
    if (!this.running) return;
    this.notifyCredentialsChanged(previous);
    if (this.syncRequested) {
      this.syncRequested = false;
      nextDelayMs = Math.min(nextDelayMs, this.cooldownRemainingMs());
    }
    this.schedule(nextDelayMs);
  }

  /**
   * Tells the host that Git access may have changed: after the first attempt,
   * whatever its outcome, and after a later one that changed readiness or the
   * installed hosts. A sync that just failed is not reported, since nothing
   * new became reachable.
   */
  private notifyCredentialsChanged(previous: ScmCredentialServiceStatus): void {
    const { readiness, installedHosts } = this.status;
    const firstAttempt =
      previous.readiness === ComputerScmCredentialReadiness.Pending;
    const changed =
      readiness !== ComputerScmCredentialReadiness.Failed &&
      (readiness !== previous.readiness ||
        installedHosts.join('\n') !== previous.installedHosts.join('\n'));
    if (!firstAttempt && !changed) return;
    try {
      this.onCredentialsChanged?.();
    } catch (error) {
      logWarn('[Daemon] SCM credential change listener failed', {
        cause: error,
        failureReason: 'scm_credential_change_listener_failed',
      });
    }
  }

  private async expireKnownCredentials(): Promise<void> {
    const now = Date.now();
    if (
      ![...this.installed.values()].some(
        (credential) => !isUnexpired(credential, now)
      )
    )
      return;
    await this.apply(
      { credentials: [], refreshAfterSeconds: MIN_REFRESH_AFTER_SECONDS },
      true
    );
  }

  private retryDelayMs(consecutiveFailures: number): number {
    const cappedMs = Math.min(
      RETRY_INITIAL_MS * 2 ** (consecutiveFailures - 1),
      RETRY_MAX_MS
    );
    return Math.round(cappedMs * (0.5 + this.random() * 0.5));
  }

  private async recordStatus(syncRequestId?: string): Promise<void> {
    try {
      await this.writeStatus(this.homeDir, {
        readiness: this.status.readiness,
        updatedAt: Date.now(),
        ...(syncRequestId ? { syncRequestId } : {}),
      });
    } catch (error) {
      logWarn('[Daemon] Failed to write computer SCM credential status', {
        cause: error,
        failureReason: 'scm_credential_status_write_failed',
      });
    }
  }

  private async fetchSnapshot(): Promise<ScmCredentialSnapshot> {
    const premOrigin = resolvePremOrigin(this.premOrigin);
    const controller = new AbortController();
    this.abortController = controller;
    const timer = setTimeout(
      () => controller.abort(),
      COMPUTER_SCM_CREDENTIALS_FETCH_TIMEOUT_MS
    );
    try {
      const response = await this.apiClient.request<unknown>(
        `${COMPUTER_PREM_API_PATH}/${encodeURIComponent(this.computerId)}/scm-credentials`,
        {
          method: 'GET',
          signal: controller.signal,
          baseUrl: premOrigin,
        }
      );
      return ComputerScmCredentialsRelayResponseSchema.parse(response.data);
    } finally {
      clearTimeout(timer);
      this.abortController = null;
    }
  }

  /** Applies the snapshot and returns how many native targets failed. */
  private async apply(
    snapshot: ScmCredentialSnapshot,
    preserveInstalled = false
  ): Promise<number> {
    const now = Date.now();
    const available: InstallableScmCredential[] = [];
    const unavailableIntegrations: IntegrationType[] = [];
    const retainedHosts = new Set<string>();
    const retainedScopes = new Set<string>();
    const retainedGitIdentityHosts = new Set(snapshot.retainedGitIdentityHosts);
    // Explicit policy removal overrides retention during unrelated outages,
    // including after a restart when the installed token's expiry is unknown.
    const expiredHosts = new Set(snapshot.withheldCredentialHosts);
    const expiredScopes = new Set<string>();
    for (const installed of this.installed.values()) {
      if (isUnexpired(installed, now)) continue;
      if (installed.authenticationScope !== undefined)
        expiredScopes.add(installed.authenticationScope);
      else expiredHosts.add(installed.host);
    }
    let retainAll = preserveInstalled;
    let unrecognizedCount = 0;

    for (const entry of snapshot.credentials) {
      const parsed = ComputerScmCredentialSchema.safeParse(entry);
      if (!parsed.success) {
        unrecognizedCount += 1;
        continue;
      }
      const credential = parsed.data;
      if (credential.status === ComputerScmCredentialStatus.Available) {
        available.push(credential);
        continue;
      }
      unavailableIntegrations.push(credential.integration);
      if (credential.host === undefined) {
        // Keep unknown entries, but exclusions still bound known lifetimes.
        retainAll = true;
        continue;
      }
      // Commit identity and credential-free aliases do not expire with tokens.
      retainedGitIdentityHosts.add(credential.host);
      // Keep the previous credential while it can still work. After a
      // restart its expiry is unknown, so it is kept. The failure may be a
      // terminal OAuth failure, in which case the kept credential stops
      // working once the provider rejects it.
      if (credential.authenticationScope !== undefined) {
        const installed = this.installed.get(
          credentialKey(credential.host, credential.authenticationScope)
        );
        if (isUnexpired(installed, now)) {
          retainedScopes.add(credential.authenticationScope);
        }
      } else if (this.hostHasUsableCredential(credential.host, now)) {
        retainedHosts.add(credential.host);
      }
    }

    if (unrecognizedCount > 0) {
      // An entry this version cannot read may describe any installed
      // credential, so a credential missing from the snapshot is not proof
      // that it was disconnected. Keep every installed credential until its
      // known expiry instead of removing it; before the first sync the
      // installed credentials are unknown, so everything is kept.
      if (!this.installedHostsKnown) {
        retainAll = true;
      }
      for (const installed of this.installed.values()) {
        if (!isUnexpired(installed, now)) continue;
        if (installed.authenticationScope !== undefined) {
          retainedScopes.add(installed.authenticationScope);
        } else {
          retainedHosts.add(installed.host);
        }
      }
    }

    const identities = readHostConfigEntries(
      ComputerScmCredentialsResponseSchema.shape.gitHostIdentities.unwrap()
        .element,
      snapshot.gitHostIdentities
    );
    const aliases = readHostConfigEntries(
      ComputerScmCredentialsResponseSchema.shape.instanceAliasRewrites.unwrap()
        .element,
      snapshot.instanceAliasRewrites
    );
    const skippedHostConfigCount =
      identities.skippedCount + aliases.skippedCount;
    const environment = await this.environment;
    let result: InstallScmCredentialsResult;
    try {
      result = await this.install({
        homeDir: this.homeDir,
        ...(environment ? { environment } : {}),
        credentials: available,
        retainedHosts,
        retainedScopes,
        retainAll,
        expiredHosts,
        expiredScopes,
        ...(snapshot.gitIdentity ? { gitIdentity: snapshot.gitIdentity } : {}),
        ...(snapshot.gitIdentityIfUnset
          ? { gitIdentityIfUnset: snapshot.gitIdentityIfUnset }
          : {}),
        ...(identities.entries !== undefined
          ? { gitHostIdentities: identities.entries }
          : {}),
        retainedGitIdentityHosts: [...retainedGitIdentityHosts],
        ...(aliases.entries !== undefined
          ? { instanceAliasRewrites: aliases.entries }
          : {}),
        retainAllGitHostConfig: unrecognizedCount > 0,
        retainGitHostIdentities: identities.skippedCount > 0,
        retainInstanceAliasRewrites: aliases.skippedCount > 0,
      });
    } catch (error) {
      // Native writes can finish before a final journal save throws. Keep
      // conservative lifetimes for every possible write without claiming success.
      this.recordCredentialLifetimes(
        available,
        new Set(Object.values(ScmConfigTarget))
      );
      throw error;
    }
    if (
      result.conflicts.some(
        (conflict) =>
          conflict.target === ScmConfigTarget.Environment &&
          conflict.reason === ScmConfigConflictReason.UnmanagedEntry
      )
    ) {
      this.withdrawInheritedGhHost = true;
      this.childEnvironment = {};
    } else if (result.childEnvironment) {
      // Disk ownership can be gone while the cached login shell still carries
      // the old managed pin. Keep its reset beneath any new accepted selector.
      this.childEnvironment = {
        ...(this.childEnvironment.FACTORY_SCM_GH_HOST === ''
          ? { GH_HOST: '', FACTORY_SCM_GH_HOST: '' }
          : {}),
        ...result.childEnvironment,
      };
    } else if (expiredHosts.has(this.childEnvironment.GH_HOST ?? '')) {
      // Drop our forwarded override even for a user-owned selector, without
      // claiming its file or overwriting independently supplied launch values.
      this.withdrawInheritedGhHost = true;
      this.childEnvironment = this.childEnvironment.FACTORY_SCM_GH_HOST
        ? { GH_HOST: '', FACTORY_SCM_GH_HOST: '' }
        : {};
    }

    // A retainAll install kept entries this daemon cannot name, so they stay
    // unknown (and protected) until a snapshot can reconcile them.
    const installedHosts = new Set(result.installedHosts);
    const failedTargets = result.failedTargets ?? [];
    const unreconciled = new Set([
      ...failedTargets,
      ...result.conflicts
        .filter((c) => c.reason === ScmConfigConflictReason.UnreadableConfig)
        .map((c) => c.target),
    ]);
    // Retained credentials after a restart may not have identities in the map yet.
    if (
      !retainAll &&
      unreconciled.size === 0 &&
      unavailableIntegrations.length === 0
    ) {
      this.installedHostsKnown = true;
    }
    const previous = [...this.installed.entries()];
    this.installed.clear();
    for (const [key, installed] of previous) {
      const hasUnreconciledTarget = installed.targets.some(
        (target) =>
          unreconciled.has(target) ||
          result.conflicts.some(
            (conflict) =>
              conflict.target === target && conflict.host === installed.host
          )
      );
      if (
        hasUnreconciledTarget &&
        this.status.installedHosts.includes(installed.host)
      ) {
        installedHosts.add(installed.host);
      }
      const kept =
        retainAll ||
        retainedHosts.has(installed.host) ||
        (installed.authenticationScope !== undefined &&
          retainedScopes.has(installed.authenticationScope));
      if (
        (kept &&
          isUnexpired(installed, now) &&
          installedHosts.has(installed.host)) ||
        hasUnreconciledTarget
      ) {
        this.installed.set(key, installed);
      }
    }
    this.recordCredentialLifetimes(available, unreconciled, result.conflicts);

    const degraded =
      unavailableIntegrations.length > 0 ||
      unrecognizedCount > 0 ||
      skippedHostConfigCount > 0 ||
      result.conflicts.length > 0 ||
      failedTargets.length > 0;
    this.status = {
      ...this.status,
      ...(preserveInstalled
        ? {}
        : {
            readiness: degraded
              ? ComputerScmCredentialReadiness.Degraded
              : ComputerScmCredentialReadiness.Ready,
            lastSyncedAt: now,
            unavailableIntegrations,
            consecutiveFailures: 0,
          }),
      installedHosts: [...installedHosts].sort(),
      conflicts: result.conflicts,
    };
    if (!preserveInstalled) {
      logInfo('[Daemon] Synced computer SCM credentials', {
        count: available.length,
        skippedCount:
          unavailableIntegrations.length +
          unrecognizedCount +
          skippedHostConfigCount,
        errorCount: result.conflicts.length + failedTargets.length,
        state: this.status.readiness,
      });
    }
    return failedTargets.length;
  }

  private recordCredentialLifetimes(
    credentials: readonly InstallableScmCredential[],
    unreconciled: ReadonlySet<ScmConfigTarget>,
    conflicts: readonly ScmConfigConflict[] = []
  ): void {
    for (const credential of credentials) {
      const key = credentialKey(
        credential.host,
        credential.authenticationScope
      );
      const targets = getScmCredentialTargets(credential);
      let expiresAt = credential.expiresAt;
      const previousExpiry = this.installed.get(key)?.expiresAt;
      if (
        targets.some(
          (target) =>
            unreconciled.has(target) ||
            conflicts.some(
              (conflict) =>
                conflict.target === target && conflict.host === credential.host
            )
        ) &&
        previousExpiry !== undefined
      ) {
        // A partial write may leave either token installed. Bound retention by
        // the earliest known lifetime, including the first successful target.
        expiresAt = Math.min(expiresAt ?? previousExpiry, previousExpiry);
      }
      this.installed.set(key, {
        host: credential.host,
        targets,
        ...(credential.authenticationScope !== undefined
          ? { authenticationScope: credential.authenticationScope }
          : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      });
    }
  }

  /**
   * Whether a host-wide failure should keep the host's installed entries:
   * yes while any credential installed for it can still work, or when none
   * is known (for example after a restart).
   */
  private hostHasUsableCredential(host: string, now: number): boolean {
    const onHost = [...this.installed.values()].filter(
      (installed) => installed.host === host
    );
    return (
      onHost.length === 0 ||
      onHost.some((installed) => isUnexpired(installed, now))
    );
  }
}
