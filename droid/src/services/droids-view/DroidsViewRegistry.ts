import { isDeepStrictEqual } from 'node:util';

import { SessionStateEvent } from '@factory/daemon-sdk/session';
import {
  LOCAL_MACHINE_ID,
  SessionLoadState,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  DroidWorkingState,
  SessionTitleUpdateType,
  toTurnState,
  type DroidDisplayState,
} from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import { normalizeWorktreePath } from '@factory/runtime/git';

import {
  DROIDS_VIEW_PREVIEW_MAX_CHARS,
  DROIDS_VIEW_TITLE_WAIT_MS,
  EMPTY_PREVIEW,
} from '@/services/droids-view/constants';
import {
  buildDroidTree,
  getDroidEligibility,
  getDroidPullRequest,
  getDroidMission,
  getPendingDroidPrompt,
  getRemoteDaemonMachineId,
  getSubagentRowLabel,
  hasConversation,
  isDroidActive,
  isEmptyPreview,
  previewFromMessages,
  sameDroid,
  samePreview,
  samePullRequest,
  selectDroidsOverReadyLimit,
} from '@/services/droids-view/droidState';
import { DroidEligibility, DroidSource } from '@/services/droids-view/enums';
import type {
  Droid,
  DroidPreview,
  DroidPrompt,
  DroidPullRequest,
  DroidStartFailure,
  DroidsViewRegistryHost,
  DroidWorktree,
} from '@/services/droids-view/types';
import { createChangeSignal } from '@/utils/changeSignal';
import { getFirstVisibleUserText } from '@/utils/sessionTitleSource';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';

/** Coalesces streaming preview updates into at most one publish per window. */
const PUBLISH_THROTTLE_MS = 100;

/** The first-message placeholder title is not the generated one. */
function hasGeneratedTitle(store: {
  getTitle(): string | null;
  getTitleUpdateType(): SessionTitleUpdateType | null;
}): boolean {
  return (
    Boolean(store.getTitle()?.trim()) &&
    store.getTitleUpdateType() !== SessionTitleUpdateType.FirstUserMessage
  );
}

interface DroidRecord {
  sessionId: string;
  parentSessionId: string | null;
  machineId: string;
  source: DroidSource;
  /** Listed: the session holds a conversation, or the user sent a message. */
  accepted: boolean;
  joinOrdinal: number;
  title: string;
  cwd: string;
  worktree: DroidWorktree | null;
  workingState: DroidDisplayState;
  queuedCount: number;
  preview: DroidPreview;
  pullRequest: DroidPullRequest | null;
  mission: MissionV2SessionTagMetadata | null;
  lastActivityAt: number;
  firstMessage: string;
  starting: boolean;
  startFailure: DroidStartFailure | null;
  /**
   * Joined from a list and its session not loaded yet. An unloaded session
   * reads idle with no prompt, pull request or mission, so what the list
   * showed stands until it loads, and the row keeps its group and place.
   */
  awaitingLoad: boolean;
  /**
   * The prompt the list showed. A loaded session restores its own prompt
   * after it reports loaded, so this one also stands while the loaded
   * session still waits on the user, until its own prompt shows.
   */
  listedPrompt: DroidPrompt | null;
}

/**
 * The droids this TUI started or opened. Records outlive the client session
 * cache: while a droid's session is cached its state is read live, and the
 * last values are kept in the record so an evicted Ready droid keeps its
 * preview. Published through `subscribe`/`getSnapshot` for
 * useSyncExternalStore.
 */
export class DroidsViewRegistry {
  private readonly records = new Map<string, DroidRecord>();

  private readonly changes = createChangeSignal('DroidsViewRegistry');

  private readonly reloading = new Set<string>();

  /**
   * Droids whose remote connection dropped. They keep their last state and
   * are loaded again once their machine reconnects.
   */
  private readonly dropped = new Set<string>();

  /** Droids whose close, with their subagents, is in flight. */
  private readonly closing = new Set<string>();

