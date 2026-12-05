export enum DroidGroup {
  NeedsAttention = 'needs-attention',
  Working = 'working',
  Ready = 'ready',
  /** Didn't start, or its machine can't be reached. */
  Unavailable = 'unavailable',
  /** An archived mission agent: done, and kept only to be read. */
  Archived = 'archived',
}

export enum DroidEligibility {
  /** A top-level conversation the Droids view lists. */
  Droid = 'droid',
  /** A subagent, nested under the droid that started it. */
  Child = 'child',
  /** Missions, automations, exec and other sessions with their own surface. */
  Excluded = 'excluded',
}

/** What archiving a droid did with its template computer. */
export enum ArchivedComputerOutcome {
  /** Not a template computer launched for the droid alone, so left alone. */
  None = 'none',
  Deleted = 'deleted',
  /** Another session uses it. */
  Kept = 'kept',
  /** The backend has no copy of a session there, so the computer holds the only one. */
  Unsynced = 'unsynced',
  /** A session there, or a /btw side question, still runs a turn. */
  Running = 'running',
  DeleteFailed = 'delete-failed',
}

export enum DroidStartFailureKind {
  /** The machine couldn't be reached; the view names the machine. */
  Unreachable = 'unreachable',
  Error = 'error',
}

export enum DroidStartOutcome {
  Started = 'started',
  /** The droid was created, but delivery of its task was never confirmed. */
  Unconfirmed = 'unconfirmed',
  Refused = 'refused',
  Unreachable = 'unreachable',
  Error = 'error',
}

export enum DroidExecutionLocation {
  Local = 'local',
  Remote = 'remote',
}

/** How a Droids view visit's first relist ended. */
export enum DroidsViewLoadOutcome {
  Loaded = 'loaded',
  /** The backend list couldn't be read; the view lists what else answered. */
  Error = 'error',
  /** The view closed before its first relist answered. */
  Abandoned = 'abandoned',
}

/** How opening a droid from the Droids view ended. */
export enum DroidOpenOutcome {
  Opened = 'opened',
  /** A later pick, or leaving the view, came first. */
  Superseded = 'superseded',
  /** Stopped with Esc before it opened. */
  Cancelled = 'cancelled',
  /** Its machine couldn't be reached. */
  Unreachable = 'unreachable',
  Error = 'error',
}

/** What opening a droid from a list waits on, as its row says. */
export enum DroidOpenPhase {
  /** Its remote machine connecting, or waking first. */
  Connecting = 'connecting',
  /** Its session loading on the connected machine. */
  Loading = 'loading',
}

export enum DroidPromptKind {
  Permission = 'permission',
  AskUser = 'ask-user',
  /** Waiting on the user; a daemon that predates prompt counts doesn't say for what. */
  Waiting = 'waiting',
}

/** What a prompt the daemon holds for a session asks the user for. */
export enum PendingDroidPromptKind {
  Permission = 'permission',
  AskUser = 'ask-user',
  Picker = 'picker',
}

/**
 * Who started a droid, which decides whether opening it joins it first,
 * whether stopping or archiving it relists other clients' droids, and how
 * actions on it are worded.
 */
export enum DroidSource {
  /** Started or resumed by this TUI. */
  ThisTui = 'this-tui',
  /**
   * Started by another client, such as Desktop or another TUI, including
   * one this TUI has since joined from the list.
   */
  Elsewhere = 'elsewhere',
}

/** The view or store that made a logged backend or daemon call. */
export enum RemoteCallSource {
  LiveSessions = 'live-sessions',
  DroidsView = 'droids-view',
  MissionRoster = 'mission-roster',
}

export enum RemoteCallTarget {
  Daemon = 'daemon',
  Backend = 'backend',
}

/** Why the live remote session store listed a machine's sessions. */
export enum LiveSessionsCallReason {
  /** A machine connected; its first listing. */
  Baseline = 'baseline',
  /** A notification named a session its machine wasn't listed for. */
  UnknownSession = 'unknown-session',
  /** A session waits on the user; the listing names the prompt. */
  Waiting = 'waiting',
}

/** How far the session started ahead of the composer's first message got. */
export enum PreInitStatus {
  Idle = 'idle',
  /** Waking the machine, checking the folder or starting the session. */
  Loading = 'loading',
  /** Started, with its machine's skills and custom commands listed. */
  Ready = 'ready',
  Failed = 'failed',
}

/** Why the remote session warmer called a machine's daemon. */
export enum WarmerCallReason {
  /** Loading droids that work or wait, so opening one finds it loaded. */
  Preload = 'preload',
}
