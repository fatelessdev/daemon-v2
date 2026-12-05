/**
 * Token source resolution - dispatches to WorkOS or API key provider.
 */

import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { CredentialAvailability } from '@factory/utils/api';
import { getErrorCode } from '@factory/utils/errors';
import { sleep } from '@factory/utils/time';

import { FileLockTimeoutError } from '../../../file-lock/src';
import { getCredentialsStorage } from '../credentials/CredentialsStorage';
import { hasPersistedCredentialsSync } from '../credentials/presence';
import { TokenSourceType } from '../storage/common/enums';
import { normalizeActiveOrganizationId } from './active-organization';
import { AIRGAPPED_TOKEN } from './common/constants';
import { isTokenExpired } from './common/utils';
import { getRuntimePremCredentials } from './prem/client';
import { getCustomerPremOrigin } from './prem/config';
import { TokenRefreshError } from './workos/errors';
import { refreshWorkOSToken } from './workos/refresh';

import type { CredentialsStorage } from '../credentials/CredentialsStorage';
import type { KeyringFailureReason } from '../storage/common/enums';
import type {
  CredentialResolution,
  StoredCredentials,
  TokenWithSource,
} from '../storage/common/types';
import type { RuntimeAuthConfig } from './common/types';
import type { PremAuthSnapshot } from './prem/schemas';
import type { PremCredentialReadOptions } from './prem/types';

const ABSENT: CredentialResolution = {
  availability: CredentialAvailability.Absent,
};
const UNAVAILABLE: CredentialResolution = {
  availability: CredentialAvailability.Unavailable,
};

/** The variant of a resolution that holds a credential. */
type Present<Resolution> = Extract<
  Resolution,
  { availability: CredentialAvailability.Present }
>;

function isPresent<
  Resolution extends Pick<CredentialResolution, 'availability'>,
>(resolution: Resolution): resolution is Present<Resolution> {
  return resolution.availability === CredentialAvailability.Present;
}

/** Every present credential, so each names its selection the same way. */
function present(
  token: TokenWithSource,
  activeOrganizationId: string | null | undefined,
  prem: PremAuthSnapshot | null = null
): CredentialResolution {
  return {
    availability: CredentialAvailability.Present,
    token,
    activeOrganizationId: normalizeActiveOrganizationId(activeOrganizationId),
    prem,
  };
}

function storedWorkOS(credentials: StoredCredentials): CredentialResolution {
  return present(
    { type: TokenSourceType.WorkOS, token: credentials.access_token },
    credentials.active_organization_id
  );
}

/** The nullable readers' view of a resolution. */
function tokenOf(resolution: CredentialResolution): TokenWithSource | null {
  return resolution.availability === CredentialAvailability.Present
    ? resolution.token
    : null;
}

/**
 * The strict readers' view of a resolution: a present credential as is, a
 * sign-out as null, and a store that could not be read as the transient
 * failure it is, so a caller that requires a credential can tell being
 * offline from being logged out.
 */
export function presentOrThrowTransient<
  Resolution extends Pick<CredentialResolution, 'availability'>,
>(resolution: Resolution): Present<Resolution> | null {
  if (isPresent(resolution)) return resolution;
  if (resolution.availability === CredentialAvailability.Unavailable) {
    throw new TokenRefreshError(
      'The credential store could not be read',
      false
    );
  }
  return null;
}

const AIRGAPPED_CREDENTIAL = present(
  { type: TokenSourceType.ApiKey, token: AIRGAPPED_TOKEN },
  null
);

const TRANSIENT_RETRY_COUNT = 3;
const TRANSIENT_RETRY_BASE_DELAY_MS = 500;
/**
 * Redemptions one refresh makes before giving up on a store whose login
 * keeps being replaced underneath it.
 */
const REFRESH_REDEMPTION_LIMIT = 3;
/**
 * The refresh token that permanently failed. If load() returns the same
 * refresh token, we short-circuit to absent. If load() returns a different
 * one (file changed on disk, detected via mtime), we try again.
 */
let deadRefreshToken: string | null = null;

/**
 * A redemption of the stored refresh token: a refresh of the login, or a
 * switch of the login to another organization.
 */
type Redemption =
  | { kind: 'refresh'; result: Promise<CredentialResolution> }
  | { kind: 'switch'; result: Promise<StoredCredentials> };