  private snapshot: readonly Droid[] = [];

  private nextJoinOrdinal = 0;

  private publishTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly titleTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  private unsubscribers: Array<() => void> = [];

  private readonly host: DroidsViewRegistryHost;

  constructor(host: DroidsViewRegistryHost) {
    this.host = host;
  }

  start(): void {
    if (this.unsubscribers.length > 0) return;
    const ssm = this.host.getSessionStateManager();
    this.unsubscribers.push(
      ssm.subscribeToSessionEvents(
        [
          SessionStateEvent.SessionRegistered,
          // A dropped connection unloads a Ready droid without changing its working state.
          SessionStateEvent.LoadStateChanged,
          SessionStateEvent.WorkingStateChanged,
          SessionStateEvent.QueuedMessagesUpdated,
          SessionStateEvent.SessionMetadataUpdated,
          // Artifacts, which name the droid's pull request, arrive as settings.
          SessionStateEvent.SettingsUpdated,
        ],
        (_event, { sessionId }) => {
          if (this.adoptChild(sessionId) || this.refresh(sessionId)) {
            this.schedulePublish(true);
          }
        }
      ),
      // A subagent's type can arrive after its session, with nothing else changing.
      ssm.subscribeToSessionEvent(
        SessionStateEvent.SubagentInvocationSummaryUpdated,
        ({ sessionId }) => {
          if (this.records.has(sessionId)) this.schedulePublish(true);
        }
      ),
      ssm.subscribeToSessionEvent(
        SessionStateEvent.MessageThreadUpdated,
        ({ sessionId }) => {
          if (this.refresh(sessionId)) this.schedulePublish(false);
        }
      ),
      ssm.subscribeToPromptEvents({
        onAskUserStoreChanged: () => this.schedulePublish(true),
        onPickOptionsStoreChanged: () => this.schedulePublish(true),
        onPermissionStoreChanged: () => this.schedulePublish(true),
      }),
      this.host.subscribeToArchiveState(({ sessionId, archivedAt }) => {
        if (archivedAt && this.owns(sessionId)) void this.remove(sessionId);
      })
    );
  }

  dispose(): void {
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
    if (this.publishTimer) clearTimeout(this.publishTimer);
    this.publishTimer = null;
    for (const timer of this.titleTimers.values()) clearTimeout(timer);
    this.titleTimers.clear();
    this.records.clear();
    this.reloading.clear();
    this.dropped.clear();
    this.closing.clear();
    this.snapshot = [];
    this.changes.notify();
  }

  readonly subscribe = this.changes.subscribe;

  readonly getSnapshot = (): readonly Droid[] => this.snapshot;

  /** Accepted droids are listed and stay open when the user switches away. */
  owns(sessionId: string): boolean {
    return this.records.get(sessionId)?.accepted === true;
  }

  /** The daemon running a tracked droid, which outlives the session cache. */
  getMachineId(sessionId: string): string | null {
    return this.records.get(sessionId)?.machineId ?? null;
  }

  /** A tracked droid's folder, known before it is listed. */
  getCwd(sessionId: string): string | null {
    return this.records.get(sessionId)?.cwd || null;
  }

  /**
   * Starts tracking a conversation this TUI created or loaded. It is listed
   * once it has a conversation, or when a message is sent (`accept`).
   */
  track(sessionId: string, cwd: string, machineId: string): void {
    if (this.records.has(sessionId)) return;
    this.records.set(
      sessionId,
      this.createRecord(sessionId, null, machineId, cwd, false)
    );
    if (this.refresh(sessionId)) this.schedulePublish(true);
  }

