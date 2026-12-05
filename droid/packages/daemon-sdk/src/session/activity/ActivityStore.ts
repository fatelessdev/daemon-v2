import {
  DaemonSpecificNotificationType,
  DaemonTerminalEvent,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  decodeDisplayState,
  DroidWorkingState,
  SessionNotificationType,
  type DroidDisplayState,
} from '@factory/droid-sdk-core/protocol/droid';

import { logWarn } from '../../deps';
import { ActivitySource, ListingStanding } from './enums';

import type { ActivityKey, ActivityListener, ActivitySnapshot } from './types';
import type {
  DaemonOpenedSessionInfo,
  DaemonSessionNotificationParams,
} from '@factory/droid-sdk-core/protocol/daemon';

type ListedActivity = Pick<
  DaemonOpenedSessionInfo,
  'sessionId' | 'workingState' | 'activity' | 'updatedAt'
>;

interface MachineRow {
  readonly seq: number;
  readonly snapshot: ActivitySnapshot;
  readonly standing: ListingStanding;
  /**
   * Sequence of the machine's last archive broadcast for the session, 0 if
   * none. A listing begun before it answered for the session's previous
   * archive state, so it neither sets `standing` nor idles the row by its
   * silence.
   */
  readonly archiveSeq: number;
}

interface LoadedRow {
  readonly machineId: string;
  readonly snapshot: ActivitySnapshot;
}

type NotificationType = DaemonSessionNotificationParams['notification']['type'];

/** The write one envelope type makes on `Store`; undefined for a type that says nothing about activity. */
type ActivityEffect<Store, T extends NotificationType> =
  | ((
      store: Store,
      key: ActivityKey,
      notification: Extract<
        DaemonSessionNotificationParams['notification'],
        { type: T }
      >
    ) => void | boolean)
  | undefined;

/** Every envelope type has an entry, so a new one fails typecheck until it is placed. */
type ActivityEffects<Store> = {
  readonly [T in NotificationType]: ActivityEffect<Store, T>;
};

/**
 * The one owner of session activity and live child invocation identity
 * across machines. A loaded manager's display state beats the daemon's
 * reports for its session; among reports, the newest by a store-wide
 * sequence wins, and a listing is ordered by the sequence at its dispatch
 * so a notification or a newer listing that overtook it is not rolled
 * back. A machine's row ends only by `forget`; every other end is a write,
 * so its sequence keeps ordering what arrives late.
 */
