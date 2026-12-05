import { logWarn } from '@factory/logging';

import type {
  DroidScreenSwitchRequest,
  DroidSwitchPreparation,
} from '@/services/droids-view/types';

const SCREEN_FREE = Promise.resolve();

/** A switch not settled yet, ordered among picks by `pick`. */
interface PendingSwitch {
  pick: number;
  /** The newest pick's condition; a switch it fails never loads. */
  stillWanted: (() => boolean) | undefined;
  /** Its preparation, such as connecting to a machine, still runs. */
  preparing: boolean;
  /** Loads the session again, as a resume or a reopening does. */
  reload: boolean;
  /** The newest request for it was a pick, not a resume or a reopening. */
  picked: boolean;
  done: Promise<boolean>;
}

/**
 * Switches the conversation on screen between sessions. The newest pick
 * wins: switches prepare and fetch side by side, then load and take the
 * screen one at a time, and one a later pick superseded before its turn
 * never loads. It keeps which session is on screen itself, because a load
 * that fails midway can leave another session current.
 */
export class DroidScreenSwitches {
  private latestPick = 0;

  /** Switches not settled yet, by the session they switch to. */
  private readonly pending = new Map<string, PendingSwitch>();

  /** Settles once the switch holding the screen lets go of it. */
  private screenFree: Promise<void> = SCREEN_FREE;

  /** The switch holding the screen. */
  private holder: PendingSwitch | null = null;

  /** Calls to `abandonPicks` not settled yet. */
  private abandoning = 0;

  /** The newest pick when picks were last abandoned. */
  private abandonedThrough = 0;

  /** The pick of the switch that last resolved true. */
  private openedPick = 0;

  /** Settles when the newest pick changes or stops being wanted. */
  private picksChanged = Promise.withResolvers<void>();

  /** Which sessions each close under way takes off screen. */
  private readonly closing = new Set<(sessionId: string) => boolean>();

  /** Torn down: no switch takes the screen any more, no session is put back. */
  private disposed = false;

  /** The session on screen, whose draft the composer holds. */
  private shownId: string | null = null;

  /**
   * The current session when a switch last let go of the screen; another
   * one means something other than a switch put a session on screen since.
   */
  private seenCurrentId: string | null = null;

  /** Builds the switch that puts a session closed on screen back. */
  private reopen: ((sessionId: string) => DroidScreenSwitchRequest) | undefined;

  /**
   * A switch may still take the screen, which a reload of the session on
   * screen yields to. A switch a later pick superseded never takes it, and
   * one still preparing may wait long, such as for a machine to wake, and
   * may never load.
   */
  isSwitching(): boolean {
    return this.holder !== null || this.newestPending()?.preparing === false;
  }

  /** The newest pick's switch hasn't settled yet. */
  isNewestPickPending(): boolean {
    return this.newestPending() !== undefined;
  }

  /**
   * A pick later than the switch that last opened may still open, or picks
   * were abandoned after it, such as with Esc; either way that switch
   * doesn't end the picking.
   */
  private isLastOpenSuperseded(): boolean {
    return (
      this.newestPending() !== undefined ||
      this.openedPick <= this.abandonedThrough
    );
  }

  /**
   * The session of the newest pick, while its switch hasn't settled and
   * doesn't hold the screen, so abandoning picks stops it from loading.
   * A resume or the reopening of a closed session is no pick until a pick
   * joins it.
   */
  getAbandonableNewestPick(): string | undefined {
    for (const [sessionId, entry] of this.pending) {
      if (
        entry.pick === this.latestPick &&
        this.holder !== entry &&
        entry.picked
      ) {
        return sessionId;
      }
    }
    return undefined;
  }

  /**
   * Supersedes every pick, such as when the user leaves the Droids view, and
   * resolves once no switch holds the screen. The switch holding the screen,
   * if any, still finishes and still puts the previous session back if it
   * fails, before this resolves. Picks made meanwhile resolve false without
   * loading.
   */
  async abandonPicks(): Promise<void> {
    this.abandoning++;
    try {
      const holder = this.holder;
      if (holder?.pick !== this.latestPick) this.latestPick++;
      this.abandonedThrough = this.latestPick;
      this.notePicksChanged();
      await this.screenSettled();
    } finally {
      this.abandoning--;
    }
  }