  /**
   * Lists a droid another client started, which the user is opening from
   * the list. It stays listed like a droid this TUI loaded; the session is
   * loaded by the caller. `title` is the one the list showed, kept until the
   * session reports its own. Opening a droid is not activity on it, so it
   * keeps the `lastActivityAt` and `joinOrdinal` the list showed, and with
   * them its place. Its `preview`, working state, prompt, pull request and
   * mission stand until the session loads its own.
   */
  join(
    droid: Pick<
      Droid,
      | 'sessionId'
      | 'parentSessionId'
      | 'cwd'
      | 'machineId'
      | 'title'
      | 'lastActivityAt'
      | 'joinOrdinal'
    > &
      Partial<
        Pick<
          Droid,
          'preview' | 'workingState' | 'prompt' | 'pullRequest' | 'mission'
        >
      >
  ): void {
    const { sessionId, parentSessionId, cwd, machineId, title } = droid;
    const existing = this.records.get(sessionId);
    if (existing?.accepted) return;
    const record =
      existing ??
      this.createRecord(sessionId, parentSessionId, machineId, cwd, false);
    if (droid.preview && isEmptyPreview(record.preview)) {
      record.preview = droid.preview;
    }
    record.awaitingLoad = true;
    if (droid.workingState !== undefined) {
      record.workingState = droid.workingState;
    }
    if (droid.prompt !== undefined) record.listedPrompt = droid.prompt;
    if (droid.pullRequest !== undefined) record.pullRequest = droid.pullRequest;
    if (droid.mission !== undefined) record.mission = droid.mission;
    record.source = DroidSource.Elsewhere;
    record.machineId = machineId;
    record.title ||= title;
    this.records.set(sessionId, record);
    this.refresh(sessionId);
    if (!record.accepted) this.list(record, '');
    record.lastActivityAt = droid.lastActivityAt;
    record.joinOrdinal = droid.joinOrdinal;
    if (record.title) this.endTitleWait(sessionId);
    this.schedulePublish(true);
  }

  /**
   * Stops listing a droid joined from another client, such as one that
   * didn't open. Its session is left alone: other clients may be using it.
   */
  forgetJoined(sessionId: string): void {
    if (this.records.get(sessionId)?.source === DroidSource.Elsewhere) {
      this.forget(sessionId);
    }
  }