export class ActivityStore {
  private static readonly EFFECTS = {
    [SessionNotificationType.DROID_WORKING_STATE_CHANGED]: (
      store,
      key,
      { newState, activity }
    ) => store.writeRow(key, decodeDisplayState(newState, activity)),
    [SessionNotificationType.PERMISSION_RESOLVED]: (store, key) =>
      store.resumeFromPrompt(key),
    [SessionNotificationType.MISSION_WORKER_COMPLETED]: (
      store,
      { machineId },
      { workerSessionId }
    ) =>
      store.writeRow(
        { machineId, sessionId: workerSessionId },
        DroidWorkingState.Idle
      ),
    [SessionNotificationType.CHILD_SESSION_AVAILABLE]: (
      store,
      { machineId },
      { childSessionId, toolUseId }
    ) =>
      store.recordLiveInvocation({
        machineId,
        sessionId: childSessionId,
        toolUseId,
      }),
    [SessionNotificationType.CHILD_SESSION_SETTLED]: (
      store,
      { machineId },
      { childSessionId, toolUseId }
    ) => store.settleChild({ machineId, sessionId: childSessionId }, toolUseId),
    [DaemonSpecificNotificationType.SESSION_CLOSED]: (store, key) =>
      store.writeRow(key, DroidWorkingState.Idle, { opened: false }),
    [DaemonSpecificNotificationType.SESSION_INACTIVITY]: (store, key) =>
      store.endTurn(key),
    [DaemonSpecificNotificationType.SESSION_PROCESS_EXITED]: (store, key) =>
      store.endTurn(key),
    [SessionNotificationType.TOOL_RESULT]: undefined,
    [SessionNotificationType.TOOL_PROGRESS_UPDATE]: undefined,
    [SessionNotificationType.CREATE_MESSAGE]: undefined,
    [SessionNotificationType.ERROR]: undefined,
    [SessionNotificationType.SESSION_COMPACTED]: undefined,
    [SessionNotificationType.LOOP_STATE_CHANGED]: undefined,
    [SessionNotificationType.SETTINGS_UPDATED]: undefined,
    [SessionNotificationType.SESSION_TITLE_UPDATED]: undefined,
    [SessionNotificationType.SESSION_WORKING_DIRECTORY_CHANGED]: undefined,
    [SessionNotificationType.SPEC_HANDOFF_SESSION_CREATED]: undefined,
    [SessionNotificationType.MCP_STATUS_CHANGED]: undefined,
    [SessionNotificationType.ASSISTANT_TEXT_DELTA]: undefined,
    [SessionNotificationType.ASSISTANT_TEXT_COMPLETE]: undefined,
    [SessionNotificationType.ASSISTANT_MESSAGE_RETRACTED]: undefined,
    [SessionNotificationType.STRUCTURED_OUTPUT]: undefined,
    [SessionNotificationType.THINKING_TEXT_DELTA]: undefined,
    [SessionNotificationType.THINKING_TEXT_COMPLETE]: undefined,
    [SessionNotificationType.SESSION_TOKEN_USAGE_CHANGED]: undefined,
    [SessionNotificationType.AGENT_TURN_COMPLETED]: undefined,
    [SessionNotificationType.MISSION_STATE_CHANGED]: undefined,
    [SessionNotificationType.MISSION_FEATURES_CHANGED]: undefined,
    [SessionNotificationType.MISSION_PROGRESS_ENTRY]: undefined,
    [SessionNotificationType.MISSION_HEARTBEAT]: undefined,
    [SessionNotificationType.MISSION_WORKER_STARTED]: undefined,
    [SessionNotificationType.MCP_AUTH_REQUIRED]: undefined,
    [SessionNotificationType.MCP_AUTH_COMPLETED]: undefined,
    [SessionNotificationType.HOOK_EXECUTION_STARTED]: undefined,
    [SessionNotificationType.HOOK_EXECUTION_COMPLETED]: undefined,
    [SessionNotificationType.TOOL_CALL]: undefined,
    [SessionNotificationType.TOOL_EXECUTION_PHASE_CHANGED]: undefined,
    [SessionNotificationType.TOOL_EXECUTION_HEARTBEAT]: undefined,
    [SessionNotificationType.QUEUED_MESSAGES_DISCARDED]: undefined,
    [SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK]: undefined,
    [SessionNotificationType.QUEUED_MESSAGES_CHANGED]: undefined,
    [SessionNotificationType.USER_MESSAGE_SETTLED]: undefined,
    [SessionNotificationType.MESSAGE_REACTIONS_CHANGED]: undefined,
    [SessionNotificationType.ATTENTION_REQUESTS_CHANGED]: undefined,
    [SessionNotificationType.ASK_USER_RESOLVED]: undefined,
    [SessionNotificationType.LLM_RETRY]: undefined,
    [SessionNotificationType.BACKGROUND_PROCESSES_CHANGED]: undefined,
    [SessionNotificationType.SCRIPT_ORACLE_CHANGED]: undefined,
    [DaemonSpecificNotificationType.SESSION_UNSUBSCRIBED]: undefined,
    [DaemonTerminalEvent.DATA]: undefined,
    [DaemonTerminalEvent.EXIT]: undefined,
  } satisfies ActivityEffects<ActivityStore>;

  /** The envelope types `observe` writes for; typed wide to gate raw envelopes. */
  static readonly NOTIFICATION_TYPES: ReadonlySet<string> = new Set(
    Object.entries(ActivityStore.EFFECTS).flatMap(([type, effect]) =>
      effect === undefined ? [] : [type]
    )
  );

  private seq = 0;

  /** Listings begun before a machine's floor are void: it connected, forgot, or applied a newer one since. */
  private readonly listingFloor = new Map<string, number>();

  private readonly connected = new Set<string>();

  private readonly rows = new Map<string, Map<string, MachineRow>>();

  private readonly loaded = new Map<string, LoadedRow>();

  /** Live calls only, keyed by child across machines; listings name spawning lineage. */
  private readonly liveInvocations = new Map<
    string,
    { readonly machineId: string; readonly toolUseId: string }
  >();

  private readonly listeners = new Set<ActivityListener>();

  connect(machineId: string): void {
    this.listingFloor.set(machineId, ++this.seq);
    this.connected.add(machineId);
  }

