/**
 * Not a MetaError on purpose: this module is reachable from the
 * `@factory/runtime/session-paths` entry point, which Node imports directly
 * (TUI e2e harness, scripts) where `@factory/logging`'s extensionless imports
 * fail ESM resolution. For the same reason nothing here imports a workspace
 * package: the entry point must stay loadable without the monorepo's
 * TypeScript path resolution.
 */
export class SessionPathReadError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SessionPathReadError';
  }
}

/**
 * The transcript holds a receipt for the turn that cannot be certified: two
 * that differ, or one that does not parse. The transcript is append-only, so
 * every later read of the turn meets it again. It keeps its parent's name, so
 * logs and queries that look for `SessionPathReadError` still find it.
 */
export class AgentTurnOutcomeDisputedError extends SessionPathReadError {}

/** A scan stopped because its caller-supplied deadline had already passed. */
export class SessionTranscriptDeadlineError extends Error {
  constructor(message = 'Session transcript scan exceeded its deadline') {
    super(message);
    this.name = 'SessionTranscriptDeadlineError';
  }
}

/** A scan stopped because its caller-supplied signal was aborted. */
export class SessionTranscriptAbortedError extends Error {
  constructor(message = 'Session transcript scan was aborted') {
    super(message);
    this.name = 'SessionTranscriptAbortedError';
  }
}
