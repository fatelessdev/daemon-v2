export const DEFAULT_SESSIONS_INITIAL_LIMIT = 20;
export const MAX_SESSIONS_PAGE_SIZE = 200;
export const SESSION_TITLE_MAX_LENGTH = 1000;

/** Metadata-only registration, including when transcript sync is disabled. */
export const SESSION_METADATA_PATH = '/api/sessions/metadata';

/** Hydrates ranked session ids (search hits) into list items. */
export const SESSION_LIST_ITEMS_BY_IDS_PATH = '/api/sessions/by-ids';
/** One request covers a full page of search results; more is a client bug. */
export const MAX_SESSION_LIST_ITEMS_BY_IDS = 100;

/** Session ids per archive-state lookup; one daemon catalog page. */
export const MAX_SESSION_ARCHIVE_STATE_IDS = 200;

/** Ordered session writes, one result per operation. */
export const SESSION_BATCH_PATH = '/api/sessions/batch';

/** Opt-in keeps strict older pin-response readers on the ID-only contract. */
export const PINNED_SESSION_METADATA_HEADER =
  'x-factory-pinned-session-metadata';

/** Public/browser opt-in; the internal Prem service uses the header above. */
export const PINNED_SESSION_METADATA_QUERY = 'includeSessionMetadata';

/** Opt-in keeps strict older message-response readers on the success-only contract. */
export const MESSAGE_CREATED_RESULT_HEADER = 'x-factory-message-created-result';
