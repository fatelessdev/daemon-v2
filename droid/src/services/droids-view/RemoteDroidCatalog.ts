import {
  DroidExecutionStatus,
  MissionAgentAttentionKind,
} from '@factory/common/session';
import { DroidEvent } from '@factory/daemon-sdk';
import { ActivitySource } from '@factory/daemon-sdk/activity';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import {
  DroidWorkingState,
  toTurnState,
} from '@factory/droid-sdk-core/protocol/droid';
import { logWarn, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import { isTimeoutError, withTimeout } from '@factory/utils/function/timeout';
import { isMissionV2OrchestratorSession } from '@factory/utils/session';

import {
  listBackendSessionMessages,
  listBackendSessionPage,
} from '@/api/sessions';
import type { BackendSessionPage, BackendSessionRow } from '@/api/types';
import { getRemoteComputerDaemonService } from '@/services/daemon/RemoteComputerDaemonService';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import {
  DROIDS_VIEW_BACKEND_PAGE_TIMEOUT_MS,
  DROIDS_VIEW_BACKEND_SESSION_PAGE_LIMIT,
  DROIDS_VIEW_CATALOG_REFRESH_MS,
  DROIDS_VIEW_ELSEWHERE_MIN_LISTED,
  DROIDS_VIEW_ELSEWHERE_WINDOW_MS,
  DROIDS_VIEW_IDLE_DISPLAY_LIMIT,
  DROIDS_VIEW_MACHINES_LOAD_WAIT_MS,
  DROIDS_VIEW_ON_SCREEN_DIAL_DELAY_MS,
  DROIDS_VIEW_PREVIEW_CONCURRENCY,
  DROIDS_VIEW_RECENT_FULL_READ_MS,
  DROIDS_VIEW_UNKNOWN_DROID_READ_MS,
  DROIDS_VIEW_IDLE_PRELOAD_LIMIT,
  EMPTY_PREVIEW,
  IDLE_CATALOG_LOAD_STATE,
} from '@/services/droids-view/constants';
import {
  getDroidEligibility,
  getDroidPullRequest,
  getListedPromptKind,
  getDroidMission,
  getSubagentRowLabel,
  getUnreachableMachines,
  isDroidActive,
  isDroidsViewEnabled,
  matchesDroidSearch,
  nextHeardActivity,
  ranSince,
  readSessionPreview,
  sameDroid,
  samePreview,
  scopedToOwner,
} from '@/services/droids-view/droidState';
import {
  DroidEligibility,
  DroidPromptKind,
  DroidSource,
  DroidsViewLoadOutcome,
  RemoteCallSource,
} from '@/services/droids-view/enums';
import { getLiveRemoteSessionStore } from '@/services/droids-view/LiveRemoteSessionStore';
import { getRemoteSessionWarmer } from '@/services/droids-view/RemoteSessionWarmer';
import type { RemoteSessionWarmerHold } from '@/services/droids-view/RemoteSessionWarmerHold';
import type {
  CatalogEntry,
  CatalogLoadState,
  CatalogMerge,
  CatalogOlderState,
  CatalogMergeInput,
  CatalogSearchCursors,
  CatalogSearchPage,
  DaemonListing,
  Droid,
  DroidPreview,
  HeardActivity,
  LiveRemoteMachineWatch,
  RemoteDroidCatalogHost,
  SessionRun,
} from '@/services/droids-view/types';
import { MachineKind, MachineState } from '@/services/machines/enums';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import type { MachineEntry } from '@/services/machines/types';
import { createRemoteMachineResolver } from '@/services/machines/utils';
import { createChangeSignal } from '@/utils/changeSignal';

import type { ActivitySnapshot } from '@factory/daemon-sdk/activity';
import type { DaemonOpenedSessionInfo } from '@factory/droid-sdk-core/protocol/daemon';
import type { SubagentInvocationSummary } from '@factory/droid-sdk-core/protocol/droid';
import type {
  SessionArtifact,
  SessionTag,
} from '@factory/droid-sdk-core/protocol/session';
import type { MetricLabels } from '@factory/logging/metrics/types';

interface DraftEntry extends Omit<CatalogEntry, 'pullRequest' | 'mission'> {
  tags: readonly SessionTag[] | undefined;
  messagesCount: number | undefined;
  archived: boolean;
  /**
   * Prompts pending on the session, as its daemon counted them or, until a
   * daemon reports, as the backend recorded what it waits on.
   */
  pendingPermissions: number | undefined;
  pendingQuestions: number | undefined;
  artifacts: readonly SessionArtifact[] | undefined;
  /** Its daemon reports the working state; the backend recorded it otherwise. */
  live: boolean;
}

/** A backend list the catalog reads newest first, and how far it read. */
interface BackendList {
  readonly listPage: (
    signal: AbortSignal,
    cursor: string | null,
    query?: string
  ) => Promise<BackendSessionPage>;
  rows: Map<string, BackendSessionRow>;
  /**
   * Reads the page after the oldest row loaded; null before a first read
   * and once the list is read to its end.
   */
  cursor: string | null;
  /**
   * The next relist reads this list from scratch, a few pages deep, and
   * replaces what older pages loaded; set when a view opens unless such a
   * read succeeded moments ago, and kept until one succeeds.
   */
  fullRead: boolean;
  /** When the last full read of this list succeeded; epoch milliseconds. */
  lastFullReadAt: number | undefined;
}

const secondsToMs = (value: number): number => value * 1000;

/** The top-level droid listed above `entry`, or `entry` itself. */
function rootOf<
  T extends { sessionId: string; parentSessionId: string | null },
>(entry: T, byId: ReadonlyMap<string, T>): T {
  const seen = new Set<string>();
  let current = entry;
  while (current.parentSessionId && !seen.has(current.sessionId)) {
    seen.add(current.sessionId);
    const parent = byId.get(current.parentSessionId);
    if (!parent) break;
    current = parent;
  }
  return current;
}

function emptyDraft(sessionId: string, machineId: string): DraftEntry {
  return {
    sessionId,
    machineId,
    parentSessionId: null,
    title: '',
    cwd: '',
    workingState: DroidWorkingState.Idle,
    promptKind: null,
    createdAt: 0,
    updatedAt: 0,
    tags: undefined,
    messagesCount: undefined,
    archived: false,
    pendingPermissions: undefined,
    pendingQuestions: undefined,
    artifacts: undefined,
    live: false,
  };
}

const isWorkingRow = (row: BackendSessionRow): boolean =>
  row.droidStatus === DroidExecutionStatus.Running ||
  row.droidStatus === DroidExecutionStatus.Pending;

/**
 * A row's state as the backend recorded it. A waiting session's turn runs,
 * so only a working row's attention counts.
 */
function fromBackendRow(row: BackendSessionRow, machineId: string): DraftEntry {
  const working = isWorkingRow(row);
  const attention = working ? row.attention : undefined;
  return {
    ...emptyDraft(row.id, machineId),
    parentSessionId: row.callingSessionId ?? row.parent ?? null,
    title: row.title ?? '',
    cwd: row.originalWorkingDirectory ?? '',
    workingState: attention
      ? DroidWorkingState.WaitingForToolConfirmation
      : working
        ? DroidWorkingState.Thinking
        : DroidWorkingState.Idle,
    pendingPermissions:
      attention?.kind === MissionAgentAttentionKind.Permission ? 1 : undefined,
    pendingQuestions:
      attention?.kind === MissionAgentAttentionKind.AskUser ? 1 : undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    tags: row.tags,
    messagesCount: row.messagesCount,
    archived: Boolean(row.archivedAt),
    artifacts: row.artifacts,
  };
}

/**
 * Applies what a connected machine's daemon listed about its opened
 * sessions, which is fresher than the backend. A connected daemon decides
 * the working state, so a droid it doesn't hold open is idle whatever the
 * backend last recorded; the activity store names the state of those it
 * holds open. The backend decides which droids are listed: an opened
 * session it doesn't list is left out, unless a droid it lists started it.
 */
function applyListing(
  drafts: Map<string, DraftEntry>,
  machineId: string,
  listing: DaemonListing
): void {
  const listed = new Set(drafts.keys());
  const hasListedAncestor = (session: DaemonOpenedSessionInfo): boolean => {
    const seen = new Set<string>();
    let parentId = session.callingSessionId;
    while (parentId && !seen.has(parentId)) {
      if (listed.has(parentId)) return true;
      seen.add(parentId);
      parentId = listing.opened.get(parentId)?.callingSessionId;
    }
    return false;
  };
  for (const draft of drafts.values()) {
    if (draft.machineId === machineId) {
      draft.workingState = DroidWorkingState.Idle;
      draft.pendingPermissions = undefined;
      draft.pendingQuestions = undefined;
    }
  }
  for (const session of listing.opened.values()) {
    const draft =
      drafts.get(session.sessionId) ??
      (hasListedAncestor(session)
        ? emptyDraft(session.sessionId, machineId)
        : undefined);
    if (!draft) continue;
    draft.machineId = machineId;
    draft.cwd = session.cwd ?? draft.cwd;
    draft.parentSessionId = session.callingSessionId ?? draft.parentSessionId;
    draft.tags = session.tags ?? draft.tags;
    draft.updatedAt = Math.max(draft.updatedAt, secondsToMs(session.updatedAt));
    // The daemon counts an opened session's messages only when it opens, so
    // the backend's count may be fresher.
    draft.messagesCount =
      draft.messagesCount === undefined
        ? session.messagesCount
        : Math.max(draft.messagesCount, session.messagesCount ?? 0);
    draft.pendingPermissions = session.pendingPermissionRequestCount;
    draft.pendingQuestions = session.pendingAskUserRequestCount;
    drafts.set(session.sessionId, draft);
  }
}

/**
 * A daemon counts no messages during a droid's first turn, so a droid that
 * works or waits is never empty. Neither is a mission's lead: with Cloud Sync
 * off it registers with the backend without its messages.
 */
function isEmpty(draft: DraftEntry): boolean {
  return (
    draft.messagesCount === 0 &&
    draft.workingState === DroidWorkingState.Idle &&
    draft.promptKind === null &&
    !isMissionV2OrchestratorSession(draft.tags)
  );
}

/** Listed idle below the window, a droid with no messages would be empty. */
function canFillIn(draft: DraftEntry): boolean {
  return (
    draft.messagesCount !== 0 || isMissionV2OrchestratorSession(draft.tags)
  );
}

/** An archived droid, and one its tags exclude, list on no machine. */
function canList({
  archived,
  tags,
}: Pick<DraftEntry, 'archived' | 'tags'>): boolean {
  return (
    !archived && getDroidEligibility({ tags }) !== DroidEligibility.Excluded
  );
}

function isListable(draft: DraftEntry): boolean {
  return canList(draft) && !isEmpty(draft);
}

/**
 * Keeps every droid that works or waits, and idle droids active since
 * `windowStart`; when fewer than `minListed` top-level droids are kept,
 * counting subagents listed on their own, the newest older ones fill in. A
 * state no daemon reported live is the backend's last record, so it only
 * counts inside the window, and a droid filling in is idle and waits on
 * nothing. Subagents follow the droid that started them. A subagent that
 * works or waits while that droid is not `loaded` yet, being on a later
 * page, is listed on its own.
 */
function applyRecency(
  entries: DraftEntry[],
  {
    windowStart,
    minListed,
  }: Pick<CatalogMergeInput, 'windowStart' | 'minListed'>,
  loaded: ReadonlySet<string>
): Pick<CatalogMerge, 'olderLoaded' | 'listedSince'> & {
  kept: DraftEntry[];
} {
  const byId = new Map(entries.map((entry) => [entry.sessionId, entry]));
  const active = new Set<string>();
  for (const entry of entries) {
    if (
      !entry.live ||
      (entry.promptKind === null &&
        entry.workingState === DroidWorkingState.Idle)
    ) {
      continue;
    }
    let current: DraftEntry | undefined = entry;
    while (current && !active.has(current.sessionId)) {
      active.add(current.sessionId);
      current = current.parentSessionId
        ? byId.get(current.parentSessionId)
        : undefined;
    }
  }
  const kept = new Set<string>();
  const older: DraftEntry[] = [];
  for (const entry of entries) {
    if (entry.parentSessionId !== null) {
      if (!loaded.has(entry.parentSessionId) && active.has(entry.sessionId)) {
        entry.parentSessionId = null;
        kept.add(entry.sessionId);
      }
      continue;
    }
    if (active.has(entry.sessionId) || entry.updatedAt >= windowStart) {
      kept.add(entry.sessionId);
    } else {
      older.push(entry);
    }
  }
  const fill = older
    .filter(canFillIn)
    .toSorted((left, right) => right.updatedAt - left.updatedAt)
    .slice(0, Math.max(0, minListed - kept.size));
  const filled = new Set(fill.map((entry) => entry.sessionId));
  const listed: DraftEntry[] = [];
  for (const entry of entries) {
    const root = rootOf(entry, byId).sessionId;
    if (filled.has(root)) {
      if (!canFillIn(entry)) continue;
      // Nothing under a droid that fills in works or waits live, so a working
      // state or prompt there is a backend record from outside the window.
      entry.workingState = DroidWorkingState.Idle;
      entry.promptKind = null;
    } else if (!kept.has(root)) {
      continue;
    }
    listed.push(entry);
  }
  // A droid passed over for having no messages may be newer than the droids
  // that filled in, and loading older droids lists it.
  let listedSince = fill.at(-1)?.updatedAt ?? windowStart;
  for (const entry of older) {
    if (!canFillIn(entry)) listedSince = Math.max(listedSince, entry.updatedAt);
  }
  return {
    kept: listed,
    olderLoaded: older.length > fill.length,
    listedSince,
  };
}

function toCatalogEntry(draft: DraftEntry): CatalogEntry {
  return {
    sessionId: draft.sessionId,
    machineId: draft.machineId,
    parentSessionId: draft.parentSessionId,
    title: draft.title,
    cwd: draft.cwd,
    workingState: draft.workingState,
    promptKind: draft.promptKind,
    pullRequest: getDroidPullRequest(draft.artifacts),
    mission: getDroidMission(draft.tags),
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
  };
}

/**
 * The droids other clients started on remote machines: the backend list,
 * updated with what the daemons of connected machines report, ported from
 * Desktop's session list. Droids on this host belong to its own daemon.
 */
export function mergeCatalogEntries(input: CatalogMergeInput): CatalogMerge {
  const resolveMachine = createRemoteMachineResolver(input.machines);
  const drafts = new Map<string, DraftEntry>();
  for (const row of input.backendRows) {
    const machineId = resolveMachine(row);
    if (machineId) drafts.set(row.id, fromBackendRow(row, machineId));
  }
  for (const [machineId, listing] of input.listings) {
    applyListing(drafts, machineId, listing);
  }
  for (const draft of drafts.values()) {
    const reported = input.activity.get(draft.sessionId, draft.machineId);
    // A report from before the machine dropped is stale, as its listing is.
    if (reported?.current) {
      draft.workingState = reported.state;
      draft.live = true;
      // The backend recorded the attention before any daemon reported; a
      // listed draft carries its listing's counts instead.
      if (!input.listings.has(draft.machineId)) {
        draft.pendingPermissions = undefined;
        draft.pendingQuestions = undefined;
      }
      // Only a turn state other than Idle is activity: a closing worker and
      // a reconnect also send Idle, which keeps the time the droid had, and
      // an Idle refined to show waiting still runs no turn.
      if (reported.source !== ActivitySource.Listing) {
        const heard = input.heardAt.get(draft.sessionId);
        draft.updatedAt = Math.max(
          draft.updatedAt,
          toTurnState(reported.state) === DroidWorkingState.Idle
            ? 0
            : reported.changedAtMs,
          heard?.machineId === draft.machineId ? heard.at : 0
        );
      }
    }
    const heard = input.titles.get(draft.sessionId);
    if (heard?.machineId === draft.machineId) draft.title = heard.title;
    if (input.archived.has(draft.sessionId)) draft.archived = true;
    draft.promptKind = getListedPromptKind(draft);
    if (!draft.createdAt) draft.createdAt = draft.updatedAt;
  }
  const { kept, olderLoaded, listedSince } = applyRecency(
    [...drafts.values()].filter(isListable),
    input,
    new Set(drafts.keys())
  );
  return { entries: kept.map(toCatalogEntry), olderLoaded, listedSince };
}

/**
 * Merges a read from the top of a newest-first list into the stored rows.
 * The read replaces the rows it covers, and drops a stored row it should
 * have returned but didn't, such as an archived one. Stored rows older than
 * the read, from pages read earlier, are kept with the cursor past them when
 * the read reaches back into them, unless the read reached the end of the
 * list (`readCursor` being its end marker).
 */
function mergeNewestPages({
  stored,
  storedCursor,
  read,
  readCursor,
  complete,
}: {
  stored: ReadonlyMap<string, BackendSessionRow>;
  storedCursor: string | null;
  read: readonly BackendSessionRow[];
  readCursor: string | null;
  complete: boolean;
}): { rows: Map<string, BackendSessionRow>; cursor: string | null } {
  const rows = new Map(read.map((row) => [row.id, row]));
  if (complete) return { rows, cursor: readCursor };
  if (read.length === 0) return { rows: new Map(stored), cursor: storedCursor };
  const oldest = Math.min(...read.map((row) => row.updatedAt));
  // A read that ends before every stored row may leave rows between them
  // unread, which only its own cursor reaches.
  if (![...stored.values()].some((row) => row.updatedAt >= oldest)) {
    return { rows, cursor: readCursor };
  }
  let keptOlder = false;
  for (const [id, row] of stored) {
    // Rows tied with the oldest read may sit on the next page.
    if (rows.has(id) || row.updatedAt > oldest) continue;
    rows.set(id, row);
    keptOlder = true;
  }
  return { rows, cursor: keptOlder ? storedCursor : readCursor };
}

const rowRun = (row: BackendSessionRow): SessionRun => ({
  working: isWorkingRow(row),
  progress: row.messagesCount ?? 0,
});

/**
 * The earliest activity among loaded rows, which "Load older" moves
 * the window back to. Epoch milliseconds; infinite when nothing is loaded.
 */
function oldestLoadedAt(backendRows: Iterable<BackendSessionRow>): number {
  let oldest = Number.POSITIVE_INFINITY;
  for (const row of backendRows) oldest = Math.min(oldest, row.updatedAt);
  return oldest;
}

function toDroid(
  entry: CatalogEntry,
  preview: DroidPreview,
  question: string,
  subagentSummary?: SubagentInvocationSummary
): Droid {
  const { title, subagentType } = getSubagentRowLabel(
    entry.title,
    subagentSummary
  );
  return {
    sessionId: entry.sessionId,
    parentSessionId: entry.parentSessionId,
    machineId: entry.machineId,
    source: DroidSource.Elsewhere,
    // Orders droids by when they started, after this TUI's own.
    joinOrdinal: entry.createdAt,
    title,
    cwd: entry.cwd,
    worktree: null,
    workingState: entry.workingState,
    queuedCount: 0,
    // The lists carry the kind of prompt, not its text; a question comes
    // from the preview read, and opening shows any other prompt.
    prompt: entry.promptKind
      ? {
          kind: entry.promptKind,
          text: entry.promptKind === DroidPromptKind.AskUser ? question : '',
          sessionId: entry.sessionId,
        }
      : null,
    preview,
    stopping: false,
    starting: false,
    startFailure: null,
    lastActivityAt: entry.updatedAt,
    titlePending: false,
    firstMessage: '',
    subagentType,
    mission: entry.mission,
    pullRequest: entry.pullRequest,
  };
}

/** A droid read outside the list, which has no preview read yet. */
function toUnlistedDroid(draft: DraftEntry): Droid {
  return toDroid(toCatalogEntry(draft), EMPTY_PREVIEW, '');
}

/**
 * The droid a backend row records on a machine, projected as a listed row
 * is, however old, with whether the row is archived.
 */
export function toRemoteDroid(
  row: BackendSessionRow,
  machineId: string
): Droid & Pick<BackendSessionRow, 'archivedAt'> {
  return {
    ...toUnlistedDroid(fromBackendRow(row, machineId)),
    archivedAt: row.archivedAt,
  };
}

/**
 * A search match the list doesn't hold, shown on its own since its parent
 * may not match. Every droid that works or waits is listed, so a working
 * state or prompt here is a backend record from before it went idle.
 */
function toMatchDroid(draft: DraftEntry): Droid {
  return toUnlistedDroid({
    ...draft,
    parentSessionId: null,
    workingState: DroidWorkingState.Idle,
    promptKind: null,
  });
}

function connectedRemoteIds(machines: readonly MachineEntry[]): Set<string> {
  return new Set(
    machines
      .filter(
        (machine) =>
          machine.kind !== MachineKind.ThisMachine &&
          machine.state === MachineState.Connected
      )
      .map((machine) => machine.id)
  );
}

const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...a].every((id) => b.has(id));

