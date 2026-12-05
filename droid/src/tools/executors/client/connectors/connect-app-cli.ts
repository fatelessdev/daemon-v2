import { setTimeout as delay } from 'node:timers/promises';

import { z } from 'zod';

import { ToolExecutionErrorType } from '@factory/common/session';
import { connectAppSchema } from '@factory/droid-core/tools/definitions/connectors';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { ACTIVE_ORGANIZATION_HEADER } from '@factory/droid-sdk-core/protocol/droid';
import { SupportedLocale } from '@factory/i18n';
import { logWarn } from '@factory/logging';
import { type FetchError, ToolAbortError } from '@factory/logging/errors';
import { CredentialAvailability } from '@factory/utils/api';
import {
  CONNECT_APP_RATE_LIMITED_USER_NOTICE,
  type ConnectorRateLimitScope,
  connectorRateLimitScopeOf,
  connectorRateLimitWaitSeconds,
  normalizeConnectorSlug,
  parseStrictRetryAfterMs,
} from '@factory/utils/connectors';
import {
  isTimeoutError,
  raceWithAbort,
  withTimeout,
} from '@factory/utils/function';

import { getConnectorApiConfig, getConnectorDevApiKey } from '@/api/config';
import { getI18n, loadUserLocale } from '@/i18n';
import { getSettingsService } from '@/services/SettingsService';
import { fetchConnectorToolsCatalog } from '@/tools/executors/client/connectors/client';
import {
  authenticateConnector,
  connectorAttributionOptions,
  isConnectorRateLimitError,
  rateLimitCodeOf,
  throwIfConnectorAbort,
} from '@/tools/executors/client/connectors/connector-call';
import {
  markConnectorToolsSelection,
  seedConnectorToolsCache,
} from '@/tools/executors/client/connectors/connector-tools-selection';
import {
  CONNECT_APP_LISTING_RETRY_MAX_SECONDS,
  CONNECTOR_TOOLS_REQUEST_TIMEOUT_MS,
} from '@/tools/executors/client/connectors/constants';
import {
  ConnectorListingRetryTimeoutError,
  ConnectorToolsResponseError,
} from '@/tools/executors/client/connectors/errors';
import {
  formatConnectableAppsList,
  formatConnectorRateLimited,
} from '@/tools/executors/client/connectors/format';
import { readConnectorToolsScope } from '@/tools/executors/client/connectors/scope';
import type { ConnectorToolsScopeIdentity } from '@/tools/executors/client/connectors/types';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type { ConnectorTool } from '@factory/common/api/connectors';
import type { FactoryApiConfig } from '@factory/droid-core/api/types';

function unexpectedResponseFeedback(): DraftToolFeedback<string> {
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType: ToolExecutionErrorType.ExternalAPIError,
    llmError: 'Unexpected response shape from the connectors API.',
    userError: 'Failed to connect app',
  };
}

/**
 * The language a notice for the user is written in. The worker's i18n starts
 * in English and never follows the user's choice, and the TUI shows this text
 * as written.
 */
function userLocale(): Promise<SupportedLocale> {
  return loadUserLocale(getSettingsService().getLanguagePreference());
}

/**
 * The rate-limit notice is written in English, which every CLI process has
 * loaded: the TUI recognizes it whatever languages it has loaded and shows it
 * in its own. `retryAfterSeconds` is as {@link formatConnectorRateLimited}
 * takes it.
 */
function rateLimitedFeedback(
  scope: ConnectorRateLimitScope,
  retryAfterSeconds: number | null
): DraftToolFeedback<string> {
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType: ToolExecutionErrorType.ExternalAPIError,
    llmError: formatConnectorRateLimited({
      scope,
      retryAfterSeconds,
      sent: true,
    }),
    userError: CONNECT_APP_RATE_LIMITED_USER_NOTICE,
  };
}

function rateLimitScopeOf(error: FetchError): ConnectorRateLimitScope {
  return connectorRateLimitScopeOf(rateLimitCodeOf(error));
}

/** Where one listing's requests go and whom they speak for. */
interface ListingScope {
  /**
   * The stored login, read while the requests are in flight. Null when it
   * could not be read, or named another credential or organization than the
   * requests bear. Never rejects.
   */
  identity: Promise<ConnectorToolsScopeIdentity | null>;
  api: FactoryApiConfig;
  /**
   * Whether `api` sends every request with one base URL and one set of
   * headers. When it does not, each request is formed as it is sent, and the
   * two flavors may answer for different organizations.
   */
  pinned: boolean;
}

function sameCredentialHeaders(
  a: Record<string, string>,
  b: Record<string, string>
): boolean {
  const left = new Headers(a);
  const right = new Headers(b);
  return ['authorization', ACTIVE_ORGANIZATION_HEADER].every(
    (name) => left.get(name) === right.get(name)
  );
}