/**
 * The redemption at the tail of the queue. WorkOS ends the whole session
 * when one refresh token is redeemed twice ("Session has already ended."),
 * and every redemption rotates the stored token, so redemptions run one at
 * a time and each reads the login the previous one left in the store. A
 * refresh that only wants the login current is shared by every caller
 * waiting for the same thing; a switch answers its own caller alone.
 */
let lastRedemption: Redemption | null = null;

function enqueueRedemption<T>(
  redeem: () => Promise<T>,
  describe: (result: Promise<T>) => Redemption
): Promise<T> {
  const previous: Promise<unknown> =
    lastRedemption?.result ?? Promise.resolve();
  // The previous redemption's failure is its own callers' business.
  const result = previous.then(redeem, redeem);
  const redemption = describe(result);
  lastRedemption = redemption;
  const leave = (): void => {
    if (lastRedemption === redemption) lastRedemption = null;
  };
  void result.then(leave, leave);
  return result;
}

/**
 * WorkOS token source for processes that cannot read the on-disk auth store,
 * such as a sealed whole-process sandbox child. Answers with the token and
 * the organization selected for it from one login, or null when signed out.
 */
type ExternalWorkOSTokenProvider = () => Promise<{
  token: string;
  activeOrganizationId: string | null;
} | null>;

let externalWorkOSTokenProvider: ExternalWorkOSTokenProvider | null = null;

export function setExternalWorkOSTokenProvider(
  provider: ExternalWorkOSTokenProvider | null
): void {
  externalWorkOSTokenProvider = provider;
}

/**
 * Whether any authentication source is configured, without reading,
 * decrypting, refreshing, or validating its token.
 *
 * This is deliberately conservative: a configured-but-rejected source still
 * returns true so policy-sensitive consumers fail closed. False means there
 * is no principal and therefore no organization policy to authorize against.
 * Keep its source list aligned with {@link getTokenWithSource}.
 */
export function hasConfiguredTokenSourceSync(
  config: RuntimeAuthConfig
): boolean {
  if (config.airgapEnabled) return true;
  // A selected customer authority must never be mistaken for an anonymous
  // Factory context, including when its credential store is absent.
  if (getCustomerPremOrigin(config)) return true;
  return (
    Boolean(config.apiKey?.trim()) ||
    externalWorkOSTokenProvider !== null ||
    hasPersistedCredentialsSync()
  );
}

/**
 * Why the OS key store was unusable in this process, or null. After a
 * successful new login, a reason means the login was saved to disk instead.
 */
export function getSecureStorageFailure(
  config: Pick<RuntimeAuthConfig, 'disableKeyring'>
): KeyringFailureReason | null {
  return getCredentialsStorage({
    disableKeyring: config.disableKeyring,
  }).getSecureStorageFailure();
}

function getCause(error: unknown): unknown {
  return error instanceof Error ? error.cause : undefined;
}

/**
 * Being unable to reach WorkOS (or the credential supervisor that fronts it)
 * is not being logged out, but the null-returning token APIs keep reporting
 * no token for it.
 */
export function nullOnTransientRefreshFailure(error: unknown): null {
  if (error instanceof TokenRefreshError) return null;
  throw error;
}

/**
 * Classify a storage read that found no login. storage.load() reports an
 * unusable key store as "no credentials", so a login still on disk is one
 * that cannot be read right now; only an empty disk is a sign-out. The
 * presence check follows the read it classifies, so a login written between
 * the two is reported unavailable at worst, never absent.
 */
function missingStoredLogin(): CredentialResolution {
  return hasPersistedCredentialsSync() ? UNAVAILABLE : ABSENT;
}

/**
 * The credential read behind {@link getTokenWithSource}: no refresh, and
 * rejecting with the external provider's TokenRefreshError so the strict
 * readers can tell a supervisor that could not answer from one that answered
 * "signed out".
 *
 * `readOnly` also keeps the customer owner from refreshing or locking its
 * store, and reports the external provider unavailable, because its
 * supervisor may refresh to answer.
 */
