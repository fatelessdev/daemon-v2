import { createHash } from 'node:crypto';

import { logException, logInfo, logWarn } from '@factory/logging';
import {
  isFetchError,
  isFetchErrorWithStatus,
  MetaError,
} from '@factory/logging/errors';
import { type FactoryApiConfig, type InitialLoad } from '@factory/utils/api';
import { assertNever, getErrorCode } from '@factory/utils/errors';
import {
  getRefusedRedirectReason,
  isAbortTimeoutError,
  isTimeoutError,
  isTransientFetchError,
  timeoutError,
  withTimeout,
} from '@factory/utils/function';

import {
  MANAGED_SETTINGS_REMOTE_TIMEOUT_MS,
  ORG_SETTINGS_SHARED_CACHE_TTL_MS,
  ORG_SETTINGS_SHARED_STALE_MS,
} from './constants';
import { OrgPolicyStanding, PrincipalMatch } from './enums';
import { getManagedSettings } from './getManagedSettings';
import { writeOrgSettingsDiskCache } from './orgSettingsDiskCache';

import type {
  OrgPolicyFetchResult,
  OrgPolicyListener,
  OrgPolicyLoadOptions,
  OrgPolicyLoadResult,
  OrgPolicyOwner,
  OrgPolicyRequestContext,
  OrgPolicyScopeEnd,
  OrgPolicySource,
} from './types';
import type { ManagedSettingsResponse } from '@factory/common/settings';

interface OrgPolicyEntry {
  /** The bearer credential the scope's requests carry, if any. */
  credential: string | undefined;
  /** The scope's last answer; its receipt age decides how a load is served. */
  result?: Extract<OrgPolicyLoadResult, { status: 'success' }>;
  inflight?: Promise<OrgPolicyLoadResult>;
  generation: number;
  /** How many successes the scope has published; the last one's number. */
  sequence: number;
  listeners: Set<OrgPolicyListener>;
}

const MAX_SHARED_ORG_POLICIES = 64;

/** The report for a context check that outlived its own bound. */
const OWNER_DEADLINE_REPORT =
  '[SettingsManager] Shared org policy load timed out';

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
 * an answer a startup root already requested for the same scope. A load made
 * under an offer is not classified once that offer's `validity` ends: an
 * answer with no standing is neither acted on nor reported, a delivered
 * failure included.
 */
