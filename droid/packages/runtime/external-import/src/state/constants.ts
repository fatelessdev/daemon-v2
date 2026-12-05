import { ExternalImportReasonCode } from '@factory/droid-sdk-core/protocol/daemon';

import type { LedgerView } from '../types';

/** The `version` every state file of this importer is written with. */
export const STATE_FILE_VERSION = 1;

/** As the session index's refresh lease; renewed once half of it has passed. */
export const LEASE_DURATION_MS = 60_000;

/** The ledger folder used when no organisation is active. */
export const NO_ORGANIZATION_SEGMENT = '_none';

export const MAX_SIGHTINGS = 8;

/** A ledger kept in memory is let go once this long unused. */
export const HELD_LEDGER_IDLE_MS = 60_000;

/**
 * Entries of a state file parsed or written between two turns of the event
 * loop: a ledger or scan cache of a few thousand sessions is megabytes,
 * which one turn must not hold.
 */
export const ENTRIES_PER_TURN = 500;

/** A Node.js errno code, the only filesystem code a state failure logs. */
export const ERRNO_CODE_PATTERN = /^E[A-Z0-9]+$/u;

export const JOB_FILE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/** Job files beyond the newest this many are pruned. */
export const JOB_FILES_KEPT = 20;

/**
 * Facts refused for a reason that can pass without the file changing, such
 * as a permission put back. They are not cached, so the next scan reads the
 * file again even though its size and time still match.
 */
export const UNCACHED_SKIP_REASONS: ReadonlySet<string> = new Set([
  ExternalImportReasonCode.PermissionDenied,
  ExternalImportReasonCode.Unreadable,
  ExternalImportReasonCode.TimedOut,
  ExternalImportReasonCode.Cancelled,
  ExternalImportReasonCode.SourceBusy,
]);

/** Where a parsed ledger keeps the entries this build cannot read. */
export const UNREAD_LEDGER_ENTRIES = Symbol('unreadLedgerEntries');

/** Where a parsed job file keeps the source progress this build cannot read. */
export const UNREAD_SOURCE_PROGRESS = Symbol('unreadSourceProgress');

/** Where a parsed job file keeps the filter and selection values this build cannot read. */
export const UNREAD_JOB_SELECTION = Symbol('unreadJobSelection');

/**
 * Appended by recovery after a last journal line a crash cut short, so that
 * the cut line is told apart from a damaged one once a newline follows it.
 */
export const TORN_JOURNAL_LINE = '{"t":"torn"}';

/** The name an unreadable lease is moved aside to starts with the lease's own and this. */
export const UNREADABLE_LEASE_SUFFIX = '.unreadable';

/** The ledger of nobody: every lookup misses. */
export const EMPTY_LEDGER_VIEW: LedgerView = {
  get: () => undefined,
  findByAlias: () => undefined,
  findByFirstKeySha256: () => [],
  findByFirstUserMessageSha256: () => [],
};
