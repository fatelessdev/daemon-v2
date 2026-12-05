/**
 * Catalog preparation lines, one static line each: the start, logged as the
 * preparation begins and before any session exists, then exactly one
 * outcome. The daemon's lines are read from its disk log by the startup
 * performance harness, and the exec workers the daemon spawns append to
 * that same log, so every line names its entrypoint as `source` and the
 * harness selects the daemon's by it. The start is the declaration the
 * harness holds a daemon to, whether or not its outcome has landed yet; a
 * revision without these lines owns no preparation. The harness treats any
 * line under the prefix outside these four as an outcome it cannot classify.
 */
export const CATALOG_PREPARATION_LOG_PREFIX =
  '[startup-bootstrap] Hosted connector catalog ';
export const CATALOG_PREPARATION_LOG = {
  started: `${CATALOG_PREPARATION_LOG_PREFIX}preparation started`,
  prepared: `${CATALOG_PREPARATION_LOG_PREFIX}prepared`,
  skipped: `${CATALOG_PREPARATION_LOG_PREFIX}preparation skipped`,
  failed: `${CATALOG_PREPARATION_LOG_PREFIX}preparation failed`,
} as const;