  disconnect(machineId: string): void {
    this.forgetLiveInvocations(machineId);
    this.connected.delete(machineId);
    const changed = new Map<string, ActivitySnapshot | undefined>();
    for (const [sessionId, machineRows] of this.rows) {
      const row = machineRows.get(machineId);
      if (!row?.snapshot.current) continue;
      changed.set(sessionId, this.get(sessionId, machineId));
      machineRows.set(machineId, {
        ...row,
        snapshot: { ...row.snapshot, current: false },
      });
    }
    this.emit(machineId, changed, ActivitySource.Connection);
  }

  /** Drops what the machine reported, as on a reset that no listing will follow. */
  forget(machineId: string): void {
    this.forgetLiveInvocations(machineId);
    this.listingFloor.set(machineId, ++this.seq);
    const changed = new Map<string, ActivitySnapshot | undefined>();
    for (const [sessionId, machineRows] of this.rows) {
      if (!machineRows.has(machineId)) continue;
      changed.set(sessionId, this.get(sessionId, machineId));
      machineRows.delete(machineId);
      if (machineRows.size === 0) this.rows.delete(sessionId);
    }
    this.emit(machineId, changed, ActivitySource.Connection);
  }

  /**
   * Records the envelope's activity effect. False means a superseded child
   * settlement: callers must also leave its loaded manager and summary alone.
   */
  observe({
    notification,
    ...key
  }: ActivityKey & {
    readonly notification: DaemonSessionNotificationParams['notification'];
  }): boolean {
    return (
      ActivityStore.effectOf(notification.type)?.(this, key, notification) !==
      false
    );
  }

  /** Only named live invocations claim identity; unnamed availability leaves it unchanged. */
  recordLiveInvocation({
    sessionId,
    machineId,
    toolUseId,
  }: ActivityKey & { readonly toolUseId: string | undefined }): void {
    if (toolUseId !== undefined) {
      this.liveInvocations.set(sessionId, { machineId, toolUseId });
    }
  }

  private forgetLiveInvocations(machineId: string): void {
    // A stream gap can hide a resume; its old invocation is no longer a veto.
    for (const [sessionId, invocation] of this.liveInvocations) {
      if (invocation.machineId === machineId)
        this.liveInvocations.delete(sessionId);
    }
  }

  private settleChild(
    key: ActivityKey,
    toolUseId: string | undefined
  ): boolean {
    const liveToolUseId = this.liveInvocations.get(key.sessionId)?.toolUseId;
    if (
      toolUseId !== undefined &&
      liveToolUseId !== undefined &&
      toolUseId !== liveToolUseId
    ) {
      return false;
    }
    this.writeRow(key, DroidWorkingState.Idle);
    return true;
  }

  private static effectOf<T extends NotificationType>(
    type: T
  ): ActivityEffect<ActivityStore, T> {
    const effects: ActivityEffects<ActivityStore> = ActivityStore.EFFECTS;
    return effects[type];
  }

  /**
   * Reserves the ordering token for a listing about to be dispatched: call it
   * right before the request and hand the token to `applyListing` with the
   * answer, so a write that lands in between is not rolled back.
   */
  beginListing(): number {
    return ++this.seq;
  }

