import { createHash } from 'node:crypto';
import path from 'node:path';

import { AuthenticationError } from '@factory/logging/errors';
import {
  getActiveOrganizationId,
  getAuthIdentity,
} from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli/home';
import { getFactoryDirName } from '@factory/utils/environment/factory-dir-name';

import {
  formAuthHeaders,
  getConnectorApiConfig,
  getConnectorBackendScope,
  getConnectorCredential,
  getConnectorDevApiKey,
} from '@/api/config';
import { getRuntimeAuthConfig } from '@/environment';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import {
  fetchConnectorToolsCatalog,
  fetchConnectorToolsRevision,
} from '@/tools/executors/client/connectors/client';
import { ConnectorCatalogOwner } from '@/tools/executors/client/connectors/connector-catalog-owner';
import { resolveConnectorRequestSessionId } from '@/tools/executors/client/connectors/connector-session';
import { CONNECTOR_CATALOG_CACHE_DIRECTORY } from '@/tools/executors/client/connectors/constants';
import {
  ConnectorCatalogCacheStatus,
  ConnectorCatalogWaitOutcome,
  HostedConnectorCatalogSkipReason,
} from '@/tools/executors/client/connectors/enums';
import type {
  ConnectorCatalogTurnResolution,
  HostedConnectorCatalogPreparation,
} from '@/tools/executors/client/connectors/types';

import type {
  ConnectorTool,
  ListConnectorToolsResponse,
} from '@factory/common/api/connectors';
import type { FactoryApiConfig } from '@factory/droid-core/api/types';
import type { InitialLoad, InitialLoadPrincipal } from '@factory/utils/api';

const COLD_TURN_WAIT_MS = 2_500;
const MAX_TURN_RESOLUTIONS = 1_000;

/** The identity a catalog request resolves for, and the backend serving it. */
interface ConnectorToolsScopeIdentity {
  key: string;
  /** {@link getConnectorDevApiKey} as it stood when `key` was formed; the owner's requests bear it. */
  devApiKey: string | undefined;
  /** {@link getConnectorBackendScope} as it stood when `key` was formed. */
  backend: string;
  /** The user and organization the backend answers the catalog for. */
  principal: InitialLoadPrincipal;
  /** The Software Factory chat session the catalog request names, if any. */
  sessionId: string | undefined;
}

interface ConnectorToolsScope extends ConnectorToolsScopeIdentity {
  owner: ConnectorCatalogOwner;
  generation: number;
}

/** What one read of the stored login yields for a connector request. */
interface ConnectorToolsScopeReading {
  identity: ConnectorToolsScopeIdentity;
  /** The headers a request formed from this same read bears. */
  headers: Record<string, string>;
}

/** Tools a selection serves, with the backend whose listing they came from. */
interface SelectedConnectorTools {
  tools: ConnectorTool[];
  /** {@link getConnectorBackendScope} as it stood when the listing was requested. */
  backend: string;
}

interface ConnectorToolsTurnResolution {
  resolution: Promise<ConnectorCatalogTurnResolution>;
  settled: boolean;
  /**
   * The catalog resolution this memo started is still in flight; its bounded
   * wait can end first.
   */
  catalogInFlight: boolean;
  /**
   * Generation this memo stands under. A scope change advances it while
   * catalog work is in flight; an invalidation does not.
   */
  generation: number;
  /** Ends the turn's bounded wait now, as its bound expiring would. */
  abandon: () => void;
}

/**
 * Turn selection for one agent. Every hosted agent owns its own so one
 * session's resolution can never register tools for another session sharing
 * the daemon process; unscoped callers (TUI, direct exec) share one.
 */
interface ConnectorToolsSelection {
  /** Tools selected for the current prepared turn; null means known unavailable. */
  resolvedTools: SelectedConnectorTools | null | undefined;
  /** Scope of this agent's latest ensure; reads never go through the slot. */
  ensured: ConnectorToolsScope | null;
  pendingSelection: ConnectorToolsScope | null;
  /**
   * This agent's catalog resolution in progress. Resolves, after publishing,
   * to the tools that resolution published into this selection, or null when
   * it published nothing (unavailable, superseded, or failed).
   */
  resolution: Promise<ConnectorTool[] | null> | null;
  /**
   * The newest resolution this agent started, kept once it settles: a
   * handoff that followed an older resolution reads its answer from here even
   * when the newer one finished first and cleared its pending slot.
   */
  latestResolution: Promise<ConnectorTool[] | null> | null;
  scopeResolution: Promise<ConnectorToolsScopeReading | null> | null;
  generation: number;
  turnResolutions: Map<string, ConnectorToolsTurnResolution>;
  /**
   * Backends whose catalog an invalidation declared stale while this agent
   * was not ensured to an owner serving them; its next ensure of one refreshes
   * that owner.
   */
  staleBackends: Set<string>;
}

