/** Upper bound on artifacts retained per session; first-seen entries win. */
export const SESSION_ARTIFACTS_MAX = 100;
/**
 * Upper bound on `link`, `file`, and `record` artifacts together within
 * {@link SESSION_ARTIFACTS_MAX}. A session reads pages and app records and
 * writes files in bulk; sharing one budget keeps the rest of the room for the
 * pull requests, issues, and pages it works on.
 */
export const SESSION_ARTIFACT_BULK_MAX = 50;
/**
 * Upper bound on `file` artifacts within {@link SESSION_ARTIFACT_BULK_MAX}, so
 * a session that writes many documents still leaves room for the pages and
 * app records it reads.
 */
export const SESSION_ARTIFACT_FILES_MAX = 25;
export const SESSION_ARTIFACT_ID_MAX_LENGTH = 2048;
export const SESSION_ARTIFACT_URL_MAX_LENGTH = 2048;
export const SESSION_ARTIFACT_TITLE_MAX_LENGTH = 500;
export const SESSION_ARTIFACT_EXTERNAL_ID_MAX_LENGTH = 128;
