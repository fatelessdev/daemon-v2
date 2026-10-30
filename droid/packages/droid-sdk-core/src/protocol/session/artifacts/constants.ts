/** Upper bound on artifacts retained per session; first-seen entries win. */
export const SESSION_ARTIFACTS_MAX = 100;
/**
 * Upper bound on `link` artifacts within {@link SESSION_ARTIFACTS_MAX}, so
 * the pages a session reads cannot use up the room for the work it records.
 */
export const SESSION_ARTIFACT_LINKS_MAX = 50;
export const SESSION_ARTIFACT_ID_MAX_LENGTH = 2048;
export const SESSION_ARTIFACT_URL_MAX_LENGTH = 2048;
export const SESSION_ARTIFACT_TITLE_MAX_LENGTH = 500;
export const SESSION_ARTIFACT_EXTERNAL_ID_MAX_LENGTH = 128;
