/**
 * Catalog preparation outcomes, one static line each. The daemon's lines are
 * read from its disk log by the startup performance harness, and the exec
 * workers the daemon spawns append to that same log, so every line names
 * its entrypoint as `source` and the harness selects the daemon's by it.
 * The harness treats any line under the prefix outside these three as an
 * outcome it cannot classify.
 */
export const CATALOG_PREPARATION_LOG_PREFIX =
  '[startup-bootstrap] Hosted connector catalog ';
export const CATALOG_PREPARATION_LOG = {
  prepared: `${CATALOG_PREPARATION_LOG_PREFIX}prepared`,
  skipped: `${CATALOG_PREPARATION_LOG_PREFIX}preparation skipped`,
  failed: `${CATALOG_PREPARATION_LOG_PREFIX}preparation failed`,
} as const;