function createSelection(): ConnectorToolsSelection {
  return {
    resolvedTools: undefined,
    ensured: null,
    pendingSelection: null,
    resolution: null,
    latestResolution: null,
    scopeResolution: null,
    generation: 0,
    turnResolutions: new Map(),
    staleBackends: new Set(),
  };
}

function resetSelection(
  selection: ConnectorToolsSelection,
  resolvedTools: SelectedConnectorTools | null | undefined
): void {
  selection.generation += 1;
  selection.resolvedTools = resolvedTools;
  selection.pendingSelection = null;
}

/** A catalog owner alive in this process and the selections ensured to it. */
interface CatalogOwnerEntry {
  owner: ConnectorCatalogOwner;
  holders: Set<ConnectorToolsSelection>;
}

/**
 * The catalog owners alive, keyed by the scope each was built for. An owner
 * lives while a selection holds it: every agent ensured to the same scope
 * shares one owner, and an agent moving to another scope releases, never
 * retires, the owner it leaves, so a listing it still serves for another
 * agent completes. An owner is dropped when its last holder leaves, when a
 * reply fence finds it keyed to another principal than its request named, or
 * when the process closes; the number alive is bounded by the scopes live
 * agents are ensured to, since disposing an agent's runtime scope unbinds its
 * selection.
 */
const catalogOwners = new Map<string, CatalogOwnerEntry>();
let closed = false;

function connectorCatalogCacheDirectory(): string {
  return path.join(
    getFactoryHome(),
    getFactoryDirName(),
    CONNECTOR_CATALOG_CACHE_DIRECTORY
  );
}

/** Whether the owner `scope` bound is still the one alive for its key. */
function holdsLiveOwner(
  scope: Pick<ConnectorToolsScope, 'key' | 'owner'>
): boolean {
  return catalogOwners.get(scope.key)?.owner === scope.owner;
}

function retireCatalogOwner({
  key,
  owner,
}: Pick<ConnectorToolsScope, 'key' | 'owner'>): void {
  if (catalogOwners.get(key)?.owner !== owner) return;
  owner.dispose();
  catalogOwners.delete(key);
}

function retireCatalogOwners(): void {
  for (const { owner } of catalogOwners.values()) owner.dispose();
  catalogOwners.clear();
}

/** Lets go of the owner `selection` is ensured to; one left unheld is dropped. */
function releaseCatalogOwner(selection: ConnectorToolsSelection): void {
  const held = selection.ensured;
  if (held === null) return;
  const entry = catalogOwners.get(held.key);
  if (entry?.owner !== held.owner) return;
  entry.holders.delete(selection);
  if (entry.holders.size === 0) retireCatalogOwner(held);
}

/**
 * Leaves `selection` ensured to nothing. Advancing its generation supersedes
 * every ensure, hydration, and listing it has in flight, so none of them
 * acquires an owner or publishes afterwards.
 */
function unbindSelection(selection: ConnectorToolsSelection): void {
  releaseCatalogOwner(selection);
  resetSelection(selection, null);
  selection.ensured = null;
}

const sharedSelection = createSelection();
const selectionDescriptor = createAgentServiceDescriptor({
  name: 'ConnectorToolsSelection',
  lifecycle: 'agent',
  create: createSelection,
  dispose: unbindSelection,
});

function getSelection(): ConnectorToolsSelection {
  return getAgentScopedService(selectionDescriptor) ?? sharedSelection;
}

/** What a caller's own catalog requests are formed from, as its gate stands. */
type ConnectorScopeInputs = Pick<
  ConnectorToolsScopeIdentity,
  'devApiKey' | 'backend' | 'sessionId'
>;

function readOwnConnectorScopeInputs(): ConnectorScopeInputs {
  return {
    devApiKey: getConnectorDevApiKey(),
    backend: getConnectorBackendScope(),
    sessionId: resolveConnectorRequestSessionId(),
  };
}