/**
 * Droids on remote machines that other clients started, such as Desktop or
 * another TUI. The backend list decides which droids are listed; the daemons
 * of connected machines only update them. It opens no connection itself,
 * but while held has the warmer dial, without waking, each machine with a
 * recent droid, and wake a paused one for a droid the user is likely to
 * open next: one that works or waits, or one of the latest idle droids. It
 * loads the droids those daemons report working or waiting, so their rows
 * are live, and those idle droids, starting any their daemon has closed.
 * Working-state and title notifications keep rows current. While the view
 * holds the catalog, the backend list is read on open, every minute, and
 * for an unknown droid a notification or a machine's listing reports; a
 * machine's opened sessions are listed when it connects.
 */
export class RemoteDroidCatalog {
  private readonly host: RemoteDroidCatalogHost;

  private readonly changes = createChangeSignal('RemoteDroidCatalog');

  /** The backend's session list, which leaves out every mission session. */
  private readonly sessions: BackendList;

  /**
   * The Missions 2.0 leads, which only the backend's mission list has; their
   * agents nest under them from the mission's roster.
   */
  private readonly missionLeads: BackendList;

  /** A full backend read is running; older droids can't load meanwhile. */
  private fullReadInFlight = false;

  /** The first relist answered; until then the view shows a loading line. */
  private loadedOnce = false;