async function readCredential(
  config: RuntimeAuthConfig,
  { readOnly = false }: PremCredentialReadOptions = {}
): Promise<CredentialResolution> {
  if (config.airgapEnabled) {
    return AIRGAPPED_CREDENTIAL;
  }

  // 1. A configured API key overrides any stored WorkOS session. The key
  // names no organization of its own.
  const apiKey = config.apiKey?.trim();
  if (apiKey) {
    return present({ type: TokenSourceType.ApiKey, token: apiKey }, null);
  }

  // The customer owner answers for itself; its sign-out is never
  // reinterpreted through Factory storage.
  if (getCustomerPremOrigin(config)) {
    const credentials = await getRuntimePremCredentials(config, { readOnly });
    return credentials
      ? present(
          { type: TokenSourceType.Prem, token: credentials.accessToken },
          credentials.activeOrganizationId,
          credentials
        )
      : ABSENT;
  }

  // 2. An external provider replaces storage when auth files are unreadable.
  if (externalWorkOSTokenProvider) {
    if (readOnly) return UNAVAILABLE;
    const brokered = await externalWorkOSTokenProvider();
    return brokered
      ? present(
          { type: TokenSourceType.WorkOS, token: brokered.token },
          brokered.activeOrganizationId
        )
      : ABSENT;
  }

  // 3. Load WorkOS credentials from storage (mtime-cached — returns fresh
  // data if the file changed on disk).
  const storage = getCredentialsStorage({
    disableKeyring: config.disableKeyring,
  });
  // A read that may change state also retries saving a redemption the
  // credential file refused, so other processes find it there.
  if (!readOnly) void storage.flushPendingCommit();
  const credentials = await storage.load();

  if (credentials) {
    // A peek cannot refresh, so it reports the rejection a refresh in this
    // process already received instead of an expired login as present.
    if (
      readOnly &&
      credentials.refresh_token === deadRefreshToken &&
      isTokenExpired(credentials.access_token)
    ) {
      return ABSENT;
    }
    return storedWorkOS(credentials);
  }

  logWarn(
    'No authentication credentials available (storage empty, no API key)'
  );
  return missingStoredLogin();
}

/**
 * Whether {@link readCredential} reaches the on-disk WorkOS login: the one
 * source whose null can mean an unreadable store rather than a sign-out, and
 * the only one a local refresh can renew.
 */
function readsStoredWorkOSLogin(config: RuntimeAuthConfig): boolean {
  return (
    !config.airgapEnabled &&
    !config.apiKey?.trim() &&
    !getCustomerPremOrigin(config) &&
    externalWorkOSTokenProvider === null
  );
}

/**
 * Whether {@link readCredential} reaches the selected customer deployment's
 * record: nothing configured answers ahead of it.
 */
export function readsCustomerDeploymentRecord(
  config: RuntimeAuthConfig
): boolean {
  return (
    !config.airgapEnabled &&
    !config.apiKey?.trim() &&
    getCustomerPremOrigin(config) !== undefined
  );
}

/**
 * The credential {@link getTokenWithSource} reads, naming what its null folds
 * together: a sign-out is absent, while a stored login that cannot be read
 * or an external provider that could not answer is unavailable.
 */
export function resolveUnrefreshedCredential(
  config: RuntimeAuthConfig
): Promise<CredentialResolution> {
  return readCredential(config).catch((error: unknown) => {
    if (error instanceof TokenRefreshError) {
      return error.permanent ? ABSENT : UNAVAILABLE;
    }
    throw error;
  });
}

/**
 * Get the current authentication token with its source. Factory credentials are
 * read without refresh; customer credentials come from a fresh coherent snapshot.
 *
 * Priority:
 * 1. FACTORY_API_KEY env var -> api-key (overrides any stored WorkOS session)
 * 2. External WorkOS token provider, when installed -> workos
 * 3. auth.v2.<keysource> file -> workos (returns as-is, even if expired)
 *
 * A configured FACTORY_API_KEY always wins (CLI-135): it is how users expect an
 * explicit env-var override to behave, and it stops a stored WorkOS session
 * that later expires from shadowing the durable key and stranding a computer.
 *
 * The customer branch may refresh through its trusted credential owner and
 * never decodes a customer token as a WorkOS identity.
 *
 * @returns Token with source type, or null if not authenticated or the
 *   external provider could not resolve one right now
 */
export function getTokenWithSource(
  config: RuntimeAuthConfig
): Promise<TokenWithSource | null> {
  return resolveUnrefreshedCredential(config).then(tokenOf);
}

