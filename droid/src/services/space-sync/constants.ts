import type { RetrySchedule } from '@factory/utils/function';

/**
 * Every Missions 2.0 session's system prompt describes the shared folder with
 * this text, the same whatever the folder's state, so the prompt prefix never
 * changes as the folder comes and goes. Its state arrives in notices.
 */
export const MISSION_SHARED_FOLDER_GUIDANCE = [
  '# Shared File Space',
  "Every workstream has a Shared File Space whose files every agent in the workstream, including the orchestrator, can read and change: either a context space on the server, which agents on every machine reach through a local copy, or a directory on the one machine all of them run on. Anything another agent or the human will need later, such as a deliverable, a finding, an agreed way of working or a hand-off, belongs there rather than only in your own working directory, zipped when the space can't store its format or it is several files; what nobody else will need stays out. A file saved in your working directory is not in the Shared File Space until you put it there yourself, so put each deliverable the human asked for there as soon as it is final, whatever its format: a PDF, a spreadsheet, a CSV or an archive as much as a text document. Agents also read each other's transcripts.",
  'Where it is and how to change its files arrive in Shared File Space notices, sent again whenever that changes; the most recent one counts. If a notice says this workstream has none, share deliverables and hand-offs with SendMessage instead.',
].join('\n');

/** How often the background poll refreshes the spaces active sessions use. */
export const POLL_INTERVAL_MS = 15_000;

/**
 * A model request or the background poll skips relisting a space's
 * documents when a listing that started this recently finished. Each
 * listing reads every page of the space and an agent makes a request every
 * few seconds; explicit reads of the copy still use their shorter freshness
 * window.
 */
export const BACKGROUND_DOCS_FRESH_MS = POLL_INTERVAL_MS;

/** After this many background polls in a row fail, the failure is reported to error tracking. */
export const POLL_FAILURES_REPORTED_AFTER = 20;

/**
 * How long a session's shared folder notice waits, after the organization's
 * settings turn shared folders off, for the server to say whether it refuses
 * the folder and why, before the notice describes the folder as available.
 */
export const FOLDER_POLICY_NOTICE_HOLD_MS = 30_000;

/**
 * When an image or PDF that failed its size and SHA-256 check is downloaded
 * again: each further failure waits longer, up to a cap.
 */
export const FILE_RETRY_SCHEDULE = {
  retries: Infinity,
  delay: 60_000,
  exponentialBackoff: true,
  backoffFactor: 2,
  jitter: false,
  maxDelay: 60 * 60_000,
} as const satisfies RetrySchedule;

/** How long a transcript the server refused waits before it is tried again. */
export const TRANSCRIPT_PAUSE_MS = 5 * 60_000;

/** The `type` of the line that says why a transcript's published copy paused, resumed or stopped. */
export const TRANSCRIPT_SYNC_EVENT_TYPE = 'transcript_sync';

/** Room kept under a transcript's size limit for the line that says it stopped there. */
export const TRANSCRIPT_STOP_RESERVE_BYTES = 1024;

/** The most a transcript publish reads from the file at a time. */
export const TRANSCRIPT_READ_CHUNK_BYTES = 1024 * 1024;

/** Room in a transcript publish's read buffer for records appended after its `stat`. */
export const TRANSCRIPT_READ_GROWTH_BYTES = 64 * 1024;

/** How much of a transcript a publish reads at a time to sample its summary line. */
export const TRANSCRIPT_SUMMARY_SAMPLE_BYTES = 4 * 1024;

/**
 * How many times a publish reads a transcript before refusing one whose
 * summary line was rewritten under every read, since that rewrite shifts
 * every later byte.
 */
export const TRANSCRIPT_READ_ATTEMPTS = 3;

/** How long a closing session waits for its last transcript records to publish. */
export const TRANSCRIPT_FLUSH_TIMEOUT_MS = 10_000;
