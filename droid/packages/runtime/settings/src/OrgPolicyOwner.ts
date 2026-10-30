import { createHash } from 'node:crypto';

import { logException, logInfo, logWarn } from '@factory/logging';
import {
  isFetchError,
  isFetchErrorWithStatus,
  MetaError,
} from '@factory/logging/errors';
import { type FactoryApiConfig, type InitialLoad } from '@factory/utils/api';
import { assertNever } from '@factory/utils/errors';
import {
  isAbortTimeoutError,
  isTimeoutError,
  withTimeout,
} from '@factory/utils/function';

import {
  MANAGED_SETTINGS_REMOTE_TIMEOUT_MS,
  ORG_SETTINGS_SHARED_CACHE_TTL_MS,
} from './constants';
import { OrgPolicyStanding } from './enums';
import { getManagedSettings } from './getManagedSettings';
import { writeOrgSettingsDiskCache } from './orgSettingsDiskCache';

import type {
  OrgPolicyListener,
  OrgPolicyLoadOptions,
  OrgPolicyLoadResult,
  OrgPolicyOwner,
  OrgPolicyRequestContext,
  OrgPolicySource,
} from './types';
import type { ManagedSettingsResponse } from '@factory/common/settings';

interface OrgPolicyEntry {
  /** The bearer credential the scope's requests carry, if any. */
  credential: string | undefined;
  result?: OrgPolicyLoadResult;
  expiresAt: number;
  inflight?: Promise<OrgPolicyLoadResult>;
  generation: number;
  listeners: Set<OrgPolicyListener>;
}

const MAX_SHARED_ORG_POLICIES = 64;

function bearerCredential(headers: Record<string, string>): string | undefined {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'authorization') continue;
    const match = /^Bearer\s+(\S+)$/i.exec(value);
    return match?.[1];
  }
  return undefined;
}

function requestConfigFromContext(
  context: OrgPolicyRequestContext
): FactoryApiConfig {
  const { airgapEnabled, baseUrl, headers, identity } = context;
  return {
    baseUrl,
    getBaseUrl: async () => baseUrl,
    getHeaders: async () => ({ ...headers }),
    airgapEnabled,
    // A customer deployment stays deny-by-default here; the request's route
    // owner authorizes the one path it sends.
    ...(identity.origin !== undefined
      ? {
          requestPolicy: Object.freeze({
            origin: identity.origin,
            allows: () => false,
          }),
        }
      : {}),
  };
}

/**
 * The one managed-settings classification path used by direct and shared
 * org-policy loads. `request` produces the response: the endpoint itself, or
 * an answer a startup root already requested for the same scope.
 */
export async function fetchOrgPolicy(
  request: () => Promise<ManagedSettingsResponse>
): Promise<OrgPolicyLoadResult> {
  try {
    const response = await request();
    if (response.success) {
      return { status: 'success', response };
    }

    // Validation paths and messages quote org-admin policy content, so only
    // their count leaves this boundary.
    logException(
      new MetaError('Invalid response from managed-settings API', {
        reason: 'invalid-response',
        errorCount: response.errors?.length ?? 0,
      }),
      'Failed to load organization settings: invalid response'
    );
    return { status: 'degraded' };
  } catch (error) {
    if (isFetchError(error)) {
      const statusCode = error.response.status;
      if (isFetchErrorWithStatus(error, [401, 403])) {
        logInfo(
          '[SettingsManager] Organization policy request rejected for this credential',
          { statusCode }
        );
        return { status: 'auth-failed' };
      }
      logWarn('[SettingsManager] Organization policy request failed', {
        statusCode,
      });
      return { status: 'degraded' };
    }
    if (isTimeoutError(error) || isAbortTimeoutError(error)) {
      // A deadline reached while requesting or claiming policy, whether a
      // withTimeout bound here or the AbortSignal deadline an offered answer
      // failed with, is a handled degraded outcome; retain its message and
      // any budget without an exception stack.
      logWarn(
        '[SettingsManager] Organization policy request or claim timed out',
        {
          errorMessage: error.message,
          timeout: isTimeoutError(error) ? error.metadata?.timeout : undefined,
        }
      );
      return { status: 'degraded' };
    }
    logException(error, 'Failed to load organization settings');
    return { status: 'degraded' };
  }
}

class SharedOrgPolicyOwner implements OrgPolicyOwner {
  readonly standing = OrgPolicyStanding.Open;

  private readonly entries = new Map<string, OrgPolicyEntry>();

  private authGeneration = 0;

  private readonly authListeners = new Set<() => void>();

