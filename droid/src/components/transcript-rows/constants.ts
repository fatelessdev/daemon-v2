import type { TranscriptFolds } from '@/components/transcript-rows/types';

/** The folds of a transcript nothing has opened. */
export const TRANSCRIPT_ALL_FOLDED: TranscriptFolds = {
  level: 0,
  clicked: new Map(),
};

// The mark a row that a click opens or folds starts with.
export const FOLDED_FOLD_MARK = '▸';
export const OPEN_FOLD_MARK = '▾';

/**
 * An opened call's output shows this many lines, as desktop's preview does,
 * above a row a click shows them all on.
 */
export const TOOL_OUTPUT_PREVIEW_LINES = 14;

/** A longer prompt in the lead chat shows this many rows until it is opened. */
export const TRANSCRIPT_PROMPT_PREVIEW_ROWS = 3;