/**
 * How many times a listing forms its scope while the region keeps moving
 * under it, before it forms each request as it is sent instead.
 */
const LISTING_SCOPE_ATTEMPTS = 3;

/**
 * One listing's scope, formed once for both flavors and their retries, so
 * another process switching the stored login or organization while a 429 is
 * waited out cannot make the two flavors answer for different principals.
 * The base URL and headers are formed as every connector request forms them,
 * in the same order: resolving the region and reading the token can repair a
 * stale stored organization (`/whoami` resolving another one), and the
 * organization header is read after them. The region follows the credential,
 * so it is resolved again once the headers are formed: a switch landing
 * between the two reads would pair one organization's headers with another's
 * regional host, and the scope is formed afresh instead. Should the region
 * keep moving, each request is formed as it is sent, as before, no identity
 * is named, and the scope is not pinned. The stored login is read for the
 * identity once the headers are formed, and names the listing only when it
 * bears the same credential and organization as those headers. That read is
 * not awaited here: confirming an API key's identity can take a request of
 * its own, which the listings do not wait for.
 */
async function readListingScope(
  signal: AbortSignal | undefined
): Promise<ListingScope> {
  const devApiKey = getConnectorDevApiKey();
  const config = getConnectorApiConfig({ devApiKey });
  const { getBaseUrl, getHeaders } = config;
  for (let attempt = 0; attempt < LISTING_SCOPE_ATTEMPTS; attempt += 1) {
    const baseUrl = getBaseUrl
      ? await raceWithAbort(getBaseUrl(), signal)
      : undefined;
    const headers = getHeaders ? await raceWithAbort(getHeaders(), signal) : {};
    if (getBaseUrl && (await raceWithAbort(getBaseUrl(), signal)) !== baseUrl) {
      continue;
    }
    const api: FactoryApiConfig = { ...config };
    if (baseUrl !== undefined) {
      api.getBaseUrl = () => Promise.resolve(baseUrl);
    }
    if (getHeaders) {
      api.getHeaders = () => Promise.resolve(headers);
    }
    // A header value `Headers` rejects makes the comparison throw; like a
    // failed read, that leaves the listing unnamed rather than rejecting.
    const identity = readConnectorToolsScope()
      .then((reading) =>
        reading !== null &&
        reading.identity.devApiKey === devApiKey &&
        sameCredentialHeaders(reading.headers, headers)
          ? reading.identity
          : null
      )
      .catch(() => {
        logWarn('[ConnectApp] Could not verify the listing identity', {
          reason: 'identity_comparison_failed',
        });
        return null;
      });
    return { identity, api, pinned: true };
  }
  return { identity: Promise.resolve(null), api: config, pinned: false };
}

/**
 * Whether the stored login still names `identity`. A listing answered for a
 * login or organization that has since been switched away from describes
 * another principal's connections than the catalog now serves.
 */
async function storedLoginStillNames(
  identity: ConnectorToolsScopeIdentity
): Promise<boolean> {
  const current = await readConnectorToolsScope(identity);
  return current?.identity.key === identity.key;
}

/** One listing flavor's answer. */
interface ListingAnswer {
  tools: ConnectorTool[];
  /**
   * False when the backend marked the answer uncacheable: a connector whose
   * listing failed can be missing from it.
   */
  cacheable: boolean;
  /**
   * This agent's catalog selection, marked as the request that answered was
   * sent: a retry reports the connections as they stood when it was resent,
   * not when the attempt it replaces was refused.
   */
  dispatched: ReturnType<typeof markConnectorToolsSelection>;
}

/**
 * Seeds the shared catalog with the authenticated listing's answer once the
 * stored login has been read. A listing that named no identity, or whose
 * login or organization has been switched away from since, is not this
 * catalog's to seed, nor is one `mayLand` refuses once the login is read.
 * Never rejects: the seed may land after the call has answered.
 */