function sameConnectorScopeInputs(
  a: ConnectorScopeInputs,
  b: ConnectorScopeInputs
): boolean {
  return (
    a.devApiKey === b.devApiKey &&
    a.backend === b.backend &&
    a.sessionId === b.sessionId
  );
}

/**
 * Identity the backend resolves a catalog request for, and the headers such a
 * request bears. The credential is read as one record, token and the user it
 * names, and the organization beside it, so the key, the bearer, and the
 * organization header never describe different principals. The connector
 * backend scope leads the key because each backend holds its own
 * connections. A Software Factory chat session is served its delegation
 * service account's connectors, so its id joins the key, exactly as it is the
 * one session id the catalog request names; every other session shares the
 * caller-identity catalog. A read that observes no credential (no signed-in
 * login and no active connector dev key) yields null: no scope, so no catalog
 * request; so does a read that fails. A credential naming no user, a dev key
 * or an unidentified login, keys on a digest of its token in place of the
 * user id: the backend then answers for whichever credential it is given, so
 * two such credentials must not share one owner, snapshot, or reply fence.
 * `inputs` names what an owner's requests are formed from; without it, this
 * caller's own are read, under the gate as it stands once the credential is
 * read: a flags load landing at startup or a late SessionStart hook may move
 * the gate meanwhile, and the credential of the backend it stood on before
 * belongs to another scope than the one standing now.
 */
async function readConnectorToolsScope(
  inputs?: ConnectorScopeInputs
): Promise<ConnectorToolsScopeReading | null> {
  try {
    const runtimeAuthConfig = getRuntimeAuthConfig();
    const read = inputs ?? readOwnConnectorScopeInputs();
    const [credential, activeOrganizationId] = await Promise.all([
      getConnectorCredential(read),
      getActiveOrganizationId(runtimeAuthConfig),
    ]);
    if (inputs === undefined) {
      const standing = readOwnConnectorScopeInputs();
      if (!sameConnectorScopeInputs(read, standing)) {
        return await readConnectorToolsScope(standing);
      }
    }
    if (credential === null) {
      return null;
    }
    const {
      token: { token: bearer },
      user,
    } = credential;
    const { devApiKey, backend, sessionId } = read;
    const principal = {
      userId: user?.userId ?? '',
      orgId: activeOrganizationId ?? user?.orgId,
    };
    const key = [
      backend,
      user?.userId || createHash('sha256').update(bearer).digest('hex'),
      principal.orgId ?? '',
    ];
    if (sessionId !== undefined) {
      key.push(sessionId);
    }
    return {
      identity: {
        key: key.join(':'),
        devApiKey,
        backend,
        principal,
        sessionId,
      },
      // The dev key, not the signed-in user, owns the dev connections, so a
      // request to the dev backend names no organization.
      headers: formAuthHeaders({
        token: bearer,
        activeOrganizationId: devApiKey ? null : activeOrganizationId,
      }),
    };
  } catch {
    return null;
  }
}
/**
 * The identity a request's headers were formed for, read beside the headers
 * as the transport forms them: absent while the transport has not asked for
 * them, null when they could not be formed.
 */
interface ConnectorRequestFormation {
  key?: string | null;
}

/**
 * Runs when a reply settles, before the owner may act on it, and retires the
 * owner when the reply is another principal's: the request's headers were
 * formed for another identity than the owner's key (a login that moved and
 * moved back while the transport formed them), the identity stored now is
 * another (the owner's saved snapshot is then another's too), or either could
 * not be established. A token that rotated for one and the same login keys
 * the same identity, so it retires nothing. The owner's own generation fence
 * then discards the reply. A startup offer's answer is such a reply too:
 * another process can switch the shared stored selection while it is in
 * flight, which ends no auth-cache epoch here; its root named the principal
 * it was answered for, so it carries no formation of its own. A rejected
 * request is fenced the same way, since the owner answers it from its saved
 * snapshot, which belongs to the old principal as well.
 */
async function fenceCatalogReply<T>(
  scope: ConnectorToolsScopeIdentity & Pick<ConnectorToolsScope, 'owner'>,
  reply: Promise<T>,
  formed?: ConnectorRequestFormation
): Promise<T> {
  try {
    return await reply;
  } finally {
    if (holdsLiveOwner(scope)) {
      const current = await readConnectorToolsScope(scope);
      // Retiring re-checks the owner: another caller may have replaced it
      // while the identity was being read, and that one must not be retired.
      if (
        current?.identity.key !== scope.key ||
        (formed?.key !== undefined && formed.key !== scope.key)
      ) {
        retireCatalogOwner(scope);
      }
    }
  }
}

