import type { TranscriptFolds } from '@/components/transcript-rows/types';

/** The folds of a transcript nothing has opened. */
export const TRANSCRIPT_ALL_FOLDED: TranscriptFolds = {
  level: 0,
  clicked: new Map(),
};

/** A longer prompt in the lead chat shows this many rows until it is opened. */
export const TRANSCRIPT_PROMPT_PREVIEW_ROWS = 3;