  /** The first relist since the view opened answered. */
  private visitRelisted = false;

  /**
   * When the visit that measures its load started, and its cohort: warm once
   * a relist answered before it. Cleared once counted.
   */
  private visitLoad:
    | { startedAt: number; cohort: NonNullable<MetricLabels['cohort']> }
    | undefined;

  /** Idle droids active before this aren't listed; set when a view opens. */
  private windowStart: number;

  /** The last rebuild left out a listable droid older than the window. */
  private olderLoaded = false;

  /** Where the last rebuild's idle droids reach back to; see {@link CatalogMerge}. */
  private listedSince: number;

  private olderInFlight: Promise<void> | undefined;

  private olderFailed = false;

  /** Counts view openings, so a read of older droids a closed view started is dropped. */
  private visit = 0;

  private loadState: CatalogLoadState = {
    ...IDLE_CATALOG_LOAD_STATE,
    loading: true,
  };

  /**
   * Machines the next relist lists: connected machines without a listing
   * when a view opens.
   */
  private readonly listOnRefresh = new Set<string>();

  /**
   * Follows the remote machines, and has each listed as it connects while a
   * view holds the catalog.
   */
  private machineWatch: LiveRemoteMachineWatch | undefined;

  /** Replaced on each change: also a `useSyncExternalStore` snapshot. */
  private archived: ReadonlySet<string> = new Set();

  /** Sessions any source listed, or that already caused a backend read. */
  private readonly known = new Set<string>();

  /** See {@link CatalogMergeInput.heardAt}. */
  private readonly heardAt = new Map<string, HeardActivity>();

  /**
   * `question`: the one a droid waiting on a question asks.
   * `readOnConnect`: an empty or failed backend read, which the daemon may
   * answer once the machine connects.
   */
  private readonly previews = new Map<
    string,
    {
      updatedAt: number;
      preview: DroidPreview;
      question: string;
      readOnConnect: boolean;
    }
  >();

  private previewQueue: string[] = [];

  /** The rows on screen that can show a preview, from the last {@link requestPreviews}. */
  private visible: readonly string[] = [];

  /** The machines on screen, from the last {@link setMachinesOnScreen} that settled. */
  private onScreenMachines: ReadonlySet<string> = new Set();

  /** The selected droid, from the last {@link setMachinesOnScreen} that settled. */
  private selectedSessionId: string | undefined;

  private readonly previewsInFlight = new Set<string>();

  /** The droids the latest search found, which the list may not hold. */
  private matches = new Map<string, Droid>();

  /** The last {@link getMatchPreviews}, kept while its previews stay the same. */
  private matchPreviews: ReadonlyMap<string, DroidPreview> = new Map();

  private snapshot: readonly Droid[] = [];

  private byId = new Map<string, Droid>();

  /** Changes arrived while no view held the catalog; applied on the next read. */
  private dirty = false;

  private machines: readonly MachineEntry[] = [];

  private connected = new Set<string>();

  private refreshInFlight: Promise<void> | undefined;

  private refreshAgain = false;

  private holds = 0;

  /** The idle droids this visit started loading ahead of being opened. */
  private idlePreloads = new Set<string>();

  /** The warmer, held while the view holds the catalog. */
  private warmHold: RemoteSessionWarmerHold | undefined;

  private intervalTimer: ReturnType<typeof setInterval> | undefined;

  /** The pending backend read for unknown droids that notifications reported. */
  private unknownReadTimer: ReturnType<typeof setTimeout> | undefined;

  /** The pending {@link setMachinesOnScreen}, until its machines stay on screen. */
  private onScreenTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly abort = new AbortController();

  private unsubscribers: Array<() => void> = [];