/**
 * The credential as it stands, read without refreshing, locking, or asking a
 * supervisor, so a status reader never changes what it reports. An expired
 * Factory login is still present; a credential that cannot be read this way
 * is unavailable.
 */
export function peekCredential(
  config: RuntimeAuthConfig
): Promise<CredentialResolution> {
  return readCredential(config, { readOnly: true }).catch((error: unknown) => {
    logWarn('Credential could not be read without refreshing it', {
      cause: error,
    });
    return UNAVAILABLE;
  });
}

/**
 * Redeem one refresh token, retrying transient failures with backoff.
 * Returns the failure instead of throwing it so the caller reconciles every
 * outcome against the store the same way.
 */
async function redeemRefreshToken(
  refreshToken: string,
  config: RuntimeAuthConfig
): Promise<StoredCredentials | TokenRefreshError> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await refreshWorkOSToken(refreshToken, undefined, config);
    } catch (error) {
      if (error instanceof TokenRefreshError && error.permanent) {
        logWarn('WorkOS token refresh failed permanently', {
          cause: error,
          reason: 'session_expired_or_token_revoked',
        });
        return error;
      }

      const fetchError = getCause(error);
      logWarn('WorkOS token refresh failed transiently', {
        error,
        attempt,
        count: TRANSIENT_RETRY_COUNT,
        // Runtimes differ on whether the transport code sits on the fetch
        // error itself or on its cause.
        errnoCode:
          getErrorCode(fetchError) ?? getErrorCode(getCause(fetchError)),
      });

      if (attempt === TRANSIENT_RETRY_COUNT) {
        // Only a permanent rejection may end as absent; anything else that
        // outlasted the retries (the refresh classifies its own transport
        // failures, so this is the credential store) is still retryable.
        return error instanceof TokenRefreshError
          ? error
          : new TokenRefreshError('WorkOS token refresh failed', false, {
              cause: error,
            });
      }
      await sleep(TRANSIENT_RETRY_BASE_DELAY_MS * attempt);
    }
  }
}

/** How a redemption's commit ended. */
type RedemptionCommit =
  | { status: 'applied'; credentials: StoredCredentials }
  | { status: 'rejected' | 'unavailable' | 'failed'; cause?: unknown };

/**
 * Commit a redemption of `redeemedLogin`, the login as loaded, while it
 * still owns the store; `build` makes the stored value from the current
 * one. WorkOS has already rotated that login's refresh token, so a
 * redemption the store did not take is held for this process's reads (see
 * {@link CredentialsStorage.keepUnsavedCommit}) until it can be saved,
 * never dropped for the spent token to be redeemed again.
 */
async function commitRedemption(
  storage: CredentialsStorage,
  redeemedLogin: StoredCredentials,
  build: (current: StoredCredentials) => StoredCredentials,
  refreshContext?: ReturnType<CredentialsStorage['getRefreshContext']>
): Promise<RedemptionCommit> {
  let committed = build(redeemedLogin);
  let commit: RedemptionCommit;
  try {
    const status = await storage.updateCredentials(
      (current) => {
        if (current.refresh_token !== redeemedLogin.refresh_token) {
          return undefined;
        }
        committed = build(current);
        return committed;
      },
      refreshContext === undefined
        ? undefined
        : { refreshContextOverride: refreshContext ?? undefined }
    );
    commit =
      status === 'applied' ? { status, credentials: committed } : { status };
  } catch (error) {
    logWarn('Saving the redeemed WorkOS login failed', { cause: error });
    commit = { status: 'failed', cause: error };
  }
  if (commit.status !== 'applied') {
    storage.keepUnsavedCommit(redeemedLogin.refresh_token, committed);
  }
  return commit;
}

/**
 * Run a redemption under the store's cross-process refresh lock. Another
 * process keeping the lock past its wait is a transient failure: the login
 * is still there, and that process is most likely refreshing it. So is a
 * lock the filesystem refused before the redemption began (a scanner or an
 * ACL on the lock directory): nothing was redeemed.
 */
async function withRefreshLock<T>(
  storage: CredentialsStorage,
  redeem: () => Promise<T>
): Promise<T> {
  let redeeming = false;
  try {
    return await storage.withRefreshLock(() => {
      redeeming = true;
      return redeem();
    });
  } catch (error) {
    if (error instanceof FileLockTimeoutError) {
      throw new TokenRefreshError(
        'Another process kept the WorkOS login refresh',
        false,
        { cause: error }
      );
    }
    const errnoCode = getErrorCode(error);
    if (!redeeming && errnoCode !== undefined) {
      throw new TokenRefreshError(
        'The WorkOS login refresh lock could not be taken',
        false,
        { cause: error, errnoCode }
      );
    }
    throw error;
  }
}

