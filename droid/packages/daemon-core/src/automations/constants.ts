/**
 * Bound on the sync request that carries the local -> Firestore automation
 * content mirror. The scaffold is the run session's default cwd, so an agent
 * can grow `memory/` or a skill directory without limit; this bound and the
 * mirror's content and file-count caps in `@factory/common/automations`
 * exist so that a sync over such a directory degrades to a smaller manifest
 * instead of taking the daemon down with it.
 */

/**
 * Largest sync request body the daemon will send. The backend runs behind a
 * ~4.5 MiB request limit (Vercel `FUNCTION_PAYLOAD_TOO_LARGE`); staying
 * under it here keeps a large content mirror from turning every sync into a
 * 413 that the config entries then never recover from.
 */
export const MAX_SYNC_REQUEST_BYTES = 4 * 1024 * 1024;