  constructor(host: RemoteDroidCatalogHost) {
    this.host = host;
    this.sessions = {
      listPage: (signal, cursor, query) =>
        host.listBackendSessionPage(signal, cursor, query),
      rows: new Map(),
      cursor: null,
      fullRead: true,
      lastFullReadAt: undefined,
    };
    this.missionLeads = {
      listPage: async (signal, cursor, query) => {
        const page = await host.listBackendMissionPage(signal, cursor, query);
        return {
          ...page,
          rows: page.rows.filter((row) =>
            isMissionV2OrchestratorSession(row.tags)
          ),
        };
      },
      rows: new Map(),
      cursor: null,
      fullRead: true,
      lastFullReadAt: undefined,
    };
    this.windowStart = host.now() - DROIDS_VIEW_ELSEWHERE_WINDOW_MS;
    this.listedSince = this.windowStart;
  }

  start(): void {
    if (this.unsubscribers.length > 0 || this.abort.signal.aborted) return;
    this.machines = this.host.getMachines();
    this.connected = connectedRemoteIds(this.machines);
    const { liveSessions } = this.host;
    const machineWatch = liveSessions.holdMachines();
    this.machineWatch = machineWatch;
    this.watchMachines();
    this.unsubscribers.push(
      () => machineWatch.release(),
      this.host.activity.subscribe((machineId, changed, write) =>
        this.handleActivity(machineId, changed, write)
      ),
      liveSessions.subscribe(() => this.handleLiveChange()),
      this.host.subscribeToArchiveState(
        (machineId, { sessionId, archivedAt }) => {
          // This host's droids belong to its own daemon and are never
          // listed, though a search can hold them as matches.
          if (machineId === LOCAL_MACHINE_ID && !this.matches.has(sessionId)) {
            return;
          }
          if (archivedAt) {
            this.markArchived(sessionId);
          } else if (this.archived.has(sessionId)) {
            const archived = new Set(this.archived);
            archived.delete(sessionId);
            this.archived = archived;
            this.changes.notify();
            if (this.holds > 0) void this.refresh();
          }
        }
      ),
      this.host.subscribeMachines(() => this.handleMachinesChanged())
    );
  }

  /** Stops listing a droid archived without its daemon, which sends no archive event. */
  markArchived(sessionId: string): void {
    if (this.archived.has(sessionId)) return;
    this.archived = new Set(this.archived).add(sessionId);
    this.invalidate();
    // A search match the list doesn't hold leaves the rows unchanged.
    this.changes.notify();
  }

  dispose(): void {
    this.abort.abort();
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
    this.machineWatch = undefined;
    this.stopTimers();
    this.holds = 0;
    this.visitLoad = undefined;
    this.warmHold?.release();
    this.warmHold = undefined;
    this.previewQueue = [];
    this.visible = [];
    this.onScreenMachines = new Set();
    this.selectedSessionId = undefined;
    this.snapshot = [];
    this.byId = new Map();
    this.changes.notify();
  }

  readonly subscribe = this.changes.subscribe;

  /**
   * Also a `useSyncExternalStore` snapshot, so applying changes that arrived
   * while released neither loads droids nor notifies: it runs during a render.
   */
  readonly getDroids = (): readonly Droid[] => {
    if (this.dirty) this.rebuild({ notify: false });
    return this.snapshot;
  };