async function refreshStoredWorkOSTokenLocked(
  storage: CredentialsStorage,
  config: RuntimeAuthConfig,
  force: boolean
): Promise<CredentialResolution> {
  // The login WorkOS last failed to redeem, with that failure.
  let failure: { refreshToken: string; error: TokenRefreshError } | null = null;

  for (let redemptions = 0; ; redemptions++) {
    // A redemption the store did not take is held by the storage, so this
    // reads it rather than the spent login it replaced.
    const stored = await storage.load();
    if (!stored) {
      return missingStoredLogin();
    }

    // Short-circuit if this refresh token already failed permanently
    if (deadRefreshToken && stored.refresh_token === deadRefreshToken) {
      return ABSENT;
    }

    // Nothing replaced the login WorkOS failed to redeem, so that failure
    // is the answer.
    if (failure && stored.refresh_token === failure.refreshToken) {
      throw failure.error;
    }
    if ((redemptions > 0 || !force) && !isTokenExpired(stored.access_token)) {
      return storedWorkOS(stored);
    }
    if (redemptions === REFRESH_REDEMPTION_LIMIT) {
      logWarn('WorkOS token refresh gave up: the stored login kept changing');
      return UNAVAILABLE;
    }

    // Capture the selected backend BEFORE refresh starts.
    // This prevents a race where /login changes the storage state mid-refresh,
    // causing refreshed credentials to be written to the wrong file.
    const refreshContext = storage.getRefreshContext();

    logInfo('Refreshing WorkOS access token');
    const redeemed = await redeemRefreshToken(stored.refresh_token, config);
    if (redeemed instanceof TokenRefreshError) {
      // Only the token WorkOS itself rejected is dead; the login that may
      // have replaced it in the meantime is judged on its own next round.
      if (redeemed.permanent) deadRefreshToken = stored.refresh_token;
      failure = { refreshToken: stored.refresh_token, error: redeemed };
      continue;
    }

    // Commit only while the login that was refreshed still owns the store;
    // a sign-in, sign-out, or another process's refresh that landed during
    // the round trip is the newer session and must not be overwritten. The
    // org and its whoami answer are taken from the store at commit time: an
    // org switch during the refresh keeps the login and must survive it,
    // and the whoami resolved for that org stays valid, so dropping it
    // would make the next process wait on whoami again. A redemption the
    // store did not take is held, and the next round answers with it.
    const commit = await commitRedemption(
      storage,
      stored,
      (current) => ({
        ...redeemed,
        active_organization_id: current.active_organization_id,
        whoami: current.whoami,
      }),
      refreshContext
    );
    if (commit.status === 'applied') {
      deadRefreshToken = null;
      return storedWorkOS(commit.credentials);
    }
    logInfo('WorkOS token refresh was not committed', {
      reason: commit.status,
    });
  }
}

/**
 * One queued refresh, run under the cross-process refresh lock so the store
 * is read only once no other process can be redeeming its token. The login
 * found in the store is redeemed and committed while it still owns the
 * store; whatever the outcome, the store is read again, and a login that
 * replaced the redeemed one in the meantime is continued under instead:
 * returned if fresh, refreshed if expired, absent if dead, and classified by
 * {@link missingStoredLogin} if gone.
 *
 * `force` redeems the login found first even if its token is fresh;
 * otherwise a fresh token is returned as is, which is what a refresh queued
 * behind an organization switch, or behind another process's refresh, finds.
 */
function refreshStoredWorkOSTokenOnce(
  config: RuntimeAuthConfig,
  force: boolean
): Promise<CredentialResolution> {
  const storage = getCredentialsStorage({
    disableKeyring: config.disableKeyring,
  });
  return withRefreshLock(storage, () =>
    refreshStoredWorkOSTokenLocked(storage, config, force)
  );
}

