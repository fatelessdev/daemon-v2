import {
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_RUN_RECORDS_FILE,
  AUTOMATION_SECRETS_FILE,
  AUTOMATION_SKILLS_DIR,
  AUTOMATION_SKILL_FILE,
  AUTOMATION_STATE_FILE,
} from '@factory/common/automations';

import { AutomationRunRecordErrorCode } from './enums';

/**
 * Bound on the sync request that carries the local -> Firestore automation
 * content mirror. The scaffold is the run session's default cwd, so an agent
 * can grow `memory/` or a skill directory without limit; this bound and the
 * mirror's content and file-count caps in `@factory/common/automations`
 * exist so that a sync over such a directory degrades to a smaller manifest
 * instead of taking the daemon down with it.
 */

/**
 * Largest sync request body the daemon will send. The backend runs behind a
 * ~4.5 MiB request limit (Vercel `FUNCTION_PAYLOAD_TOO_LARGE`); staying
 * under it here keeps a large content mirror from turning every sync into a
 * 413 that the config entries then never recover from.
 */
export const MAX_SYNC_REQUEST_BYTES = 4 * 1024 * 1024;

/**
 * Why the file store refused a path, by the classification that refused it
 * (`read_only` split by file, since each daemon-owned file has its own
 * sanctioned write path), plus the refusals only a skill directory can
 * raise: `invalid_name` for a name a writer picked for a new or moved
 * skill that the skill loader would not accept, and `duplicate_path` for a
 * file given twice to a create, or given under another case of a path the
 * directory holds.
 */
export const AUTOMATION_FILE_PATH_REFUSAL_MESSAGES = {
  invalid: `Invalid automation file path: give a path under ${AUTOMATION_MEMORY_DIR}/ or ${AUTOMATION_SKILLS_DIR}/<skill>/ with no '..' segments, backslashes, or characters Windows refuses in a file name (< > : " | ? *, or a device name such as CON or NUL), and no segment named as the store names its temporary files (.<uuid>.tmp).`,
  hidden: `${AUTOMATION_SECRETS_FILE} holds local-only credentials and cannot be listed, read, or edited, under ${AUTOMATION_MEMORY_DIR}/ or in a skill directory.`,
  state_file: `${AUTOMATION_MEMORY_DIR}/${AUTOMATION_STATE_FILE} is daemon-owned and cannot be edited; keep agent state in a sibling file under ${AUTOMATION_MEMORY_DIR}/.`,
  runs_file: `${AUTOMATION_MEMORY_DIR}/${AUTOMATION_RUN_RECORDS_FILE} is daemon-owned run history and changes only through run outcome edits.`,
  invalid_name: `Invalid skill name: use lowercase letters, digits, and single hyphens between them (for example ${AUTOMATION_SKILLS_DIR}/triage-alerts); the directory under ${AUTOMATION_SKILLS_DIR}/ and the name in ${AUTOMATION_SKILL_FILE} must be the same.`,
  duplicate_path: `A file was given twice, or under another case of a path the skill already holds (one file on a case-insensitive disk).`,
} as const;

/**
 * The `reason` on an error for an automation file refused from its size
 * alone (`AutomationFileTooLargeError`, and the bounded raw reader in
 * `./memory-files.ts`), so a caller can tell it from a storage failure.
 */
export const AUTOMATION_MEMORY_FILE_TOO_LARGE_REASON = 'file_too_large';

/**
 * The most a memory file, or a memory listing, may take once JSON-encoded in
 * a memory RPC answer (`./memory-rpc.ts`), in UTF-8 bytes. The backend
 * relays the answer inside its own JSON response, under the platform's
 * 4.5 MB response limit, and a file heavy in backslashes or quotes encodes
 * to twice its size; measured on the encoded string, the unit of that
 * limit, with room left for the rest of the response. A read or a listing
 * past it is refused as too large, which the caller can act on, instead of
 * failing as a response-size error it cannot; an edit's outcome has already
 * landed by the time it is answered, so its file is cut and marked instead.
 */
export const AUTOMATION_MEMORY_RPC_MAX_RESPONSE_BYTES = 3_500_000;

/** Why a `memory/runs.json` change was refused, by `AutomationRunRecordErrorCode`. */
/**
 * Why a run was refused when no sync has said which machine owns its
 * automation and none answered in time: a copy runs only once a sync says
 * this machine owns it.
 */
export const AUTOMATION_OWNERSHIP_UNCONFIRMED_MESSAGE =
  'Could not confirm that this machine owns the automation. Try again once Factory is reachable.';

export const AUTOMATION_RUN_RECORD_ERROR_MESSAGES = {
  [AutomationRunRecordErrorCode.NotFound]:
    'No run record matches the given run.',
  [AutomationRunRecordErrorCode.InProgress]:
    'The run has not finished; only a finished run can have its outcome changed.',
  [AutomationRunRecordErrorCode.Unreadable]: `The ${AUTOMATION_RUN_RECORDS_FILE} file could not be read, so it was left untouched.`,
} as const satisfies Record<AutomationRunRecordErrorCode, string>;
