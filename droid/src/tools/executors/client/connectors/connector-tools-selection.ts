import { logWarn } from '@factory/logging';
import { AuthenticationError } from '@factory/logging/errors';

import { getConnectorApiConfig, getConnectorBackendScope } from '@/api/config';
import { getRuntimeAuthConfig } from '@/environment';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import {
  fetchConnectorToolsCatalog,
  fetchConnectorToolsRevision,
} from '@/tools/executors/client/connectors/client';
import {
  ConnectorCatalogOwner,
  readConnectorCatalogClock,
} from '@/tools/executors/client/connectors/connector-catalog-owner';
import {
  ConnectorCatalogCacheStatus,
  ConnectorCatalogWaitOutcome,
} from '@/tools/executors/client/connectors/enums';
import {
  connectorCatalogCacheDirectory,
  readConnectorToolsScope,
} from '@/tools/executors/client/connectors/scope';
import type {
  ConnectorCatalogResolution,
  ConnectorCatalogTurnResolution,
  ConnectorToolsScopeIdentity,
  ConnectorToolsScopeReading,
} from '@/tools/executors/client/connectors/types';

import type {
  ConnectorTool,
  ListConnectorToolsResponse,
} from '@factory/common/api/connectors';
import type { FactoryApiConfig } from '@factory/droid-core/api/types';
import type { InitialLoad } from '@factory/utils/api';

const COLD_TURN_WAIT_MS = 2_500;
const MAX_TURN_RESOLUTIONS = 1_000;

interface ConnectorToolsScope extends ConnectorToolsScopeIdentity {
  owner: ConnectorCatalogOwner;
  generation: number;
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
  /** Advanced by every reset; an invalidated resolution reports unavailable. */
  generation: number;
  /**
   * Advanced when a resolution starts, before it awaits its scope. A
   * superseded resolution keeps reporting the owner's status but publishes
   * nothing, including the live catalog a disk-ahead answer ran ahead of.
   */
  sequence: number;
  /**
   * The {@link readConnectorCatalogClock} reading of the newest work that has
   * claimed this selection. A reset claims it as it happens, and a seed as of
   * its listing's dispatch, so work sent earlier does not count as newer for
   * answering first.
   */
  claimedAt: number;
  /**
   * The {@link readConnectorCatalogClock} reading of the newest work that
   * claimed each backend's listings without claiming the selection. A catalog
   * publication the backend confirmed claims them as of when the request that
   * confirmed it was sent: it can land after a hook moved connectors to
   * another backend, whose listings it is not newer than. An invalidation
   * that spoke for a backend while another was in effect claims them as it
   * lands: a listing already sent to the backend in effect lists other
   * connections than it speaks for. A listing sent to its backend before
   * either is still older, should the agent return to that backend before
   * the listing answers.
   */
  backendClaims: Map<string, number>;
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
    sequence: 0,
    claimedAt: 0,
    backendClaims: new Map(),
    turnResolutions: new Map(),
    staleBackends: new Set(),
  };
}

/**
 * Publishes a catalog resolution's answer into `selection`. An answer the
 * backend confirmed (see {@link ConnectorCatalogResolution.confirmedAt})
 * claims that backend's listings as of when the request that confirmed it
 * was sent (see `backendClaims`): a listing dispatched to it before then is
 * older, and one dispatched after it is newer, even when it answers after
 * this publication lands. A listing another backend answers is neither: a
 * hook can move connectors while the request is in flight. Any other answer
 * claims nothing, so a listing that answers after it still replaces what it
 * published: an uncacheable listing may be partial (a connector's listing can
 * fail while the rest answer), and a replay of a catalog confirmed earlier
 * says nothing of apps connected since.
 */
function publishSelectedTools(
  selection: ConnectorToolsSelection,
  resolvedTools: SelectedConnectorTools | null,
  confirmedAt: number | undefined
): void {
  selection.resolvedTools = resolvedTools;
  if (resolvedTools !== null && confirmedAt !== undefined) {
    const { backend } = resolvedTools;
    selection.backendClaims.set(
      backend,
      Math.max(selection.backendClaims.get(backend) ?? 0, confirmedAt)
    );
  }
}