  subscribe(
    context: OrgPolicyRequestContext,
    listener: OrgPolicyListener
  ): OrgPolicySource | undefined {
    const capturedContext: OrgPolicyRequestContext = {
      ...context,
      identity: { ...context.identity },
      headers: { ...context.headers },
    };
    const key = this.key(capturedContext);
    let entry = this.entries.get(key);
    if (!entry) {
      for (const [oldKey, oldEntry] of this.entries) {
        if (!oldEntry.inflight && oldEntry.listeners.size === 0) {
          this.entries.delete(oldKey);
        }
      }
      if (this.entries.size >= MAX_SHARED_ORG_POLICIES) return undefined;
      entry = {
        credential: bearerCredential(capturedContext.headers),
        expiresAt: 0,
        generation: 0,
        listeners: new Set(),
      };
      this.entries.set(key, entry);
    }
    const ownedEntry = entry;
    ownedEntry.listeners.add(listener);

    let disposed = false;
    const source: OrgPolicySource = {
      get generation() {
        return ownedEntry.generation;
      },
      load: async (options) =>
        await this.load(key, ownedEntry, capturedContext, options),
      invalidate: () => {
        if (disposed) return;
        this.invalidateEntry(ownedEntry);
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        ownedEntry.listeners.delete(listener);
      },
    };
    return source;
  }

  invalidateAll(): void {
    this.authGeneration += 1;
    this.endEntries([...this.entries.keys()]);
    for (const listener of [...this.authListeners]) listener();
  }

  onAuthChanged(listener: () => void): () => void {
    this.authListeners.add(listener);
    return () => this.authListeners.delete(listener);
  }

  invalidateCredential(credential: string): void {
    this.endEntries(
      [...this.entries]
        .filter(([, entry]) => entry.credential === credential)
        .map(([key]) => key)
    );
  }

  reset(): void {
    this.authGeneration += 1;
    for (const entry of this.entries.values()) {
      this.invalidateEntry(entry);
      entry.listeners.clear();
    }
    this.entries.clear();
    this.authListeners.clear();
  }