  /**
   * Keeps the catalog relisting while the view is open; relists at once.
   * Returns the release. With `measureLoad`, a hold that starts a visit
   * counts how long its first relist takes, or that it closed first.
   */
  hold({ measureLoad = false }: { measureLoad?: boolean } = {}): () => void {
    this.holds += 1;
    if (this.holds === 1) {
      this.warmHold = this.host.warmer.hold();
      this.idlePreloads.clear();
      // Each visit starts from the recent window, and a full read replaces
      // older pages loaded before. Soon after one, a visit reads the first
      // page. A visit lists only machines without a listing, such as ones
      // that connected meanwhile: notifications kept the rest current.
      const now = this.host.now();
      this.visit += 1;
      this.visitRelisted = false;
      this.visitLoad = measureLoad
        ? { startedAt: now, cohort: this.loadedOnce ? 'warm' : 'cold' }
        : undefined;
      for (const list of this.backendLists) {
        list.fullRead =
          list.lastFullReadAt === undefined ||
          now - list.lastFullReadAt >= DROIDS_VIEW_RECENT_FULL_READ_MS;
      }
      for (const machineId of this.connected) {
        if (!this.getListing(machineId)) this.listOnRefresh.add(machineId);
      }
      this.olderInFlight = undefined;
      this.olderFailed = false;
      this.windowStart = now - DROIDS_VIEW_ELSEWHERE_WINDOW_MS;
      this.rebuild();
      this.watchMachines();
      this.intervalTimer = setInterval(() => {
        // Computers pause and wake while the view stays open, and their
        // provider state decides which ones are dialed, so the relist waits
        // for it, bounded so a hung reload can't stop the relists.
        void withTimeout(
          this.host.refreshMachines(),
          DROIDS_VIEW_MACHINES_LOAD_WAIT_MS
        )
          .catch((error: unknown) => {
            if (!isTimeoutError(error)) throw error;
            logWarn(
              '[DroidsView] Relisting droids before the computers reloaded',
              {
                timeout: DROIDS_VIEW_MACHINES_LOAD_WAIT_MS,
              }
            );
          })
          .finally(() => {
            void this.refresh();
          });
      }, DROIDS_VIEW_CATALOG_REFRESH_MS);
      this.intervalTimer.unref?.();
    } else if (this.dirty) {
      this.rebuild();
    }
    void this.refresh();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds -= 1;
      if (this.holds === 0) {
        this.recordVisitLoad(DroidsViewLoadOutcome.Abandoned);
        this.stopTimers();
        this.visible = [];
        this.onScreenMachines = new Set();
        this.selectedSessionId = undefined;
        this.warmHold?.release();
        this.warmHold = undefined;
        this.watchMachines();
        if (this.updateLoadState()) this.changes.notify();
      }
    };
  }

  /** A `useSyncExternalStore` snapshot, like {@link getDroids}. */
  readonly getLoadState = (): CatalogLoadState => this.loadState;

  /**
   * The latest message read of each search match the list doesn't hold. A
   * `useSyncExternalStore` snapshot, like {@link getDroids}.
   */
  readonly getMatchPreviews = (): ReadonlyMap<string, DroidPreview> => {
    const next = new Map<string, DroidPreview>();
    for (const sessionId of this.matches.keys()) {
      const cached = this.previews.get(sessionId);
      if (cached && !this.byId.has(sessionId)) {
        next.set(sessionId, cached.preview);
      }
    }
    const last = this.matchPreviews;
    if (
      next.size !== last.size ||
      [...next].some(([sessionId, preview]) => last.get(sessionId) !== preview)
    ) {
      this.matchPreviews = next;
    }
    return this.matchPreviews;
  };

  /**
   * The remote droids archived since the catalog started, which a search
   * read before may still hold. A `useSyncExternalStore` snapshot, like
   * {@link getDroids}.
   */
  readonly getArchivedIds = (): ReadonlySet<string> => this.archived;

  /**
   * A page of the remote droids whose title contains `query`, ignoring
   * case, or whose session id starts with it, however old, from the session list and the Missions 2.0 leads,
   * placed on their machines as listed rows are. Pass the previous page's
   * `cursors` for the next page. Droids on this host, archived ones and
   * those the list would leave out are dropped. The listed droids are left
   * alone. A match on screen gets its latest message as a listed row does,
   * through {@link requestPreviews}. Rejects when a list fails, and when
   * `signal` aborts, holding no matches for a search dropped that way.
   */
  async search(
    query: string,
    { signal, cursors }: { signal: AbortSignal; cursors?: CatalogSearchCursors }
  ): Promise<CatalogSearchPage> {
    // A list a previous page read to its end isn't read again.
    const readPage = (list: BackendList, cursor: string | null | undefined) =>
      cursor === null
        ? Promise.resolve<BackendSessionPage>({ rows: [], nextCursor: null })
        : list.listPage(signal, cursor ?? null, query);
    const [sessions, leads] = await Promise.all([
      readPage(this.sessions, cursors?.sessions),
      readPage(this.missionLeads, cursors?.missionLeads),
    ]);
    // A server that drops the query, or reads % and _ in it as wildcards,
    // must not list unrelated sessions as matches.
    const rows = [...sessions.rows, ...leads.rows].filter((row) =>
      matchesDroidSearch(row, query)
    );
    // Matches on machines the inventory hasn't loaded or read by the end of
    // the wait are dropped.
    await this.waitForMachines(rows, 'search');
    // A search dropped during that wait must not replace the matches of the
    // one that superseded it.
    signal.throwIfAborted();
    const resolveMachine = createRemoteMachineResolver(this.host.getMachines());
    const droids = rows.flatMap((row) => {
      const machineId = resolveMachine(row);
      if (!machineId || this.archived.has(row.id)) return [];
      const draft = fromBackendRow(row, machineId);
      return isListable(draft) ? [toMatchDroid(draft)] : [];
    });
    if (!cursors) this.matches = new Map();
    for (const droid of droids) this.matches.set(droid.sessionId, droid);
    const next: CatalogSearchCursors = {
      sessions: sessions.nextCursor ?? null,
      missionLeads: leads.nextCursor ?? null,
    };
    return {
      droids,
      cursors:
        next.sessions === null && next.missionLeads === null ? undefined : next,
    };
  }

  /**
   * Holds this machine's matches for the first page {@link search} just
   * read, so a match on screen gets its latest message as a backend match
   * does, read from this machine's daemon.
   */
  addLocalMatches(droids: readonly Droid[]): void {
    for (const droid of droids) this.matches.set(droid.sessionId, droid);
  }

  private get backendLists(): readonly BackendList[] {
    return [this.sessions, this.missionLeads];
  }

  private *loadedRows(): Generator<BackendSessionRow> {
    for (const list of this.backendLists) yield* list.rows.values();
  }

  /**
   * Waits until the inventory has loaded and tried to read the computers
   * these rows run on that its list leaves out, such as template computers.
   * It asks about no row that lists on no machine: its read would hold the
   * page for nothing. An empty row is asked about, as a daemon can report
   * it working. Each page places its rows on the inventory's machines as it
   * is applied.
   * A row whose computer the inventory doesn't hold then is not listed, is
   * not counted toward the droids a read stops at, and has no machine to
   * dial for a run that changed. The wait is bounded because the computer
   * list request has no timeout; the rows are kept and placed once the
   * machines change.
   */
  private async waitForMachines(
    rows: readonly BackendSessionRow[],
    operation: 'search' | 'list' | 'list-older'
  ): Promise<void> {
    await withTimeout(
      this.host.lookUpMachines(
        rows.filter((row) =>
          canList({ archived: Boolean(row.archivedAt), tags: row.tags })
        )
      ),
      DROIDS_VIEW_MACHINES_LOAD_WAIT_MS
    ).catch((error: unknown) => {
      if (!isTimeoutError(error)) throw error;
      logWarn('[DroidsView] Placing droids before the machines loaded', {
        operation,
        timeout: DROIDS_VIEW_MACHINES_LOAD_WAIT_MS,
      });
    });
  }

  /**
   * Reads the next page of each backend list not read to its end, then
   * lists every loaded droid however old. One read runs at a time. Rejects
   * when a page fails.
   */
  loadOlder(): Promise<void> {
    if (this.abort.signal.aborted) return Promise.resolve();
    if (this.olderInFlight) return this.olderInFlight;
    this.olderFailed = false;
    const visit = this.visit;
    const inFlight = this.runLoadOlder(visit)
      .catch((error: unknown) => {
        if (visit === this.visit) this.olderFailed = true;
        throw error;
      })
      .finally(() => {
        if (this.olderInFlight !== inFlight) return;
        this.olderInFlight = undefined;
        if (this.updateLoadState()) this.changes.notify();
      });
    this.olderInFlight = inFlight;
    if (this.updateLoadState()) this.changes.notify();
    return inFlight;
  }

  private async runLoadOlder(visit: number): Promise<void> {
    // The full read is reading the same pages; continue from where it ends.
    if (this.fullReadInFlight) await this.refreshInFlight;
    if (this.abort.signal.aborted || visit !== this.visit) return;
    const reads = await Promise.allSettled(
      this.backendLists.flatMap((list) => {
        const { cursor } = list;
        if (!cursor) return [];
        return [
          this.readPage(list, cursor).then((page) => ({
            list,
            cursor,
            page,
          })),
        ];
      })
    );
    if (this.abort.signal.aborted || visit !== this.visit) return;
    await this.waitForMachines(
      reads.flatMap((read) =>
        read.status === 'fulfilled' ? read.value.page.rows : []
      ),
      'list-older'
    );
    if (this.abort.signal.aborted || visit !== this.visit) return;
    let failure: unknown;
    for (const read of reads) {
      if (read.status === 'rejected') {
        failure ??= read.reason;
        continue;
      }
      const { list, cursor, page } = read.value;
      for (const row of page.rows) {
        if (!list.rows.has(row.id)) list.rows.set(row.id, row);
        this.known.add(row.id);
      }
      // A relist that moved the cursor meanwhile knows better.
      if (list.cursor === cursor) list.cursor = page.nextCursor ?? null;
    }
    if (failure !== undefined) {
      logWarn('[DroidsView] Could not load older droids from the backend', {
        cause: failure,
      });
    }
    this.windowStart = Math.min(
      this.windowStart,
      oldestLoadedAt(this.loadedRows())
    );
    this.rebuild();
    this.dialMachinesWithDroids();
    if (failure !== undefined) throw failure;
  }

  /** Reads a page of a backend list, failing after {@link DROIDS_VIEW_BACKEND_PAGE_TIMEOUT_MS}. */
  private readPage(
    list: BackendList,
    cursor: string | null
  ): Promise<BackendSessionPage> {
    const timeout = AbortSignal.timeout(DROIDS_VIEW_BACKEND_PAGE_TIMEOUT_MS);
    // Steps before the request, such as refreshing credentials, may not heed
    // the signal, so the wait itself is bounded too.
    return withTimeout(
      list.listPage(AbortSignal.any([this.abort.signal, timeout]), cursor),
      DROIDS_VIEW_BACKEND_PAGE_TIMEOUT_MS
    );
  }

  /** Relists every source; a call during a relist runs one more after it. */
  refresh(): Promise<void> {
    if (this.abort.signal.aborted) return Promise.resolve();
    if (this.refreshInFlight) {
      this.refreshAgain = true;
      return this.refreshInFlight;
    }
    this.refreshInFlight = this.runRefresh().finally(() => {
      this.refreshInFlight = undefined;
      if (this.refreshAgain) {
        this.refreshAgain = false;
        void this.refresh();
      }
    });
    return this.refreshInFlight;
  }

  /**
   * Reads the latest assistant message of idle droids among `sessionIds`,
   * the rows on screen: from the daemon of a connected machine, else from
   * the backend, which never wakes a machine. Earlier requests that haven't
   * started are dropped; reads are cached by the droid's last activity.
   */
  requestPreviews(sessionIds: readonly string[]): void {
    if (this.abort.signal.aborted) return;
    this.visible = sessionIds;
    this.queueVisiblePreviews();
  }

  /**
   * The machines of the rows on screen, whatever the age of their droids,
   * and the selected droid. Once they stay for
   * {@link DROIDS_VIEW_ON_SCREEN_DIAL_DELAY_MS}, the warmer dials the
   * selected droid's machine, and those on screen with droids listed here
   * whose provider doesn't report them running, so rows scrolled past
   * aren't dialed.
   */
  setMachinesOnScreen(
    machineIds: readonly string[],
    selectedSessionId?: string
  ): void {
    if (this.abort.signal.aborted) return;
    clearTimeout(this.onScreenTimer);
    this.onScreenTimer = setTimeout(() => {
      this.onScreenTimer = undefined;
      this.onScreenMachines = new Set(machineIds);
      this.selectedSessionId = selectedSessionId;
      this.dialMachinesWithDroids();
    }, DROIDS_VIEW_ON_SCREEN_DIAL_DELAY_MS);
    this.onScreenTimer.unref?.();
  }

  /**
   * Queues the rows on screen that need a preview. Runs again on every
   * change, because a droid on screen can finish its turn without the rows
   * on screen changing.
   */
  private queueVisiblePreviews(): void {
    this.previewQueue = this.visible.filter((sessionId) => {
      const droid = this.findDroid(sessionId);
      return (
        droid !== undefined &&
        !this.previewsInFlight.has(sessionId) &&
        this.needsPreview(droid)
      );
    });
    this.pumpPreviews();
  }

  private findDroid(sessionId: string): Droid | undefined {
    return this.byId.get(sessionId) ?? this.matches.get(sessionId);
  }

  private needsPreview(droid: Droid): boolean {
    return (
      (droid.prompt === null
        ? droid.workingState === DroidWorkingState.Idle
        : droid.prompt.kind === DroidPromptKind.AskUser) &&
      // A droid this TUI lists itself shows the preview of its live session.
      !this.host.ownsDroid(droid.sessionId) &&
      this.previews.get(droid.sessionId)?.updatedAt !== droid.lastActivityAt
    );
  }

  private pumpPreviews(): void {
    while (
      this.previewsInFlight.size < DROIDS_VIEW_PREVIEW_CONCURRENCY &&
      this.previewQueue.length > 0
    ) {
      const sessionId = this.previewQueue.shift();
      if (!sessionId) break;
      this.previewsInFlight.add(sessionId);
      void this.loadPreview(sessionId).finally(() => {
        this.previewsInFlight.delete(sessionId);
        this.pumpPreviews();
      });
    }
  }

  private async loadPreview(sessionId: string): Promise<void> {
    const droid = this.findDroid(sessionId);
    if (!droid) return;
    const local = droid.machineId === LOCAL_MACHINE_ID;
    const daemon = this.connected.has(droid.machineId)
      ? this.host.getConnectedDaemon(droid.machineId)
      : null;
    const updatedAt = droid.lastActivityAt;
    const { preview, question, readOnConnect } = await readSessionPreview({
      sessionId,
      readDaemonMessages: local
        ? this.host.readLocalSessionMessages
        : daemon
          ? async (query) => (await daemon.getSessionMessages(query)).messages
          : null,
      readBackendMessages: local
        ? null
        : (query) =>
            this.host.listBackendSessionMessages({
              ...query,
              signal: this.abort.signal,
            }),
      onError: (error) => {
        logWarn('[DroidsView] Could not read a remote droid preview', {
          sessionId,
          machineId: droid.machineId,
          cause: error,
        });
      },
    });
    if (this.abort.signal.aborted) return;
    const cached = this.previews.get(sessionId);
    // Droids compare previews by reference, so an equal read keeps the cached
    // one and leaves the row unchanged.
    const samePreviewRead =
      cached !== undefined && samePreview(cached.preview, preview);
    const shownQuestion =
      cached?.updatedAt === updatedAt ? cached.question : '';
    // A failed read is cached too, so the row isn't read again until the
    // droid changes.
    const stored = samePreviewRead ? cached.preview : preview;
    this.previews.set(sessionId, {
      updatedAt,
      preview: stored,
      question,
      readOnConnect,
    });
    // A search match the list doesn't hold isn't rebuilt with the list.
    if (!this.byId.has(sessionId)) {
      if (!samePreviewRead) this.changes.notify();
      return;
    }
    if (!samePreviewRead || shownQuestion !== question) this.invalidate();
  }

  /**
   * Reads the backend list and lists the machines a view opening named;
   * each is applied as it answers. The view's loading line stays until the
   * inventory's first load, the first backend page and those listings
   * answered.
   */
  private async runRefresh(): Promise<void> {
    const visit = this.visit;
    // The inventory's first load starts now, beside the first page's read.
    void this.host.ensureMachinesLoaded();
    const machineIds = [...this.listOnRefresh];
    this.listOnRefresh.clear();
    let pageRead = false;
    let backendFailed = false;
    let listed = false;
    const settleLoading = (): void => {
      if (!pageRead || !listed) return;
      // A relist a closed view started doesn't answer for the open one.
      const relisted = visit === this.visit;
      if (this.loadedOnce && (!relisted || this.visitRelisted)) return;
      this.loadedOnce = true;
      if (relisted) {
        this.visitRelisted = true;
        this.recordVisitLoad(
          backendFailed
            ? DroidsViewLoadOutcome.Error
            : DroidsViewLoadOutcome.Loaded
        );
      }
      if (this.updateLoadState()) this.changes.notify();
    };
    const backend = this.readBackendRows(() => {
      pageRead = true;
      settleLoading();
    })
      .catch((error: unknown) => {
        if (!this.abort.signal.aborted) {
          backendFailed = true;
          logWarn('[DroidsView] Could not list droids from the backend', {
            cause: error,
          });
        }
      })
      .finally(() => {
        pageRead = true;
        settleLoading();
      });
    const daemons = Promise.all(
      machineIds.map((machineId) => this.host.liveSessions.list(machineId))
    ).then(() => {
      listed = true;
      settleLoading();
    });
    await Promise.all([backend, daemons]);
    if (this.abort.signal.aborted) return;
    for (const sessionId of this.previews.keys()) {
      if (!this.findDroid(sessionId)) this.previews.delete(sessionId);
    }
  }

  /**
   * Has the warmer dial, without waking, each machine that isn't connected
   * with a droid that works or waits in the recent window or one of the
   * latest idle droids, with the selected droid, or that is on screen with
   * droids however old, search matches included, unless its provider reports
   * it running: the selected droid's first, then those of droids that work
   * or wait, then newest droid first. A paused computer is woken for a droid
   * that works or waits, or one of the latest idle droids. Other machines are
   * dialed only once on screen, or by the target picker. `changed`
   * machines, whose droids started working or wrote since the last backend
   * read, are dialed again in that order, even after a failed dial moments
   * ago: they are up.
   */
  private dialMachinesWithDroids(changed?: ReadonlySet<string>): void {
    if (!this.warmHold) return;
    const recent = this.host.now() - DROIDS_VIEW_ELSEWHERE_WINDOW_MS;
    const idle = this.latestIdleIds();
    // A running machine's glyph is already settled, so it isn't dialed for
    // being on screen. The warmer skips those reported stopped.
    const running = new Set(
      this.host
        .getMachines()
        .filter(({ state }) => state === MachineState.Running)
        .map(({ id }) => id)
    );
    this.warmHold.warm(
      [...this.snapshot, ...this.matches.values()].flatMap((droid) => {
        const active =
          droid.lastActivityAt >= recent &&
          isDroidActive(droid.workingState, droid.prompt);
        const wake = active || idle.has(droid.sessionId);
        if (
          !wake &&
          droid.sessionId !== this.selectedSessionId &&
          !(
            this.onScreenMachines.has(droid.machineId) &&
            !running.has(droid.machineId)
          )
        ) {
          return [];
        }
        return [
          {
            sessionId: droid.sessionId,
            machineId: droid.machineId,
            active,
            wake,
            lastActivityAt: droid.lastActivityAt,
          },
        ];
      }),
      {
        isConnected: (machineId) => this.connected.has(machineId),
        priority: this.selectedSessionId,
        changed,
      }
    );
  }

  /**
   * Reads each backend list newest first, applying each page as it answers;
   * `onFirstPage` runs once every list answered its first page. A full read,
   * the first of a visit, reads a list on while at most
   * {@link DROIDS_VIEW_IDLE_DISPLAY_LIMIT} listable top-level droids are
   * loaded and either the oldest row is inside the window or fewer than
   * {@link DROIDS_VIEW_ELSEWHERE_MIN_LISTED} are loaded, at most
   * {@link DROIDS_VIEW_BACKEND_SESSION_PAGE_LIMIT} pages, then drops rows
   * older pages loaded before. Other relists read the first page, keeping
   * older pages loaded during the visit. Machines with recent or changed
   * droids are dialed as pages answer. Rejects when a page fails; the rows
   * of earlier reads stay.
   */
  private async readBackendRows(onFirstPage: () => void): Promise<void> {
    const lists = this.backendLists.map((list) => ({
      list,
      full: list.fullRead,
    }));
    const full = lists.some((read) => read.full);
    if (full) {
      this.fullReadInFlight = true;
      if (this.updateLoadState()) this.changes.notify();
    }
    let unanswered = lists.length;
    const answered = (): void => {
      unanswered -= 1;
      if (unanswered === 0) onFirstPage();
    };
    try {
      const reads = await Promise.allSettled(
        lists.map((read) =>
          this.readBackendPages(read.list, read.full, answered)
        )
      );
      if (this.abort.signal.aborted) return;
      // A list that read in full isn't read in full again because another failed.
      reads.forEach((read, index) => {
        const { list, full: listFull } = lists[index];
        if (read.status !== 'fulfilled' || !listFull) return;
        list.fullRead = false;
        list.lastFullReadAt = this.host.now();
      });
      const failed = reads.find((read) => read.status === 'rejected');
      if (failed) throw failed.reason;
    } finally {
      if (full) {
        this.fullReadInFlight = false;
        if (this.updateLoadState()) this.changes.notify();
      }
    }
  }

  private async readBackendPages(
    list: BackendList,
    full: boolean,
    onFirstPage: () => void
  ): Promise<void> {
    const rows: BackendSessionRow[] = [];
    const pageLimit = full ? DROIDS_VIEW_BACKEND_SESSION_PAGE_LIMIT : 1;
    // On the first read every row would count as changed.
    const compare = list.rows.size > 0;
    let listed = 0;
    let cursor: string | null = null;
    for (let pages = 1; pages <= pageLimit; pages += 1) {
      const page = await this.readPage(list, cursor);
      if (this.abort.signal.aborted) return;
      // A page that answers after the view closed is applied and asks for
      // no computer.
      if (this.holds > 0) await this.waitForMachines(page.rows, 'list');
      if (this.abort.signal.aborted) return;
      const resolveMachine = createRemoteMachineResolver(
        this.host.getMachines()
      );
      const changed = new Set<string>();
      for (const row of page.rows) {
        rows.push(row);
        this.known.add(row.id);
        const machineId = resolveMachine(row);
        const draft = machineId ? fromBackendRow(row, machineId) : null;
        const listable = draft !== null && isListable(draft);
        if (
          draft?.parentSessionId === null &&
          listable &&
          !this.archived.has(row.id) &&
          (row.updatedAt >= this.windowStart || canFillIn(draft))
        ) {
          listed += 1;
        }
        const stored = list.rows.get(row.id);
        if (
          machineId &&
          listable &&
          compare &&
          row.updatedAt >= this.windowStart &&
          ranSince(stored && rowRun(stored), rowRun(row))
        ) {
          changed.add(machineId);
        }
      }
      const readCursor = page.nextCursor ?? null;
      const merged = mergeNewestPages({
        stored: list.rows,
        // A full read replaces older pages at its end, so it reads on from
        // its own last page.
        storedCursor: full ? readCursor : list.cursor,
        read: rows,
        readCursor,
        complete: !page.nextCursor,
      });
      list.rows = merged.rows;
      list.cursor = merged.cursor;
      this.rebuild();
      if (pages === 1) onFirstPage();
      this.dialMachinesWithDroids(changed);
      // A page can be empty yet resumable: the mission list drops non-lead
      // rows, and the backend stops a page at its scan cap.
      const oldest = page.rows.at(-1);
      if (
        !page.nextCursor ||
        listed > DROIDS_VIEW_IDLE_DISPLAY_LIMIT ||
        (oldest !== undefined &&
          oldest.updatedAt < this.windowStart &&
          listed >= DROIDS_VIEW_ELSEWHERE_MIN_LISTED)
      ) {
        break;
      }
      cursor = page.nextCursor;
    }
    if (full && list.rows.size > rows.length) {
      list.rows = new Map(rows.map((row) => [row.id, row]));
      this.rebuild();
    }
  }

  /**
   * Follows the remote machines, and has the store list each as it connects
   * while a view holds the catalog. This host's droids belong to its own
   * daemon.
   */
  private watchMachines(): void {
    this.machineWatch?.watch(
      this.machines
        .filter((machine) => machine.kind !== MachineKind.ThisMachine)
        .map((machine) => machine.id),
      { listOnConnect: this.holds > 0 }
    );
  }

  /**
   * The store's listing of the machine, only while the inventory has it
   * connected too.
   */
  private getListing(machineId: string): DaemonListing | undefined {
    return this.connected.has(machineId)
      ? this.host.liveSessions.getListing(machineId)
      : undefined;
  }

  /**
   * A droid that started while its machine was away is listed once the
   * backend lists it. Until the visit's relist and full read answer, they
   * may list it themselves.
   */
  private handleLiveChange(): void {
    if (this.abort.signal.aborted) return;
    const unknown: string[] = [];
    for (const machineId of this.connected) {
      for (const sessionId of this.getListing(machineId)?.opened.keys() ?? []) {
        if (this.known.has(sessionId)) continue;
        this.known.add(sessionId);
        unknown.push(sessionId);
      }
    }
    this.invalidate();
    if (this.visitRelisted && !this.fullReadInFlight) {
      for (const sessionId of unknown) this.scheduleUnknownRead(sessionId);
    }
  }

  /**
   * Hears the working states remote daemons report and this client's loaded
   * sessions hold; see {@link CatalogMergeInput.heardAt}. An unknown droid's
   * state is kept by the store, so its row is live once the backend lists
   * it. A daemon's repeat only moves the droid's last activity; the live
   * store's change rebuilds for any other state.
   */
  private handleActivity(
    machineId: string,
    changed: ReadonlyMap<string, ActivitySnapshot | undefined>,
    write: ActivitySource
  ): void {
    if (this.abort.signal.aborted) return;
    // This host's droids belong to its own daemon and are never listed.
    if (machineId === LOCAL_MACHINE_ID) return;
    let repeated = false;
    for (const [sessionId, previous] of changed) {
      const next = this.host.activity.get(sessionId, machineId);
      const heard = nextHeardActivity({
        heard: this.heardAt.get(sessionId),
        machineId,
        next,
        source: write,
        now: this.host.now(),
      });
      if (heard === undefined) this.heardAt.delete(sessionId);
      else this.heardAt.set(sessionId, heard);
      if (!next?.current || next.source !== ActivitySource.Notification) {
        continue;
      }
      if (!this.known.has(sessionId)) {
        // An unknown droid has no row to update; it loads once listed.
        this.scheduleUnknownRead(sessionId);
      } else if (
        write === ActivitySource.Notification &&
        toTurnState(next.state) !== DroidWorkingState.Idle &&
        previous?.state === next.state
      ) {
        repeated = true;
      }
    }
    if (repeated) this.invalidate();
  }

  /**
   * One read of the backend list's first page for any number of unknown
   * droids that notifications or a machine's listing report, only while the
   * view is open. A droid is listed once the backend lists it.
   */
  private scheduleUnknownRead(sessionId: string): void {
    if (this.holds === 0) return;
    this.known.add(sessionId);
    if (this.unknownReadTimer) return;
    this.unknownReadTimer = setTimeout(() => {
      this.unknownReadTimer = undefined;
      void this.refresh();
    }, DROIDS_VIEW_UNKNOWN_DROID_READ_MS);
    this.unknownReadTimer.unref?.();
  }

  /**
   * A machine that connects is listed, so its droids leave Unavailable with
   * live state. A machine that drops keeps only the backend's record: its
   * listing and notifications are stale, and its droids load again once it
   * is back.
   */
  private handleMachinesChanged(): void {
    const machines = this.host.getMachines();
    const next = connectedRemoteIds(machines);
    if (machines === this.machines && sameIds(next, this.connected)) return;
    this.machines = machines;
    const joined = [...next].filter(
      (machineId) => !this.connected.has(machineId)
    );
    this.connected = next;
    this.watchMachines();
    if (joined.length > 0) this.dropPreviewsToReadOnConnect(new Set(joined));
    this.invalidate();
    // The rows may look the same, so the rebuild may not queue their reads.
    if (joined.length > 0 && this.holds > 0) this.queueVisiblePreviews();
    this.dialMachinesWithDroids();
  }

  private dropPreviewsToReadOnConnect(machineIds: ReadonlySet<string>): void {
    for (const [sessionId, { readOnConnect }] of this.previews) {
      const machineId = this.findDroid(sessionId)?.machineId;
      if (readOnConnect && machineId && machineIds.has(machineId)) {
        this.previews.delete(sessionId);
      }
    }
  }

  private stopTimers(): void {
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.intervalTimer = undefined;
    clearTimeout(this.unknownReadTimer);
    this.unknownReadTimer = undefined;
    clearTimeout(this.onScreenTimer);
    this.onScreenTimer = undefined;
  }

  /** Rebuilds while a view holds the catalog, else on the next read. */
  private invalidate(): void {
    if (this.holds > 0) this.rebuild();
    else this.dirty = true;
  }

  private rebuild({ notify = true }: { notify?: boolean } = {}): void {
    if (this.abort.signal.aborted) return;
    this.dirty = false;
    const listings = new Map<string, DaemonListing>();
    for (const machineId of this.connected) {
      const listing = this.getListing(machineId);
      if (listing) listings.set(machineId, listing);
    }
    const { entries, olderLoaded, listedSince } = mergeCatalogEntries({
      machines: this.host.getMachines(),
      backendRows: this.loadedRows(),
      listings,
      activity: this.host.activity,
      heardAt: this.heardAt,
      titles: this.host.liveSessions.getHeardTitles(),
      archived: this.archived,
      windowStart: this.windowStart,
      minListed: DROIDS_VIEW_ELSEWHERE_MIN_LISTED,
    });
    this.olderLoaded = olderLoaded;
    this.listedSince = listedSince;
    const loadChanged = this.updateLoadState();
    const droids = entries.map((entry) => {
      const cached = this.previews.get(entry.sessionId);
      const idle =
        entry.workingState === DroidWorkingState.Idle &&
        entry.promptKind === null;
      const droid = toDroid(
        entry,
        idle && cached ? cached.preview : EMPTY_PREVIEW,
        // A question read before the droid last changed may be answered.
        cached?.updatedAt === entry.updatedAt ? cached.question : '',
        entry.parentSessionId === null
          ? undefined
          : this.host.getSubagentSummary(entry.sessionId)
      );
      const before = this.byId.get(entry.sessionId);
      return before && sameDroid(before, droid) ? before : droid;
    });
    const changed =
      droids.length !== this.snapshot.length ||
      droids.some((droid, index) => droid !== this.snapshot[index]);
    if (changed) {
      this.snapshot = droids;
      this.byId = new Map(droids.map((droid) => [droid.sessionId, droid]));
      this.queueVisiblePreviews();
    }
    // A rebuild during a render, which doesn't notify, doesn't load either.
    if (notify) this.loadActiveDroids();
    if (notify && (changed || loadChanged)) this.changes.notify();
  }

  /**
   * Loads, without opening, each droid on a machine its daemon listed that
   * works or waits, so its row shows live state and prompts, or is one of
   * the latest idle droids, so opening it finds it loaded; then lists each
   * loaded top-level droid like an opened one. Loading an idle droid its
   * daemon has closed starts a worker for it there, which keeps a computer
   * awake longer. A subagent loads the droid that started it.
   */
  private loadActiveDroids(): void {
    if (this.holds === 0) return;
    const idle = this.latestIdleIds();
    for (const droid of this.snapshot) {
      if (!this.getListing(droid.machineId)) continue;
      if (isDroidActive(droid.workingState, droid.prompt)) {
        this.loadSession(rootOf(droid, this.byId));
      } else if (idle.has(droid.sessionId)) {
        this.preloadIdle(droid);
      }
    }
    for (const droid of this.snapshot) {
      const load = this.host.warmer.getLoad(droid.sessionId);
      if (
        droid.parentSessionId === null &&
        load?.loaded === true &&
        load.machineId === droid.machineId &&
        !this.host.ownsDroid(droid.sessionId)
      ) {
        this.host.joinDroid(droid);
      }
    }
  }

  /**
   * The latest top-level idle droids the view lists, at most
   * {@link DROIDS_VIEW_IDLE_PRELOAD_LIMIT}: like droids that work or wait,
   * the user is likely to open them next. Only those in the recent window
   * on a reachable machine count, as the view lists older ones only on
   * "Load older" and an unreachable machine can't be woken or loaded. This
   * counts a droid whose subagent works or waits, which is woken and loaded
   * for that subagent anyway.
   */
  private latestIdleIds(): ReadonlySet<string> {
    const recent = this.host.now() - DROIDS_VIEW_ELSEWHERE_WINDOW_MS;
    const unreachable = getUnreachableMachines(this.machines);
    return new Set(
      this.snapshot
        .filter(
          (droid) =>
            droid.parentSessionId === null &&
            droid.lastActivityAt >= recent &&
            !unreachable.has(droid.machineId) &&
            !isDroidActive(droid.workingState, droid.prompt)
        )
        .sort((left, right) => right.lastActivityAt - left.lastActivityAt)
        .slice(0, DROIDS_VIEW_IDLE_PRELOAD_LIMIT)
        .map((droid) => droid.sessionId)
    );
  }

  /**
   * Loads an idle droid while the visit has started fewer than
   * {@link DROIDS_VIEW_IDLE_PRELOAD_LIMIT} such loads. Newer droids can
   * displace one from the newest while its load runs on, so the budget
   * counts every load the visit started, not those the newest hold.
   */
  private preloadIdle(droid: Droid): void {
    const { sessionId } = droid;
    const started = this.idlePreloads;
    if (!started.has(sessionId)) {
      if (started.size >= DROIDS_VIEW_IDLE_PRELOAD_LIMIT) return;
      if (
        this.host.warmer.getLoad(sessionId) ||
        this.host.ownsDroid(sessionId)
      ) {
        return;
      }
      started.add(sessionId);
    }
    this.loadSession(droid);
  }

  /**
   * Loads a droid once per connection of its machine, while held. A
   * top-level droid is joined first: the load would otherwise list it as
   * one this TUI loaded, without the activity and place the list showed.
   */
  private loadSession(droid: Droid): void {
    const { sessionId, machineId } = droid;
    const { warmer } = this.host;
    if (
      this.holds === 0 ||
      warmer.getLoad(sessionId) ||
      this.host.ownsDroid(sessionId)
    ) {
      return;
    }
    const joined = droid.parentSessionId === null;
    if (joined) this.host.joinDroid(droid);
    const load = warmer.load(sessionId, machineId, RemoteCallSource.DroidsView);
    void load.done.then((loaded) => {
      // A machine that dropped meanwhile loads the droid again once back.
      if (warmer.getLoad(sessionId) !== load) return;
      if (loaded) this.invalidate();
      else if (joined) this.host.forgetJoinedDroid(sessionId);
    });
  }

  /** Counts the open visit's first relist, or that it closed first, once. */
  private recordVisitLoad(outcome: DroidsViewLoadOutcome): void {
    const load = this.visitLoad;
    if (!load) return;
    this.visitLoad = undefined;
    Metrics.addToCounter(Metric.DROIDS_VIEW_OPENED_COUNT, 1, {
      outcome,
      cohort: load.cohort,
      totalDurationMs: Math.max(0, this.host.now() - load.startedAt),
    });
  }

  /** Replaces the load state snapshot when it changed; returns whether it did. */
  private updateLoadState(): boolean {
    if (this.abort.signal.aborted) return false;
    // Loading before the first hold too: the view renders once before it
    // holds the catalog, and must not show its empty state meanwhile.
    const loading = !this.loadedOnce;
    const relisted = this.holds > 0 && this.visitRelisted;
    const hasOlder =
      !this.fullReadInFlight &&
      (this.backendLists.some((list) => list.cursor !== null) ||
        this.olderLoaded);
    const older: CatalogOlderState | undefined = hasOlder
      ? {
          loading: this.olderInFlight !== undefined,
          failed: this.olderFailed,
          // Until each unfinished list reads past the window's start, its
          // next page may hold droids inside it. Droids that filled in below
          // the window are listed, so what remains is older than the oldest
          // of them.
          olderThan: this.backendLists.every(
            (list) =>
              list.cursor === null ||
              oldestLoadedAt(list.rows.values()) <= this.windowStart
          )
            ? this.listedSince
            : undefined,
        }
      : undefined;
    const current = this.loadState;
    if (
      current.loading === loading &&
      current.relisted === relisted &&
      current.older?.loading === older?.loading &&
      current.older?.failed === older?.failed &&
      current.older?.olderThan === older?.olderThan
    ) {
      return false;
    }
    this.loadState = { loading, relisted, older };
    return true;
  }
}

