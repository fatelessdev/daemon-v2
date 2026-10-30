/**
 * Bloom filter configuration shared by the session-search engine and consumers.
 */
export const BLOOM_BITS = 2048;

/**
 * Characters in one span.
 *
 * A span is the unit semantic search embeds and returns, so this bound is what
 * its ranking is tuned against. Changing it, or any constant below, changes
 * span text, so it needs a session-index migration that deletes the term
 * filters and resets the span tails; only spans whose text changed then lose
 * their vector. See "How the database changes" in the session-index README.
 */
export const MAX_SPAN_CHARS = 1500;

/** Messages per span, so a span is a stretch of conversation rather than a line. */
export const MAX_SPAN_MESSAGES = 20;

/** Below this a span is a greeting or an acknowledgement, not something to find. */
export const MIN_SPAN_CHARS = 200;

/**
 * Spans kept per session. Prose is a small fraction of a transcript, so this is
 * a bound on a pathological file rather than a limit a real session reaches.
 */
export const MAX_SPANS_PER_SESSION = 10_000;

/**
 * System reminders whose body is kept in a span.
 *
 * Everything the harness injects is dropped by default, because most of it is
 * near-identical across every session (the tool catalog, the skills list, the
 * environment dump) and would pull unrelated spans toward one another. The few
 * kinds listed here state facts about the session itself.
 *
 * Allowlisted rather than blocklisted, so a reminder kind added to the CLI later
 * stays out until someone decides it is content.
 */
export const SPAN_REMINDER_ALLOWLIST: readonly {
  name: string;
  pattern: RegExp;
}[] = [
  {
    // For a mission worker this is the only statement of purpose in the file.
    name: 'mission-worker-task',
    pattern:
      /^\s*You are a worker assigned to execute feature (?:"[^"\n<>]+"|[a-zA-Z0-9_-]+)\.?/,
  },
];

/**
 * A word character for whole-word matching on both sides: a letter, a digit
 * or an underscore, in any script. The nearest Postgres twin is
 * `[[:alnum:]_]` under a UTF-8 libc collation.
 */
export const SESSION_SEARCH_WORD_CHAR = /[\p{L}\p{N}_]/u;

/** Bounds of one root-session search tree: callingSessionId levels below the
 * root, and the most recently updated sessions it covers. */
export const SESSION_SEARCH_TREE_MAX_DEPTH = 32;
export const SESSION_SEARCH_TREE_MAX_SESSIONS = 1_000;
