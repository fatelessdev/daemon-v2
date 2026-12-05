export const CONTEXT_API_PATH = '/api/context';
export const CONTEXT_BODY_MAX_BYTES = 256 * 1024;
export const CONTEXT_PATH_MAX_BYTES = 512;
/** The longest file or folder name ext4, APFS and NTFS all store, in UTF-8 bytes. */
export const CONTEXT_PATH_SEGMENT_MAX_BYTES = 255;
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
/** Live documents per space, text and binary; comment event files are not counted. */
export const CONTEXT_SPACE_DOCUMENT_MAX_COUNT = 10_000;
/**
 * Content types accepted as files, recognized by their leading bytes. SVG
 * stays a text document. A ZIP is stored as opaque bytes: nothing reads,
 * extracts or previews what it holds.
 */
export const CONTEXT_FILE_CONTENT_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'application/zip',
] as const;
/** Size cap of one file, by content type. */
export const CONTEXT_FILE_MAX_BYTES = {
  'image/png': 10 * 1024 * 1024,
  'image/jpeg': 10 * 1024 * 1024,
  'image/gif': 10 * 1024 * 1024,
  'image/webp': 10 * 1024 * 1024,
  'application/pdf': 25 * 1024 * 1024,
  'application/zip': 50 * 1024 * 1024,
} as const satisfies Record<
  (typeof CONTEXT_FILE_CONTENT_TYPES)[number],
  number
>;
/** Leading bytes that identify every allowed content type. */
export const CONTEXT_FILE_SIGNATURE_BYTES = 12;
/**
 * File extensions a binary document's path must end with, by content type.
 * Readers such as agents' file tools choose image or PDF handling by extension.
 * Only `.zip` holds a ZIP: formats built on it (`.docx`, `.jar`, …) are
 * other types that readers would open differently.
 */
export const CONTEXT_FILE_EXTENSIONS = {
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/gif': ['.gif'],
  'image/webp': ['.webp'],
  'application/pdf': ['.pdf'],
  'application/zip': ['.zip'],
} as const satisfies Record<
  (typeof CONTEXT_FILE_CONTENT_TYPES)[number],
  readonly string[]
>;

/** Folder of comment event files. Prem accepts only valid, never-changed events in it. */
export const DOC_COMMENTS_PREFIX = '.comments/';

/**
 * The log every client writes after reading comment events (count, bytes), so
 * the Files tab and the CLI feed one metric.
 */
export const DOC_COMMENTS_READ_EVENTS_LOG = 'doc_comments.read_events';

export const DOC_COMMENT_BODY_MAX_CHARS = 10_000;

/**
 * Characters kept of a neighboring block's text. Neighbors only rank repeated
 * quotes, so anchors store a prefix and placement compares prefixes.
 */
export const DOC_COMMENT_NEIGHBOR_TEXT_MAX_CHARS = 512;

/** Cells kept of a table row an anchor names; a wider row is compared by these. */
export const DOC_COMMENT_ROW_CELLS_MAX = 64;

export const DOC_COMMENT_TOOL_CALL_ID_MAX_LENGTH = 128;

/** UTF-8 bytes of bodies in one list page with include=body; a page still holds at least one item. */
export const CONTEXT_LIST_BODY_PAGE_MAX_BYTES = 1024 * 1024;
