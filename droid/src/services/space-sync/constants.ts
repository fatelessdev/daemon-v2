/**
 * Every Missions 2.0 session's system prompt describes the shared folder with
 * this text, the same whatever the folder's state, so the prompt prefix never
 * changes as the folder comes and goes. Its state arrives in notices.
 */
export const MISSION_SHARED_FOLDER_GUIDANCE = [
  '# Shared folder',
  '',
  "A workstream can have a shared folder: a context space on the server whose documents every agent in the workstream, including the orchestrator, can read and change, on every machine those agents run on. Anything another agent or the human will need later, such as a deliverable, a finding, an agreed way of working or a hand-off, belongs there rather than only on the machine that made it, as a PDF or text copy when the folder can't store its format; what nobody else will need stays out. Agents also read each other's transcripts there.",
  "Whether this workstream has one, where its local copy is and how to use it arrive later in the conversation as shared folder status notices, sent again whenever that changes. The most recent notice is the one that counts. Until one arrives, don't assume this workstream has a shared folder.",
].join('\n');

/** How often the background poll refreshes the spaces active sessions use. */
export const POLL_INTERVAL_MS = 15_000;

/** A session this long without a refresh leaves the background poll, and its per-session state is dropped. */
export const IDLE_EXPIRY_MS = 30 * 60_000;

/**
 * How long a session's shared folder notice waits, after the organization's
 * settings turn shared folders off, for the server to say whether it refuses
 * the folder and why, before the notice describes the folder as available.
 */
export const FOLDER_POLICY_NOTICE_HOLD_MS = 30_000;

/** How long a transcript the server refused waits before it is tried again. */
export const TRANSCRIPT_PAUSE_MS = 5 * 60_000;

/** The `type` of the line that says why a transcript's published copy paused, resumed or stopped. */
export const TRANSCRIPT_SYNC_EVENT_TYPE = 'transcript_sync';

/** Room kept under a transcript's size limit for the line that says it stopped there. */
export const TRANSCRIPT_STOP_RESERVE_BYTES = 1024;

/** How long a closing session waits for its last transcript records to publish. */
export const TRANSCRIPT_FLUSH_TIMEOUT_MS = 10_000;