/**
 * Refresh the stored WorkOS session from disk, through the redemption queue.
 *
 * Shared by the expired-token path in getFreshTokenWithSource and the
 * force-refresh entrypoint below. Owns the retry/backoff, permanent-failure
 * dead-token short-circuit, refresh-context capture, ownership-checked
 * commit, active-organization preservation, and the reconciliation with a
 * login that replaced the refreshed one, so those concerns live in exactly
 * one place.
 *
 * A caller that does not force joins the queued refresh, if any; a forced
 * refresh queues its own redemption so that it is never satisfied by a
 * refresh that found the login fresh.
 *
 * @returns the refreshed WorkOS token, or the login that replaced it during
 *   the refresh; absent if there is nothing to refresh or the refresh failed
 *   permanently; unavailable if the store cannot be read or its login kept
 *   changing
 * @throws TokenRefreshError when every attempt failed transiently
 */
function refreshStoredWorkOSToken(
  config: RuntimeAuthConfig,
  { force = false } = {}
): Promise<CredentialResolution> {
  if (!force && lastRedemption?.kind === 'refresh') {
    return lastRedemption.result;
  }
  return enqueueRedemption(
    () => refreshStoredWorkOSTokenOnce(config, force),
    (result) => ({ kind: 'refresh', result })
  );
}

async function switchStoredWorkOSOrganizationLocked(
  storage: CredentialsStorage,
  organizationId: string,
  config?: RuntimeAuthConfig
): Promise<StoredCredentials> {
  const stored = await storage.load();
  if (!stored?.refresh_token) {
    throw new MetaError('No refresh token available for organization switch');
  }

  const switched = await refreshWorkOSToken(
    stored.refresh_token,
    organizationId,
    config
  );

  // Commit only while the login that asked for the switch still owns the
  // store; a sign-in, sign-out, or refresh that landed during the round trip
  // is the newer session and must not be overwritten or resurrected. A
  // switch the store did not take is held whole, its organization cleared
  // as on any switch, so the new organization's token is never read under
  // the old one's selection or routing.
  const commit = await commitRedemption(storage, stored, () => ({
    ...switched,
    // `organizationId` is a WorkOS org ID for token scoping, while
    // `active_organization_id` stores the Firestore org ID used by
    // X-Factory-Org-Id. Clear it until whoami resolves the Firestore org.
    active_organization_id: null,
  }));
  if (commit.status === 'failed') {
    throw new MetaError('The organization switch could not be saved', {
      cause: commit.cause,
    });
  }
  if (commit.status !== 'applied') {
    throw new MetaError(
      'Organization switch superseded by a newer stored session',
      { reason: commit.status }
    );
  }
  return switched;
}

function switchStoredWorkOSOrganizationOnce(
  organizationId: string,
  config?: RuntimeAuthConfig
): Promise<StoredCredentials> {
  const storage = getCredentialsStorage({
    disableKeyring: config?.disableKeyring,
  });
  return withRefreshLock(storage, () =>
    switchStoredWorkOSOrganizationLocked(storage, organizationId, config)
  );
}

/**
 * Redeem the stored WorkOS login for a token scoped to `organizationId`,
 * through the redemption queue, and commit it while that login still owns
 * the store. An in-flight refresh finishes first, and the switch redeems the
 * login it rotated to; a refresh asked for during the switch runs after it.
 *
 * @returns the switched credentials, as stored
 * @throws MetaError when there is no stored login, or the login that asked
 *   for the switch was replaced or signed out while the switch was in flight
 * @throws TokenRefreshError when WorkOS rejected the switch or could not be
 *   reached
 */
export function switchStoredWorkOSOrganization(
  organizationId: string,
  config?: RuntimeAuthConfig
): Promise<StoredCredentials> {
  return enqueueRedemption(
    () => switchStoredWorkOSOrganizationOnce(organizationId, config),
    (result) => ({ kind: 'switch', result })
  );
}

/**
 * The credential behind {@link getFreshTokenWithSource}: an expired stored
 * WorkOS login is refreshed first. Rejects with the TokenRefreshError when
 * that refresh, or the credential supervisor, failed transiently.
 */
async function resolveFreshCredential(
  config: RuntimeAuthConfig
): Promise<CredentialResolution> {
  const resolution = await readCredential(config);
  if (resolution.availability !== CredentialAvailability.Present) {
    return resolution;
  }
  const { token } = resolution;

  // API keys are always valid - no refresh needed
  if (token.type !== TokenSourceType.WorkOS || !isTokenExpired(token.token)) {
    return resolution;
  }

  // Provider-backed callers cannot fall through to local storage refresh.
  if (externalWorkOSTokenProvider) {
    logWarn('External WorkOS token provider returned an expired token');
    return ABSENT;
  }

  return refreshStoredWorkOSToken(config);
}