  /** Binds a pending template launch to the computer that was actually created. */
  setTarget(sessionId: string, cwd: string, machineId: string): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    record.cwd = cwd;
    record.machineId = machineId;
    this.schedulePublish(true);
  }

  /** Lists a droid when a message is sent, even before its session holds it. */
  accept(sessionId: string, message: string): void {
    const record = this.records.get(sessionId);
    if (!record || record.accepted) return;
    this.list(record, message);
    this.schedulePublish(true);
  }

  private list(record: DroidRecord, firstMessage: string): void {
    record.accepted = true;
    record.joinOrdinal = this.nextJoinOrdinal++;
    record.lastActivityAt = this.now();
    // Only the start of the message can show in place of a title.
    record.firstMessage = firstMessage.slice(0, DROIDS_VIEW_PREVIEW_MAX_CHARS);
    const store = this.host
      .getSessionStateManager()
      .getSessionManager(record.sessionId)
      ?.getStore();
    if (!store || !hasGeneratedTitle(store)) {
      this.waitForTitle(record.sessionId);
    }
    this.adoptKnownChildren(record.sessionId);
  }

  /** Shows the droid as generating its title until one arrives or the wait ends. */
  private waitForTitle(sessionId: string): void {
    this.titleTimers.set(
      sessionId,
      setTimeout(() => {
        this.endTitleWait(sessionId);
        this.schedulePublish(true);
      }, DROIDS_VIEW_TITLE_WAIT_MS)
    );
  }

  private endTitleWait(sessionId: string): void {
    clearTimeout(this.titleTimers.get(sessionId));
    this.titleTimers.delete(sessionId);
  }

  /** Drops a droid and its subagents, for example after its session closed. */
  forget(sessionId: string): void {
    if (this.removeRecords(sessionId)) this.schedulePublish(true);
  }

  /**
   * Stops listing an archived droid and closes it with its subagents. The
   * foreground conversation stays open; it is closed like any other session
   * once the user switches away from it, but its subagents are not, so they
   * are closed now. A failed close still stops listing it.
   */
  private async remove(sessionId: string): Promise<void> {
    try {
      await this.closeWithSubagents(sessionId, true);
    } catch (error) {
      logWarn('[DroidsView] Could not close a removed droid', {
        sessionId,
        cause: error,
      });
    }
    this.forget(sessionId);
  }

  private removeRecords(sessionId: string): boolean {
    if (!this.records.delete(sessionId)) return false;
    this.dropped.delete(sessionId);
    this.endTitleWait(sessionId);
    for (const record of [...this.records.values()]) {
      if (record.parentSessionId === sessionId) {
        this.removeRecords(record.sessionId);
      }
    }
    return true;
  }

  /** Records the worktree the daemon started or adopted for a droid. */
  setWorktree(sessionId: string, worktree: DroidWorktree): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    record.worktree = worktree;
    if (record.accepted) this.schedulePublish(true);
  }

  /**
   * A checkout's branch changed, for example when the daemon renamed a
   * generated branch after the droid's title. Every droid in it shares it.
   */
  setCheckoutBranch(checkoutPath: string, branch: string | null): void {
    const checkout = normalizeWorktreePath(checkoutPath);
    let changed = false;
    for (const record of this.records.values()) {
      if (
        !record.worktree ||
        record.worktree.branch === branch ||
        normalizeWorktreePath(record.worktree.path) !== checkout
      ) {
        continue;
      }
      record.worktree = { ...record.worktree, branch };
      changed ||= record.accepted;
    }
    if (changed) this.schedulePublish(true);
  }

  setStarting(sessionId: string, starting: boolean): void {
    const record = this.records.get(sessionId);
    if (!record || record.starting === starting) return;
    record.starting = starting;
    this.schedulePublish(true);
  }

  /** Keeps a droid that didn't start listed with the reason, until it is retried or removed. */
  failStart(sessionId: string, failure: DroidStartFailure): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    record.starting = false;
    record.startFailure = failure;
    record.lastActivityAt = this.now();
    // No title is coming, so the row shows its task at once.
    this.endTitleWait(sessionId);
    this.schedulePublish(true);
  }

  forgetFailedStart(sessionId: string): void {
    if (this.records.get(sessionId)?.startFailure) this.forget(sessionId);
  }

  /** The host owns whether a droid is stopping; it says when that changes. */
  publishStopping(sessionId: string): void {
    if (this.records.has(sessionId)) this.schedulePublish(true);
  }

  /** The droid that started a listed subagent; undefined for a top-level droid. */
  getParentSessionId(sessionId: string): string | undefined {
    return this.records.get(sessionId)?.parentSessionId ?? undefined;
  }

  /**
   * Called for every daemon notification. A notification for a listed droid
   * whose session the cache evicted means it woke up on its own (for example
   * a background subagent's result arrived); load it again so its state is
   * live. The client queues the notification and replays it after the load.
   */
  handleNotification(sessionId: string): void {
    const record = this.records.get(sessionId);
    if (
      !record?.accepted ||
      record.parentSessionId !== null ||
      this.reloading.has(sessionId) ||
      this.host.getSessionStateManager().getSessionManager(sessionId)
    ) {
      return;
    }
    this.reload(sessionId, record.machineId);
  }

  /**
   * Called whenever a remote machine's connection may have changed. Loads
   * droids whose connection dropped again once their machine is back, since
   * an unloaded session gets no updates from its daemon.
   */
  resyncDroppedDroids(): void {
    for (const sessionId of [...this.dropped]) {
      const record = this.records.get(sessionId);
      if (!record) {
        this.dropped.delete(sessionId);
        continue;
      }
      if (
        this.reloading.has(sessionId) ||
        !this.host.isRemoteMachineConnected(record.machineId)
      ) {
        continue;
      }
      // It stays dropped until it loads; the next connection change tries
      // again after a failure.
      this.reload(sessionId, record.machineId);
    }
  }

  private reload(sessionId: string, machineId: string): void {
    this.reloading.add(sessionId);
    void this.host
      .reloadSession(sessionId, machineId)
      .then((loaded) => {
        if (loaded !== false || !this.host.isRemoteMachineConnected(machineId))
          return;
        const record = this.records.get(sessionId);
        const ssm = this.host.getSessionStateManager();
        const manager = ssm.getSessionManager(sessionId);
        // A foreground load can supersede the passive snapshot.
        if (
          !record ||
          record.machineId !== machineId ||
          (manager && manager.getLoadState() !== SessionLoadState.NotLoaded)
        )
          return;
        this.dropped.delete(sessionId);
        // A droid already idle before the drop lost no work when its worker
        // exited (for example, after a daemon restart), so its activity time
        // stays.
        const wasActive = isDroidActive(
          record.workingState,
          getPendingDroidPrompt(ssm, sessionId) ?? record.listedPrompt
        );
        record.workingState = DroidWorkingState.Idle;
        record.listedPrompt = null;
        record.queuedCount = 0;
        if (wasActive) record.lastActivityAt = this.now();
        ssm.permissionRequests.clearSessionPermissions(sessionId, {
          emitResolved: true,
        });
        ssm.askUserRequests.clearSessionAskUserRequests(sessionId);
        ssm.pickOptionsRequests.clearSessionPickOptionsRequests(sessionId);
        this.schedulePublish(true);
      })
      .catch((error: unknown) => {
        logWarn('[DroidsView] Could not reload a droid', {
          sessionId,
          cause: error,
        });
      })
      .finally(() => {
        this.reloading.delete(sessionId);
        if (this.refresh(sessionId)) this.schedulePublish(true);
      });
  }

  /** Publishes pending changes now. */
  flush(): void {
    if (this.publishTimer) clearTimeout(this.publishTimer);
    this.publishTimer = null;
    this.publish();
  }

  private now(): number {
    return this.host.now?.() ?? Date.now();
  }

  private createRecord(
    sessionId: string,
    parentSessionId: string | null,
    machineId: string,
    cwd: string,
    accepted: boolean
  ): DroidRecord {
    return {
      sessionId,
      parentSessionId,
      machineId,
      source: DroidSource.ThisTui,
      accepted,
      joinOrdinal: accepted ? this.nextJoinOrdinal++ : -1,
      title: '',
      cwd,
      worktree: null,
      workingState: DroidWorkingState.Idle,
      queuedCount: 0,
      preview: EMPTY_PREVIEW,
      pullRequest: null,
      mission: null,
      lastActivityAt: this.now(),
      firstMessage: '',
      starting: false,
      startFailure: null,
      awaitingLoad: false,
      listedPrompt: null,
    };
  }

  /** Lists a subagent whose parent is a listed droid. */
  private adoptChild(sessionId: string): boolean {
    if (this.records.has(sessionId)) return false;
    const manager = this.host
      .getSessionStateManager()
      .getSessionManager(sessionId);
    const store = manager?.getStore();
    const parentSessionId = store?.getCallingSessionId();
    if (!manager || !store || !parentSessionId || !this.owns(parentSessionId)) {
      return false;
    }
    // Unlisted under a droid being closed, so that leaving it closes it.
    if (this.closing.has(parentSessionId)) return false;
    if (
      getDroidEligibility({ tags: store.getTags() }) ===
      DroidEligibility.Excluded
    ) {
      return false;
    }
    const parent = this.records.get(parentSessionId);
    this.records.set(
      sessionId,
      this.createRecord(
        sessionId,
        parentSessionId,
        manager.getMachineId() || (parent?.machineId ?? LOCAL_MACHINE_ID),
        store.getCwd() ?? parent?.cwd ?? '',
        true
      )
    );
    this.refresh(sessionId);
    return true;
  }

  private adoptKnownChildren(parentSessionId: string): void {
    const ssm = this.host.getSessionStateManager();
    for (const childSessionId of ssm
      .getSubagentSessionIdsForParent(parentSessionId)
      .values()) {
      if (this.adoptChild(childSessionId)) {
        this.adoptKnownChildren(childSessionId);
      }
    }
  }

  /**
   * Copies the droid's live state from its cached session into the record,
   * and lists a tracked session once it has a conversation, such as one
   * loaded with its history. Eviction only takes idle sessions, so the last
   * copy of an evicted droid is its Ready state.
   */
  private refresh(sessionId: string): boolean {
    const record = this.records.get(sessionId);
    const manager = record
      ? this.host.getSessionStateManager().getSessionManager(sessionId)
      : null;
    if (!record || !manager) return false;
    // A dropped connection unloads the session and sets it Idle, but the
    // droid keeps running on its machine. Its last state stands until the
    // session loads what the machine says.
    const loadState = manager.getLoadState();
    if (getRemoteDaemonMachineId(record.machineId) !== undefined) {
      if (loadState === SessionLoadState.Loaded) {
        this.dropped.delete(sessionId);
      } else if (
        this.dropped.has(sessionId) ||
        (loadState === SessionLoadState.NotLoaded &&
          !this.host.isRemoteMachineConnected(record.machineId))
      ) {
        this.dropped.add(sessionId);
        return false;
      }
    }
    if (loadState === SessionLoadState.Loaded) record.awaitingLoad = false;
    const { awaitingLoad } = record;
    const store = manager.getStore();
    let listed = false;
    if (!record.accepted) {
      const messages = store.getMessages();
      if (hasConversation(messages)) {
        this.list(record, getFirstVisibleUserText(messages) ?? '');
        listed = true;
      }
    }
    const workingState = awaitingLoad
      ? record.workingState
      : manager.getDisplayState();
    const read = previewFromMessages(store.iterateMessagesNewestFirst());
    // Until its session loads, a droid opened from the list has no messages
    // here, and keeps the preview the list showed.
    const preview =
      isEmptyPreview(read) && loadState !== SessionLoadState.Loaded
        ? record.preview
        : read;
    const listedPrompt =
      awaitingLoad ||
      workingState === DroidWorkingState.WaitingForToolConfirmation
        ? record.listedPrompt
        : null;
    const pullRequest = awaitingLoad
      ? record.pullRequest
      : getDroidPullRequest(store.getArtifacts());
    const next = {
      title: store.getTitle() ?? record.title,
      cwd: store.getCwd() ?? record.cwd,
      workingState,
      queuedCount: manager.getQueuedMessages().length,
      preview: samePreview(preview, record.preview) ? record.preview : preview,
      pullRequest: samePullRequest(pullRequest, record.pullRequest)
        ? record.pullRequest
        : pullRequest,
      mission: awaitingLoad ? record.mission : getDroidMission(store.getTags()),
      listedPrompt,
    };
    const titleArrived =
      this.titleTimers.has(sessionId) && hasGeneratedTitle(store);
    if (titleArrived) this.endTitleWait(sessionId);
    const changed =
      listed ||
      titleArrived ||
      next.title !== record.title ||
      next.cwd !== record.cwd ||
      next.workingState !== record.workingState ||
      next.queuedCount !== record.queuedCount ||
      next.preview !== record.preview ||
      next.pullRequest !== record.pullRequest ||
      !isDeepStrictEqual(next.mission, record.mission) ||
      next.listedPrompt !== record.listedPrompt;
    if (!changed) return false;
    const idle = (state: DroidDisplayState) =>
      toTurnState(state) === DroidWorkingState.Idle;
    if (idle(next.workingState) !== idle(record.workingState)) {
      record.lastActivityAt = this.now();
    }
    Object.assign(record, next);
    return record.accepted;
  }

  private schedulePublish(immediate: boolean): void {
    if (immediate) {
      this.flush();
      return;
    }
    this.publishTimer ??= setTimeout(() => {
      this.publishTimer = null;
      this.publish();
    }, PUBLISH_THROTTLE_MS);
  }

  private publish(): void {
    const droids = this.buildDroids();
    // Embedded sessions never time out, so Ready droids past the limit are
    // closed to bound the number of live workers. Droids on other machines
    // keep their daemon's inactivity timeout, and closing one would stop it
    // for every other client using it.
    const localNodes = buildDroidTree(droids).filter(
      (node) => node.droid.machineId === LOCAL_MACHINE_ID
    );
    const overflow = selectDroidsOverReadyLimit(localNodes).filter(
      (sessionId) =>
        !this.host.isForegroundSession(sessionId) &&
        !this.closing.has(sessionId)
    );
    for (const sessionId of overflow) {
      // A droid stays listed until its session is closed, so a failed close
      // is retried on a later publish.
      void this.closeWithSubagents(sessionId).catch((error: unknown) => {
        logWarn('[DroidsView] Could not close a droid past the Ready limit', {
          sessionId,
          cause: error,
        });
      });
    }
    const changed =
      droids.length !== this.snapshot.length ||
      droids.some((droid, index) => droid !== this.snapshot[index]);
    if (changed) {
      this.snapshot = droids;
      this.changes.notify();
    }
  }

  /**
   * Finished background subagents stay open after their result is delivered,
   * so they are closed with the droid, leaf-first; the droid is closing all
   * along, so a subagent put back on screen meanwhile is not listed under it.
   * With `keepForeground`, a droid on screen once they closed stays open,
   * and one the user left meanwhile, kept open as listed, is closed.
   */
  private async closeWithSubagents(
    sessionId: string,
    keepForeground = false
  ): Promise<void> {
    const record = this.records.get(sessionId);
    if (!record) return;
    this.closing.add(sessionId);
    try {
      await this.closeSubagents(sessionId);
      if (!(keepForeground && this.host.isForegroundSession(sessionId))) {
        await this.host.closeSession(sessionId, record.machineId);
      }
      this.forget(sessionId);
    } finally {
      this.closing.delete(sessionId);
    }
  }

  private async closeSubagents(sessionId: string): Promise<void> {
    const children = [...this.records.values()]
      .filter((child) => child.parentSessionId === sessionId)
      .map((child) => child.sessionId);
    await Promise.all(
      children.map((childSessionId) => this.closeWithSubagents(childSessionId))
    );
  }

  private buildDroids(): Droid[] {
    const ssm = this.host.getSessionStateManager();
    const previous = new Map(
      this.snapshot.map((droid) => [droid.sessionId, droid])
    );
    const droids: Droid[] = [];
    for (const record of this.records.values()) {
      if (!record.accepted) continue;
      const livePrompt = getPendingDroidPrompt(ssm, record.sessionId);
      // Once the session's own prompt shows, the listed one is stale: it must
      // not come back after the user answers while the session still waits.
      if (livePrompt) record.listedPrompt = null;
      const prompt = livePrompt ?? record.listedPrompt;
      const { title, subagentType } = getSubagentRowLabel(
        record.title,
        record.parentSessionId === null
          ? undefined
          : ssm.getSubagentInvocationSummary(record.sessionId)
      );
      const droid: Droid = {
        sessionId: record.sessionId,
        parentSessionId: record.parentSessionId,
        machineId: record.machineId,
        source: record.source,
        joinOrdinal: record.joinOrdinal,
        title,
        cwd: record.cwd,
        worktree: record.worktree,
        workingState: record.workingState,
        queuedCount: record.queuedCount,
        prompt,
        preview: record.preview,
        stopping: this.host.isDroidStopping(record.sessionId),
        starting: record.starting,
        startFailure: record.startFailure,
        lastActivityAt: record.lastActivityAt,
        titlePending: this.titleTimers.has(record.sessionId),
        firstMessage: record.firstMessage,
        subagentType,
        mission: record.mission,
        pullRequest: record.pullRequest,
      };
      const before = previous.get(record.sessionId);
      droids.push(before && sameDroid(before, droid) ? before : droid);
    }
    return droids;
  }
}