async function seedListing(
  identity: ListingScope['identity'],
  answer: ListingAnswer,
  mayLand: () => boolean
): Promise<void> {
  try {
    const named = await identity;
    if (named !== null && (await storedLoginStillNames(named)) && mayLand()) {
      seedConnectorToolsCache(
        answer.tools,
        named.backend,
        answer.dispatched,
        answer.cacheable
      );
    }
  } catch (error) {
    logWarn('[ConnectApp] Failed to seed the connector catalog', {
      errorMessage: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}

/**
 * One `tools/list` flavor, sent again once after a 429 whose Retry-After is
 * short enough to wait out inside the call. Both attempts go to `scope`. The
 * retry must answer by `deadline` (a `performance.now()` time, which a
 * wall-clock adjustment does not move): a wait that would end past it is not
 * taken, and the 429 is thrown for the caller to report, as for a longer
 * window or a second 429. A resent request still running at the deadline is
 * abandoned with {@link ConnectorListingRetryTimeoutError}.
 */
async function fetchListing(
  authenticatedOnly: boolean,
  signal: AbortSignal,
  scope: { api: FactoryApiConfig },
  deadline: number
): Promise<ListingAnswer> {
  const send = async (attemptSignal: AbortSignal): Promise<ListingAnswer> => {
    const dispatched = markConnectorToolsSelection();
    const { tools, cacheable } = await fetchConnectorToolsCatalog(
      authenticatedOnly,
      { signal: attemptSignal, scope }
    );
    return { tools, cacheable: cacheable !== false, dispatched };
  };
  try {
    return await send(signal);
  } catch (error) {
    if (!isConnectorRateLimitError(error)) {
      throw error;
    }
    // The strict read tells a wait that is already over (`0`, a past date)
    // from a header that names none, which the window fallback is for. A
    // date's wait is rounded up to whole seconds, as the fallback rounds it,
    // so a clock running a little ahead of the server's does not retry early.
    const retryAfter = error.response.headers.get('retry-after');
    const strictWaitMs = parseStrictRetryAfterMs(retryAfter);
    const waitMs =
      strictWaitMs === undefined
        ? connectorRateLimitWaitSeconds(retryAfter) * 1000
        : Math.ceil(strictWaitMs / 1000) * 1000;
    if (
      waitMs > CONNECT_APP_LISTING_RETRY_MAX_SECONDS * 1000 ||
      performance.now() + waitMs >= deadline
    ) {
      throw error;
    }
    await delay(waitMs, undefined, { signal });
    const expired = new AbortController();
    const timer = setTimeout(
      () => expired.abort(),
      deadline - performance.now()
    );
    try {
      return await send(AbortSignal.any([signal, expired.signal]));
    } catch (retryError) {
      // Abandoned at the deadline: the rate limit is what kept the listing
      // from answering, and an "aborted" error would name the wrong cause.
      // The 429's own Retry-After has passed, so it is not thrown again.
      if (expired.signal.aborted && !signal.aborted) {
        throw new ConnectorListingRetryTimeoutError(rateLimitScopeOf(error));
      }
      throw retryError;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Connect a third-party app: with no `app` it lists every connectable app
 * (untruncated) plus what is already connected; with `app` it asks the
 * connectors backend for that app's connect link via its `authenticate_<slug>`
 * tool and returns the link to share with the user. Pairs with the unified tool
 * gateway, where connected apps' tools become first-class deferred tools.
 */
export class ConnectAppCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: z.infer<typeof connectAppSchema>
  ): AsyncGenerator<DraftToolFeedback<string>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }
    // Neither a listing retry nor the catalog seed may hold the call longer
    // than one listing request may take, counted from the call's start:
    // preparing the credential and the listing's scope can take a request of
    // its own. Past that, the unfiltered listing reports the rate limit, the
    // authenticated one leaves connection status unknown, and the seed lands
    // after the answer.
    const answerDeadline =
      performance.now() + CONNECTOR_TOOLS_REQUEST_TIMEOUT_MS;

    const { app } = parameters;

    // A dev connector key carries its own credential, and its config reports
    // no availability.
    if (
      (await getConnectorApiConfig().getCredentialAvailability?.()) ===
      CredentialAvailability.Absent
    ) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.EnvironmentStateError,
        llmError:
          'ConnectApp lists and connects apps through the Factory API, which needs a Factory login or FACTORY_API_KEY, and this session has neither.',
        userError: getI18n().t('common:connectApp.needsFactoryLogin', {
          lng: await userLocale(),
        }),
      };
      return;
    }

    try {
      if (!app || app.trim().length === 0) {
        const signal = dependencies.abortSignal;
        // Every listing request, retries included, goes to the backend in
        // effect now and speaks for the login stored now. A hook can move
        // connectors, and another process can switch the login or
        // organization, before a reply or a retry, so the requests are
        // pinned to this scope and the seed is told its backend.
        const { identity, api, pinned } = await readListingScope(signal);
        let answered = false;
        const scope = { api };
        // Only the unfiltered listing carries the `authenticate_*` connect
        // actions this listing enumerates, but it also advertises capability
        // tools for connectors that have no working credential. The
        // authenticated listing is the ground truth for what can actually be
        // called, so both are needed and are fetched together. Both are
        // settled before the call answers: one left running after the call
        // returns can still be cancelled through the call's signal, and its
        // "aborted" failure would be logged against a call that already
        // answered. Nothing is listed without the unfiltered listing, so its
        // failure cancels the authenticated one instead of waiting on it.
        // Once a listing's signal aborts it settles at once, even if its
        // request was still being prepared.
        const unfilteredFailed = new AbortController();
        const listingSignal = signal
          ? AbortSignal.any([signal, unfilteredFailed.signal])
          : unfilteredFailed.signal;
        const [listing, authenticatedListing] = await Promise.allSettled([
          fetchListing(false, listingSignal, scope, answerDeadline).catch(
            (error: unknown) => {
              unfilteredFailed.abort();
              throw error;
            }
          ),
          fetchListing(true, listingSignal, scope, answerDeadline),
        ]);
        if (listing.status === 'rejected') {
          const error: unknown = listing.reason;
          if (error instanceof ConnectorToolsResponseError) {
            yield unexpectedResponseFeedback();
            return;
          }
          if (error instanceof ConnectorListingRetryTimeoutError) {
            yield rateLimitedFeedback(error.scope, null);
            return;
          }
          if (isConnectorRateLimitError(error)) {
            yield rateLimitedFeedback(
              rateLimitScopeOf(error),
              connectorRateLimitWaitSeconds(
                error.response.headers.get('retry-after')
              )
            );
            return;
          }
          throw error;
        }
        const { tools } = listing.value;
        let authenticatedTools: ConnectorTool[] | null = null;
        // Without one pinned scope the two listings may each have answered for
        // another organization, so the authenticated one cannot tell which of
        // the unfiltered listing's apps are connected; their status is
        // reported unknown instead, and nothing is seeded.
        if (authenticatedListing.status === 'fulfilled' && pinned) {
          authenticatedTools = authenticatedListing.value.tools;
          // Seed this fresh result into the shared reminder/catalog cache so
          // the unified catalog agrees with the listing instead of serving a
          // stale pre-connect entry until its TTL expires. Only a listing
          // that answers seeds: an authenticated answer can miss a connected
          // app on a transient failure, and one no listing reports would
          // replace a working catalog unseen. A catalog requested since the
          // request that answered was sent (an app connected while a listing
          // waits out a 429) stays; one requested earlier, or from a listing
          // sent earlier, is replaced. Only the authenticated listing may be
          // seeded: the unfiltered one would register callable-looking tools
          // for unconnected apps into the model's tool catalog. The answer
          // waits for the seed, so the apps it reports as connected have their
          // tools in the catalog when the model looks them up, but only until
          // the listing's deadline: reading the stored login and checking that
          // it still names the listing can each take a request of their own.
          // Past the deadline the call answers, and the seed lands once both
          // reads settle, under the same fence. A call cancelled while its
          // seed waits on the stored login never answers, so it does not seed.
          // The tool batch can abort the signal after the call has answered,
          // which leaves a later seed standing.
          const seeding = seedListing(
            identity,
            authenticatedListing.value,
            () => answered || !signal?.aborted
          );
          await raceWithAbort(
            withTimeout(
              seeding,
              Math.max(0, answerDeadline - performance.now())
            ).catch((error: unknown) => {
              if (!isTimeoutError(error)) throw error;
            }),
            signal
          );
        } else if (
          authenticatedListing.status === 'rejected' &&
          !signal?.aborted
        ) {
          // Connectivity stays unknown rather than failing the listing: the
          // unfiltered result still answers "what can I connect?". A
          // cancelled call is not a failed listing, so it is not logged.
          const error: unknown = authenticatedListing.reason;
          logWarn('[ConnectApp] Failed to fetch authenticated app list', {
            errorMessage:
              error instanceof Error ? error.message : 'Unknown error',
          });
        }
        answered = true;
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          ...formatConnectableAppsList(tools, authenticatedTools),
        };
        return;
      }

      const outcome = await authenticateConnector(normalizeConnectorSlug(app), {
        signal: dependencies.abortSignal,
        ...connectorAttributionOptions(dependencies),
      });
      yield outcome.isError
        ? {
            type: DraftToolFeedbackType.Result,
            isError: true,
            errorType: ToolExecutionErrorType.ExternalAPIError,
            llmError: outcome.value,
            userError: 'Failed to connect app',
          }
        : {
            type: DraftToolFeedbackType.Result,
            isError: false,
            value: outcome.value,
          };
    } catch (error) {
      // A user cancellation must surface as a clean abort, not a connectors
      // API failure, matching the abort contract in sibling executors.
      throwIfConnectorAbort(error, dependencies.abortSignal);
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ExternalAPIError,
        llmError: `Error connecting app: ${errorMessage}`,
        userError: 'Failed to connect app',
      };
    }
  }
}
