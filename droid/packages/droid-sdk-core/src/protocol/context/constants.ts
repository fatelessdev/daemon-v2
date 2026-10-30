export const CONTEXT_API_PATH = '/api/context';
export const CONTEXT_BODY_MAX_BYTES = 256 * 1024;
export const CONTEXT_PATH_MAX_BYTES = 512;
export const CONTEXT_NAME_MAX_LENGTH = 120;
export const CONTEXT_PAGE_DEFAULT_LIMIT = 50;
export const CONTEXT_PAGE_MAX_LIMIT = 100;
// JSON can escape each character as six ASCII bytes.
export const CONTEXT_REQUEST_MAX_BYTES = CONTEXT_BODY_MAX_BYTES * 6 + 4096;
export const CONTEXT_MAX_VERSION = '9223372036854775807';
export const CONTEXT_SESSION_RECORD_MAX_BYTES = 64 * 1024;
export const CONTEXT_SESSION_BATCH_MAX_BYTES = 256 * 1024;
export const CONTEXT_SESSION_BATCH_MAX_RECORDS = 100;
export const CONTEXT_SESSION_MAX_BYTES = 32 * 1024 * 1024;
/** Raw bytes per file part: one part per request, under Vercel's 4.5 MB body limit. */
export const CONTEXT_FILE_PART_MAX_BYTES = 3 * 1024 * 1024;
/** A pending file must be committed by a document write within this window. */
export const CONTEXT_FILE_PENDING_TTL_SECONDS = 60 * 60;
/** Default bytes of pending and committed files per space when the organization sets none. */
export const CONTEXT_SPACE_FILE_QUOTA_DEFAULT_BYTES = 500 * 1024 * 1024;
/** Content types accepted as files, recognized by their leading bytes. SVG stays a text document. */
export const CONTEXT_FILE_CONTENT_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
] as const;
/** Size cap of one file, by content type. */
export const CONTEXT_FILE_MAX_BYTES = {
  'image/png': 10 * 1024 * 1024,
  'image/jpeg': 10 * 1024 * 1024,
  'image/gif': 10 * 1024 * 1024,
  'image/webp': 10 * 1024 * 1024,
  'application/pdf': 25 * 1024 * 1024,
} as const satisfies Record<
  (typeof CONTEXT_FILE_CONTENT_TYPES)[number],
  number
>;
/** Leading bytes that identify every allowed content type. */
export const CONTEXT_FILE_SIGNATURE_BYTES = 12;
/**
 * File extensions a binary document's path must end with, by content type.
 * Readers such as agents' file tools choose image or PDF handling by extension.
 */
export const CONTEXT_FILE_EXTENSIONS = {
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/gif': ['.gif'],
  'image/webp': ['.webp'],
  'application/pdf': ['.pdf'],
} as const satisfies Record<
  (typeof CONTEXT_FILE_CONTENT_TYPES)[number],
  readonly string[]
>;
