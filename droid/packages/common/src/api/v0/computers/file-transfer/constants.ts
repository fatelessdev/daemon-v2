/** Maximum file transfer size in bytes (2 GiB). */
export const MAX_FILE_TRANSFER_BYTES = 2 * 1024 * 1024 * 1024;

/** Maximum transfer filename length in characters. */
export const MAX_FILE_TRANSFER_FILE_NAME_LENGTH = 255;

/** Maximum Content-Type header length for upload transfers. */
export const MAX_FILE_TRANSFER_CONTENT_TYPE_LENGTH = 255;

/** Expiry time in seconds for presigned file transfer URLs (15 minutes). */
export const FILE_TRANSFER_URL_EXPIRY_SECONDS = 15 * 60;

/** Extra bytes allowed for browser multipart POST form-data envelope overhead. */
export const FILE_TRANSFER_POST_UPLOAD_OVERHEAD_BYTES = 64 * 1024;