/** A null `claimedAt` fences the selection's work without claiming it. */
function resetSelection(
  selection: ConnectorToolsSelection,
  resolvedTools: SelectedConnectorTools | null | undefined,
  claimedAt: number | null = readConnectorCatalogClock()
): void {
  selection.generation += 1;
  if (claimedAt !== null) {
    selection.claimedAt = Math.max(selection.claimedAt, claimedAt);
  }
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

/**
 * The identity a request's headers were formed for, read beside the headers
 * as the transport forms them: absent until that read lands, null when they
 * could not be formed. A request abandoned while its headers are being read
 * (the client settles one as soon as its signal aborts) was never sent, so it
 * names no identity.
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
  const { key, principal, devApiKey } = identity;
  let owner: ConnectorCatalogOwner;
  // Every request is formed for this owner's scope, whichever caller
  // dispatches it: a caller whose gate moved since it bound the owner must
  // not send another backend's request on it. Its headers and the identity
  // they name come from one read, made when the transport asks for them, so
  // the fence judges exactly what was sent.
  const request = <T>(
    send: (scope: { api: FactoryApiConfig }) => Promise<T>
  ): Promise<T> => {
    const formed: ConnectorRequestFormation = {};
    const api: FactoryApiConfig = {
      ...getConnectorApiConfig({ devApiKey }),
      getHeaders: async () => {
        // A read that fails retires the owner instead of leaving the request
        // looking unformed.
        const read = await readConnectorToolsScope(identity).catch(
          (error: unknown) => {
            formed.key = null;
            throw error;
          }
        );
        if (read === null) {
          formed.key = null;
          throw new AuthenticationError('Connector credential unavailable');
        }
        formed.key = read.identity.key;
        return read.headers;
      },
    };
    return fenceCatalogReply({ ...identity, owner }, send({ api }), formed);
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

/** What one catalog resolution published into a selection, and how it resolved. */
interface SelectionCatalogAnswer {
  cacheStatus: ConnectorCatalogCacheStatus;
  published: ConnectorTool[] | null;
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

/**
 * Whether the resolution that started as `sequence` and bound `scope` is still
 * the one this selection is pending on. The pending scope guards against a
 * reset since (a seed, invalidation, scope move, or disposal clears it, so it
 * also implies the generation still matches) and against a rebind to another
 * scope. The sequence guards against a newer resolution of this selection,
 * including one still in identity discovery: that one has not bound a scope
 * yet, so an older ensure resuming after it started rebinds the pending scope
 * to its own, and only the sequence tells the two apart. Either way this
 * resolution publishes nothing: the selection holds what the newer work
 * gives it.
 */
function selectionPendingOn(
  selection: ConnectorToolsSelection,
  scope: ConnectorToolsScope,
  sequence: number
): boolean {
  return (
    sequence === selection.sequence && selection.pendingSelection === scope
  );
}

function selectTools(
  tools: ConnectorTool[] | null,
  scope: ConnectorToolsScope
): SelectedConnectorTools | null {
  return tools === null ? null : { tools, backend: scope.backend };
}

/** The live catalog a disk-ahead answer ran ahead of. Never rejects. */
async function awaitLiveCatalog(
  live: Promise<ConnectorCatalogResolution>
): Promise<ConnectorCatalogResolution | null> {
  try {
    return await live;
  } catch (error) {
    logWarn('[Agent] Live connector catalog settlement failed', {
      cause: error,
    });
    return null;
  }
}

/**
 * A disk-ahead answer served its turn from the snapshot while the owner's
 * live resolution ran on; the selection stays pending on that scope until
 * the live catalog lands. Once it does, its answer replaces the snapshot in
 * this selection, a null answer included (a denial discarded the snapshot
 * the owner served; the selection must not keep exposing it), unless the
 * selection moved on (an invalidation, or a newer resolution of its own that
 * will publish for itself). An owner retired or replaced under an unchanged
 * selection (the identity fence saw the organization move in another
 * process) publishes null for the same reason: the snapshot it served
 * belongs to the identity that is gone, and the next turn re-ensures the
 * scope. Reports the live status only for what it published; a resolution
 * that published nothing exposed no catalog to the turn that waited for it.
 * Never rejects.
 */
async function publishSettledCatalog(
  selection: ConnectorToolsSelection,
  scope: ConnectorToolsScope,
  sequence: number,
  live: Promise<ConnectorCatalogResolution>
): Promise<SelectionCatalogAnswer> {
  const unavailable: SelectionCatalogAnswer = {
    cacheStatus: ConnectorCatalogCacheStatus.Unavailable,
    published: null,
  };
  const result = await awaitLiveCatalog(live);
  if (!selectionPendingOn(selection, scope, sequence)) {
    return unavailable;
  }
  selection.pendingSelection = null;
  if (result === null) {
    return unavailable;
  }
  if (!holdsLiveOwner(scope)) {
    publishSelectedTools(selection, null, undefined);
    return unavailable;
  }
  publishSelectedTools(
    selection,
    selectTools(result.tools, scope),
    result.confirmedAt
  );
  return { cacheStatus: result.cacheStatus, published: result.tools };
}

async function resolveSelectionCatalog(
  selection: ConnectorToolsSelection,
  initial?: InitialLoad<ListConnectorToolsResponse>
): Promise<
  SelectionCatalogAnswer & {
    /** Present when `published` is a snapshot the live catalog will replace. */
    settles?: Promise<SelectionCatalogAnswer>;
  }
> {
  selection.resolvedTools = null;
  selection.pendingSelection = null;
  selection.sequence += 1;
  const sequence = selection.sequence;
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
  // connections, so it lists its own catalog instead.
  const offer: InitialLoad<ListConnectorToolsResponse> | undefined =
    initial && scope.backend === getRuntimeAuthConfig().apiBaseUrl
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
  if (!selectionPendingOn(selection, scope, sequence)) {
    // The newer resolution publishes; a caller holding its turn on this one
    // still waits for the live catalog the snapshot ran ahead of.
    const { settles } = result;
    return {
      cacheStatus: result.cacheStatus,
      published: null,
      ...(settles && {
        settles: awaitLiveCatalog(settles).then((live) => ({
          cacheStatus:
            live?.cacheStatus ?? ConnectorCatalogCacheStatus.Unavailable,
          published: null,
        })),
      }),
    };
  }
  publishSelectedTools(
    selection,
    selectTools(result.tools, scope),
    result.confirmedAt
  );
  if (result.settles === undefined) {
    selection.pendingSelection = null;
    return { cacheStatus: result.cacheStatus, published: result.tools };
  }
  // The snapshot is published, but the selection stays pending on this scope
  // until the live catalog it ran ahead of lands: a turn memo settled on the
  // snapshot keeps standing only while that scope's backend is the one in
  // effect, and the settlement publishes only while nothing newer has
  // claimed the selection.
  return {
    cacheStatus: result.cacheStatus,
    published: result.tools,
    settles: publishSettledCatalog(selection, scope, sequence, result.settles),
  };
}

/**
 * The answer as soon as it publishes. For a disk-ahead snapshot that is the
 * snapshot's status, with `settles` carrying the live catalog it ran ahead
 * of: a caller that holds its turn on this resolution awaits that instead,
 * and the session prewarm records it. `generation` is the selection
 * generation the caller read before an await of its own: a seed or
 * invalidation that moved it since supersedes the caller, which then starts
 * no resolution and leaves the selection as it stands.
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
  settles?: Promise<{ cacheStatus: ConnectorCatalogCacheStatus }>;
}> {
  if (selection.generation !== generation) {
    return { cacheStatus: ConnectorCatalogCacheStatus.Unavailable };
  }
  const resolution = resolveSelectionCatalog(selection, initial);
  // The selection stays pending on the live catalog a disk-ahead answer ran
  // ahead of, whoever it answered, so a wake armed on this selection follows
  // it.
  const settlement = resolution.then(
    ({ published, settles }) =>
      settles?.then((answer) => answer.published) ?? published,
    () => null
  );
  selection.resolution = settlement;
  selection.latestResolution = settlement;
  void settlement.then(() => {
    if (selection.resolution === settlement) {
      selection.resolution = null;
    }
  });
  const { cacheStatus, settles } = await resolution;
  return settles ? { cacheStatus, settles } : { cacheStatus };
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
 * Such a gate also passes `blocking`: the turn it holds waits, within that
 * bound, for the live catalog a recent snapshot ran ahead of, since the
 * point of holding is a first request that carries the catalog as it is now;
 * a turn nobody holds is served the snapshot at once.
 */
export function prepareConnectorToolsForTurn({
  sessionId,
  turnId,
  waitMs = COLD_TURN_WAIT_MS,
  blocking = false,
}: {
  sessionId: string;
  turnId: string;
  waitMs?: number;
  blocking?: boolean;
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
      // A held turn's catalog work is the live settlement, not the snapshot
      // that ran ahead of it, so the memo counts it in flight until then.
      const catalog = resolveConnectorCatalog(selection)
        .then((answer) => (blocking ? (answer.settles ?? answer) : answer))
        .finally(() => {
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
 * flight standing. One for a backend no longer in effect claims only that
 * backend's listings (see `backendClaims`), so a listing already sent to the
 * backend in effect still answers for it.
 */
/**
 * `claimedAt` is as {@link resetSelection} takes it: omitted, the reset claims
 * the selection as it happens; null, it replaces the catalog without claiming.
 */
function invalidateSelectionCatalog(
  selection: ConnectorToolsSelection,
  backend: string,
  tools: ConnectorTool[] | null,
  claimedAt?: number | null
): void {
  const { ensured, resolvedTools } = selection;
  if (
    ensured !== null &&
    ensured.backend === backend &&
    holdsLiveOwner(ensured)
  ) {
    // Seeded tools are a listing the backend just answered.
    ensured.owner.invalidate({ answered: tools !== null });
  } else {
    selection.staleBackends.add(backend);
  }
  const current = backend === getConnectorBackendScope();
  if (!current) {
    selection.backendClaims.set(backend, readConnectorCatalogClock());
  }
  if (current || backend === (resolvedTools?.backend ?? ensured?.backend)) {
    resetSelection(
      selection,
      tools === null ? null : { tools, backend },
      current ? claimedAt : null
    );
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

/** A moment in an agent's selection; see {@link seedConnectorToolsCache}. */
interface ConnectorToolsSelectionMark {
  selection: ConnectorToolsSelection;
  at: number;
}

/** This agent's selection, marked now. */
export function markConnectorToolsSelection(): ConnectorToolsSelectionMark {
  const selection = getSelection();
  return { selection, at: readConnectorCatalogClock() };
}

/**
 * A direct authenticated tools listing is useful immediately but lacks turn
 * revision context, so it remains memory-only until the next validation.
 * `backend` is {@link getConnectorBackendScope} as the caller read it when it
 * dispatched the listing: a reply for a backend no longer in effect lists
 * another backend's connections, so it neither replaces the selection nor
 * invalidates the owner serving the current one. `since` marks the agent's
 * selection at that dispatch. A reset since then (an invalidation, a scope
 * move), a catalog `backend` confirmed through a request sent since then,
 * a seed from a listing dispatched since then, and an invalidation of this
 * listing's backend that landed while another was in effect are newer than
 * this listing, so it neither replaces what they published nor supersedes
 * them. A catalog confirmed through a request sent earlier, or a seed from
 * a listing dispatched earlier, is older, even when it landed first, and
 * this listing replaces it, as it replaces an answer that confirmed nothing
 * (an uncacheable listing, a replay of a catalog confirmed earlier, a
 * fallback, a disk-ahead snapshot, no catalog). A resolution
 * still in flight when this listing answers is superseded by it: the listing
 * reports what the backend holds, and the next validation reconciles the two.
 * Once {@link closeConnectorToolsSelection} has run, nothing is seeded: a
 * listing's write can land after its call answered. An answer the backend
 * marked uncacheable (`cacheable` false) can be missing a connector whose
 * listing failed, so it replaces the catalog but claims nothing, as an
 * uncacheable catalog publication does: a listing dispatched before it that
 * answers after it still replaces it.
 */
export function seedConnectorToolsCache(
  tools: ConnectorTool[],
  backend: string,
  since: ConnectorToolsSelectionMark,
  cacheable = true
): void {
  const { selection } = since;
  if (
    getRuntimeAuthConfig().airgapEnabled ||
    backend !== getConnectorBackendScope() ||
    closed ||
    selection.claimedAt > since.at ||
    (selection.backendClaims.get(backend) ?? 0) > since.at
  ) {
    return;
  }
  invalidateSelectionCatalog(
    selection,
    backend,
    [...tools],
    cacheable ? since.at : null
  );
}

/**
 * Retires every catalog owner for good: no catalog request starts or
 * publishes afterwards, whether from the caller or from a hosted session
 * still draining.
 */
export function closeConnectorToolsSelection(): void {
  closed = true;
  retireCatalogOwners();
}

/**
 * This agent's catalog resolution, fenced on its selection as it stands at
 * this call: a seed or invalidation that moves the selection before the
 * returned function runs supersedes it, which then starts no resolution and
 * reports unavailable. `initial` is offered as {@link resolveSelectionCatalog}
 * describes.
 */
export function fenceConnectorCatalogResolution(): (
  initial?: InitialLoad<ListConnectorToolsResponse>
) => ReturnType<typeof resolveConnectorCatalog> {
  const selection = getSelection();
  const { generation } = selection;
  return (initial) =>
    resolveConnectorCatalog(selection, { initial, generation });
}