function createCatalogOwner(
  identity: ConnectorToolsScopeIdentity,
  forceRefresh: boolean
): ConnectorCatalogOwner {
  const { key, principal, devApiKey, sessionId } = identity;
  let owner: ConnectorCatalogOwner;
  // Every request is formed for this owner's scope, whichever caller
  // dispatches it: a caller whose gate moved since it bound the owner must
  // not send another backend's request on it. Its headers and the identity
  // they name come from one read, made when the transport asks for them, so
  // the fence judges exactly what was sent.
  const request = <T>(
    send: (scope: {
      api: FactoryApiConfig;
      sessionId: string | undefined;
    }) => Promise<T>
  ): Promise<T> => {
    const formed: ConnectorRequestFormation = {};
    const api: FactoryApiConfig = {
      ...getConnectorApiConfig({ devApiKey }),
      getHeaders: async () => {
        // Formed for no one until the read lands, so a read that fails
        // retires the owner instead of leaving the request looking unformed.
        formed.key = null;
        const read = await readConnectorToolsScope(identity);
        if (read === null) {
          throw new AuthenticationError('Connector credential unavailable');
        }
        formed.key = read.identity.key;
        return read.headers;
      },
    };
    return fenceCatalogReply(
      { ...identity, owner },
      send({ api, sessionId }),
      formed
    );
  };
  owner = new ConnectorCatalogOwner({
    scopeKey: key,
    principal,
    cacheDirectory: connectorCatalogCacheDirectory(),
    forceRefresh,
    requests: {
      fetchCatalog: (options) =>
        request((scope) =>
          fetchConnectorToolsCatalog(true, {
            ...options,
            discoveryOnly: true,
            scope,
          })
        ),
      fetchRevision: (options) =>
        request((scope) => fetchConnectorToolsRevision({ ...options, scope })),
    },
  });
  return owner;
}

/** Test-only: clear process state. Persisted test files are owned by mocks. */
export function resetConnectorToolsReminderCache(): void {
  retireCatalogOwners();
  closed = false;
  Object.assign(sharedSelection, createSelection());
}

async function resolveSelectionScopeIdentity(
  selection: ConnectorToolsSelection
): Promise<ConnectorToolsScopeIdentity | null> {
  if (!selection.scopeResolution) {
    const resolution = readConnectorToolsScope().finally(() => {
      if (selection.scopeResolution === resolution) {
        selection.scopeResolution = null;
      }
    });
    selection.scopeResolution = resolution;
  }
  return (await selection.scopeResolution)?.identity ?? null;
}

/**
 * Binds this selection to the scope its identity resolves to, or returns null
 * when it has no scope: no identity, a closed process, or a seed,
 * invalidation, or disposal that landed during identity discovery, which
 * supersedes this ensure before it touches the owner or the selection. A
 * sibling ensure that shared the same discovery and reset the scope first is
 * joined instead: its reset bound the current generation, so nothing newer
 * stands between them.
 */
async function ensureConnectorToolsScope(
  selection: ConnectorToolsSelection
): Promise<ConnectorToolsScope | null> {
  const generation = selection.generation;
  const identity = closed
    ? null
    : await resolveSelectionScopeIdentity(selection);
  if (
    selection.generation !== generation &&
    selection.ensured?.generation !== selection.generation
  ) {
    return null;
  }
  if (identity === null || closed) {
    unbindSelection(selection);
    return null;
  }
  const scopeKey = identity.key;
  const stale = selection.staleBackends.delete(identity.backend);
  let entry = catalogOwners.get(scopeKey);
  if (entry === undefined) {
    entry = { owner: createCatalogOwner(identity, stale), holders: new Set() };
    catalogOwners.set(scopeKey, entry);
  } else if (stale) {
    entry.owner.invalidate();
  }
  if (selection.ensured !== null && selection.ensured.key !== scopeKey) {
    releaseCatalogOwner(selection);
    resetSelection(selection, undefined);
    // Keep memos whose catalog work is still in flight, including this
    // ensure's caller, so a scope reset does not restart their bounded waits.
    // Only memo generations advance; captured scope generations still fence
    // stale replies.
    for (const [key, memo] of selection.turnResolutions) {
      if (memo.catalogInFlight) {
        memo.generation = selection.generation;
      } else {
        selection.turnResolutions.delete(key);
      }
    }
  }
  entry.holders.add(selection);
  const { owner } = entry;
  const scope = { ...identity, owner, generation: selection.generation };
  selection.ensured = scope;
  selection.pendingSelection = scope;
  await owner.load();
  return scope;
}