  /**
   * Runs `close` once no switch holds the screen, with the session then on
   * it as these switches see it, and keeps the sessions `closes` names off
   * it until `close` settles: a pick of one resolves false without loading,
   * a switch to one never takes the screen, and a close of one reported
   * meanwhile is left to this one.
   */
  keepOffScreen = async <T>(
    closes: (sessionId: string) => boolean,
    getCurrentSessionId: () => string | null,
    close: (onScreen: string | null) => Promise<T>
  ): Promise<T> => {
    this.closing.add(closes);
    for (const [sessionId, entry] of this.pending) {
      if (entry === this.holder || !closes(sessionId)) continue;
      // Dropped from pending so that picking the session again cannot join
      // the switch; the holder stays pending until it settles.
      entry.stillWanted = () => false;
      this.pending.delete(sessionId);
      this.notePicksChanged();
    }
    try {
      // Starts at once when the screen is free, as callers may count on. A
      // failed holder's restore, or a pick made meanwhile, holds it next.
      while (this.holder || this.screenFree !== SCREEN_FREE) {
        await this.screenSettled();
      }
      // A failed holder may have left a session not on screen current.
      this.followScreen(getCurrentSessionId);
      return await close(this.shownId);
    } finally {
      this.closing.delete(closes);
    }
  };

  /**
   * On screen: the last switch put it there, or it was current while no
   * switch held the screen; one a switch is still loading is not on it yet.
   */
  isOnScreen(sessionId: string, current: () => string | null): boolean {
    if (!this.holder) this.followScreen(current);
    return this.isShown(sessionId);
  }

  /** The session is on screen, or a switch to it hasn't settled yet. */
  isShownOrPending(sessionId: string): boolean {
    return this.shownId === sessionId || this.isPending(sessionId);
  }

  /** A switch to the session hasn't settled yet; picking it again joins it. */
  isPending(sessionId: string): boolean {
    return this.pending.has(sessionId);
  }

  /**
   * Resolves true once the session is on screen, and false when it didn't
   * open or when a later pick came before its turn to load; the screen and
   * the draft then stay as they are. Picking a session whose switch hasn't
   * settled makes that switch the newest pick instead of starting another.
   * A failed switch puts the previous session back with a switch of its own,
   * unless a newer pick that is still wanted may take the screen; only the
   * newest pick, while still wanted, reports the failure.
   */
  switchTo(request: DroidScreenSwitchRequest): Promise<boolean> {
    if (this.abandoning > 0) return Promise.resolve(false);
    const opened = this.start(request, false);
    // A pick of a session still loading joins its switch and takes over its
    // place among picks, so only the newest caller of a shared switch won.
    const pick = this.latestPick;
    const { onWon } = request;
    if (!onWon) return opened;
    return opened.then((shown) => {
      if (shown && this.openedPick === pick && !this.isLastOpenSuperseded()) {
        onWon();
      }
      return shown;
    });
  }

  /**
   * Resumes a session as a switch: `resume` loads and shows it, even one
   * already on screen, and no draft carries over, since resuming closes the
   * session on screen. Rejects as `resume` did when this switch reports it.
   */
  async resume(
    sessionId: string,
    getCurrentSessionId: () => string | null,
    resume: (shownId: string, onShow: () => void) => Promise<boolean>
  ): Promise<boolean> {
    const failures: unknown[] = [];
    const resumed = await this.switchTo({
      sessionId,
      reload: true,
      getCurrentSessionId,
      show: async (shownId, beforeShow, onShow) =>
        (await beforeShow()) && (await resume(shownId, onShow)),
      saveDraft: () => {},
      restoreDraft: () => {},
      onFailed: (error) => failures.push(error),
    });
    if (failures.length > 0) throw failures[0];
    return resumed;
  }

  /** Registers how a session closed on screen is put back; returns the undo. */
  reopenWith(
    build: (sessionId: string) => DroidScreenSwitchRequest
  ): () => void {
    this.reopen = build;
    return () => {
      if (this.reopen === build) this.reopen = undefined;
    };
  }

