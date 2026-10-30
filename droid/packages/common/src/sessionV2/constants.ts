/**
 * Maximum number of sessions that can be resolved or mutated by a single
 * `/api/sessions/bulk/*` request. The backend caps filter expansions at
 * this count; the frontend shows the same limit in the bulk confirm modal
 * when a filter exceeds it.
 */
export const BULK_SESSION_MAX_PER_REQUEST = 1000;