  private key(context: OrgPolicyRequestContext): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          // Positional so subscribers that compose the identity object in a
          // different property order still land on one entry.
          identity: [
            context.identity.orgId,
            context.identity.userId,
            context.identity.origin ?? null,
          ],
          baseUrl: context.baseUrl,
          headers: Object.entries(context.headers).sort(([left], [right]) =>
            left.localeCompare(right)
          ),
        })
      )
      .digest('hex');
  }

  private invalidateEntry(entry: OrgPolicyEntry): void {
    entry.generation += 1;
    entry.result = undefined;
    entry.expiresAt = 0;
    entry.inflight = undefined;
  }

  /** Drops the entries and tells their listeners the authentication ended. */
  private endEntries(keys: string[]): void {
    const ended = keys.flatMap((key) => {
      const entry = this.entries.get(key);
      return entry ? [entry] : [];
    });
    for (const key of keys) this.entries.delete(key);
    for (const entry of ended) {
      this.invalidateEntry(entry);
      for (const listener of [...entry.listeners]) listener(undefined, true);
    }
  }

  private async load(
    key: string,
    entry: OrgPolicyEntry,
    context: OrgPolicyRequestContext,
    options: OrgPolicyLoadOptions
  ): Promise<OrgPolicyLoadResult> {
    if (this.entries.get(key) !== entry) {
      return { status: 'degraded' };
    }
    if (entry.result && entry.expiresAt > Date.now()) {
      return structuredClone(entry.result);
    }
    const budget = Math.max(0, options.deadline - performance.now());
    if (!entry.inflight) {
      const ownerGeneration = this.authGeneration;
      const entryGeneration = entry.generation;
      const { initial } = options;
      // The shared request serves every subscriber of the scope, so its
      // lifetime is its own rather than whichever caller started it.
      const requestDeadline =
        performance.now() + MANAGED_SETTINGS_REMOTE_TIMEOUT_MS;
      const remaining = (): number =>
        Math.max(0, requestDeadline - performance.now());
      // Each request step is bounded by what is left of that lifetime, so its
      // expiry fails that step and fetchOrgPolicy classifies it once.
      const request = (): Promise<ManagedSettingsResponse> =>
        getManagedSettings(undefined, requestConfigFromContext(context), {
          timeoutMs: remaining(),
        });
      const claimOffered = async (
        offer: InitialLoad<ManagedSettingsResponse>
      ): Promise<ManagedSettingsResponse | undefined> => {
        // Released when the shared request runs out of time, so the root that
        // offered the answer learns it has nobody left to serve.
        const claim = new AbortController();
        try {
          return await withTimeout(
            offer.claim(claim.signal, context.identity),
            remaining()
          );
        } catch (error) {
          claim.abort(error);
          throw error;
        }
      };
      const validate = async (
        result: OrgPolicyLoadResult
      ): Promise<OrgPolicyLoadResult> => {
        try {
          return (await options.validateContext())
            ? result
            : { status: 'degraded' };
        } catch (error) {
          logException(
            error,
            '[SettingsManager] Failed to validate shared org policy context'
          );
          return { status: 'degraded' };
        }
      };
      const fetchAndValidate = async (): Promise<OrgPolicyLoadResult> => {
        const result = await fetchOrgPolicy(
          initial
            ? async () =>
                // An offer withdrawn without a request behind it, or answered
                // for another principal, leaves this load to ask on its own;
                // a failed one fails it.
                (await claimOffered(initial)) ?? (await request())
            : request
        );
        // The context check can only demote an answer; a degraded one has
        // nothing left to demote.
        if (result.status === 'degraded') return result;
        try {
          return await withTimeout(validate(result), remaining());
        } catch (error) {
          logException(
            error,
            '[SettingsManager] Shared org policy load timed out'
          );
          return { status: 'degraded' };
        }
      };
      const load = fetchAndValidate().then((result) => {
        // An answer whose validity ended mid-load is not published, cached,
        // or persisted, whatever it says.
        if (
          initial?.validity.aborted ||
          ownerGeneration !== this.authGeneration ||
          entry.generation !== entryGeneration ||
          this.entries.get(key) !== entry
        ) {
          if (entry.inflight === load) entry.inflight = undefined;
          return { status: 'degraded' } as const;
        }

        entry.inflight = undefined;
        if (result.status === 'success') {
          const orgTier = result.response.factoryTier ?? null;
          writeOrgSettingsDiskCache({
            op: 'persist',
            cache: {
              ...context.identity,
              managedSettings: result.response.settings ?? null,
              factoryTier: orgTier,
              revision: result.response.revision ?? null,
              cachedAt: Date.now(),
            },
          });
          entry.result = structuredClone(result);
          entry.expiresAt = Date.now() + ORG_SETTINGS_SHARED_CACHE_TTL_MS;
        } else {
          entry.result = undefined;
          entry.expiresAt = 0;
        }
        for (const listener of entry.listeners) {
          listener(structuredClone(result), false);
        }
        return result;
      });
      entry.inflight = load;
    }
    // Every caller, the one that started the request included, stops waiting
    // at its own deadline while the request keeps running for the scope.
    try {
      return structuredClone(await withTimeout(entry.inflight, budget));
    } catch (error) {
      // Only this caller's own timeout is a handled outcome; any other
      // rejection propagates.
      if (!isTimeoutError(error)) throw error;
      logWarn('[SettingsManager] Shared org policy wait timed out', {
        errorMessage: error.message,
        timeout: error.metadata?.timeout,
      });
      return { status: 'degraded' };
    }
  }
}

const localOwner = new SharedOrgPolicyOwner();

let installedOwner: OrgPolicyOwner | null = null;

/** The owner every manager in this process loads shared org policy through. */
export function getOrgPolicyOwner(): OrgPolicyOwner {
  return installedOwner ?? localOwner;
}

/**
 * The turn-admission verdict for this process, given whether authoritative
 * org policy is applied. An owner that issues its own requests keeps the
 * direct contract: a degraded load is an outage to proceed through. An owner
 * that only relays a parent's policy has no policy path of its own, so a
 * degraded load there means running on defaults while claiming the parent's
 * identity; the turn stops instead. A revoked owner stops regardless of what
 * an earlier load left applied.
 */
export function assertOrgPolicyAdmission(authoritative: boolean): void {
  const { standing } = getOrgPolicyOwner();
  switch (standing) {
    case OrgPolicyStanding.Revoked:
      throw new MetaError(
        'Org policy authority was revoked; refusing to proceed without policy'
      );
    case OrgPolicyStanding.Exclusive:
      if (!authoritative) {
        throw new MetaError(
          'Parent org policy was not applied; refusing to proceed without the policy this identity is bound to'
        );
      }
      return;
    case OrgPolicyStanding.Open:
      return;
    default:
      assertNever(standing);
  }
}

/**
 * Routes this process's shared org-policy loads through `owner` (a worker
 * reusing its authenticated parent's owner). `null` restores the local owner.
 */
export function setOrgPolicyOwner(owner: OrgPolicyOwner | null): void {
  installedOwner = owner;
}

export function resetSharedOrgPolicyOwner(): void {
  installedOwner = null;
  localOwner.reset();
}