  /**
   * Tears down: no switch takes the screen any more and no session is put
   * back. Resolves once the switch holding the screen, admitted while this
   * was live, has shown its session, so that nothing shows afterwards.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.screenSettled();
  }

  /**
   * A session closed, by something other than a switch away from it: the
   * Task executor that ran it, or the close of its droid's subtree. One a
   * close under way keeps off screen is left to that close.
   * Otherwise, once no switch holds the screen or is the newest pick still
   * wanted, it is loaded and shown again if on screen, with `prepare`
   * readying that switch, or its reload under way is joined. A reload a
   * later pick superseded is tried again; one that fails is reported once.
   */
  async sessionClosed(
    sessionId: string,
    prepare?: DroidSwitchPreparation
  ): Promise<void> {
    // Decided as the close is reported, since its fence ends with it.
    if (this.isClosing(sessionId)) return;
    for (;;) {
      await this.screenSettled();
      if (this.holder) continue;
      // A wanted pick is never superseded; a reload of the session is joined
      // as it is, not as a newer pick that would read as superseding it.
      const newest = this.newestPending();
      const own = newest === this.pending.get(sessionId) ? newest : undefined;
      if (newest && !own?.reload && this.isNewestPickWanted()) {
        await Promise.race([newest.done, this.picksChanged.promise]);
        continue;
      }
      let reloaded = own?.reload ? own.done : undefined;
      if (!reloaded) {
        if (!this.reopen) return;
        const request = this.reopen(sessionId);
        if (!this.isOnScreen(sessionId, request.getCurrentSessionId)) return;
        reloaded = this.start({ ...request, prepare, reload: true }, false);
      }
      const pick = this.latestPick;
      if ((await reloaded) || pick === this.latestPick) return;
    }
  }

  private start(
    request: DroidScreenSwitchRequest,
    restoring: boolean
  ): Promise<boolean> {
    const { sessionId } = request;
    if (this.isClosing(sessionId)) return Promise.resolve(false);
    const pick = ++this.latestPick;
    this.notePicksChanged();
    const pending = this.pending.get(sessionId);
    // A reload joining a pick abandoned since would open it after all.
    const abandoned =
      pending?.picked === true && pending.pick <= this.abandonedThrough;
    if (pending && (request.reload ? pending.reload && !abandoned : true)) {
      pending.pick = pick;
      pending.stillWanted = request.stillWanted;
      pending.picked = request.reload !== true;
      return pending.done;
    }
    const entry: PendingSwitch = {
      pick,
      stillWanted: request.stillWanted,
      preparing: request.prepare !== undefined,
      reload: request.reload === true,
      picked: request.reload !== true,
      done: Promise.resolve(false),
    };
    entry.done = this.run(request, entry, restoring)
      .then((opened) => {
        if (opened) this.openedPick = entry.pick;
        return opened;
      })
      .finally(() => this.settle(sessionId, entry));
    this.pending.set(sessionId, entry);
    return entry.done;
  }

  private settle(sessionId: string, entry: PendingSwitch): void {
    if (this.pending.get(sessionId) === entry) this.pending.delete(sessionId);
  }

  /** A pick stopped being wanted: whatever waits on picks looks again. */
  notePicksChanged(): void {
    this.picksChanged.resolve();
    this.picksChanged = Promise.withResolvers<void>();
  }