/**
 * The daemon adapter's catalog, which holds that adapter's account's droids
 * and listens to its events.
 */
const getAdapterCatalog = scopedToOwner(
  () => getTuiDaemonAdapter(),
  (adapter) => {
    const inventory = getMachineInventory();
    const events = adapter.getControllerEvents();
    const catalog = new RemoteDroidCatalog({
      getMachines: () => inventory.getState().machines,
      refreshMachines: () => inventory.reloadComputers(),
      ensureMachinesLoaded: () => inventory.ensureLoaded(),
      lookUpMachines: (rows) => inventory.lookUpComputers(rows),
      subscribeMachines: (listener) => inventory.subscribe(listener),
      warmer: getRemoteSessionWarmer(),
      getConnectedDaemon: (machineId) =>
        getRemoteComputerDaemonService().getConnectedControllerForMachineId(
          machineId
        ),
      listBackendSessionPage: (signal, cursor, query) =>
        listBackendSessionPage({ signal, cursor, query }),
      listBackendMissionPage: (signal, cursor, query) =>
        listBackendSessionPage({ signal, cursor, query, missionV2: true }),
      listBackendSessionMessages,
      readLocalSessionMessages: async (query) =>
        (await adapter.getSessionMessages(query)).messages,
      ownsDroid: (sessionId) => adapter.ownsDroid(sessionId),
      joinDroid: (droid) => adapter.joinDroid(droid),
      forgetJoinedDroid: (sessionId) => adapter.forgetJoinedDroid(sessionId),
      getSubagentSummary: (sessionId) =>
        adapter
          .getSessionStateManager()
          .getSubagentInvocationSummary(sessionId),
      activity: adapter.getActivityStore(),
      liveSessions: getLiveRemoteSessionStore(),
      subscribeToArchiveState: (listener) => {
        events.on(DroidEvent.SessionArchiveStateChanged, listener);
        return () => {
          events.off(DroidEvent.SessionArchiveStateChanged, listener);
        };
      },
      now: Date.now,
    });
    catalog.start();
    return catalog;
  }
);

/** Null unless the Droids view is on. */
export function getRemoteDroidCatalog(): RemoteDroidCatalog | null {
  if (!isDroidsViewEnabled()) return null;
  return getAdapterCatalog();
}