/**
 * Same as getFreshTokenWithSource(), but rejects with the TokenRefreshError
 * when an expired session could not be refreshed because WorkOS was
 * unreachable or failing, the credential supervisor could not answer, or the
 * store could not be read, so callers that require a token can tell being
 * offline from being logged out.
 */
export function getFreshTokenWithSourceOrThrowTransient(
  config: RuntimeAuthConfig
): Promise<TokenWithSource | null> {
  return resolveFreshCredential(config).then(
    (resolution) => presentOrThrowTransient(resolution)?.token ?? null
  );
}

/**
 * Get a fresh (non-expired) authentication token with its source.
 *
 * Same as getTokenWithSource() but auto-refreshes expired WorkOS tokens.
 * Use this when you need a valid token for API calls.
 *
 * Refresh behavior:
 * - Transient failures (5xx, network): retries up to 3 times with backoff
 * - Permanent failures (400/401): remembers the failed refresh token,
 *   short-circuits future calls until credentials change on disk
 *
 * A configured FACTORY_API_KEY takes priority over WorkOS (see
 * getTokenWithSource), so the refresh path below only runs when no API key is
 * set; an expired session that cannot be refreshed resolves to null.
 *
 * @returns Token with source type, or null if not authenticated or WorkOS
 *   could not be reached to refresh it
 */
export function getFreshTokenWithSource(
  config: RuntimeAuthConfig
): Promise<TokenWithSource | null> {
  return resolveFreshCredential(config).then(
    tokenOf,
    nullOnTransientRefreshFailure
  );
}

/**
 * Resolve the credential for a reader that decides before sending a request,
 * naming the outcome the nullable token readers fold into null. Resolves the
 * token the way getFreshTokenWithSource does, through the shared in-flight
 * refresh, so a header read that follows reuses the result.
 */
export async function resolveCredential(
  config: RuntimeAuthConfig
): Promise<CredentialResolution> {
  if (!hasConfiguredTokenSourceSync(config)) {
    return ABSENT;
  }
  try {
    return await resolveFreshCredential(config);
  } catch (error) {
    // The refresh path already logs its own transient failures.
    if (!(error instanceof TokenRefreshError)) {
      logWarn('Credential store could not be read', { cause: error });
    }
    return UNAVAILABLE;
  }
}

/**
 * {@link resolveCredential}'s verdict without the token, for readers that
 * would rather skip a request known to be unauthenticated than let the server
 * classify it.
 */
export async function getCredentialAvailability(
  config: RuntimeAuthConfig
): Promise<CredentialAvailability> {
  return (await resolveCredential(config)).availability;
}

/**
 * Force-refresh the stored WorkOS token regardless of expiry.
 *
 * A WorkOS access token freezes the user's organization memberships (the JWT
 * `roles` claim) at issuance. The CLI otherwise only refreshes on expiry, so a
 * user added to a new organization would not see it until the token expired or
 * they logged out and back in. Forcing a refresh re-reads current memberships,
 * mirroring how the web session keeps `/me` fresh.
 *
 * Reuses refreshStoredWorkOSToken, so retry/backoff, dead-token handling and
 * active-organization preservation are inherited, and the login current when
 * the queued redemption runs is redeemed even if its token is fresh. The user
 * cache is keyed by token hash, so the next getCachedUser read decodes the new
 * JWT automatically — no explicit cache clear needed.
 *
 * No-op (returns false) when there is no refreshable WorkOS session: airgap, a
 * configured FACTORY_API_KEY (its org comes from the key), a provider-backed
 * session, or no stored login.
 *
 * @returns true if a current token is stored: the refreshed one, or the login
 *   that replaced it during the refresh; false if there was nothing to do
 */
export async function forceRefreshWorkOSToken(
  config: RuntimeAuthConfig
): Promise<boolean> {
  if (!readsStoredWorkOSLogin(config)) return false;

  const refreshed = await refreshStoredWorkOSToken(config, {
    force: true,
  }).catch(nullOnTransientRefreshFailure);
  return refreshed?.availability === CredentialAvailability.Present;
}