/**
 * Whether `scope` still speaks for `selection`: nothing newer has reset the
 * selection, and the owner the scope bound is still the one alive for its key.
 */
function scopeStands(
  selection: ConnectorToolsSelection,
  scope: ConnectorToolsScope
): boolean {
  return scope.generation === selection.generation && holdsLiveOwner(scope);
}

async function resolveSelectionCatalog(
  selection: ConnectorToolsSelection,
  initial?: InitialLoad<ListConnectorToolsResponse>
): Promise<{
  cacheStatus: ConnectorCatalogCacheStatus;
  published: ConnectorTool[] | null;
}> {
  selection.resolvedTools = null;
  selection.pendingSelection = null;
  const scope = await ensureConnectorToolsScope(selection);
  if (scope === null || !scopeStands(selection, scope)) {
    if (selection.pendingSelection === scope) {
      selection.pendingSelection = null;
    }
    return {
      cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
      published: null,
    };
  }
  // The startup offer holds the caller-identity catalog the configured backend
  // answered for the signed-in credential; the owner's principal decides at
  // the claim whether it was answered for this scope's user and organization.
  // An owner keyed to the connector dev backend serves the dev key's
  // connections, and one keyed to a Software Factory chat session its
  // delegation's, so either lists its own catalog instead.
  const offer: InitialLoad<ListConnectorToolsResponse> | undefined =
    initial &&
    scope.backend === getRuntimeAuthConfig().apiBaseUrl &&
    scope.sessionId === undefined
      ? {
          ...initial,
          claim: (signal, principal) =>
            fenceCatalogReply(scope, initial.claim(signal, principal)),
        }
      : undefined;
  const result = await scope.owner.resolve(offer);
  if (!scopeStands(selection, scope)) {
    if (selection.pendingSelection === scope) {
      selection.pendingSelection = null;
    }
    return {
      cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
      published: null,
    };
  }
  const selected =
    result.tools === null
      ? null
      : { tools: result.tools, backend: scope.backend };
  let published: ConnectorTool[] | null = null;
  if (selection.pendingSelection === scope) {
    selection.pendingSelection = null;
    selection.resolvedTools = selected;
    published = result.tools;
  }
  return { cacheStatus: result.cacheStatus, published };
}

/**
 * `generation` is the selection generation the caller read before an await of
 * its own: a seed or invalidation that moved it since supersedes the caller,
 * which then starts no resolution and leaves the selection as it stands.
 */
async function resolveConnectorCatalog(
  selection: ConnectorToolsSelection,
  {
    initial,
    generation = selection.generation,
  }: {
    initial?: InitialLoad<ListConnectorToolsResponse>;
    generation?: number;
  } = {}
): Promise<{
  cacheStatus: ConnectorCatalogCacheStatus;
}> {
  if (selection.generation !== generation) {
    return { cacheStatus: ConnectorCatalogCacheStatus.Unavailable };
  }
  const resolution = resolveSelectionCatalog(selection, initial);
  const settlement = resolution.then(
    ({ published }) => published,
    () => null
  );
  selection.resolution = settlement;
  selection.latestResolution = settlement;
  try {
    const { cacheStatus } = await resolution;
    return { cacheStatus };
  } finally {
    if (selection.resolution === settlement) {
      selection.resolution = null;
    }
  }
}

type BoundedWaitResult = Pick<
  ConnectorCatalogTurnResolution,
  'cacheStatus' | 'wait'
>;