  private async run(
    request: DroidScreenSwitchRequest,
    entry: PendingSwitch,
    restoring: boolean
  ): Promise<boolean> {
    const {
      sessionId,
      prepare,
      getCurrentSessionId,
      show,
      saveDraft,
      restoreDraft,
      onFailed,
    } = request;
    const isLatest = () => entry.pick === this.latestPick;
    const isWanted = () =>
      isLatest() &&
      !this.isClosing(sessionId) &&
      (entry.stillWanted?.() ?? true);
    let release: (() => void) | undefined;
    const letGo = () => {
      if (!release) return;
      this.seenCurrentId = getCurrentSessionId();
      release();
      release = undefined;
    };
    // The session on screen when this switch took its turn; null when none was.
    let leavingId: string | null = null;
    let alreadyShown = false;
    try {
      if (prepare) {
        let prepared: boolean;
        try {
          prepared = await prepare(isWanted);
        } finally {
          entry.preparing = false;
        }
        if (!prepared || !isWanted()) return false;
      }
      // While a switch holds the screen, the session current now may not be
      // on screen once it lets go, so the pick waits for its turn below.
      if (!this.holder) {
        this.followScreen(getCurrentSessionId);
        if (!entry.reload && this.isShown(sessionId)) return true;
      }
      const shown = await show(
        sessionId,
        async () => {
          release = await this.takeScreen(entry);
          if (!isWanted()) return false;
          this.followScreen(getCurrentSessionId);
          if (!entry.reload && this.isShown(sessionId)) {
            alreadyShown = true;
            return false;
          }
          leavingId = this.shownId;
          return true;
        },
        () => {
          // Taken as the screen switches, not before the session loads, so
          // it keeps what was typed while it loaded.
          if (leavingId) saveDraft(leavingId);
          // On screen from here: the app attaches the session before `show`
          // returns, and whatever that closes asks which session is on it.
          this.shownId = sessionId;
          this.seenCurrentId = sessionId;
        }
      );
      if (!shown) return alreadyShown;
      this.shownId = sessionId;
      restoreDraft(sessionId);
      return true;
    } catch (error) {
      // While this switch holds the screen, a commit the failure cut short
      // is undone, so neither session reads as on screen until the previous
      // one is put back below. Let go first: that switch waits for the screen.
      if (release) this.shownId = leavingId;
      letGo();
      logWarn('[DroidsView] Could not open a droid', {
        sessionId,
        cause: error,
        operation: restoring ? 'restore_previous_droid' : 'open_droid',
      });
      // Picking the session again starts a new switch.
      this.settle(sessionId, entry);
      if (restoring) return false;
      const wasNewest = isLatest();
      const reportsFailure = isWanted();
      // A newer pick that is still wanted takes the screen after this one.
      // Once that pick settled, was abandoned or is no longer wanted, this
      // switch puts the previous session back.
      if (!wasNewest && this.isNewestPickWanted()) return false;
      if (leavingId && !this.isShown(leavingId)) {
        const restored = this.start(
          {
            ...request,
            sessionId: leavingId,
            prepare: undefined,
            stillWanted: undefined,
          },
          true
        );
        const restorePick = this.latestPick;
        await restored;
        // A later pick owns the screen now.
        if (restorePick !== this.latestPick) return false;
      }
      if (reportsFailure) onFailed(error);
      return false;
    } finally {
      letGo();
    }
  }

  /**
   * Takes on a session another path put on screen. Only called while no
   * switch holds the screen, since its load may have made a session current.
   */
  private followScreen(getCurrentSessionId: () => string | null): void {
    const currentId = getCurrentSessionId();
    if (currentId === this.seenCurrentId) return;
    this.seenCurrentId = currentId;
    this.shownId = currentId;
  }

  /** The newest pick's switch, while it hasn't settled. */
  private newestPending(): PendingSwitch | undefined {
    for (const entry of this.pending.values()) {
      if (entry.pick === this.latestPick) return entry;
    }
    return undefined;
  }

  /** The newest pick's switch hasn't settled and may still take the screen. */
  private isNewestPickWanted(): boolean {
    for (const [sessionId, entry] of this.pending) {
      if (entry.pick !== this.latestPick) continue;
      return !this.isClosing(sessionId) && (entry.stillWanted?.() ?? true);
    }
    return false;
  }

  /** On screen, and no failed load left another session current. */
  private isShown(sessionId: string): boolean {
    return this.shownId === sessionId && this.seenCurrentId === sessionId;
  }

  /** A close under way, or the teardown, takes the session off screen. */
  private isClosing(sessionId: string): boolean {
    return (
      this.disposed ||
      Array.from(this.closing).some((closes) => closes(sessionId))
    );
  }

  /** Resolves once no switch holds the screen. */
  private async screenSettled(): Promise<void> {
    // A failed holder lets go of the screen before it puts the previous
    // session back, so its whole switch is awaited too.
    await Promise.all([this.screenFree, this.holder?.done]);
  }

  /** Waits for the switch holding the screen; call the result to let go. */
  private async takeScreen(entry: PendingSwitch): Promise<() => void> {
    const previous = this.screenFree;
    const free = Promise.withResolvers<void>();
    this.screenFree = free.promise;
    await previous;
    this.holder = entry;
    return () => {
      this.holder = null;
      if (this.screenFree === free.promise) this.screenFree = SCREEN_FREE;
      free.resolve();
    };
  }
}
