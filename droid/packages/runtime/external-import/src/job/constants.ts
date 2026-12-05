import {
  ExternalImportReasonCode,
  ExternalImportSessionClass,
  ExternalImportSource,
} from '@factory/droid-sdk-core/protocol/daemon';

import { LEASE_DURATION_MS } from '../state/constants';

/** How long a plan from `discover` serves page requests. */
export const PLAN_TTL_MS = 15 * 60_000;

/** Expired plans whose added locations a start that names them still finds. */
export const MAX_EXPIRED_PLAN_ROOTS = 16;

/** The default window: how far back by last activity the dialog and the sidebar look by default. */
export const DEFAULT_WINDOW_MS = 30 * 24 * 60 * 60_000;

/** Sessions preselected per source, newest first, inside the default window. */
export const DEFAULT_PRESELECTED_PER_SOURCE = 50;

/** Sessions converted at a time inside one source. */
export const CONVERT_CONCURRENCY = 4;

/**
 * While a file above this size converts, nothing else does; a session read
 * beside others may decode no more than this (provisional).
 */
export const LARGE_FILE_BYTES = 32 * 1024 * 1024;

/** A read with no progress for this long is abandoned with `timed_out` (provisional). */
export const ITEM_DEADLINE_MS = 30_000;

/** Level 1 reads at a time. */
export const DESCRIBE_CONCURRENCY = 4;

/** A running job renews its lease this often, whatever it is doing. */
export const LEASE_RENEW_INTERVAL_MS = LEASE_DURATION_MS / 4;

/**
 * The ledger is folded from the journal after this many results at the
 * soonest (see `FOLD_WAIT_FACTOR`), at the end of each source, and at the end.
 */
export const FOLD_EVERY_RESULTS = 25;

/**
 * After a fold, the next one after a result waits until this many times as
 * long as it took has passed. A fold rewrites the whole ledger, so folding
 * stays about a tenth of a run however large the ledger grows.
 */
export const FOLD_WAIT_FACTOR = 9;

/** The job file is written at most this often, and on every change of state. */
export const JOB_FILE_INTERVAL_MS = 1000;

/** Progress events go out at most this often, and on every change of state. */
export const PROGRESS_INTERVAL_MS = 250;

/** A line or a converted session larger than these is not imported (provisional). */
export const READ_LIMITS = {
  maxLineBytes: 64 * 1024 * 1024,
  maxSessionBytes: 256 * 1024 * 1024,
};

/**
 * The limits of a session read beside others. A compressed file can decode to
 * far more than its size on disk, so a session past them is read again alone,
 * under `READ_LIMITS`.
 */
export const SHARED_READ_LIMITS = {
  ...READ_LIMITS,
  maxSessionBytes: LARGE_FILE_BYTES,
};

/**
 * Each source's place in the order a run and discovery take them, lowest
 * first: an original is in the ledger before the copies other tools made of
 * it, and a later source's folder recovery knows the folders of the earlier
 * ones. Keyed by every source, so none can be left out of the order.
 */
export const SOURCE_PRECEDENCE: Readonly<Record<ExternalImportSource, number>> =
  {
    [ExternalImportSource.ClaudeCode]: 0,
    [ExternalImportSource.Codex]: 1,
    [ExternalImportSource.Cursor]: 2,
  };

/** Every source, in `SOURCE_PRECEDENCE` order. */
export const SOURCE_ORDER: readonly ExternalImportSource[] = Object.values(
  ExternalImportSource
).sort((a, b) => SOURCE_PRECEDENCE[a] - SOURCE_PRECEDENCE[b]);

/** Classes a run never writes, whatever was selected. */
export const NEVER_WRITTEN_CLASSES: ReadonlySet<ExternalImportSessionClass> =
  new Set([
    ExternalImportSessionClass.Subagent,
    ExternalImportSessionClass.Internal,
  ]);

/** How long the terminal waits for cloud records to settle at the end of a run (provisional). */
export const RECORD_SETTLE_MS = 10_000;

/** Skip reasons of level 1 that are counted on the source card and not listed. */
export const NOT_INCLUDED_REASONS: ReadonlySet<ExternalImportReasonCode> =
  new Set([
    ExternalImportReasonCode.LegacyFormat,
    ExternalImportReasonCode.OutsideRoot,
    ExternalImportReasonCode.LinkRefused,
    ExternalImportReasonCode.SshMirrorNotRead,
  ]);

/** A first user message at least this long hints a continuation in any folder. */
export const CONTINUATION_HINT_MIN_CHARS = 40;

/** The `windows` key of a list with no lower bound. */
export const ALL_TIME_WINDOW_KEY = 'all';