async function waitBounded(
  promise: Promise<{ cacheStatus: ConnectorCatalogCacheStatus }>,
  timeoutMs: number,
  abandoned: Promise<void>
): Promise<BoundedWaitResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unavailable = (
    wait: ConnectorCatalogWaitOutcome
  ): BoundedWaitResult => ({
    cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
    wait,
  });
  try {
    return await Promise.race([
      promise.then(({ cacheStatus }) => ({
        cacheStatus,
        wait: ConnectorCatalogWaitOutcome.Resolved,
      })),
      abandoned.then(() => unavailable(ConnectorCatalogWaitOutcome.Abandoned)),
      new Promise<BoundedWaitResult>((resolve) => {
        timer = setTimeout(
          () => resolve(unavailable(ConnectorCatalogWaitOutcome.TimedOut)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function rememberTurnResolution(
  turnResolutions: ConnectorToolsSelection['turnResolutions'],
  key: string,
  resolution: ConnectorToolsTurnResolution
): void {
  turnResolutions.delete(key);
  turnResolutions.set(key, resolution);
  while (turnResolutions.size > MAX_TURN_RESOLUTIONS) {
    const oldest = turnResolutions.keys().next().value;
    if (oldest === undefined) {
      return;
    }
    turnResolutions.delete(oldest);
  }
}

/**
 * Whether tools keyed to `scope` answer for the connector backend scope in
 * effect now; none keyed yet answers for whichever scope the next ensure keys.
 * A SessionStart hook that lands after the wait budget, or a gate refresh, can
 * move the scope after a selection resolved or a resolution bound its scope;
 * those tools then answer for another backend's connections.
 */
function answersForCurrentBackend(scope: ConnectorToolsScope | null): boolean {
  return scope === null || scope.backend === getConnectorBackendScope();
}

/**
 * Whether the tools this selection would serve answer for the connector
 * backend scope in effect now. Selected tools answer for the backend whose
 * listing they came from, which a ConnectApp seed can source from a backend
 * the latest ensure never keyed; the owner fallbacks answer for the ensured
 * scope's backend.
 */
function selectionAnswersForCurrentBackend(
  selection: ConnectorToolsSelection
): boolean {
  const { resolvedTools } = selection;
  return resolvedTools === null || resolvedTools === undefined
    ? answersForCurrentBackend(selection.ensured)
    : resolvedTools.backend === getConnectorBackendScope();
}

/**
 * A turn's resolution stands while it is in flight. Once settled, it stands
 * while the agent's catalog resolution in flight answers for the connector
 * backend scope in effect now. Ensure binds the scope before hydration, so a
 * resolution that has bound its scope answers for that scope's backend through
 * hydration and the listing, and one still in scope discovery binds to the
 * scope in effect when discovery ends; a memo abandoned or expired during any
 * of those stages is joined, not replaced, until that resolution has
 * published. An invalidation ends that standing: a settled memo from an
 * earlier selection generation is replaced even while its resolution is still
 * in flight, since the generation fence lets that resolution publish nothing.
 * With nothing in flight, a settled memo stands while the selection holds
 * tools that answer for the current scope; one that settled with the
 * selection known unavailable, or whose selection answers for another
 * backend, is revisited by the next caller; the owner's cooldown and
 * single-flight request decide whether that costs a backend request, so a
 * long turn recovers once they allow it.
 */
function isTurnResolutionStanding(
  selection: ConnectorToolsSelection,
  resolution: ConnectorToolsTurnResolution
): boolean {
  if (!resolution.settled) return true;
  const inFlight =
    selection.resolution !== null &&
    resolution.generation === selection.generation;
  if (inFlight) return answersForCurrentBackend(selection.pendingSelection);
  return (
    selection.resolvedTools !== null &&
    selectionAnswersForCurrentBackend(selection)
  );
}

/**
 * Resolves the connector catalog under the turn's key, memoized per turn.
 * `waitMs` bounds how long the turn waits for a cold catalog; a pre-turn gate
 * that holds the turn on this resolution passes its own deadline so the memo
 * records the listing the turn used, and the turn's own build then joins the
 * settled memo instead of waiting the cold-turn bound again after the gate.
 */
export function prepareConnectorToolsForTurn({
  sessionId,
  turnId,
  waitMs = COLD_TURN_WAIT_MS,
}: {
  sessionId: string;
  turnId: string;
  waitMs?: number;
}): Promise<ConnectorCatalogTurnResolution> {
  const selection = getSelection();
  const key = `${sessionId}:${turnId}`;
  const existing = selection.turnResolutions.get(key);
  if (existing && isTurnResolutionStanding(selection, existing)) {
    return existing.resolution;
  }
  const startedAt = performance.now();
  const abandoned = Promise.withResolvers<void>();
  const airgapped = getRuntimeAuthConfig().airgapEnabled;
  const entry: ConnectorToolsTurnResolution = {
    settled: false,
    catalogInFlight: !airgapped,
    generation: selection.generation,
    abandon: abandoned.resolve,
    resolution: (async () => {
      if (airgapped) {
        return {
          cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
          wait: ConnectorCatalogWaitOutcome.Resolved,
          durationMs: 0,
        };
      }
      const catalog = resolveConnectorCatalog(selection).finally(() => {
        entry.catalogInFlight = false;
      });
      const result = await waitBounded(catalog, waitMs, abandoned.promise);
      return {
        ...result,
        durationMs: Math.round(performance.now() - startedAt),
      };
    })().finally(() => {
      entry.settled = true;
    }),
  };
  rememberTurnResolution(selection.turnResolutions, key, entry);
  return entry.resolution;
}

/**
 * The turn's catalog wait as its memo stands now: whether it is still
 * pending, and a way to end it early, as its bound expiring would. A caller
 * that holds on the wait reads `pending` before it holds: a memo that had
 * already settled (a wake continuing a turn whose catalog published) never
 * held it, whatever that memo's own wait recorded. `abandon` serves a gate
 * released by an interrupt, which hands the turn to a loop that stops at
 * once: the memo settles unavailable instead of holding that loop's catalog
 * build, and the request queue, for the rest of the gate's bound. The
 * catalog resolution itself continues and publishes for later turns.
 */
export function connectorToolsTurnWait({
  sessionId,
  turnId,
}: {
  sessionId: string;
  turnId: string;
}): { pending: boolean; abandon: () => void } {
  const entry = getSelection().turnResolutions.get(`${sessionId}:${turnId}`);
  return entry === undefined
    ? { pending: false, abandon: () => {} }
    : { pending: !entry.settled, abandon: entry.abandon };
}

export function getConnectedConnectorTools(): ConnectorTool[] | null {
  const selection = getSelection();
  if (!selectionAnswersForCurrentBackend(selection)) return null;
  if (selection.resolvedTools !== undefined) {
    return (
      selection.resolvedTools?.tools ??
      selection.pendingSelection?.owner.getVerifiedTools() ??
      null
    );
  }
  return selection.ensured?.owner.getTools() ?? null;
}

/**
 * `resolution`'s answer, or the answer of whichever resolution replaced it,
 * whether that one is still pending or already settled. A superseded
 * resolution publishes nothing, so its own answer is null; only the newest
 * says what the catalog holds.
 */
async function followResolution(
  selection: ConnectorToolsSelection,
  resolution: Promise<ConnectorTool[] | null>
): Promise<ConnectorTool[] | null> {
  const published = await resolution;
  const newer = selection.latestResolution;
  return newer !== null && newer !== resolution
    ? await followResolution(selection, newer)
    : published;
}

/**
 * Completion of the catalog resolution this agent's selection is still
 * waiting on, or null when none is pending. A turn that stopped waiting (the
 * bounded cold-turn deadline elapsed) can hand this off instead of discarding
 * the answer. It settles only after {@link getConnectedConnectorTools}
 * reflects the published result, resolves to what the selection published
 * (null when nothing was published), and never rejects. The handoff follows
 * the catalog, not one request: when a newer resolution has replaced the
 * pending one by the time it settles (an invalidation or a background refresh
 * superseded it), the handoff settles with that newer resolution's answer
 * instead, so a refresh can never withdraw a wake that waits on it.
 */
export function whenConnectorCatalogSettles(): Promise<
  ConnectorTool[] | null
> | null {
  const selection = getSelection();
  return selection.resolution === null
    ? null
    : followResolution(selection, selection.resolution);
}

/**
 * An invalidation speaks for one backend: the one that answered the seeded
 * tools, or the one that answered the connector call, authentication, or
 * refresh behind it. It is applied now to the owner this agent is ensured to
 * when that owner serves the same backend; otherwise the backend is carried
 * to this agent's next ensure of it, since the owner the agent holds may be
 * listing another backend's connections for other agents as well. The
 * selection itself is superseded only when the invalidation speaks for the
 * backend it serves now, or for the one it is bound to: its selected tools'
 * backend, else that of the scope its ensure bound, whose work in flight
 * would otherwise resume under whatever configuration the agent moved to.
 * One for a backend it serves nothing of leaves its tools and its work in
 * flight standing.
 */
function invalidateSelectionCatalog(
  selection: ConnectorToolsSelection,
  backend: string,
  tools: ConnectorTool[] | null
): void {
  const { ensured, resolvedTools } = selection;
  if (
    ensured !== null &&
    ensured.backend === backend &&
    holdsLiveOwner(ensured)
  ) {
    ensured.owner.invalidate();
  } else {
    selection.staleBackends.add(backend);
  }
  if (
    backend === getConnectorBackendScope() ||
    backend === (resolvedTools?.backend ?? ensured?.backend)
  ) {
    resetSelection(selection, tools === null ? null : { tools, backend });
  }
}

/**
 * `backend` is {@link getConnectorBackendScope} as it stood when the outcome
 * behind this invalidation was requested: a connector call or authentication
 * answers for the backend it was dispatched to, which a hook may have moved
 * by the time the answer lands; an explicit refresh speaks for the one in
 * effect as it is invoked.
 */
export function invalidateConnectorToolsReminderCache(backend: string): void {
  invalidateSelectionCatalog(getSelection(), backend, null);
}

/** Explicit settings refresh; callers gate the next agent loop on it. */
export async function refreshConnectorToolsCache(): Promise<void> {
  invalidateConnectorToolsReminderCache(getConnectorBackendScope());
  if (getRuntimeAuthConfig().airgapEnabled) return;
  await resolveConnectorCatalog(getSelection());
}

/**
 * A direct authenticated tools listing is useful immediately but lacks turn
 * revision context, so it remains memory-only until the next validation.
 * `backend` is {@link getConnectorBackendScope} as the caller read it when it
 * dispatched the listing: a reply for a backend no longer in effect lists
 * another backend's connections, so it neither replaces the selection nor
 * invalidates the owner serving the current one.
 */
export function seedConnectorToolsCache(
  tools: ConnectorTool[],
  backend: string
): void {
  if (
    getRuntimeAuthConfig().airgapEnabled ||
    backend !== getConnectorBackendScope()
  ) {
    return;
  }
  invalidateSelectionCatalog(getSelection(), backend, [...tools]);
}

export async function prewarmConnectorToolsCache(): Promise<void> {
  if (getRuntimeAuthConfig().airgapEnabled) {
    return;
  }
  await resolveConnectorCatalog(getSelection());
}

/**
 * Daemon startup: resolve the caller-identity catalog once so the first
 * hosted turn finds it in memory. Runs unattributed, so it keys exactly as
 * ordinary hosted sessions do; a Software Factory chat session keys on its own
 * id and never joins it. Aborting `signal` (daemon shutdown) retires every
 * owner for good: no catalog request starts or publishes afterwards, whether
 * from this caller or from a hosted session still draining. `initial` is the
 * catalog answer the startup bootstrap already requested for this identity
 * from the configured backend; it is claimed only by an owner keyed to the
 * principal it was answered for, and never by one the connector dev override
 * or a Software Factory chat session keys. A ConnectApp seed or invalidation
 * that lands while the identity is verified supersedes this preparation: it
 * then publishes nothing and claims no offer.
 */
export async function prepareHostedConnectorToolsCache({
  signal,
  initial,
}: {
  signal: AbortSignal;
  initial?: InitialLoad<ListConnectorToolsResponse>;
}): Promise<HostedConnectorCatalogPreparation> {
  const runtimeAuthConfig = getRuntimeAuthConfig();
  if (runtimeAuthConfig.airgapEnabled) {
    return { skipped: HostedConnectorCatalogSkipReason.Airgap };
  }
  const close = (): void => {
    closed = true;
    retireCatalogOwners();
  };
  if (signal.aborted) {
    close();
    return { skipped: HostedConnectorCatalogSkipReason.Cancelled };
  }
  signal.addEventListener('abort', close, { once: true });
  const selection = getSelection();
  const { generation } = selection;
  const identity = await getAuthIdentity(runtimeAuthConfig);
  if (!identity.authenticated) {
    return { skipped: HostedConnectorCatalogSkipReason.Unauthenticated };
  }
  if (signal.aborted) {
    return { skipped: HostedConnectorCatalogSkipReason.Cancelled };
  }
  const result = await resolveConnectorCatalog(selection, {
    initial,
    generation,
  });
  return signal.aborted
    ? { skipped: HostedConnectorCatalogSkipReason.Cancelled }
    : result;
}
