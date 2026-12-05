/** The mark every value the importer shortens ends with. */
export const CUT_MARK = ' … [shortened]';

/** A stored tool input or result is cut above this many UTF-8 bytes. */
export const MAX_STORED_VALUE_BYTES = 256 * 1024;

/** An image whose decoded data is larger than this is dropped. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * A result longer than this many characters also gets a `model_content` of
 * at most this many; the record's per-result budget is the same number.
 */
export const MODEL_CONTENT_MAX_CHARS = 1500;

/**
 * How long work runs in one stretch before the event loop gets a turn, while
 * a session is converted, checked and written.
 */
export const STEP_SLICE_MS = 16;

/** The furthest a `Date` can be from the epoch, either way, in milliseconds. */
export const MAX_DATE_MS = 8_640_000_000_000_000;

/** The stored title is cut to this many characters. */
export const TITLE_MAX_CHARS = 200;

/** What a value whose secret scan failed is replaced with. */
export const SCRUB_FAILED_TEXT =
  '[Removed: this content could not be checked for secrets]';

/**
 * A tool input whose arrays and objects nest deeper than this is not stored.
 * A fixed bound, not the stack's, so a re-import gives the same rows on
 * every machine.
 */
export const MAX_STORED_INPUT_DEPTH = 256;

/** The `raw` value stored in place of a tool input nested too deeply. */
export const TOO_DEEP_INPUT_TEXT =
  '[Removed: this input is nested too deeply to store]';

/** The message key of the import notice, in every source. */
export const NOTICE_MESSAGE_KEY = 'notice';

/** Month names of the notice's date; fixed English, like all importer text. */
export const MONTH_NAMES: readonly string[] = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** Message keys of marker rows that have no source row: `marker:<n>`. */
export const SYNTHETIC_MARKER_KEY_PATTERN = /^marker:\d+$/;

/**
 * Character limits a too-large stored tool input's string values are cut to,
 * tried in this order before the input is replaced by its shortened JSON.
 */
export const STORED_INPUT_STRING_LIMITS: readonly number[] = [
  64 * 1024,
  16 * 1024,
  4 * 1024,
  1024,
];
