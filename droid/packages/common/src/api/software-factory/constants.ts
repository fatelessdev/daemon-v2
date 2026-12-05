/** Bounds signal attachments in the Software Factory database schema. */
export const SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_BYTES = 2 * 1024 * 1024;
/**
 * @deprecated Bounds the legacy pull-request-metadata compatibility route;
 * new clients use `PULL_REQUEST_METADATA_MAX_URLS` from `api/pull-requests`.
 */
export const SOFTWARE_FACTORY_PULL_REQUEST_METADATA_MAX_URLS = 500;