export async function fetchOrgPolicy(
  request: () => Promise<ManagedSettingsResponse>,
  validity?: AbortSignal
): Promise<OrgPolicyFetchResult> {
  let response: ManagedSettingsResponse;
  try {
    response = await request();
  } catch (error) {
    if (validity?.aborted) return { status: 'degraded' };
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
    const refusedRedirect = getRefusedRedirectReason(error);
    if (refusedRedirect !== undefined) {
      // A customer deployment's request policy fails a redirect off its
      // origin rather than follow it with the credential; the deployment's
      // ingress answered with one, which the load proceeds through.
      logWarn(
        '[SettingsManager] Organization policy request refused a redirect',
        { reason: refusedRedirect }
      );
      return { status: 'degraded' };
    }
    if (isTransientFetchError(error)) {
      // A request that produced no complete response, whether this load's own
      // or one an offered startup answer failed with, is the outage the owner
      // proceeds through.
      logWarn(
        '[SettingsManager] Organization policy request failed in transport',
        {
          errorMessage: error.message,
          code: getErrorCode(error),
        }
      );
      return { status: 'degraded' };
    }
    logException(error, 'Failed to load organization settings');
    return { status: 'degraded' };
  }
  if (validity?.aborted) return { status: 'degraded' };
  if (response.success) {
    return { status: 'success', response, receivedAt: Date.now() };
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
}

/**
 * Whether an answer the owner received at `receivedAt` is still served while
 * its revalidation runs. Past this window the owner holds every load on the
 * request; a holder of a served answer measures it here so it stops running
 * on the answer when the owner stops serving it.
 */
export function withinOrgPolicyStaleWindow(receivedAt: number): boolean {
  return Date.now() - receivedAt < ORG_SETTINGS_SHARED_STALE_MS;
}

/**
 * Whether the owner serves the answer `entry` holds in place of one its
 * request has yet to deliver: to the load that starts the revalidation, to a
 * caller whose own wait ends first, and as the outcome of a revalidation that
 * degraded. The scope keeps running on it while it is inside its stale window.
 */
function servesCachedAnswer(
  entry: OrgPolicyEntry
): entry is OrgPolicyEntry & Required<Pick<OrgPolicyEntry, 'result'>> {
  return (
    entry.result !== undefined &&
    withinOrgPolicyStaleWindow(entry.result.receivedAt)
  );
}

/** The cached answer as the owner serves it past the fresh TTL: content to run on, authority withheld. */
function staleAnswer(
  entry: OrgPolicyEntry & Required<Pick<OrgPolicyEntry, 'result'>>
): OrgPolicyLoadResult {
  const { response, receivedAt } = structuredClone(entry.result);
  return { status: 'stale', response, receivedAt };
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
        generation: 0,
        sequence: 0,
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
      // The request publishes inside its own settlement, so a continuation
      // of it runs after every listener has the outcome.
      revalidation: () =>
        ownedEntry.inflight?.then(
          () => undefined,
          () => undefined
        ),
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
    this.endEntries([...this.entries.keys()], PrincipalMatch.Ended);
    // A manager whose scope ended above still follows auth changes, so this
    // reset also retires what that end left: the reload it started, or the
    // retry floor of the one it failed.
    this.deliver(this.authListeners, (listener) => listener());
  }

  onAuthChanged(listener: () => void): () => void {
    this.authListeners.add(listener);
    return () => this.authListeners.delete(listener);
  }

  invalidateCredential(credential: string): void {
    this.endEntries(
      [...this.entries]
        .filter(([, entry]) => entry.credential === credential)
        .map(([key]) => key),
      PrincipalMatch.Ended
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
    entry.inflight = undefined;
  }

  /**
   * Drops and invalidates the entries, then tells their listeners how each
   * scope ended. Every entry is retired before the first listener runs: a
   * listener announces the end to subscribers of its own, and none of them
   * may find another ending scope still served.
   */
  private endEntries(
    keys: string[],
    principal: OrgPolicyScopeEnd['principal']
  ): void {
    const ended = keys.flatMap((key) => {
      const entry = this.entries.get(key);
      return entry ? [entry] : [];
    });
    for (const key of keys) this.entries.delete(key);
    for (const entry of ended) this.invalidateEntry(entry);
    for (const entry of ended) {
      this.deliver(entry.listeners, (listener) =>
        listener({ status: 'ended', principal })
      );
    }
  }

  /**
   * Calls each listener registered when the delivery starts. A listener is
   * how one manager retires what it holds, so one that throws is logged and
   * the rest still run. Publication calls its listeners directly; a
   * synchronous exception rejects that load.
   */
  private deliver<Listener>(
    listeners: Iterable<Listener>,
    call: (listener: Listener) => void
  ): void {
    for (const listener of [...listeners]) {
      try {
        call(listener);
      } catch (error) {
        logWarn('[SettingsManager] Shared org policy listener failed', {
          cause: error,
        });
      }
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
    const cached = entry.result;
    if (
      cached &&
      Date.now() - cached.receivedAt < ORG_SETTINGS_SHARED_CACHE_TTL_MS
    ) {
      return structuredClone(cached);
    }
    const budget = Math.max(0, options.deadline - performance.now());
    const starts = entry.inflight === undefined;
    entry.inflight ??= this.revalidate(key, entry, context, options);
    if (starts && servesCachedAnswer(entry)) {
      // Serve-then-validate, for the load that starts the request only. Its
      // request cannot answer before a network round trip, so the answer
      // cannot pass this caller's own commit unseen. A load that finds the
      // request already running awaits it below, as a fresh load would: its
      // promise and the publication then carry one answer, or, once its own
      // wait ends, it has settled before the publication lands.
      // Nothing awaits the request here, so a publish failure must not
      // become an unhandled rejection.
      void entry.inflight.catch((error: unknown) => {
        logException(
          error,
          '[SettingsManager] Shared org policy revalidation failed'
        );
      });
      return staleAnswer(entry);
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
      // The caller leaves with what the scope would keep were the request to
      // degrade now: the cached answer while it is inside its window, so no
      // runtime on the scope runs on empty policy while another keeps the
      // cached content.
      return servesCachedAnswer(entry)
        ? staleAnswer(entry)
        : { status: 'degraded' };
    }
  }

  /**
   * The one request behind a scope. It belongs to the scope, not to the load
   * that started it: that load may settle at once (served stale), and the
   * request still finishes, caches, and publishes for the loads that follow.
   */
  private revalidate(
    key: string,
    entry: OrgPolicyEntry,
    context: OrgPolicyRequestContext,
    options: OrgPolicyLoadOptions
  ): Promise<OrgPolicyLoadResult> {
    const ownerGeneration = this.authGeneration;
    const entryGeneration = entry.generation;
    const { initial } = options;
    // The shared request serves every subscriber of the scope, so its
    // lifetime is its own rather than whichever caller started it.
    const requestDeadline =
      performance.now() + MANAGED_SETTINGS_REMOTE_TIMEOUT_MS;
    const remaining = (): number =>
      Math.max(0, requestDeadline - performance.now());
    // How the context check ended the scope, if it did. It is acted on where
    // the answer is adopted, behind the same guard, so a check that outlived
    // its load ends nothing.
    let scopeEnd: OrgPolicyScopeEnd['principal'] | undefined;
    // Each fetch step is bounded by what is left of that lifetime, so its
    // expiry fails that step and fetchOrgPolicy classifies it once. A bound
    // is a timer race, which a step that settles in the same turn as a bound
    // of zero, or before a late timer, still wins. A step that settles with
    // the lifetime already behind it is therefore found spent here and fails
    // as its bound would have failed it, before anything acts on what it
    // settled with: a late answer is not classified, and a late empty claim
    // starts no request.
    const withinLifetime = async <T>(step: Promise<T>): Promise<T> => {
      const settled = await step;
      if (performance.now() >= requestDeadline) {
        throw timeoutError(MANAGED_SETTINGS_REMOTE_TIMEOUT_MS);
      }
      return settled;
    };
    // getManagedSettings owns the request's bound, and its expiry aborts the
    // fetch.
    const request = (): Promise<ManagedSettingsResponse> =>
      withinLifetime(
        getManagedSettings(undefined, requestConfigFromContext(context), {
          timeoutMs: remaining(),
        })
      );
    const claimOffered = async (
      offer: InitialLoad<ManagedSettingsResponse>
    ): Promise<ManagedSettingsResponse | undefined> => {
      // Released when the shared request runs out of time, so the root that
      // offered the answer learns it has nobody left to serve.
      const claim = new AbortController();
      try {
        return await withinLifetime(
          withTimeout(offer.claim(claim.signal, context.identity), remaining())
        );
      } catch (error) {
        claim.abort(error);
        throw error;
      }
    };
    const validate = async (
      result: OrgPolicyFetchResult
    ): Promise<OrgPolicyFetchResult> => {
      const match = await options.validateContext();
      switch (match) {
        case PrincipalMatch.Same:
          return result;
        case PrincipalMatch.Ended:
          scopeEnd = match;
          return { status: 'degraded' };
        case PrincipalMatch.Unknown:
          // An identity that was not confirmed does not say whether the process
          // still holds the scope's principal. Keeping the scope keeps every
          // subscriber authoritative on that principal's policy, through a
          // success and an outage alike, and a rejection published as its
          // own also clears the disk snapshot; for a process that now holds
          // another principal, none of that is its own. So the scope ends
          // however the request ended.
          scopeEnd = match;
          logWarn(
            '[SettingsManager] Shared org policy identity could not be read',
            { outcome: result.status }
          );
          return { status: 'degraded' };
        default:
          return assertNever(match);
      }
    };
    const fetchAndValidate = async (): Promise<OrgPolicyFetchResult> => {
      const result = await fetchOrgPolicy(
        initial
          ? async () =>
              // An offer withdrawn without a request behind it, or answered
              // for another principal, leaves this load to ask on its own; a
              // failed one fails it.
              (await claimOffered(initial)) ?? (await request())
          : request,
        initial?.validity
      );
      // The context check decides whether the scope stays, however the fetch
      // ended: a degraded fetch with no cached answer to republish still
      // leaves every subscriber on the policy it committed under the scope.
      // Only a load whose offer's validity ended goes unchecked, since it
      // publishes nothing.
      if (result.status === 'degraded' && initial?.validity.aborted) {
        return result;
      }
      // The check is not a fetch step, so it gets its own bound rather than
      // what the fetch left of the shared lifetime: an answer that settles as
      // that lifetime ends would leave it no time, and the report below could
      // fire for a healthy check still pending when that timer fires. A fetch
      // that expired is checked the same way, so a stall in both holds the
      // revalidation for both bounds and reports each; every caller still
      // stops waiting at its own deadline.
      try {
        return await withTimeout(
          validate(result),
          MANAGED_SETTINGS_REMOTE_TIMEOUT_MS
        );
      } catch (error) {
        logException(error, OWNER_DEADLINE_REPORT);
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
      if (scopeEnd !== undefined) {
        // The identity this scope is keyed on is no longer the one the
        // process holds (auth replaced or withdrew it while this load was in
        // flight), or that identity was not confirmed once the request
        // ended: the scope no longer stands for an authentication the
        // process is known to hold. Ending it tells every subscriber,
        // including those that joined this load, to reload under the held
        // identity; a degraded answer alone would park them on the retry
        // floor without that identity's policy.
        this.endEntries([key], scopeEnd);
        return { status: 'degraded' } as const;
      }

      entry.inflight = undefined;
      let outcome: OrgPolicyLoadResult;
      switch (result.status) {
        case 'success': {
          const orgTier = result.response.factoryTier ?? null;
          writeOrgSettingsDiskCache({
            op: 'persist',
            cache: {
              ...context.identity,
              managedSettings: result.response.settings ?? null,
              factoryTier: orgTier,
              revision: result.response.revision ?? null,
              cachedAt: result.receivedAt,
              cmekEnabled: result.response.cmekEnabled,
              quarantinedStrictMarketplaceCount:
                result.response.quarantinedStrictMarketplaceCount ?? 0,
            },
          });
          entry.sequence += 1;
          outcome = { ...result, sequence: entry.sequence };
          entry.result = structuredClone(outcome);
          break;
        }
        case 'auth-failed':
          // The credential's rejection ends the answer it fetched at once.
          entry.result = undefined;
          outcome = result;
          break;
        case 'degraded':
          // A degraded revalidation (outage, timeout) leaves the answer in
          // place, and the scope's answer is then still the cached one, still
          // stale: the loads waiting here and every listener receive that, so
          // no runtime on the scope runs on empty policy while another keeps
          // the cached content. Authority stays withheld with it, and the
          // answer ages out of the window on its own.
          outcome = servesCachedAnswer(entry) ? staleAnswer(entry) : result;
          break;
        default:
          assertNever(result);
      }
      for (const listener of entry.listeners) {
        listener(structuredClone(outcome));
      }
      return outcome;
    });
    return load;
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
