import { MissionRosterCallReason } from '@/services/mission-v2/enums';

/** The least time between two preview reads of one session. */
const PREVIEW_READ_GAP_MS = 3_000;

/** How long a followed session goes without a read before one is made. */
const PREVIEW_SAFETY_MS = 30_000;

interface PreviewReadState {
  /** When the latest read started; epoch milliseconds. */
  lastReadAt: number;
  inFlight: boolean;
  /** Why the read waiting for the gap or the read in flight runs. */
  due: MissionRosterCallReason | null;
  gapTimer: ReturnType<typeof setTimeout> | null;
  followed: boolean;
  safetyTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Paces the preview reads of a view's sessions: at most one per session
 * every {@link PREVIEW_READ_GAP_MS}, with the requests made meanwhile joined
 * into one read once the gap ends. A followed session, one that works while
 * the view shows it, is also read when {@link PREVIEW_SAFETY_MS} pass
 * without a read, in case a step went unheard.
 */
export class PreviewReadPacer {
  private readonly states = new Map<string, PreviewReadState>();

  private readonly read: (
    sessionId: string,
    reason: MissionRosterCallReason
  ) => Promise<void>;

  constructor(
    read: (sessionId: string, reason: MissionRosterCallReason) => Promise<void>
  ) {
    this.read = read;
  }

  /** Reads the session now, or once the gap since its last read ends. */
  request(sessionId: string, reason: MissionRosterCallReason): void {
    const state = this.getState(sessionId);
    if (state.inFlight || state.gapTimer) {
      state.due = reason;
      return;
    }
    const wait = state.lastReadAt + PREVIEW_READ_GAP_MS - Date.now();
    if (wait <= 0) {
      void this.run(sessionId, state, reason);
      return;
    }
    state.due = reason;
    state.gapTimer = setTimeout(() => {
      state.gapTimer = null;
      this.runDue(sessionId, state);
    }, wait);
    state.gapTimer.unref?.();
  }

  /** A read is in flight or waits for the gap. */
  isPending(sessionId: string): boolean {
    const state = this.states.get(sessionId);
    return !!state && (state.inFlight || state.gapTimer !== null);
  }

  isFollowed(sessionId: string): boolean {
    return this.states.get(sessionId)?.followed === true;
  }

  /** Reads the session whenever it goes without a read too long. */
  follow(sessionId: string): void {
    const state = this.getState(sessionId);
    state.followed = true;
    if (!state.inFlight) this.armSafety(sessionId, state);
  }

  /**
   * Stops reading the session for its work: drops the safety read and a
   * pending read for a step. A pending read of its reply as it went idle or
   * started waiting still runs.
   */
  unfollow(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (!state) return;
    state.followed = false;
    this.clearSafety(state);
    if (state.due === MissionRosterCallReason.IdlePreview) return;
    state.due = null;
    if (state.gapTimer) clearTimeout(state.gapTimer);
    state.gapTimer = null;
  }

  unfollowAll(): void {
    for (const sessionId of this.states.keys()) this.unfollow(sessionId);
  }

  /** Forgets every session; reads in flight land unheard. */
  clear(): void {
    for (const state of this.states.values()) {
      if (state.gapTimer) clearTimeout(state.gapTimer);
      this.clearSafety(state);
    }
    this.states.clear();
  }

  private getState(sessionId: string): PreviewReadState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = {
        lastReadAt: Number.NEGATIVE_INFINITY,
        inFlight: false,
        due: null,
        gapTimer: null,
        followed: false,
        safetyTimer: null,
      };
      this.states.set(sessionId, state);
    }
    return state;
  }

  private runDue(sessionId: string, state: PreviewReadState): void {
    const reason = state.due;
    state.due = null;
    if (reason) this.request(sessionId, reason);
  }

  private async run(
    sessionId: string,
    state: PreviewReadState,
    reason: MissionRosterCallReason
  ): Promise<void> {
    state.inFlight = true;
    state.lastReadAt = Date.now();
    this.clearSafety(state);
    try {
      await this.read(sessionId, reason);
    } finally {
      state.inFlight = false;
      if (this.states.get(sessionId) === state) {
        this.runDue(sessionId, state);
        if (!state.inFlight && !state.gapTimer) {
          this.armSafety(sessionId, state);
        }
      }
    }
  }

  private armSafety(sessionId: string, state: PreviewReadState): void {
    if (!state.followed || state.safetyTimer) return;
    const wait = Math.max(0, state.lastReadAt + PREVIEW_SAFETY_MS - Date.now());
    state.safetyTimer = setTimeout(() => {
      state.safetyTimer = null;
      if (state.followed) {
        this.request(sessionId, MissionRosterCallReason.SafetyPreview);
      }
    }, wait);
    state.safetyTimer.unref?.();
  }

  private clearSafety(state: PreviewReadState): void {
    if (state.safetyTimer) clearTimeout(state.safetyTimer);
    state.safetyTimer = null;
  }
}