  /**
   * The machine's opened set, as a listOpenedSessions without a filter
   * returns it, ordered by the `beginListing` token taken at its dispatch. A
   * session the listing omits is Idle there when the listing would have named
   * it; see {@link ListingStanding}. `includeArchived`: the listing also named
   * archived sessions; only such a listing idles a row known to be archived.
   */
  applyListing({
    machineId,
    token,
    listed,
    includeArchived = false,
  }: {
    readonly machineId: string;
    readonly token: number;
    readonly listed: ReadonlyArray<ListedActivity>;
    readonly includeArchived?: boolean;
  }): void {
    if (token < (this.listingFloor.get(machineId) ?? 0)) return;
    this.listingFloor.set(machineId, token);
    const current = this.connected.has(machineId);
    const changed = new Map<string, ActivitySnapshot | undefined>();
    const listedIds = new Set<string>();
    for (const { sessionId, workingState, activity, updatedAt } of listed) {
      listedIds.add(sessionId);
      const machineRows = this.machineRowsOf(sessionId);
      const row = machineRows.get(machineId);
      const standing = ActivityStore.listedStanding(
        row,
        token,
        includeArchived
      );
      if (row !== undefined && row.seq > token) {
        if (row.standing !== standing) {
          machineRows.set(machineId, { ...row, standing });
        }
        continue;
      }
      changed.set(sessionId, this.get(sessionId, machineId));
      machineRows.set(machineId, {
        seq: token,
        snapshot: this.nextSnapshot(row?.snapshot, {
          state: decodeDisplayState(workingState, activity),
          source: ActivitySource.Listing,
          current,
          opened: true,
          changedAtMs: updatedAt * 1000,
        }),
        standing,
        archiveSeq: row?.archiveSeq ?? 0,
      });
    }
    // A session the machine stopped listing stays a row, so a reader can
    // tell "no longer running there" from "never heard of". It keeps its
    // sequence: the machine said nothing new, so another machine's later
    // report still outranks it. A report older than the listing is idled
    // even when no listing ever named the session, or one it missed the end
    // of would read as working for good.
    for (const [sessionId, machineRows] of this.rows) {
      const row = machineRows.get(machineId);
      if (
        row === undefined ||
        listedIds.has(sessionId) ||
        row.seq > token ||
        (!includeArchived &&
          (row.standing === ListingStanding.Archived || row.archiveSeq > token))
      ) {
        continue;
      }
      changed.set(sessionId, this.get(sessionId, machineId));
      machineRows.set(machineId, {
        ...row,
        snapshot: this.nextSnapshot(row.snapshot, {
          state: DroidWorkingState.Idle,
          source: ActivitySource.Listing,
          current,
          opened: false,
          changedAtMs: Date.now(),
        }),
        standing:
          row.standing === ListingStanding.Archived || row.archiveSeq > token
            ? row.standing
            : ListingStanding.Unlisted,
      });
    }
    this.emit(machineId, changed, ActivitySource.Listing);
  }

  /**
   * The daemon's archive broadcast: an archived session drops out of the
   * listings that leave archived sessions out, which must not idle it, and
   * listings without archived sessions name an unarchived one again if it
   * still runs. Sequenced like a write, so a listing begun before it cannot
   * undo it.
   */
  setArchived({
    machineId,
    sessionId,
    archived,
  }: ActivityKey & { readonly archived: boolean }): void {
    const machineRows = this.rows.get(sessionId);
    const row = machineRows?.get(machineId);
    if (machineRows === undefined || row === undefined) return;
    machineRows.set(machineId, {
      ...row,
      standing: archived ? ListingStanding.Archived : ListingStanding.Listed,
      archiveSeq: ++this.seq,
    });
  }

  /**
   * The standing a listing gives a session it names. Named only when
   * archived sessions are included, a session no listing without them names
   * is taken as archived; one that is not archived is named by the next
   * listing without them. A listing begun before the row's last archive
   * broadcast keeps the standing that broadcast set.
   */
  private static listedStanding(
    row: MachineRow | undefined,
    token: number,
    includeArchived: boolean
  ): ListingStanding {
    if (row !== undefined && row.archiveSeq > token) return row.standing;
    return !includeArchived || row?.standing === ListingStanding.Listed
      ? ListingStanding.Listed
      : ListingStanding.Archived;
  }

  /** Display state of a manager in SessionLoadState.Loaded, on every change while Loaded. */
  setLoaded({
    machineId,
    sessionId,
    state,
  }: ActivityKey & { readonly state: DroidDisplayState }): void {
    const previous = this.get(sessionId, machineId);
    this.loaded.set(sessionId, {
      machineId,
      snapshot: this.nextSnapshot(this.loaded.get(sessionId)?.snapshot, {
        state,
        source: ActivitySource.Loaded,
        current: true,
        opened: true,
        changedAtMs: Date.now(),
      }),
    });
    this.emit(
      machineId,
      new Map([[sessionId, previous]]),
      ActivitySource.Loaded
    );
  }

  /** Loaded row -> current:false (NotLoaded rollback); `forget` deletes it (eviction, removeSession). */
  unload(sessionId: string, options?: { forget: true }): void {
    const row = this.loaded.get(sessionId);
    if (row === undefined) return;
    const previous = this.get(sessionId, row.machineId);
    if (options?.forget) {
      this.loaded.delete(sessionId);
    } else {
      this.loaded.set(sessionId, {
        machineId: row.machineId,
        snapshot: { ...row.snapshot, current: false },
      });
    }
    this.emit(
      row.machineId,
      new Map([[sessionId, previous]]),
      ActivitySource.Loaded
    );
  }

