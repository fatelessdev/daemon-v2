/** The format version of what this importer writes, as the tag and the ledger record it. */
export const IMPORTER_VERSION = '1';

/**
 * A converted transcript larger than this fails with `too_large`.
 * Provisional until the single-session size series is measured.
 */
export const MAX_TRANSCRIPT_BYTES = 256 * 1024 * 1024;

/** A header line longer than this files the session under the home folder. */
export const MAX_HEADER_BYTES = 4000;

/** The longest name a file system allows for one file or folder, in bytes. */
export const NAME_MAX_BYTES = 255;

/** One reader of session headers reads at most this many bytes. */
export const HEADER_READER_LIMIT_BYTES = 4096;

/** The transcript format version written in the header. */
export const SESSION_FORMAT_VERSION = 2;

/** Temporary files end with this, never with `.jsonl`, so no reader takes one for a session. */
export const TEMP_FILE_SUFFIX = '.import-tmp';

export const TRANSCRIPT_SUFFIX = '.jsonl';
export const SIDECAR_SUFFIX = '.settings.json';
