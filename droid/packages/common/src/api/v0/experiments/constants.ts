export const EXPERIMENT_TEXT_MAX_LENGTH = 10_000;
export const EXPERIMENT_REQUEST_MAX_BYTES = 100_000;
export const RECENT_EXPERIMENT_LIMIT = 20;
export const EXPERIMENT_BUILDS_ON_MAX = 10;
export const EXPERIMENT_LINKS_MAX = 20;
export const EXPERIMENT_METRICS_MAX = 20;
export const EXPERIMENT_CLIENT_VERSION_MAX_LENGTH = 64;
export const EXPERIMENT_SESSION_ID_MAX_LENGTH = 128;
export const EXPERIMENT_SEARCH_CREATORS_MAX = 20;

/**
 * The optional search filters this build accepts, advertised in every search
 * response. An older server rejects a filter it does not know, so clients
 * offer a filter only when the response lists it.
 */
export const EXPERIMENT_SEARCH_FILTERS = {
  creators: { max: EXPERIMENT_SEARCH_CREATORS_MAX },
  /** `createdAfter` and `createdBefore`. */
  createdAt: {},
};

/** Names the client surface that made a ledger request, for server telemetry. */
export const EXPERIMENT_LEDGER_CALLER_HEADER = 'x-factory-experiment-caller';
