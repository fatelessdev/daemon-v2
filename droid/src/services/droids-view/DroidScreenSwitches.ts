import { logWarn } from '@factory/logging';

import type { DroidScreenSwitchRequest } from '@/services/droids-view/types';

/** A switch not settled yet, ordered among picks by `pick`. */
interface PendingSwitch {
  pick: number;
  /** The newest pick's condition; a switch it fails never loads. */
  stillWanted: (() => boolean) | undefined;
  /** Its preparation, such as connecting to a machine, still runs. */
  preparing: boolean;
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
  private screenFree: Promise<void> = Promise.resolve();

  /** The switch holding the screen. */
  private holder: PendingSwitch | null = null;

  /** Calls to `abandonPicks` not settled yet. */
  private abandoning = 0;

  /** The newest pick when picks were last abandoned. */
  private abandonedThrough = 0;

  /** The pick of the switch that last resolved true. */
  private openedPick = 0;

  /** The session on screen, whose draft the composer holds. */
  private shownId: string | null = null;

  /**
   * The current session when a switch last let go of the screen; another
   * one means something other than a switch put a session on screen since.
   */
  private seenCurrentId: string | null = null;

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
  isLastOpenSuperseded(): boolean {
    return (
      this.newestPending() !== undefined ||
      this.openedPick <= this.abandonedThrough
    );
  }

  /**
   * The session of the newest pick, while its switch hasn't settled and
   * doesn't hold the screen, so abandoning picks stops it from loading.
   */
  getAbandonableNewestPick(): string | undefined {
    for (const [sessionId, entry] of this.pending) {
      if (entry.pick === this.latestPick && this.holder !== entry) {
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
      // A failed holder lets go of the screen before it puts the previous
      // session back, so its whole switch is awaited too.
      await Promise.all([this.screenFree, holder?.done]);
    } finally {
      this.abandoning--;
    }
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
    return this.start(request, false);
  }

  private start(
    request: DroidScreenSwitchRequest,
    restoring: boolean
  ): Promise<boolean> {
    const { sessionId } = request;
    const pick = ++this.latestPick;
    const pending = this.pending.get(sessionId);
    if (pending) {
      pending.pick = pick;
      pending.stillWanted = request.stillWanted;
      return pending.done;
    }
    const entry: PendingSwitch = {
      pick,
      stillWanted: request.stillWanted,
      preparing: request.prepare !== undefined,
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
    const isWanted = () => isLatest() && (entry.stillWanted?.() ?? true);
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
        if (this.isShown(sessionId)) return true;
      }
      const shown = await show(
        sessionId,
        async () => {
          release = await this.takeScreen(entry);
          if (!isWanted()) return false;
          this.followScreen(getCurrentSessionId);
          if (this.isShown(sessionId)) {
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
        }
      );
      if (!shown) return alreadyShown;
      this.shownId = sessionId;
      restoreDraft(sessionId);
      return true;
    } catch (error) {
      // Let go first: the switch putting the previous session back below
      // waits for the screen.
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
    const newest = this.newestPending();
    return newest !== undefined && (newest.stillWanted?.() ?? true);
  }

  /** On screen, and no failed load left another session current. */
  private isShown(sessionId: string): boolean {
    return this.shownId === sessionId && this.seenCurrentId === sessionId;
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
      free.resolve();
    };
  }
}
