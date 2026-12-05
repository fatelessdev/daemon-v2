import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

import type { FileCategory } from '@/entrypoints/pull-request/generate/enums';

/** Estimated tokens of full patches in a new walkthrough's pack. */
export const NEW_PATCH_BUDGET_TOKENS = 55_000;

/** Estimated tokens of the previous-head-to-head delta in an update pack. */
export const DELTA_PATCH_BUDGET_TOKENS = 22_000;

/** Estimated tokens of current patches for files with unassigned lines. */
export const CURRENT_PATCH_BUDGET_TOKENS = 30_000;

/**
 * Characters a pack may hold. Past roughly 250K tokens a session compacts
 * after answering, which multiplies the call's input tokens, and outlines of
 * omitted files keep the model placing their lines.
 */
export const PACK_MAX_CHARS = 260_000;

/** The delta section's share of the pack. */
export const DELTA_MAX_CHARS = 86_666;

export const MAX_PATCH_LINE_CHARS = 240;

/** How the pack's numbered patches read, for claims and refs. */
export const PATCH_LEGEND =
  'Patch format: each changed run of lines is a block labeled like [F3.2] (file F3, block 2). Lines read `<sign><line>| text`: `+` lines carry their head-side (headSha) line number, `-` lines their base-side (baseSha) line number, and context lines their head-side number. Use these numbers for refs: side "new" uses `+`/context numbers, side "old" uses `-` numbers.';

/** Patch priority: lower ranks get full patches first. */
export const CATEGORY_RANK: Record<FileCategory, number> = {
  source: 0,
  config: 1,
  stories: 2,
  test: 3,
  docs: 4,
  generated: 5,
};

/** The manifest's lists of walkthrough items. */
export const WALKTHROUGH_ITEM_KEYS = [
  'productChanges',
  'internalChanges',
] as const;

/**
 * Model calls stop after this long, leaving the agent about half of the
 * workflow's 15-minute step to write the walkthrough itself.
 */
export const GENERATION_BUDGET_MS = 7 * 60_000;

/**
 * `droid pull-request walkthrough` stops after this long, inside the
 * workflow's 15-minute step limit, so the step fails with its error rather
 * than a cancellation.
 */
export const WALKTHROUGH_BUDGET_MS = 14 * 60_000;

/** The slowest recorded single-call walkthroughs took about four minutes. */
export const MODEL_CALL_TIMEOUT_MS = 6 * 60_000;

/**
 * Reasoning effort of update calls, and of new walkthroughs whose pack is
 * over {@link MEDIUM_EFFORT_MAX_PACK_CHARS}; every walkthrough model supports it.
 */
export const GENERATION_REASONING_EFFORT = ReasoningEffort.Low;

/**
 * Reasoning effort of new walkthrough calls. At low effort the model
 * sometimes answered without thinking, and those walkthroughs were judged
 * clearly worse. A model without this effort runs at its default one.
 */
export const NEW_GENERATION_REASONING_EFFORT = ReasoningEffort.Medium;

/**
 * Pack characters above which a new walkthrough stays at low effort: at
 * medium effort, a 258K-character pack took up to five minutes to answer.
 */
export const MEDIUM_EFFORT_MAX_PACK_CHARS = 200_000;

/** A repair or review call starts only with this much of the budget left. */
export const FOLLOW_UP_CALL_MIN_REMAINING_MS = 150_000;

/** Times the compiler drops refs the validator reports before giving up. */
export const MAX_INSIGHT_FIX_ROUNDS = 3;

/** Code refs read from one model item. */
export const MAX_REFS_READ = 12;