  /**
   * The session's activity as this client knows it. A current loaded row wins
   * when `machineId` is omitted or names the loaded manager's machine.
   * Otherwise, with `machineId`, exactly that machine's row; without it, the
   * row with the newest sequence across machines, even when that row is not
   * current and another machine's is.
   *
   * Pass `machineId` when the caller already knows which machine runs the
   * session, such as the machine a listener was handed or the one a listing
   * came from. A returned snapshot is not evidence the session is live: check
   * `current` before trusting it over another source, and `opened` before
   * treating the session as still held by its machine.
   */
  get(sessionId: string, machineId?: string): ActivitySnapshot | undefined {
    const loaded = this.loaded.get(sessionId);
    if (
      loaded?.snapshot.current &&
      (machineId === undefined || machineId === loaded.machineId)
    ) {
      return loaded.snapshot;
    }
    const machineRows = this.rows.get(sessionId);
    if (machineRows === undefined) return undefined;
    if (machineId !== undefined) return machineRows.get(machineId)?.snapshot;
    let newest: MachineRow | undefined;
    for (const row of machineRows.values()) {
      if (newest === undefined || row.seq > newest.seq) newest = row;
    }
    return newest?.snapshot;
  }

  subscribe(listener: ActivityListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private writeRow(
    { machineId, sessionId }: ActivityKey,
    state: DroidDisplayState,
    { opened = true }: { opened?: boolean } = {}
  ): void {
    const previous = this.get(sessionId, machineId);
    const machineRows = this.machineRowsOf(sessionId);
    const row = machineRows.get(machineId);
    machineRows.set(machineId, {
      seq: ++this.seq,
      snapshot: this.nextSnapshot(row?.snapshot, {
        state,
        source: ActivitySource.Notification,
        current: this.connected.has(machineId),
        opened,
        changedAtMs: Date.now(),
      }),
      standing: row?.standing ?? ListingStanding.Unlisted,
      archiveSeq: row?.archiveSeq ?? 0,
    });
    this.emit(
      machineId,
      new Map([[sessionId, previous]]),
      ActivitySource.Notification
    );
  }

  /**
   * A resolved permission resumes a session that was waiting on it, as the
   * session's own state manager does; it says nothing about any other.
   */
  private resumeFromPrompt(key: ActivityKey): void {
    const row = this.rows.get(key.sessionId)?.get(key.machineId);
    if (row?.snapshot.state !== DroidWorkingState.WaitingForToolConfirmation) {
      return;
    }
    this.writeRow(key, DroidWorkingState.StreamingAssistantMessage);
  }

  /**
   * The daemon stopped the session's process, which does not answer a
   * prompt: a waiting row keeps waiting until the answer's own report.
   */
  private endTurn(key: ActivityKey): void {
    const row = this.rows.get(key.sessionId)?.get(key.machineId);
    if (row?.snapshot.state === DroidWorkingState.WaitingForToolConfirmation) {
      return;
    }
    this.writeRow(key, DroidWorkingState.Idle);
  }

  private machineRowsOf(sessionId: string): Map<string, MachineRow> {
    let machineRows = this.rows.get(sessionId);
    if (machineRows === undefined) {
      machineRows = new Map();
      this.rows.set(sessionId, machineRows);
    }
    return machineRows;
  }

  /**
   * Reuses `previous` when nothing changed, so a repeat is identity-equal to
   * the snapshot it repeats; `changedAtMs` dates the write if its state is new.
   */
  private nextSnapshot(
    previous: ActivitySnapshot | undefined,
    next: ActivitySnapshot
  ): ActivitySnapshot {
    if (
      previous !== undefined &&
      previous.state === next.state &&
      previous.source === next.source &&
      previous.current === next.current &&
      previous.opened === next.opened
    ) {
      return previous;
    }
    return previous?.state === next.state
      ? { ...next, changedAtMs: previous.changedAtMs }
      : next;
  }

  private emit(
    machineId: string,
    changed: Map<string, ActivitySnapshot | undefined>,
    source: ActivitySource
  ): void {
    if (changed.size === 0) return;
    // Writers are the controller's notification path and the session state
    // manager's event fan-out; one failing reader must not stop either.
    for (const listener of this.listeners) {
      try {
        listener(machineId, changed, source);
      } catch (error) {
        logWarn('[Daemon] Activity store listener threw', {
          machineId,
          source,
          cause: error,
        });
      }
    }
  }
}
