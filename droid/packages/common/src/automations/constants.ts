import {
  AutomationDegradedReason,
  AutomationPausedReason,
  AutomationSkippedReason,
  AutomationSlackDeliveryStatus,
  AutomationWebhookDeliveryStatus,
} from '../api/v0/automations/enums';

import type { AutomationMissedRunClosedReason } from '../api/v0/automations/types';
import type {
  AutomationDeliveryReason,
  AutomationFailureCopy,
  AutomationOwnerFacingSkippedReason,
  AutomationReasonCopy,
  AutomationRunFailureReason,
  BrandPalette,
} from './types';

/**
 * Canonical Factory brand palette — single source of truth for the
 * VISUAL.html prompt directive (`FACTORY_VISUAL_BRAND_GUIDE` below) and
 * the automated detector (which consumes the derived
 * `FACTORY_BRAND_PALETTE_HEXES` set). Kept internal so callers must go
 * through the derived exports and stay aligned on a single
 * representation.
 */
const FACTORY_BRAND_PALETTE: BrandPalette = {
  rule: 'NEVER use custom colors outside this palette.',
  primary: [
    {
      name: 'Factory Orange',
      hex: '#EE6018',
      rgb: [238, 96, 24],
      role: 'Accents, CTAs, highlights',
    },
    {
      name: 'Black',
      hex: '#000000',
      rgb: [0, 0, 0],
      role: 'Primary background',
    },
    {
      name: 'Surface',
      hex: '#161413',
      rgb: [22, 20, 19],
      role: 'Cards, elevated surfaces',
    },
    {
      name: 'Border',
      hex: '#342F2D',
      rgb: [52, 47, 45],
      role: 'Dividers, strokes',
    },
    {
      name: 'Gray',
      hex: '#9B8E87',
      rgb: [155, 142, 135],
      role: 'Description text',
    },
    {
      name: 'Footer Gray',
      hex: '#948781',
      rgb: [148, 135, 129],
      role: 'Metadata, footer text',
    },
    {
      name: 'White',
      hex: '#FFFFFF',
      rgb: [255, 255, 255],
      role: 'Headlines, primary text',
    },
    {
      name: 'Light BG',
      hex: '#F2F0F0',
      rgb: [242, 240, 240],
      role: 'Light mode background',
    },
  ],
  safety: [
    {
      name: 'Success',
      hex: '#6FAB78',
      rgb: [111, 171, 120],
      role: 'Success state',
    },
    {
      name: 'Warning',
      hex: '#F0A330',
      rgb: [240, 163, 48],
      role: 'Warning state',
    },
    {
      name: 'Error',
      hex: '#D9363E',
      rgb: [217, 54, 62],
      role: 'Error state',
    },
  ],
};

const ALL_PALETTE_ENTRIES = [
  ...FACTORY_BRAND_PALETTE.primary,
  ...FACTORY_BRAND_PALETTE.safety,
];

/** Uppercase 6-digit hex set for fast lookup. */
export const FACTORY_BRAND_PALETTE_HEXES: ReadonlySet<string> = new Set(
  ALL_PALETTE_ENTRIES.map((entry) => entry.hex.toUpperCase())
);

/**
 * The semantic (safety) palette hexes — Success / Warning / Error. Data
 * dashboards legitimately need per-theme shade variants of these status
 * colors, so the detector tolerates hexes in the same hue family rather than
 * forcing an exact match (see `detectVisualBrandIssues`).
 */
export const FACTORY_SEMANTIC_PALETTE_HEXES: ReadonlySet<string> = new Set(
  FACTORY_BRAND_PALETTE.safety.map((entry) => entry.hex.toUpperCase())
);

/** Directory name for automations within .factory */
export const AUTOMATIONS_DIR_NAME = 'automations';

/**
 * Name prefix of the directory a scaffold is built in before it is renamed
 * into place: inside AUTOMATIONS_DIR_NAME, so the rename stays on that
 * directory's filesystem (an `automations/` that is a link or a mount
 * point puts a sibling directory on another one, where the rename fails
 * with EXDEV), followed by a random id so concurrent builds never share
 * one. Discovery skips entries with this prefix, so a build under way, or
 * one its process did not live to finish, is never listed as an
 * automation.
 */
export const AUTOMATION_SCAFFOLD_BUILD_DIR_PREFIX = '.automation-build-';

/** Required files and directories within an automation folder */
export const AUTOMATION_HEARTBEAT_FILE = 'HEARTBEAT.md';
export const AUTOMATION_VISUAL_FILE = 'VISUAL.html';
export const AUTOMATION_MEMORY_DIR = 'memory';
export const AUTOMATION_REPORTS_DIR = 'reports';
/**
 * The only text in the AUTOMATION_VISUAL_FILE a new automation's scaffold
 * starts with. It is synced and published like a real visual until a run
 * replaces it, so viewers treat it as no visual.
 */
export const AUTOMATION_VISUAL_PLACEHOLDER_TEXT =
  'No visual output yet. Run the automation to generate output.';
/** Automation-scoped skills, one `<name>/SKILL.md` directory each. */
export const AUTOMATION_SKILLS_DIR = 'skills';
/** The file that makes a directory under AUTOMATION_SKILLS_DIR a skill. */
export const AUTOMATION_SKILL_FILE = 'SKILL.md';
/**
 * Longest name the skill tools give a new or renamed skill. A skill name is
 * its directory name under AUTOMATION_SKILLS_DIR, and a run's Computer is
 * given the mirror as directories, so the name must fit a path component
 * on every filesystem with room for the automation path around it.
 */
export const MAX_AUTOMATION_SKILL_NAME_LENGTH = 64;
/**
 * Longest name one path segment under `memory/` or `skills/` may have, in
 * UTF-8 bytes. Linux and macOS cap a name at 255 bytes; staying well under
 * it keeps a name the cloud store accepted writable on every Computer the
 * files are restored to, with room for the suffixes other tools put on a
 * file's name (an editor's backup, a sync's temp copy). Both path
 * classifiers refuse a longer one.
 */
export const MAX_AUTOMATION_PATH_SEGMENT_BYTES = 200;
/**
 * Names the daemon's atomic file write gives its temp files (`.<uuid>.tmp`).
 * They are never content files: every store's walk skips them, so both
 * path classifiers refuse the name for a file or directory, or a cloud
 * store would commit a file no Computer can list or restore.
 */
export const ATOMIC_TEMP_FILE_PATTERN = /^\.[0-9a-f-]{36}\.tmp$/i;
/**
 * Longest skill-relative path (`scripts/run.sh`) a skill file may have, in
 * UTF-16 code units, the unit `z.string().max()` counts. The skills API
 * and the RPC a hosting computer answers bound every path they take or
 * carry (a request's, a listing's, a fingerprint's) to it, and the skill
 * path classifier applies it too, so a file deeper than it is one no store
 * lists or stamps, rather than one a listing names and no request can
 * carry back.
 */
export const MAX_AUTOMATION_SKILL_PATH_LENGTH = 1024;

/**
 * The two mirrored content sections of an automation directory, the ones
 * the edit engine serves: `memory/` (what runs remember) and `skills/`
 * (what runs know how to do). Everything else in the directory has its own
 * writer (HEARTBEAT.md through EditAutomation, VISUAL.html and reports
 * through the run itself).
 */
export const AUTOMATION_CONTENT_SECTIONS = [
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_SKILLS_DIR,
] as const;

/**
 * Persistent state file inside AUTOMATION_MEMORY_DIR.
 *
 * Daemon-owned: it carries the automation's identity (the cloud record UUID
 * minted by `ensureAutomationId`) plus run bookkeeping. Agents must not write
 * it — an agent rewrite that drops the `id` makes the next discovery pass
 * register the folder as a brand-new automation (duplicate cloud records).
 * The CLI file-write tools refuse this path (see
 * apps/cli/src/utils/automationFileProtection.ts); agent-managed state
 * belongs in a sibling file under memory/.
 */
export const AUTOMATION_STATE_FILE = 'state.json';
/** Local-only credentials file that must never be mirrored or restored. */
export const AUTOMATION_SECRETS_FILE = 'secrets.json';

/**
 * Daemon-owned per-run terminal outcomes inside AUTOMATION_MEMORY_DIR.
 * Unlike AUTOMATION_STATE_FILE's single `lastRunStatus` slot, this keeps one
 * entry per run session so run history can render real per-run statuses
 * (and survive daemon restarts). The agent never writes this file.
 */
export const AUTOMATION_RUN_RECORDS_FILE = 'runs.json';
/**
 * The memory files the daemon itself writes, as memory-relative paths at the
 * memory root: the ownership boundary every surface shares. The memory edit
 * rules refuse them to agents and users (`classifyAutomationMemoryPath`), and
 * a run on an execution-template Computer uploads only these at run end,
 * since every other memory write of such a run goes through the backend.
 */
export const AUTOMATION_DAEMON_OWNED_MEMORY_FILES: readonly string[] = [
  AUTOMATION_STATE_FILE,
  AUTOMATION_RUN_RECORDS_FILE,
];
/**
 * Newest-first cap on the records AUTOMATION_RUN_RECORDS_FILE keeps. Matches
 * the visual snapshot retention order of magnitude: enough for the run
 * history surface, small enough that the whole file rewrites cheaply. The
 * daemon's writer and the backend's merge of an uploaded copy both apply
 * it, so neither copy grows past this count; which records survive can
 * still differ between them, since the daemon keeps its list in write
 * order while the backend merges records the Computer never restored and
 * trims by recency and by serialized size.
 */
export const AUTOMATION_RUN_RECORDS_RETENTION_COUNT = 50;

/**
 * Run-prompt line telling the agent not to edit HEARTBEAT.md during a run
 * unless the automation's own instructions ask for it. Shared by the local
 * (daemon) and hosted (backend workflow) run prompts so both surfaces state
 * the same rule.
 *
 * Deliberately a prompt rule rather than a tool-level refusal: the file is
 * the run's prompt, so a run that writes into it (a "run log", a note to the
 * next run) rewrites the instructions of every later run and the body grows
 * without bound, but an author may legitimately want a run to maintain its
 * own instructions, and only the prompt carries that intent. The backend's
 * AUTOMATION_PROMPT_MAX_BYTES bound is the hard stop for the growth case.
 *
 * The checkout prohibition is also a prompt rule because the run's cwd is
 * the scaffold itself and the daemon mirrors `memory/` and `skills/` to the
 * cloud on every sync, so a repository checkout placed there to persist
 * between runs grows the mirror without bound. The CLI Execute tool refuses
 * `git clone` / `git worktree add` into the scaffold; the rule covers every
 * other way a checkout or build tree can land there, including the observed
 * pattern of a per-run `memory/run-N/` directory that keeps a copied
 * checkout and build binaries from every run.
 */
export const AUTOMATION_RUN_HEARTBEAT_RULE =
  `Do NOT modify ${AUTOMATION_HEARTBEAT_FILE} unless the automation instructions below explicitly tell you to: it is the prompt for this and every future run, and anything written into it becomes an instruction the next run follows. ` +
  `Keep per-run notes, run logs, and agent state in a file under ./${AUTOMATION_MEMORY_DIR}/ (for example ./${AUTOMATION_MEMORY_DIR}/notes.md) and per-run output under ./${AUTOMATION_REPORTS_DIR}/. ` +
  `Do NOT clone or copy a repository, add a git worktree, install dependencies, or write build output or binaries anywhere inside the automation directory, including per-run subdirectories of ./${AUTOMATION_MEMORY_DIR}/ or ./${AUTOMATION_REPORTS_DIR}/: ./${AUTOMATION_MEMORY_DIR}/ and ./${AUTOMATION_SKILLS_DIR}/ are mirrored to the cloud on every sync, and a checkout or build tree there breaks the sync and fills the disk. Work on repositories from the automation's configured workingDirectory or another location outside the automation directory, keep only small text files (notes, JSON, patches) under ./${AUTOMATION_MEMORY_DIR}/, and record the repository path there if a later run needs to find it.`;

/**
 * End-of-run outcome rule, gated by the AutomationRunOutcomeRule flag.
 * Shared by the local (daemon) and hosted (backend workflow) run prompts.
 *
 * Most scheduled runs find nothing to do but still rebuild dashboards and
 * reports at full cost; the rule lets such a run stop early, and the final
 * OUTCOME line gives run analytics a did_work / no_op / failed signal.
 */
export const AUTOMATION_RUN_OUTCOME_RULE =
  'End-of-run outcome (required). Decide early whether this run has real work: new input to act on, a write to make, a post to send. If it has none, or another run holds the lock, stop at once: do not rebuild dashboards, visual output, reports or notes, and do not run optional checks. Every run, including one that stops early, must end with exactly one final line in the form `OUTCOME: <status> — <one-line reason>`, where <status> is exactly one of did_work, no_op or failed; for example: `OUTCOME: no_op — no new signals since the last run`. Use did_work only when the run made an external change (a Slack post, PR, ticket, resumed session, processed job, or ledger write). Use no_op when there was nothing to do, a guard or schedule skipped the run, or the lock was held. Use failed when any required command, step or write failed, even if other files were updated; do not mark failed items as done or handled. Write the OUTCOME line as plain text: no markdown, bold or backticks. A no-activity notice the automation is required to post still counts as no_op.';

/**
 * Memory and skill write rule for runs, gated by the AutomationMemoryTools
 * flag and shared by the local (daemon) and hosted (backend workflow) run
 * prompts.
 *
 * Runs and people edit the same `memory/` and `skills/` files at different
 * times; the EditAutomationFiles tool is the one write path that refuses a
 * rewrite of a file a user changed since the run read it, instead of
 * overwriting the change, and that keeps every SKILL.md one the skill loader
 * accepts. A direct write (the file tools, which refuse it during a run, or
 * a shell redirect, which cannot be refused) skips those checks, so the rule
 * keeps every write on the tool, and a script's memory write on
 * `droid automation memory`, which takes the same path.
 *
 * The hosted prompt is built on the backend from the org's flag, without
 * knowing the worker's droid version, so a worker that predates the tools
 * can receive it; the closing sentence keeps such a run able to persist its
 * notes. On a worker that has the tools the sentence never applies, because
 * the file-tool guard refuses the direct write there.
 *
 * Execute exports the droid that started the run as FACTORY_DROID_BINARY,
 * and the rule has a script run the command through it rather than through
 * a `droid` on PATH: that one can be an older build without the command,
 * which starts an interactive session on the arguments and hangs until the
 * script's timeout, or be missing altogether, and either way the run
 * reports its notes saved when nothing was written.
 */
export const AUTOMATION_RUN_FILE_TOOL_RULE =
  `Change files under ./${AUTOMATION_MEMORY_DIR}/ and ./${AUTOMATION_SKILLS_DIR}/ only with the EditAutomationFiles tool, by path (${AUTOMATION_MEMORY_DIR}/notes.md, ${AUTOMATION_SKILLS_DIR}/<name>/${AUTOMATION_SKILL_FILE}): read the file with ReadAutomationFiles first, then use operation "replace" for a targeted edit, "write" with the read's sha256 as baseSha256 for a rewrite, "append" to add to the end, "delete" for a file or a skill directory ${AUTOMATION_SKILLS_DIR}/<name> (with its directory sha256), "create" for a new skill directory ${AUTOMATION_SKILLS_DIR}/<name> (${AUTOMATION_SKILL_FILE} among its files), or "move" to rename a skill to ${AUTOMATION_SKILLS_DIR}/<new-name>. ` +
  "For this run's memory and skill files, omit automationId; pass one only to work on another automation. " +
  'The Create, Edit, and ApplyPatch tools refuse writes under both directories during a run, and a shell redirect or script that writes there directly skips that check and can overwrite an edit the user made, so do not write these files from the shell either. ' +
  `Never write ./${AUTOMATION_MEMORY_DIR}/${AUTOMATION_STATE_FILE}; ./${AUTOMATION_MEMORY_DIR}/${AUTOMATION_RUN_RECORDS_FILE} changes only through SetAutomationRunOutcome. ` +
  `Every skill's ${AUTOMATION_SKILL_FILE} must stay loadable (frontmatter with name and description, the name equal to the directory name, and a prompt body); the tool refuses an edit that would break that and says why. ` +
  'If a write is refused because the file changed since you read it, the answer carries the current content and its sha256: redo your change on top of that content and write again with that sha256 as baseSha256. ' +
  'Mention every skill you created or changed in your report so the user can review it. ' +
  `A script you execute that must change a file under ./${AUTOMATION_MEMORY_DIR}/ should do so with the \`automation memory\` command (append, edit, or write) instead of writing the file directly; the run context is in the script's environment, so the command finds this automation without being told. ` +
  'Invoke it as `"$FACTORY_DROID_BINARY" automation memory ...` whenever that variable is set: it names the droid that is running this automation, while a `droid` found on PATH can be missing or an older build without the command, which then starts an interactive session and hangs until the command times out; use plain `droid automation memory ...` only when the variable is not set. ' +
  `Only if EditAutomationFiles is not available in this session (an older droid), write the files directly with the file tools instead, keeping every ${AUTOMATION_SKILL_FILE} loadable.`;

/** Recovery steps shown whenever an MCP integration needs authentication. */
export const MCP_AUTH_RECOVERY_DETAIL =
  'Open this automation, start a session on its computer, reconnect the MCP integration, then retry the automation.';

/**
 * Per-computer automation capacity caps (AUT-2354), for Factory-managed
 * Droid Computers only: local and BYOM automations are never counted or
 * gated. A computer hosting more automations than
 * `MAX_AUTOMATIONS_PER_COMPUTER` — or more than
 * `MAX_AUTOMATIONS_PER_CRON_MINUTE` scheduled for the same cron-minute —
 * fans that many simultaneous worker spawns into one daemon, which is the
 * load shape that killed the incident computer's daemon process every
 * slot. Enforced at create/edit (hard block) and at dispatch (auto-pause
 * with `AutomationPausedReason.ComputerOverCapacity`); the frontend's
 * `COMPUTER_AUTOMATION_WARNING_THRESHOLD` (5, in
 * `packages/frontend/.../automations-v2/constants.ts`) stays the
 * non-blocking warn tier below the cap.
 */
export const MAX_AUTOMATIONS_PER_COMPUTER = 10;

/**
 * How many automations on one computer may be scheduled for the same
 * cron-minute. See {@link MAX_AUTOMATIONS_PER_COMPUTER}.
 */
export const MAX_AUTOMATIONS_PER_CRON_MINUTE = 5;

/**
 * Firestore's per-transaction write limit. The backend converges an
 * automation's mirrored `memory/` in one transaction so a late sync from an
 * older run can never interleave with a newer one, which makes this the hard
 * ceiling on how much of a memory manifest can change per sync.
 */
export const AUTOMATION_MEMORY_SYNC_MAX_WRITES = 500;

/**
 * Cap on the files under `memory/` the daemon will report in one sync; a
 * larger tree is left out of the sync entirely (its mirror is untouched)
 * rather than reported in part. Derived from the transaction limit so that
 * every in-cap manifest is one the backend can converge: a memory tree of
 * per-run files is commonly replaced wholesale between syncs, which costs one
 * write per listed file, one deletion per file listed last time (as many
 * again), and one write to advance the run generation.
 */
export const MAX_SYNCED_AUTOMATION_MEMORY_FILES = Math.floor(
  (AUTOMATION_MEMORY_SYNC_MAX_WRITES - 1) / 2
);

/**
 * Cap on the files all of an automation's skills together may contain and
 * still be reported. A metadata-only entry serializes to roughly 200 bytes,
 * so a full section costs about 400 KiB of request body, and the backend
 * reads one fingerprint doc per listed file on every sync to decide what
 * changed; the cap bounds both. A section past it is omitted, which leaves
 * the mirror untouched: the mirror converges to the reported manifest, so a
 * truncated list would delete the docs for every file cut. Prem's skill
 * sync refuses a manifest listing more files, since it writes each one.
 *
 * It sits above `MAX_SYNCED_AUTOMATION_MEMORY_FILES`: skills converge doc
 * by doc, but memory converges in one Firestore transaction, so its cap is
 * a contract with the backend's write limit. Shared with the skill edit
 * engine, which warns at the same threshold.
 */
export const MAX_SYNCED_AUTOMATION_SKILL_FILES = 2000;

/**
 * Per-file inline content cap for the automation content mirror; a larger
 * file is mirrored as metadata only, without its content. Firestore docs cap
 * at 1MiB; leave envelope headroom.
 */
export const MAX_SYNCED_FILE_BYTES = 256 * 1024;

/**
 * Cap on the total inline `content` bytes one automation contributes to a
 * sync request. Files past the budget still appear in the manifest with
 * their fingerprint and size, just without content (`contentSynced: false`).
 * Sized so several automations fit under the daemon's MAX_SYNC_REQUEST_BYTES
 * together with their config entries.
 */
export const MAX_SYNCED_CONTENT_BYTES_PER_AUTOMATION = 1024 * 1024;

/**
 * Why a memory edit could not apply; each comes back with the current text,
 * except `binary_file` for a file that holds bytes which are not UTF-8 text
 * (a NUL byte, or an invalid sequence): it has no current text to return and
 * no text edit may touch it. `binary_file` is also the refusal for an edit
 * whose own text carries a NUL character, which no store keeps as text (and
 * then with the current text). `changed_since_read` refuses a whole-file
 * `write` or a `delete` whose `baseSha256` is not the current text's.
 * `larger_than_one_view` refuses a whole-file `write` onto a file larger
 * than {@link AUTOMATION_MEMORY_FILE_VIEW_BYTES} unless the writer asked for
 * it with `rewriteLargeFile`: such a file is read in pages, and a rewrite
 * composed from one page would drop the rest. `too_large` refuses an edit
 * whose result would exceed {@link MAX_AUTOMATION_MEMORY_FILE_READ_BYTES},
 * which no store could read back; a `replace` that would grow a file past it
 * is refused from the lengths alone, before its result is built.
 * The file engine applies the same text rules to every section, so it
 * answers with these reasons too ({@link AUTOMATION_FILE_EDIT_CONFLICT_REASONS}).
 */
export const AUTOMATION_MEMORY_EDIT_CONFLICT_REASONS = [
  'text_not_found',
  'text_ambiguous',
  'changed_since_read',
  'larger_than_one_view',
  'invalid_json',
  'binary_file',
  'too_large',
] as const;

/**
 * The most UTF-8 bytes of a memory file one read returns whole. A file up to
 * this size is shown in one view with its sha256; a larger one is read in
 * pages of at most this many bytes, each carrying the same sha256, and the
 * edit engine refuses a whole-file `write` onto it (`larger_than_one_view`)
 * unless the writer passes `rewriteLargeFile`, since a rewrite composed from
 * one page would drop the rest. Sized under the model-facing result budget
 * of the read tool (64 KiB) with room for the result's header and notes.
 */
export const AUTOMATION_MEMORY_FILE_VIEW_BYTES = 60 * 1024;

/**
 * Why an edit of a file under `memory/` or `skills/`, or an operation on a
 * skill directory, could not apply: the memory reasons above, plus the ones
 * only a skill directory can raise. `invalid_skill` is the counterpart of
 * `invalid_json`: the edit would leave a SKILL.md that the skill loader
 * refuses (malformed frontmatter, a name that is not a valid skill name, no
 * prompt body) or would change the name a skill is invoked by away from its
 * directory name, and the conflict's `detail` names what failed.
 * `directory_not_found` is an edit addressed to a skill directory that does
 * not exist (a skill is created whole, never by writing one file into an
 * empty directory); `directory_exists` a create or move whose target
 * directory already exists, for any writer. For a move or a delete of a
 * directory, `changed_since_read` also covers a file of it the caller gave
 * no fingerprint for: a directory operation is checked against every text
 * file of the directory, not only the ones the caller chose to name.
 */
export const AUTOMATION_FILE_EDIT_CONFLICT_REASONS = [
  ...AUTOMATION_MEMORY_EDIT_CONFLICT_REASONS,
  'invalid_skill',
  'directory_not_found',
  'directory_exists',
] as const;

/**
 * Largest memory file any store reads or edits, in UTF-8 bytes: four times
 * the automation's whole mirrored content budget, which no single memory
 * file can usefully exceed. The edit engine every store runs refuses an edit
 * whose result would be larger (`too_large`), so no store can write a file
 * it could not read back; the daemon's disk store also refuses to read a
 * file over this bound from its size alone, before any of it is read.
 */
export const MAX_AUTOMATION_MEMORY_FILE_READ_BYTES =
  4 * MAX_SYNCED_CONTENT_BYTES_PER_AUTOMATION;

/**
 * How many per-file sync warnings (`file_too_large`) an answer describes
 * one by one before counting the rest in one line
 * (`describeAutomationLimitWarningsBounded`): a tree of thousands of
 * oversized files must not grow an answer, each line naming a path, past
 * what a relay carries.
 */
export const MAX_DESCRIBED_FILE_LIMIT_WARNINGS = 20;

/**
 * What may be done with a path under `memory/` or `skills/`: `read_only`
 * for the daemon-owned files at the memory root, `hidden` for a secrets
 * file at any depth (never mirrored, so never served), `invalid` for a
 * path that does not resolve to a file of either section.
 */
export const AUTOMATION_MEMORY_PATH_ACCESSES = [
  'editable',
  'read_only',
  'hidden',
  'invalid',
] as const;

/**
 * How long a local automation's missed-run outage may stay open before the
 * platform pauses it with `AutomationPausedReason.MissedRuns`. Until then the
 * owner gets a daily "still down" digest line; past it, waiting longer only
 * produces more of them, so the pause replaces the alert. Shared between the
 * watchdog sweep that enforces it and the owner-facing copy that explains it.
 */
export const MISSED_RUN_AUTO_PAUSE_DAYS = 10;

/**
 * How far past `nextExpectedRunAt` a stamp must be before it counts as a
 * missed run. Generous on purpose: it must absorb daemon poll jitter, the
 * poller's own 5-minute catch-up threshold, run-evidence propagation lag
 * (webhooks, state.json sync), and cron slop, so the watchdog only ever
 * fires on genuinely silent automations, never on slow ones.
 */
export const MISSED_RUN_GRACE_MS = 15 * 60 * 1000;

export const AUTOMATION_RUN_TRIGGER_SOURCES = [
  'scheduled',
  'manual',
  // Delegated runs dispatched from a Slack thread (apps/backend slack
  // integration). Must be recognized here or the daemon's session-init tag
  // validation drops the trigger, which disarms run-outcome tracking
  // (state.json seeding, lastRunStatus, metrics) for those runs.
  'slack',
  // Runs dispatched by the automation webhook receiver
  // (/api/webhooks/automations/[webhookId]). Same daemon-recognition
  // requirement as 'slack': this value must ship before any backend
  // dispatches with it.
  'webhook',
  // Runs started by the chain dispatcher when a source automation's run
  // reached a terminal state (`nextAutomationIds`). Same daemon-recognition
  // requirement as 'slack' and 'webhook': this value must ship before any
  // backend dispatches with it.
  'automation',
] as const;

/**
 * Where an automation run executed: on the owner's own machine (`local`) or
 * on a Factory-managed computer or execution template (`remote`).
 */
export const AUTOMATION_RUN_EXECUTION_LOCATIONS = ['local', 'remote'] as const;

/**
 * Maximum number of automations one automation may start when its run ends
 * (`nextAutomationIds`), and the maximum number of sources an automation may
 * be chained after (`triggeredByAutomationIds`). Bounds the terminal-hook
 * fan-out so one source run cannot spawn an unbounded number of downstream
 * dispatches, and bounds the reverse-edge write an automation's create or
 * edit performs.
 */
export const MAX_NEXT_AUTOMATION_IDS = 5;

/**
 * The message a daemon refuses to start a local automation with when
 * another machine owns it. A dispatch refusal carries it under the
 * `not_found` code older backends already parse, so a backend that knows it
 * tells this host condition apart from automation files gone missing.
 */
export const AUTOMATION_OWNED_BY_ANOTHER_HOST_MESSAGE =
  'Automation runs on another machine';

/**
 * Maximum number of automations one chain may run in sequence over
 * `nextAutomationIds` edges, counting the automation that starts it. Bounds
 * how far a single trigger can cascade through chain dispatches.
 */
export const MAX_CHAIN_DEPTH = 5;

/**
 * Cap on a run's persisted failure detail, applied by the daemon that
 * reports it and again by each receiver (Global and Prem), and on the
 * detail the owner alert email quotes. Long provider stacks and bodies add
 * no signal to a run-history row.
 */
export const MAX_AUTOMATION_FAILURE_DETAIL_LENGTH = 500;

/**
 * How long a session-backed run record may sit at `status: 'running'` before
 * the backend treats it as hung (`run_never_completed`): the daemon that
 * owned the session died or hung without ever reporting an outcome, so the
 * record can never settle on its own. Shared by the run-listing's query-time
 * rendering and the hung-run watchdog's persisted flip, on the backend and
 * on Prem (one number, so the two watchdogs and the sweep below cannot
 * drift apart), and the daemon's restart sweep, which retires a remote run
 * session marker this old
 * unreported: the watchdog (or the worker's Idle) has already settled that
 * run and started its chain, so a report would only repeat both. A local
 * run's marker is reported at any age, since nothing else chains a local
 * run the worker's Idle completed.
 *
 * 24h clears legitimate long runs by a wide margin (90d of production run
 * records: 7 runs finished after >24h, out of ~50k), while a conviction is
 * permanent — the failure writer refuses to un-fail a record — so this
 * errs generous rather than fast.
 */
export const HUNG_RUN_THRESHOLD_MS = 24 * 60 * 60 * 1000;

/**
 * Why an automation that runs on an unregistered local machine, or on no
 * target at all, cannot be chained after others: the dispatcher starts
 * chained runs on a Droid Computer, on an execution template, or on a
 * self-hosted computer (a record created against that computer, or a
 * scheduled record its daemon owns on disk and is handed over the relay),
 * and an automation with no `computerId` is reachable through none of
 * those. A local-class webhook or Slack record on a self-hosted machine
 * gets the same message: its daemon has no on-disk form to start, and its
 * own trigger already refuses it. The backend rejection and the "Chained
 * after" picker's locked state.
 */
export const CHAIN_TARGET_LOCAL_ONLY_MESSAGE =
  'Only an automation that runs on a Droid Computer, a self-hosted computer, an environment, or the organization default can be chained after other automations.';

/**
 * Prefix on every automation-webhook secret (`fwhs_<secret>`): keeps leaked
 * values greppable and secret-scanner-friendly, and namespaces them away
 * from Factory API keys (`fk-`) and act-as grants (`fdg-`).
 */
export const AUTOMATION_WEBHOOK_SECRET_PREFIX = 'fwhs_';

/**
 * Per-automation dispatch budget for webhook deliveries, used when the
 * automation sets no `triggerConfig.maxRunsPerHour`. Deliveries beyond the
 * budget within one fixed clock-hour window are recorded as `capped` instead
 * of running: a misconfigured or malicious sender must never be able to spin
 * up unbounded compute. The window is a wall-clock hour bucket, not a
 * trailing hour, so a sender that exhausts the budget regains it at the top
 * of the next hour.
 */
export const AUTOMATION_WEBHOOK_DEFAULT_MAX_RUNS_PER_HOUR = 10;

/** Highest `triggerConfig.maxRunsPerHour` an owner may set. */
export const AUTOMATION_WEBHOOK_MAX_RUNS_PER_HOUR_CEILING = 60;

/**
 * What the backend's 400 says for a `payloadRegex` that
 * `compileWebhookPayloadFilter` refuses, and what the CLI says when it
 * refuses one before the request: the same sentence either way, so the
 * in-CLI droid self-corrects on the pattern instead of retrying the call. It
 * names every construct the compiler refuses that JavaScript accepts, since
 * the pattern that failed is what the model has to change.
 */
export const AUTOMATION_PAYLOAD_REGEX_INVALID_MESSAGE =
  'payloadRegex must be a JavaScript regular expression that RE2 can match: no lookaheads, lookbehinds, backreferences, inline modifiers such as (?i:...), or repeat counts above 1000.';

export const AUTOMATION_RUN_FAILURE_REASONS = [
  'workflow_start_failed',
  // Pre-workflow legs split out of `workflow_start_failed` (AUT-2061) so the
  // residual is ours-by-definition: `computer_target_missing` when the
  // automation has no resolved Computer target (ours — a config/lifecycle
  // defect), `template_provision_failed` when the execution-template Computer
  // could not be provisioned (remote runtime, excluded from the GA metric).
  'computer_target_missing',
  'template_provision_failed',
  'workflow_failed',
  'computer_not_found',
  'computer_not_active',
  // The human owner of the automation's computer is no longer an active org
  // member, so the run cannot act as them. A confirmed-inactive owner
  // auto-pauses the automation instead of failing the run; this reason is
  // the fallback when that pause could not be applied (the automation was no
  // longer Active or had been retargeted), so the dispatch is still recorded
  // rather than landing in `workflow_failed`. Org-lifecycle class, not ours.
  'owner_inactive',
  'computer_missing_external_id',
  // Provider-side failure while waking the computer's sandbox (5xx, resume
  // timeout, provider precondition). A disabled managed-computer policy or a
  // sandbox the provider no longer has auto-pause the automation instead of
  // failing the run, and the org compute cap is `compute_limit_exceeded`.
  'sandbox_resume_failed',
  // The org's managed-compute hours cap was reached before the run could
  // start: the sandbox resume (`ensureComputerRunning`) or the execution
  // template's Computer provisioning (`assertManagedComputeAllowed`) refused
  // with `OrgComputeLimitExceededError`. Self-heals when the usage period
  // resets, so it is a normal failed run rather than an instant pause;
  // excluded from the GA metric as an org-limit class (like
  // `usage_limit_reached`, which is the LLM-credit 402 observed in-session).
  'compute_limit_exceeded',
  // The computer's daemon did not respond in time. On a managed computer: the
  // sandbox resumed but its daemon never registered with the relay, and
  // restarting the daemon in place did not bring it back either; a
  // hibernated snapshot restores the daemon still frozen, so without the
  // restart every later resume fails the same way. On a shared-session
  // delivery to any computer: the connection dropped and the daemon was not
  // back when the delivery's retry window ran out. Ours, like the
  // `session_creation_failed` and `target_session_delivery_failed` it is split
  // out of, so "the daemon is unreachable" is not read as "the connect was
  // slow" or "the session refused the run".
  'daemon_unresponsive',
  // The computer's daemon refused the run's session because it already runs
  // as many sessions as its limit allows (its own refusal reason, which the
  // backend may see only in the JSON-RPC error's data). Split from
  // `session_creation_failed`, `target_session_delivery_failed` and the
  // local dispatch classes so a full computer is not read as a broken one.
  // The owner's capacity, not a platform fault, so the warehouse's GA
  // exclusion list (data-eng
  // `fct_scheduled_automation_session_funnel.ga_excluded_reason`) carries it;
  // it still counts in the strict KPI and toward auto-pause.
  'daemon_session_limit',
  'session_creation_failed',
  // A per-run script failed: Factory-written code an automation type runs on
  // the computer outside the agent's session. It exited non-zero, did not
  // finish in time, or could not be started. The session never starts after
  // a failed before-run script; the after-run script runs once the session
  // has ended, so its failure fails a run whose session completed.
  'before_run_script_failed',
  'after_run_script_failed',
  // The dispatching backend's relay refused the connect because the
  // computer's org is served by the other Factory region (AUT-2253). Ours by
  // definition: a scheduler loop should never be armed cross-region, so this
  // reason is a misrouting signal, not a computer health signal. Kept apart
  // from `session_creation_failed` so it cannot hide inside the cold-start
  // bucket.
  'region_mismatch',
  // The automation's stored `payloadRegex` does not compile, so no webhook
  // delivery can ever be matched and the automation is dead until an owner
  // edits it. Ours by definition: create and update both validate
  // compilability, so a stored pattern that throws means one slipped past
  // them. Recorded as a run failure rather than a delivery-log-only outcome
  // precisely because it is silent otherwise -- a broken pattern looks
  // exactly like "nobody is sending this webhook any events".
  'invalid_payload_regex',
  // Local daemon pre-session dispatch failures (no chat session is ever
  // created, so these are invisible to chat-heuristic funnels and must be
  // persisted as run records to stay in the denominator).
  'dispatch_skipped',
  'dispatch_failed',
  'dispatch_exception',
  'dispatch_timed_out',
  // User-environment legs split out of `dispatch_exception` (AUT-2061), keyed
  // off errno codes and known dispatch error messages at the poller's throw
  // site: the automation's on-disk files are gone/empty, or the host cannot
  // spare the resources to run the worker (disk full / read-only, out of
  // memory). Excluded from the GA metric; `dispatch_exception` remains the
  // ours-by-definition residual (spawn/init/protocol defects).
  'automation_files_missing',
  'host_resources',
  // In-session failures observed by the daemon's run-outcome tracker. These
  // have a chat session, so the backend keys their run record by sessionId:
  // `agent_error` when the final agent turn ended in a non-completed terminal
  // reason (LLM transport errors, model auth failures, usage exhaustion, …),
  // `closed_before_completion` when the session closed without ever reaching
  // an idle completion boundary (crash, kill, daemon teardown mid-run, or the
  // daemon's awake-time run-duration cap closing a headless run that never
  // went idle; the cap names itself in the record's `errorMessage`).
  'agent_error',
  // The prompt was rejected before the agent's first model call, so the run
  // did no work: a `UserPromptSubmit` hook vetoed it (exit 2/3,
  // `continue: false`, `decision: "block"`; the hook's own message is the
  // record's `errorMessage`), or the client refused it as larger than the
  // model's context window. User configuration or input, never a platform
  // fault, so the warehouse's GA exclusion list
  // (data-eng `fct_scheduled_automation_session_funnel.ga_excluded_reason`,
  // Factory-AI/data-eng#586) carries it alongside `mcp_auth_required`.
  'prompt_rejected_by_hook',
  // The final agent turn died on an LLM timeout specifically. Split from
  // `agent_error` so confirmed model timeouts are distinguishable from other
  // terminal errors in run history, alerts, and the warehouse funnel.
  'model_timed_out',
  // Terminal chat-failure classes, mapped 1-1 from the client's
  // AgentTurnCompletionReason by the daemon's run-outcome tracker. Split out
  // of `agent_error` so Run History, alerts, and the warehouse can tell an
  // org usage limit or a dead BYOK credential apart from a provider outage.
  // `agent_error` remains the residual for other non-completed turn reasons.
  // A 402 from the model proxy: an org usage/credit cap that resets at the
  // window, a lapsed subscription that never does, or a BYOK provider's own
  // billing failure. The daemon cannot tell them apart, so all land here.
  'usage_limit_reached',
  // 401/403 credential or access failure, or a gateway auth_unavailable whose
  // upstream cause is an auth failure; owner must fix
  'provider_auth_failed',
  'provider_rate_limited', // 429 from the model provider
  // 429 rejected by Factory's own edge (Vercel Firewall per-IP rate limit on
  // the LLM proxy routes), not by the model provider. Detected by the body
  // shape at the daemon's turn-reason mapping: the payload is Vercel's
  // (`{"error":{"code":"429","message":"Too Many Requests","id":"pdx1::…"}}`)
  // rather than an Anthropic/Bedrock/Azure error envelope. Split from
  // `provider_rate_limited` so "we throttled this org's IP" is never read as
  // "the provider is throttling" — the fix is fewer concurrent sessions on
  // one computer, not a provider ticket (AUT-2354).
  'vercel_rate_limited',
  'provider_error', // 5xx / timeout / transient provider failure
  // DNS/connection failure before any response. On a local or BYOM machine
  // this is the owner's DNS, VPN, or firewall, which is where the class lands
  // in practice.
  'network_error',
  // Settled MCP failures observed before the automation outcome is emitted.
  // Authentication gets its own actionable owner copy; the residual never
  // carries raw server/configuration detail.
  'mcp_auth_required',
  'mcp_unavailable',
  // The session settled with no recorded turn failure but the agent never
  // produced a single assistant message, so finalizing it as completed would
  // be a lie. Reuses the exact name the warehouse funnel already derives
  // from the session-messages join, so record-level truth and the derived
  // reason converge (AUT-2072). Backstop only: any recorded turn failure
  // above outranks it.
  'no_assistant_response',
  'closed_before_completion',
  // Attributed splits of `closed_before_completion`, stamped at close time by
  // the daemon's finalize backstop from context it already holds (AUT-2068):
  // `daemon_restarted` (ours — graceful shutdown/update tore the run down),
  // `host_slept` (local machine suspended mid-run), `session_closed_by_user`
  // (explicit client close/delete request), `computer_paused` (cloud-computer
  // sandbox paused/stopped mid-run). `closed_before_completion` remains the
  // residual: worker crash, OOM, run-duration cap, unknown. A hard daemon
  // death stamps nothing at the time; the restarted daemon reports the runs
  // it finds by their session markers as `daemon_restarted`.
  'daemon_restarted',
  'host_slept',
  'session_closed_by_user',
  'computer_paused',
  // The run record stayed `running` past the hung-run threshold and nothing
  // ever reported an outcome (process died mid-turn, request hung forever,
  // failure report dropped). Backend-derived/backend-written only — daemons
  // report `agent_error`/`model_timed_out`/`closed_before_completion` when
  // they are alive to observe the failure; this reason exists precisely for
  // the runs where nothing was.
  'run_never_completed',
  // A scheduled slot the daemon detected late via the poller's catch-up
  // branch (machine asleep, daemon offline, listAutomations outage, auth
  // gap, sustained dispatch-cap starvation). Recorded once when the
  // catch-up run finally dispatches — never per missed slot — and only
  // past a lateness threshold so routine one-poll drift stays out of the
  // record. The catch-up run itself proceeds; this documents the outage
  // window it collapsed.
  'missed_schedule',
  // The chain dispatcher could not hand a chained run off to the target's
  // normal start path (claim write, source/target load, key mint, relay
  // connect, daemon RPC transport, or the terminal hook itself threw). Only
  // written by the dispatcher, before any workflow or daemon session exists
  // for the target, so it is pre-session by construction. The failing step
  // travels in `failureDetail`. Excluded from auto-pause: it says nothing
  // about the target automation's health.
  'chaining_failed',
  // Shared-session delivery: the automation delivers every run into one
  // existing session (`targetSessionId`) instead of starting its own, so these
  // describe the handoff to that session, never a session of the run's own.
  // The target session no longer exists or can no longer be reached.
  'target_session_unavailable',
  // The target session moved to a different computer than the one the
  // automation delivers to.
  'target_session_moved',
  // The owner pointed the automation at a different session after the run
  // was dispatched, so it was not delivered to the old one. The owner's own
  // change, not a fault: it neither alerts nor counts toward the pause.
  'target_session_retargeted',
  // The target session was reachable but rejected or failed the delivery.
  'target_session_delivery_failed',
  // A delivery stayed pending because no confirmation or failure ever
  // arrived (backend restart mid-handoff, dropped callback). Backend-written
  // only, by the hung-run watchdog.
  'delivery_interrupted',
  // Shared-session delivery is turned off for the organization, so the run
  // was skipped before touching the target session. A rollout state, not a
  // fault of the automation: it neither alerts the owner nor counts toward
  // the consecutive-failure pause.
  'shared_session_delivery_disabled',
  // The automation was deleted while the run was in flight, so the run was
  // stopped instead of delivered. Backend-written only. The owner's own
  // action, not a fault: it neither alerts nor counts toward the pause, and
  // the warehouse funnel leaves `cancelled` out of the success denominator.
  'cancelled',
] as const;

/**
 * Why an inbound webhook request or Slack message did not start a run, when
 * the reason belongs to the delivery rather than to a run failure class. The
 * delivery logs store these in `failureReason`; a delivery whose dispatch
 * failed stores an `AutomationRunFailureReason` there instead. Plaintext
 * codes, never free text.
 */
export const AUTOMATION_DELIVERY_REASONS = [
  // Webhook deliveries.
  'feature_disabled',
  'automation_paused',
  // No longer recorded: a delivery starts a run whether or not another run
  // is in progress. Kept so deliveries recorded with it still read.
  'run_in_progress',
  'computer_over_capacity',
  'execution_not_entitled',
  // Also a run failure reason. On a delivery it is the receiver's last-resort
  // catch for an unexpected backend error, not a daemon-side dispatch
  // failure, so the delivery copy takes precedence over the run copy.
  'dispatch_exception',
  // Webhook and Slack deliveries.
  'org_deactivated',
  // Also a run failure reason, which a failed dispatch stores on its delivery
  // when the account the run acts as is inactive. The delivery copy takes
  // precedence, so it has to fit that failure as well as the skip of an
  // automation whose owner left.
  'owner_inactive',
  'workstream_inactive',
  // Also the `skipped` automation event recorded for the run.
  AutomationSkippedReason.ComputerOffline,
  // Slack trigger filters and the duplicate-delivery guard.
  'message_from_bot',
  'message_from_human',
  'excluded_keyword',
  'excluded_author',
  'keyword_not_matched',
  // The message @mentioned the bot, so its `app_mention` twin handles it as a
  // delegation in the thread and no listener runs on it.
  'mentions_bot',
  'bot_already_replied',
  'queue_already_admitted',
  // The message, or a reaction on it, already started this automation's run,
  // and each message runs an automation at most once.
  'already_ran_on_message',
  // A matched reaction whose message Slack would not return.
  'reacted_message_unavailable',
  // Slack dispatch refusals before any session exists.
  'run_thread_create_failed',
  'sa_entitlement_unavailable',
  'sa_lookup_failed',
  'sa_not_found',
  'sa_inactive',
  'sa_list_computers_failed',
  'sa_no_computers',
  'sa_computer_not_found',
  // Slack dispatch refusals of an automation on its own service account and
  // target, resolved by the delegation resolver before any machine is
  // claimed.
  'sa_computer_busy',
  'sa_computer_unavailable',
  'sa_environment_missing',
  'sa_environment_repository_access_required',
  // A run that waited in the pool's capacity queue and ended before it
  // started (both the organization default and an automation's own account).
  'queue_expired',
  'queue_cancelled',
  'queue_failed',
  // Where Slack automations must run as a service account, an older one that
  // still runs as its owner.
  'sa_required',
  'user_not_found',
  'workspaces_disabled',
  'workspace_not_found',
  'no_target_configured',
  // Slack dispatch refusals of an automation on the organization default,
  // resolved against the delegation config before any machine is claimed.
  // An inactive config service account reuses `sa_inactive`.
  'org_default_unavailable',
  'pool_at_capacity',
  'pool_no_computers',
  'environment_missing',
  'sa_repository_access_required',
  'compute_disallowed',
] as const;

const PALETTE_LIST_INLINE = ALL_PALETTE_ENTRIES.map((e) => e.hex).join(', ');

const PRIMARY_PALETTE_LINES = FACTORY_BRAND_PALETTE.primary.map(
  (e) => `- ${e.name}: ${e.hex} (rgb ${e.rgb.join(', ')}) — ${e.role}`
);

const SAFETY_PALETTE_LINES = FACTORY_BRAND_PALETTE.safety.map(
  (e) => `- ${e.name}: ${e.hex} (rgb ${e.rgb.join(', ')}) — ${e.role}`
);

/**
 * Canonical Factory brand guide for automation VISUAL.html outputs.
 *
 * The agent that creates or updates VISUAL.html for an automation
 * receives this block verbatim in its system reminder. Stated as
 * MUST/MUST NOT because soft suggestions produced generic dark-blue
 * Tailwind/shadcn dashboards.
 *
 * The palette section is generated from `FACTORY_BRAND_PALETTE` so the
 * detector (`detectVisualBrandIssues`) and this prompt can never
 * disagree about what is on-spec.
 */
export const FACTORY_VISUAL_BRAND_GUIDE: readonly string[] = [
  '## Factory brand guide (REQUIRED)',
  '',
  'The rules below are the complete, authoritative brand guide for VISUAL.html. Do not look up brand guidance online.',
  '',
  '### Visual principles',
  "- Engineered precision: every element earns its place. No decoration for decoration's sake.",
  '- Dark-first: black is the default canvas. Orange is the only accent.',
  '- Typographic hierarchy: information is organized through type scale, weight, and case. Text carries the system.',
  '- Technical credibility: confident, purposeful, never cute.',
  '',
  '### Color palette (STRICT — no other colors)',
  '',
  `${FACTORY_BRAND_PALETTE.rule} Every hex literal in your CSS MUST be one of these ${ALL_PALETTE_ENTRIES.length} values: ${PALETTE_LIST_INLINE}. Any other hex (including the orange gradient stops, mid-grays, navy/indigo/teal/purple, Tailwind defaults, or "darkened" variants) is rejected by automated validation.`,
  '',
  'Primary colors:',
  ...PRIMARY_PALETTE_LINES,
  '',
  'Safety colors:',
  ...SAFETY_PALETTE_LINES,
  '',
  '### Dark mode (canonical)',
  '- Page background: Black (#000000)',
  '- Cards / elevated surfaces: Surface (#161413)',
  '- Dividers / borders / strokes: Border (#342F2D)',
  '- Description text / muted body: Gray (#9B8E87)',
  '- Footer / metadata text: Footer Gray (#948781)',
  '- Primary text / headlines: White (#FFFFFF)',
  '- Accent (CTAs, highlights, stat values, chart fills, active states): Factory Orange (#EE6018)',
  '',
  '### Light mode (REQUIRED — single file dual-mode)',
  '- Page background: Light BG (#F2F0F0)',
  '- Cards / elevated surfaces: White (#FFFFFF)',
  '- Dividers / borders / strokes: Border (#342F2D) used at reduced opacity (e.g. `color-mix(in srgb, #342F2D 25%, transparent)`) or as a direct stroke',
  '- Description text / muted body: Footer Gray (#948781)',
  '- Primary text / headlines: Surface (#161413) or Black (#000000)',
  '- Accent: Factory Orange (#EE6018) — IDENTICAL in both modes; do NOT swap the accent',
  '',
  'Do NOT introduce light-mode-only hexes. Only the 11 palette hexes above are permitted, in either mode. If a UI affordance needs intermediate contrast on light surfaces, use opacity/`color-mix` of an existing palette hex; do not invent a new hex.',
  '',
  '### Required dual-mode wiring',
  'Every VISUAL.html you produce MUST:',
  '1. Define dark-mode tokens on `:root` (dark is default).',
  '2. Override those tokens for light mode via BOTH `@media (prefers-color-scheme: light)` and `:root[data-theme="light"]`. Also include `:root[data-theme="dark"]` with the dark declarations so an explicit dark override wins over `prefers-color-scheme`.',
  '3. Set `color-scheme: dark` on `:root` and `color-scheme: light` on the light blocks.',
  '4. Include this exact inline `<script>` in `<head>`, before `<style>`, so it runs synchronously before first paint. It reads `#theme=light|dark` from the URL hash on load and listens for cross-frame messages from the host app:',
  '',
  '```html',
  '<script>',
  '  (function () {',
  '    function applyTheme(t) {',
  '      if (t === "light" || t === "dark") {',
  '        document.documentElement.setAttribute("data-theme", t);',
  '      }',
  '    }',
  '    try {',
  '      var m = (location.hash || "").match(/theme=(light|dark)/);',
  '      if (m) applyTheme(m[1]);',
  '    } catch (e) {}',
  '    window.addEventListener("message", function (event) {',
  '      var data = event && event.data;',
  '      if (data && data.type === "factory:set-theme") applyTheme(data.theme);',
  '    });',
  '  })();',
  '</script>',
  '```',
  '',
  'Do NOT render your own visible theme toggle/button/switch. The host app controls theme via `#theme=…` (for `src=` iframes) or `postMessage({ type: "factory:set-theme", theme })` (for `srcdoc=` iframes).',
  '',
  '### Typography (strict, no exceptions)',
  "- Sans face: 'Geist', system-ui. Weight 300 (Light) for headlines AND body. NEVER bold (no 600/700/800).",
  "- Mono face: 'Geist Mono', monospace. Weight 400 (Regular). Used for labels, metadata, subtitles, captions, numerics, code, timestamps, axis labels.",
  '- Type scale: H1 >= 56px, H2 28px, Body 20px, Caption / label 14px. Stat metric values: Geist 48px, Factory Orange, with a small Geist Mono Gray label underneath.',
  '- Letter spacing: -1% (-0.01em) on all text.',
  "- Numerics: apply CSS `font-feature-settings: 'ss09'` for tabular alignment on metrics, axes, and any numeric column.",
  '- No italic. No underlines except actual links. No raw `<strong>` tags — use weight via class.',
  '- Mono labels are typically uppercase with a small letter-spacing bump (e.g. 0.05em).',
  '',
  '### Layout, borders, radius',
  '- Border weight: 1px default, 2px only for primary flows or emphasized chart frames.',
  '- Border radius: prefer 0px or 4px (subtle). 6px is the upper bound for general containers. NEVER use 12px+, NEVER use rounded-full on rectangular elements — pills only for tags/badges/compliance chips.',
  '- Chart frame / chart bar corner radius: 2px max.',
  '- Diagram nodes: 8px corner radius, 1px border, Surface fill. Active node = Factory Orange border. Optional flow = dashed border.',
  '- Layout density: dense where density serves communication. Whitespace is a tool, not a default.',
  '',
  '### Approved UI patterns (palette-only)',
  '- Stat metric: Factory Orange value (Geist 48px) above a Geist Mono uppercase Gray label, on a Surface card with a Border stroke.',
  '- Compliance / status badge: pill shape, 1px Border stroke, no fill, Geist Mono 12px uppercase.',
  '- Feature card: Surface bg, 1px Border stroke, Geist 20px title, 13px body.',
  '- Charts: vertical bar with SOLID Factory Orange fill (no gradient — gradients use off-palette stops and are banned), 1px Border stroke, 2px corner radius max. Bar title rendered INSIDE the bar in Black or White (whichever contrasts); never mix inside/outside labels in one chart. Grid lines: 1px Border at 0.3-0.5 opacity. Axis lines: 1px Gray.',
  '- Secondary bar (comparison data): stroke only, 1.5px Gray border, no fill.',
  '- Tables: dark surface, 1px Border row borders, Geist Mono uppercase column headers, Geist body cells, tabular numerics.',
  '- Diagrams: 1px lines (2px for primary flow), 90-degree connectors only, small filled-triangle arrows, dashed for optional flows, always label connections. Node labels Geist Mono 14px caps, edge labels 12px Gray, section labels 20px Factory Orange.',
  '',
  '### Iconography',
  '- Use Phosphor Icons (https://phosphoricons.com/) line style only, consistent stroke weight, rendered at 36x36 (or scaled proportionally). Do NOT use Material/Heroicons/Lucide/FontAwesome/emoji.',
  '- Text carries the system — do not lean on icons for meaning. An icon is an accent, never a substitute for a label.',
  '',
  '### Banned visual treatments',
  '- 3D renders, neon / synthwave, gradient meshes, blob shapes.',
  '- Gradients of any kind (the bar-chart gradient stops are NOT on the palette and are banned).',
  '- Emoji anywhere in the visual.',
  '- Stock photography, decorative imagery of people.',
  '- Glassmorphism, heavy drop shadows, glowing borders.',
  '- Generic Tailwind / shadcn / Material gradient cards.',
  '- Any hex literal outside the 11 palette colors above (including off-palette light-mode borders, mid-grays like #4D4D4D/#666666/#888888, or "softened" safety variants).',
  '- Bold Geist (Geist is Light 300 only).',
  '',
  '### Voice and copy (when the visual contains prose)',
  '- Approved words: Droid (not "agent" / "bot" / "assistant"), Autonomous (not "automated"), Delegate (not "ask" / "prompt"), Ship (not "deploy" / "release"), Engineering, Platform, Merge.',
  '- Banned words / phrases: "AI-powered", "leverages", "seamless", "effortless", "next-generation", "cutting-edge", "revolutionize", "disrupt", "synergy", "best-in-class", "intelligent automation", "copilot", "assistant", "helper", "magical".',
  '- Tone: precise, confident, technical, declarative. Short sentences. Active voice. No hedging ("we believe", "we think", "may"). Lead with outcomes, not features. Back claims with concrete numbers.',
  '',
  '### Logo usage (only if you embed a logo)',
  '- Use the inline SVG of the rotor mark or factory lockup; do NOT hotlink remote URLs (the visual must be self-contained).',
  '- White rotor / lockup on dark surfaces; Surface (#161413) or Black rotor / lockup on light surfaces. NEVER recolor the logo Factory Orange. NEVER rotate, stretch, or place on busy backgrounds. Min size 24px.',
  '',
  '### Self-correction rule',
  'If you are updating an existing VISUAL.html and it violates any of the rules above (off-palette hex, wrong typography, missing theme switching, decorative imagery, banned voice), you MUST rebuild the visual from scratch using these tokens rather than patching its data in place. An off-brand visual must not be preserved.',
];

/**
 * Example VISUAL.html injected into the create-automation system prompt
 * as a complete reference dashboard the agent can adapt for any new
 * automation. Imported by `_prompts.ts` in the automation-create flow.
 *
 * Every hex literal in this template belongs to the 11-color
 * `FACTORY_BRAND_PALETTE` above. Light-mode tokens that would normally
 * call for an intermediate gray are produced via low-opacity overlays
 * of an existing palette hex. The `data-factory-visual-scaffold="true"`
 * marker on `<body>` is what tells `decideVisualPolicy` to overwrite
 * this file on the first real agent run.
 */
export const EXAMPLE_VISUAL_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Automation Visual</title>
  <script>
    (function () {
      function applyTheme(t) {
        if (t === 'light' || t === 'dark') {
          document.documentElement.setAttribute('data-theme', t);
        }
      }
      try {
        var m = (location.hash || '').match(/theme=(light|dark)/);
        if (m) applyTheme(m[1]);
      } catch (e) {}
      window.addEventListener('message', function (event) {
        var data = event && event.data;
        if (data && data.type === 'factory:set-theme') applyTheme(data.theme);
      });
    })();
  </script>
  <style>
    :root {
      color-scheme: dark;
      --page-bg: #000000;
      --surface-1: #161413;
      --surface-2: #161413;
      --surface-3: #161413;
      --surface-4: #342F2D;
      --text-default: #FFFFFF;
      --text-subheading: #9B8E87;
      --text-muted: #948781;
      --text-label: #9B8E87;
      --border-1: #342F2D;
      --border-2: #342F2D;
      --jade-1: rgba(111, 171, 120, 0.15);
      --jade-border: rgba(111, 171, 120, 0.25);
      --jade-text: #6FAB78;
      --ruby-1: rgba(217, 54, 62, 0.15);
      --ruby-border: rgba(217, 54, 62, 0.25);
      --ruby-text: #D9363E;
      --topaz-1: rgba(240, 163, 48, 0.15);
      --topaz-border: rgba(240, 163, 48, 0.25);
      --topaz-text: #F0A330;
      --mica-accent: #EE6018;
      --font-sans: 'Geist', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
      --font-mono: 'Geist Mono', 'SF Mono', Monaco, Inconsolata, 'Roboto Mono', Consolas, monospace;
      --radius-sm: 4px;
      --radius-md: 4px;
    }
    /* Light mode uses only the 11 brand-palette hexes. Intermediate
       contrast on light surfaces is produced via low-opacity overlays
       of Surface (#161413) and Border (#342F2D) rather than off-palette
       grays. Safety colors (jade/ruby/topaz) are IDENTICAL in both
       modes per the brand guide. */
    @media (prefers-color-scheme: light) {
      :root:not([data-theme="dark"]) {
        color-scheme: light;
        --page-bg: #F2F0F0;
        --surface-1: #FFFFFF;
        --surface-2: #FFFFFF;
        --surface-3: rgba(22, 20, 19, 0.04);
        --surface-4: rgba(22, 20, 19, 0.08);
        --text-default: #161413;
        --text-subheading: #161413;
        --text-muted: #948781;
        --text-label: #948781;
        --border-1: rgba(52, 47, 45, 0.25);
        --border-2: rgba(52, 47, 45, 0.45);
      }
    }
    :root[data-theme="light"] {
      color-scheme: light;
      --page-bg: #F2F0F0;
      --surface-1: #FFFFFF;
      --surface-2: #FFFFFF;
      --surface-3: rgba(22, 20, 19, 0.04);
      --surface-4: rgba(22, 20, 19, 0.08);
      --text-default: #161413;
      --text-subheading: #161413;
      --text-muted: #948781;
      --text-label: #948781;
      --border-1: rgba(52, 47, 45, 0.25);
      --border-2: rgba(52, 47, 45, 0.45);
    }
    :root[data-theme="dark"] {
      color-scheme: dark;
      --page-bg: #000000;
      --surface-1: #161413;
      --surface-2: #161413;
      --surface-3: #161413;
      --surface-4: #342F2D;
      --text-default: #FFFFFF;
      --text-subheading: #9B8E87;
      --text-muted: #948781;
      --text-label: #9B8E87;
      --border-1: #342F2D;
      --border-2: #342F2D;
    }
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      background: var(--page-bg);
      color: var(--text-default);
      font-family: var(--font-sans);
      font-size: 20px;
      font-weight: 300;
      line-height: 1.5;
      letter-spacing: -0.01em;
      -webkit-font-smoothing: antialiased;
      min-height: 100vh;
      padding: 24px;
    }
    .container { max-width: 960px; margin: 0 auto; }

    /* --- Typography (Geist Light 300; Geist Mono Regular 400 for labels/numerics; never bold) --- */
    h1 { font-size: 56px; font-weight: 300; letter-spacing: -0.01em; margin-bottom: 8px; }
    h2 { font-size: 28px; font-weight: 300; letter-spacing: -0.01em; margin-bottom: 4px; }
    .subtitle { font-size: 14px; font-family: var(--font-mono); color: var(--text-subheading); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 20px; }
    .section-label {
      font-size: 14px; font-family: var(--font-mono); color: var(--text-subheading); text-transform: uppercase;
      letter-spacing: 0.05em; margin-bottom: 12px;
    }
    .text-block { font-size: 20px; font-weight: 300; color: var(--text-label); line-height: 1.5; margin-bottom: 12px; }
    .text-block-sm { font-size: 14px; color: var(--text-muted); line-height: 1.5; }
    .mono { font-family: var(--font-mono); font-size: 14px; font-feature-settings: 'ss09'; }

    /* --- Separator --- */
    .separator { border: none; border-top: 1px solid var(--border-1); margin: 20px 0; }

    /* --- Badge --- */
    .badge {
      display: inline-flex; padding: 2px 8px; border-radius: 2px;
      font-size: 11px; font-weight: 500; letter-spacing: 0.2px;
    }
    .badge-success { background: var(--jade-1); color: var(--jade-text); }
    .badge-warning { background: var(--topaz-1); color: var(--topaz-text); }
    .badge-error { background: var(--ruby-1); color: var(--ruby-text); }
    .badge-neutral { background: var(--surface-4); color: var(--text-label); }
    .badge-group { display: flex; gap: 6px; flex-wrap: wrap; }

    /* --- Alert --- */
    .alert {
      display: flex; align-items: flex-start; gap: 10px; padding: 12px;
      border-radius: var(--radius-sm); margin-bottom: 8px; border: 1px solid;
    }
    .alert-success { background: var(--jade-1); border-color: var(--jade-border); }
    .alert-warning { background: var(--topaz-1); border-color: var(--topaz-border); }
    .alert-error { background: var(--ruby-1); border-color: var(--ruby-border); }
    .alert-dot { width: 6px; height: 6px; border-radius: 50%; margin-top: 5px; flex-shrink: 0; }
    .alert-success .alert-dot { background: var(--jade-text); }
    .alert-warning .alert-dot { background: var(--topaz-text); }
    .alert-error .alert-dot { background: var(--ruby-text); }
    .alert-content { flex: 1; }
    .alert-title { font-size: 12px; font-weight: 500; margin-bottom: 2px; }
    .alert-text { font-size: 12px; color: var(--text-muted); line-height: 1.4; }

    /* --- Card --- */
    .card {
      background: var(--surface-2); border: 1px solid var(--border-1);
      border-radius: var(--radius-md); padding: 16px; margin-bottom: 12px;
    }
    .card-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
    .card-title { font-size: 13px; font-weight: 500; }
    .card-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; }

    /* --- Metric card (orange Geist 48px value, Geist Mono uppercase gray label) --- */
    .metric { background: var(--surface-2); border: 1px solid var(--border-1); border-radius: var(--radius-sm); padding: 16px; }
    .metric-label { font-size: 14px; font-family: var(--font-mono); color: var(--text-subheading); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 8px; }
    .metric-value { font-size: 48px; font-weight: 300; color: var(--mica-accent); line-height: 1; font-feature-settings: 'ss09'; }
    .metric-sub { font-size: 14px; color: var(--text-muted); margin-top: 4px; }
    .metrics-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; margin-bottom: 16px; }

    /* --- Table (Geist Mono uppercase column headers; tabular numerics) --- */
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; font-feature-settings: 'ss09'; }
    th { text-align: left; padding: 8px 12px; font-size: 14px; font-family: var(--font-mono); color: var(--text-subheading); text-transform: uppercase; letter-spacing: 0.05em; border-bottom: 1px solid var(--border-2); font-weight: 400; }
    td { padding: 8px 12px; border-bottom: 1px solid var(--border-1); color: var(--text-label); font-weight: 300; }
    tr:last-child td { border-bottom: none; }
    td .mono { color: var(--text-muted); }

    /* --- Tabs --- */
    .tabs { display: flex; gap: 0; border-bottom: 1px solid var(--border-1); margin-bottom: 16px; }
    .tab { padding: 8px 16px; font-size: 12px; color: var(--text-muted); cursor: pointer; border-bottom: 2px solid transparent; }
    .tab.active { color: var(--text-default); border-bottom-color: var(--mica-accent); }

    /* --- Progress bar --- */
    .progress-track { height: 4px; background: var(--surface-4); border-radius: 2px; overflow: hidden; }
    .progress-fill { height: 100%; border-radius: 2px; }
    .progress-fill-success { background: var(--jade-text); }
    .progress-fill-warning { background: var(--topaz-text); }
    .progress-fill-error { background: var(--ruby-text); }

    /* --- Kbd --- */
    kbd {
      display: inline-flex; padding: 2px 6px; font-size: 11px; font-family: var(--font-mono);
      background: var(--surface-4); border: 1px solid var(--border-2); border-radius: 3px; color: var(--text-label);
    }

    /* --- Empty state --- */
    .empty-state { text-align: center; padding: 32px; color: var(--text-subheading); font-size: 12px; }

    /* --- Text area / code block --- */
    .code-block {
      background: var(--surface-3); border: 1px solid var(--border-1); border-radius: var(--radius-sm);
      padding: 12px 16px; font-family: var(--font-mono); font-size: 12px; line-height: 1.6;
      color: var(--text-label); white-space: pre-wrap; overflow-x: auto; margin-bottom: 12px;
    }

    /* --- Item list --- */
    .item-list { list-style: none; }
    .item { display: flex; align-items: center; gap: 10px; padding: 10px 0; border-bottom: 1px solid var(--border-1); }
    .item:last-child { border-bottom: none; }
    .item-icon { width: 28px; height: 28px; border-radius: var(--radius-sm); background: var(--surface-4); display: flex; align-items: center; justify-content: center; font-size: 12px; flex-shrink: 0; }
    .item-content { flex: 1; min-width: 0; }
    .item-title { font-size: 12px; font-weight: 500; }
    .item-sub { font-size: 11px; color: var(--text-muted); }

    /* --- Skeleton --- */
    .skeleton { background: var(--surface-4); border-radius: var(--radius-sm); animation: pulse 1.5s ease-in-out infinite; }
    .skeleton-text { height: 12px; margin-bottom: 8px; }
    .skeleton-heading { height: 18px; width: 40%; margin-bottom: 12px; }
    @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
  </style>
</head>
<!--
  The scaffold marker on the body tells later scheduled runs that this file is
  still the initial "awaiting first run" template and they should rebuild it
  from scratch. Remove that body attribute after the first real run populates
  the dashboard with actual data.
-->
<body data-factory-visual-scaffold="true">
  <div class="container">
    <!-- Header with title and subtitle. REPLACE the h1 with the new automation's name; never leave "Automation Report" or carry over a sibling automation's heading. -->
    <h1><!-- automation name goes here --></h1>
    <div class="subtitle">Last updated: -- &middot; Run #1</div>

    <!-- Metric cards row -->
    <div class="section-label">Overview</div>
    <div class="metrics-row">
      <div class="metric">
        <div class="metric-label">Items Processed</div>
        <div class="metric-value">--</div>
        <div class="metric-sub">waiting for first run</div>
      </div>
      <div class="metric">
        <div class="metric-label">Status</div>
        <div class="metric-value"><span class="badge badge-neutral">Pending</span></div>
        <div class="metric-sub">no data yet</div>
      </div>
      <div class="metric">
        <div class="metric-label">Completion</div>
        <div class="metric-value">0%</div>
        <div class="progress-track" style="margin-top:8px"><div class="progress-fill progress-fill-success" style="width:0%"></div></div>
      </div>
    </div>

    <hr class="separator">

    <!-- Badges -->
    <div class="section-label">Badges</div>
    <div class="badge-group" style="margin-bottom:16px">
      <span class="badge badge-success">Passing</span>
      <span class="badge badge-warning">Needs Review</span>
      <span class="badge badge-error">Failed</span>
      <span class="badge badge-neutral">Skipped</span>
    </div>

    <hr class="separator">

    <!-- Alerts -->
    <div class="section-label">Alerts</div>
    <div class="alert alert-success">
      <div class="alert-dot"></div>
      <div class="alert-content">
        <div class="alert-title">All checks passing</div>
        <div class="alert-text">No issues detected in the latest run.</div>
      </div>
    </div>
    <div class="alert alert-warning">
      <div class="alert-dot"></div>
      <div class="alert-content">
        <div class="alert-title">Threshold approaching</div>
        <div class="alert-text">Metric X is at 82%, approaching the 85% warning threshold.</div>
      </div>
    </div>
    <div class="alert alert-error">
      <div class="alert-dot"></div>
      <div class="alert-content">
        <div class="alert-title">Critical failure</div>
        <div class="alert-text">Process Y failed with exit code 1. See details below.</div>
      </div>
    </div>

    <hr class="separator">

    <!-- Tabs -->
    <div class="tabs">
      <div class="tab active">Summary</div>
      <div class="tab">Details</div>
      <div class="tab">History</div>
    </div>

    <!-- Text block (large text blob) -->
    <div class="section-label">Summary</div>
    <div class="text-block">
      This section is for longer-form text content. Each run should replace this with a
      human-readable summary of what happened, what changed, and what needs attention.
      Keep it scannable: lead with the most important findings, then add supporting detail.
    </div>
    <div class="text-block-sm">
      Additional context or secondary findings go here. This uses the smaller muted style
      for supplementary information that doesn't need to be read first.
    </div>

    <hr class="separator">

    <!-- Code block / log output -->
    <div class="section-label">Output</div>
    <div class="code-block">$ automation run --verbose
[info] Starting scan...
[info] Checked 142 items in 3.2s
[warn] 3 items flagged for review
[info] Report written to ./reports/2025-01-15-09-30.md
[info] Done.</div>

    <hr class="separator">

    <!-- Table -->
    <div class="section-label">Details</div>
    <div class="card">
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>Name</th><th>Status</th><th>Value</th><th>Updated</th></tr>
          </thead>
          <tbody>
            <tr><td>Item Alpha</td><td><span class="badge badge-success">OK</span></td><td class="mono">98.2%</td><td class="mono">2m ago</td></tr>
            <tr><td>Item Beta</td><td><span class="badge badge-warning">Warning</span></td><td class="mono">82.1%</td><td class="mono">5m ago</td></tr>
            <tr><td>Item Gamma</td><td><span class="badge badge-error">Failed</span></td><td class="mono">0%</td><td class="mono">12m ago</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <hr class="separator">

    <!-- Item list -->
    <div class="section-label">Recent Activity</div>
    <div class="card">
      <ul class="item-list">
        <li class="item">
          <div class="item-icon">1</div>
          <div class="item-content">
            <div class="item-title">First event description</div>
            <div class="item-sub">2 minutes ago &middot; <span class="badge badge-success" style="font-size:10px">success</span></div>
          </div>
        </li>
        <li class="item">
          <div class="item-icon">2</div>
          <div class="item-content">
            <div class="item-title">Second event description</div>
            <div class="item-sub">15 minutes ago &middot; <span class="badge badge-warning" style="font-size:10px">review</span></div>
          </div>
        </li>
        <li class="item">
          <div class="item-icon">3</div>
          <div class="item-content">
            <div class="item-title">Third event description</div>
            <div class="item-sub">1 hour ago &middot; <span class="badge badge-neutral" style="font-size:10px">info</span></div>
          </div>
        </li>
      </ul>
    </div>

    <hr class="separator">

    <!-- Cards grid -->
    <div class="section-label">Cards</div>
    <div class="card-grid">
      <div class="card">
        <div class="card-header">
          <span class="card-title">Category A</span>
          <span class="badge badge-success">3 items</span>
        </div>
        <div class="text-block-sm">Summary of category A findings with relevant context for the user.</div>
      </div>
      <div class="card">
        <div class="card-header">
          <span class="card-title">Category B</span>
          <span class="badge badge-warning">1 item</span>
        </div>
        <div class="text-block-sm">Summary of category B findings. Flagged for review due to threshold.</div>
      </div>
    </div>

    <hr class="separator">

    <!-- Empty state -->
    <div class="section-label">Pending Section</div>
    <div class="card">
      <div class="empty-state">No data yet. This section will populate after the first run.</div>
    </div>

    <hr class="separator">

    <!-- Keyboard shortcuts / Kbd -->
    <div class="section-label">Shortcuts</div>
    <div class="text-block-sm" style="margin-bottom:8px">
      Press <kbd>R</kbd> to refresh &middot; <kbd>Ctrl</kbd>+<kbd>S</kbd> to save &middot; <kbd>Esc</kbd> to close
    </div>

    <!-- Skeleton loading state -->
    <div class="section-label" style="margin-top:16px">Loading State</div>
    <div class="card">
      <div class="skeleton skeleton-heading"></div>
      <div class="skeleton skeleton-text" style="width:100%"></div>
      <div class="skeleton skeleton-text" style="width:85%"></div>
      <div class="skeleton skeleton-text" style="width:60%"></div>
    </div>
  </div>
</body>
</html>`;

// =============================================================================
// Owner-facing reason copy (AUT-2224, AUT-2443)
// =============================================================================
//
// Single source for every reason an owner reads: the alert email and the
// in-app pills and tooltips (Run History, Run Alerts, lifecycle events,
// missed-run outages, webhook and Slack deliveries). Raw snake_case codes and
// raw error text never reach the owner.
//
// Style:
// - `label` is the reason code in sentence case: underscores become spaces,
//   acronyms are uppercased, and `sa_` reads "Service account". Auto-pause
//   reasons read "Paused: <code>" and closed missed-run outages "Missed runs
//   (<closed reason>)". A label departs from its code only where the bare
//   code would not make sense to an owner (`host_resources`,
//   `computer_missing_external_id`, `daemon_unresponsive`,
//   `daemon_session_limit`, `daemon_restarted`) or would name our hosting
//   provider instead of Factory (`vercel_rate_limited`).
// - `description` says what happened, then a short call to action when the
//   owner can do something, or a brief reassurance when they cannot.
// - Trigger-neutral: a run can start from a schedule, a webhook request, or a
//   Slack message, so the copy says "the next run", never "the next
//   scheduled run".
// - "machine" is a local machine running droid, "Droid Computer" a managed
//   computer, and "computer" covers both.
// - Owners cannot change an automation's computer, execution template,
//   run-as identity, or owner after creating it. Where a different one is
//   the fix, the copy says to fork or recreate the automation: only
//   scheduled automations can be forked, so Slack and webhook copy says
//   recreate.

/**
 * Closing sentence for a missed-run outage that ended because the automation
 * ran again, shared by the legacy daemon catch-up report and the watchdog's
 * recovered outage so the two read the same.
 */
const MISSED_RUNS_RECOVERED_DETAIL =
  'The machine may have been asleep at the time, but is now running again.';

const DISPATCH_FAILED_DESCRIPTION =
  "Droid on this automation's machine hit an error while starting the run. If this keeps happening, update and restart droid on the machine.";

export const AUTOMATION_RUN_FAILURE_COPY: Record<
  AutomationRunFailureReason,
  AutomationFailureCopy
> = {
  // Pre-session: backend workflow
  workflow_start_failed: {
    label: 'Workflow start failed',
    description:
      'The run could not start because of an error before it reached a computer. The next run will try again; if this keeps happening, contact Factory support.',
    notifiesOwner: true,
  },
  computer_target_missing: {
    label: 'Computer target missing',
    description:
      'This automation has no Droid Computer or environment it can run on. To keep it running, fork or recreate it on a Droid Computer.',
    notifiesOwner: true,
  },
  template_provision_failed: {
    label: 'Environment provision failed',
    description:
      "A Droid Computer could not be set up from this automation's environment. The next run will try again; if this keeps happening, check the environment.",
    notifiesOwner: true,
  },
  workflow_failed: {
    label: 'Workflow failed',
    description:
      'The run stopped because of an unexpected error on our side. No action is needed; the next run will try again.',
    notifiesOwner: true,
  },
  computer_not_found: {
    label: 'Computer not found',
    description:
      'The Droid Computer this automation runs on could not be found. To keep it running, fork or recreate it on a different computer.',
    notifiesOwner: true,
  },
  computer_not_active: {
    label: 'Computer not active',
    description:
      'The Droid Computer this automation runs on is still being set up, is in an error state, or is offline. If it does not recover, fork or recreate the automation on a different computer.',
    notifiesOwner: true,
  },
  owner_inactive: {
    label: 'Owner inactive',
    description:
      "The owner of this automation's Droid Computer is no longer an active member of your organization. To keep it running, fork or recreate it on a different computer.",
    notifiesOwner: true,
  },
  computer_missing_external_id: {
    label: 'Droid Computer misconfigured',
    description:
      'The Droid Computer this automation runs on is not set up correctly. To keep it running, fork or recreate it on a different computer.',
    notifiesOwner: true,
  },
  sandbox_resume_failed: {
    label: 'Sandbox resume failed',
    description:
      'The Droid Computer could not be woken from its paused state. The next run will try again; if this keeps happening, fork or recreate the automation on a different computer.',
    notifiesOwner: true,
  },
  compute_limit_exceeded: {
    label: 'Compute limit exceeded',
    description:
      'Your organization reached its Droid Computer usage limit for this billing period, so the run could not start. An admin can allow compute overage or upgrade your plan; otherwise runs can start again once the limit resets.',
    notifiesOwner: true,
  },
  daemon_unresponsive: {
    label: 'Computer unresponsive',
    description:
      'Droid on the computer did not respond in time, even after waiting and retrying. The next run will try again; if this keeps happening, restart the computer, or fork or recreate the automation on a different computer.',
    notifiesOwner: true,
  },
  daemon_session_limit: {
    label: 'Computer at session limit',
    description:
      "Droid on the computer was already running as many sessions as it allows at once, so the run could not start. Archive sessions you no longer need on that computer, wait for running ones to finish, or raise its session limit in Droid's settings if it was lowered; idle sessions close on their own within 30 minutes. The next run will try again; if this keeps happening, run automations on this computer less often, or fork or recreate some on another computer.",
    notifiesOwner: true,
  },
  session_creation_failed: {
    label: 'Session creation failed',
    description:
      'A session could not be started on the computer. The next run will try again.',
    notifiesOwner: true,
  },
  before_run_script_failed: {
    label: 'Before-run script failed',
    description:
      'The script that prepares the computer before the session failed, so the session did not start. The next run will try again; if this keeps happening, contact Factory support.',
    notifiesOwner: true,
  },
  after_run_script_failed: {
    label: 'After-run script failed',
    description:
      "A script that runs on the computer at the end of the run failed, so the run's results may not have been published. The next run will try again; if this keeps happening, contact Factory support.",
    notifiesOwner: true,
  },
  region_mismatch: {
    label: 'Region mismatch',
    description:
      'The run was sent from a Factory region that does not serve this Droid Computer. This is a problem on our side; no action is needed.',
    notifiesOwner: true,
  },
  invalid_payload_regex: {
    label: 'Invalid payload regex',
    description:
      "This automation's webhook payload filter is not a valid pattern, so no request can match it. Edit the filter to resume runs.",
    notifiesOwner: true,
  },

  // Pre-session: local daemon dispatch
  dispatch_skipped: {
    label: 'Dispatch skipped',
    description:
      'The run was skipped because droid on this machine is signed out of Factory. Sign in to droid on the machine to resume runs.',
    notifiesOwner: false,
  },
  dispatch_failed: {
    label: 'Dispatch failed',
    description: DISPATCH_FAILED_DESCRIPTION,
    notifiesOwner: true,
  },
  dispatch_exception: {
    label: 'Dispatch exception',
    description: DISPATCH_FAILED_DESCRIPTION,
    notifiesOwner: true,
  },
  dispatch_timed_out: {
    label: 'Dispatch timed out',
    description:
      "Droid on this automation's machine took too long to start the run, usually because the machine was busy or had just woken up. The next run will try again.",
    notifiesOwner: true,
  },
  automation_files_missing: {
    label: 'Automation files missing',
    description:
      "This automation's files are missing or empty on its machine. Restore them or recreate the automation to resume runs.",
    notifiesOwner: true,
  },
  host_resources: {
    label: 'Machine out of resources',
    description:
      'The machine could not start the run because its disk is full or read-only, or it ran out of memory or other system resources. Free up disk space or memory, and make sure the disk is writable, so the next run can start.',
    notifiesOwner: true,
  },

  // In-session: reported by the owning daemon
  agent_error: {
    label: 'Agent error',
    description:
      "The agent hit an unexpected error before finishing. The next run will try again; if this keeps happening, open the run's session for details.",
    notifiesOwner: true,
  },
  // Never self-heals: the hook (or the oversized prompt) rejects every run
  // the same way until the owner changes it, so this triggers like
  // `provider_auth_failed` rather than riding the next digest.
  prompt_rejected_by_hook: {
    label: 'Prompt rejected by hook',
    description:
      "A hook on the run's computer rejected the prompt before the agent started, so the run did no work; the hook's message is in the run's details. Update or remove the hook so unattended runs are allowed. If no hook is configured, the prompt is too long for the model: shorten it or pick a model with a larger context window.",
    notifiesOwner: true,
  },
  model_timed_out: {
    label: 'Model timed out',
    description:
      'The AI model stopped responding before the run finished. The next run will try again; if this keeps happening, choose a different model.',
    notifiesOwner: true,
  },
  usage_limit_reached: {
    label: 'Usage limit reached',
    description:
      "The run's model requests were blocked because your plan's usage limit was reached, or because of a billing problem with your subscription. If this automation keeps hitting the limit, run it less often or upgrade your plan; if your subscription has lapsed, renew it. Runs resume once the limit resets, unless repeated failures have paused the automation. If this automation uses your own API key, the limit or billing problem is with your model provider instead.",
    notifiesOwner: true,
  },
  provider_auth_failed: {
    label: 'Provider auth failed',
    description:
      "The request to this automation's model was denied, for example because an API key was rejected or your organization does not allow the model. Update the key if you use your own, choose a different model, or ask an admin to allow this one.",
    notifiesOwner: true,
  },
  provider_rate_limited: {
    label: 'Provider rate limited',
    description:
      'The model provider is limiting how many requests it accepts. No action is needed; the next run will try again.',
    notifiesOwner: false,
  },
  // Deliberately triggering, unlike `provider_rate_limited`: an edge throttle
  // means too many concurrent sessions share this computer's egress IP, which
  // recurs every slot until the owner spreads the load — invisible is exactly
  // how the AUT-2354 incident ran 1,005 failed runs in one day.
  vercel_rate_limited: {
    label: 'Rate limited by Factory',
    description:
      "Factory limited this run's model requests because too many sessions on this computer were making requests at once. Fork or recreate some automations on another computer and pause or delete the originals, or run them less often.",
    notifiesOwner: true,
  },
  provider_error: {
    label: 'Provider error',
    description:
      'The request to the model provider failed, for example because of an outage, an overload, or a dropped connection. No action is needed; the next run will try again.',
    notifiesOwner: false,
  },
  network_error: {
    label: 'Network error',
    description:
      'The computer running this automation could not reach the model because of a network, DNS, or firewall problem. If this automation runs on your own machine, check its network, VPN, and firewall settings. On a Droid Computer no action is needed; the next run will try again.',
    notifiesOwner: true,
  },
  // Neither MCP failure recovers on its own: a disconnected integration needs
  // the owner to reconnect it, and a broken server command or invalid MCP
  // configuration needs the owner to fix it.
  mcp_auth_required: {
    label: 'MCP auth required',
    description: `An MCP integration this automation uses needs to be reconnected. ${MCP_AUTH_RECOVERY_DETAIL}`,
    notifiesOwner: true,
  },
  mcp_unavailable: {
    label: 'MCP unavailable',
    description:
      "An MCP integration enabled on this automation's computer failed to load, and the run produced no output. A broken server command or invalid MCP configuration does not fix itself: open a session on the computer and check its MCP settings, then retry the run.",
    notifiesOwner: true,
  },
  no_assistant_response: {
    label: 'No assistant response',
    description:
      'The run ended before the agent produced any output. The next run will try again.',
    notifiesOwner: true,
  },
  closed_before_completion: {
    label: 'Closed before completion',
    description:
      "The run stopped before the agent finished, for example because the run's droid process crashed or the run reached its time limit. The next run will try again.",
    notifiesOwner: true,
  },
  daemon_restarted: {
    label: 'Run interrupted',
    description:
      'Droid shut down or restarted on the computer (for example, to install an update) before the run finished. The next run will try again once droid is running.',
    notifiesOwner: true,
  },
  host_slept: {
    label: 'Host slept',
    description:
      'The machine went to sleep before the run finished. Keep the machine awake while this automation runs.',
    notifiesOwner: false,
  },
  session_closed_by_user: {
    label: 'Session closed by user',
    description:
      "The run's session was closed before the run finished. No action is needed.",
    notifiesOwner: false,
  },
  computer_paused: {
    label: 'Computer paused',
    description:
      'The Droid Computer was paused before the run finished. The next run will wake it and try again.',
    notifiesOwner: true,
  },
  run_never_completed: {
    label: 'Run never completed',
    description:
      'The run never reported that it finished, so it was marked as failed. The next run will try again.',
    notifiesOwner: true,
  },
  // Legacy daemon catch-up report; the backend watchdog owns missed-run
  // detection now and the failure route drops these before they alert.
  missed_schedule: {
    label: 'Missed schedule',
    description: `Scheduled runs were missed while the machine was unavailable. ${MISSED_RUNS_RECOVERED_DETAIL}`,
    notifiesOwner: false,
  },
  // Pre-session: chain dispatcher. Written only before the target's own run
  // path takes over, so it never describes the target's environment.
  chaining_failed: {
    label: 'Chaining failed',
    description:
      "Another automation's run ended and tried to start this one, but the handoff failed because of an unexpected error on our side. No action is needed; the next run of that automation will try again.",
    notifiesOwner: true,
  },
  // Shared-session delivery: the run is a message delivered into the
  // automation's target session, not a session of its own.
  target_session_unavailable: {
    label: 'Target session unavailable',
    description:
      'The session this automation delivers its runs to no longer exists or could not be reached. Choose a different target session, or create a new automation without a target so each run starts its own session.',
    notifiesOwner: true,
  },
  target_session_moved: {
    label: 'Target session moved',
    description:
      'The session this automation delivers its runs to is now on a different computer, so the run could not be delivered. Update the automation to target the session where it is now, or choose a different target session.',
    notifiesOwner: true,
  },
  target_session_retargeted: {
    label: 'Target session changed',
    description:
      'The automation was pointed at a different session after this run started, so the run was not delivered to the previous one. No action is needed; the next run goes to the new session.',
    notifiesOwner: false,
  },
  target_session_delivery_failed: {
    label: 'Delivery to session failed',
    description:
      'The run could not be delivered to the target session. The next run will try again; if this keeps happening, check that the session is still open on its computer.',
    notifiesOwner: true,
  },
  delivery_interrupted: {
    label: 'Delivery interrupted',
    description:
      'The run was handed off to the target session, but the delivery never confirmed, so it was marked as failed. The next run will try again.',
    notifiesOwner: false,
  },
  shared_session_delivery_disabled: {
    label: 'Delivery to session turned off',
    description:
      'Delivering runs to a session is turned off for this organization, so the run was skipped.',
    notifiesOwner: false,
  },
  cancelled: {
    label: 'Cancelled',
    description:
      'The automation was deleted while this run was in progress, so the run was stopped. No action is needed.',
    notifiesOwner: false,
  },
};

/**
 * Failure detail recorded with `shared_session_delivery_disabled` by both the
 * backend (remote runs) and the daemon (local runs).
 */
export const SHARED_SESSION_DELIVERY_DISABLED_DETAIL =
  'Shared-session automations are not enabled for this organization.';

/**
 * Copy for the platform state transitions surfaced in Run Alerts and alert
 * emails. These produce no run record, so this is the only explanation the
 * owner gets. Keyed by the event's reason code because the reason, not the
 * event type, is what distinguishes them.
 */
export const AUTOMATION_LIFECYCLE_EVENT_COPY: Record<
  | AutomationPausedReason
  | AutomationDegradedReason
  | AutomationOwnerFacingSkippedReason,
  AutomationReasonCopy
> = {
  [AutomationPausedReason.ConsecutiveFailures]: {
    label: 'Paused: consecutive failures',
    description:
      'This automation was paused because several runs in a row failed. Check the latest failed run, fix the cause, then resume the automation.',
  },
  [AutomationPausedReason.InvalidPayloadRegex]: {
    label: 'Paused: invalid payload filter',
    description:
      'This automation was paused because its webhook payload filter is not a valid pattern, so no delivery could match it. Edit the payload filter, then resume the automation.',
  },
  [AutomationPausedReason.ComputerDeleted]: {
    label: 'Paused: computer deleted',
    description:
      'This automation was paused because its Droid Computer no longer exists. To keep it running, fork or recreate it on a different computer.',
  },
  [AutomationPausedReason.ComputerOverCapacity]: {
    label: 'Paused: computer over capacity',
    description: `This automation was paused because its Droid Computer has more automations than it can run reliably (at most ${MAX_AUTOMATIONS_PER_COMPUTER} per computer, and ${MAX_AUTOMATIONS_PER_CRON_MINUTE} scheduled for the same minute). Delete other automations on this computer (paused ones still count toward the limit of ${MAX_AUTOMATIONS_PER_COMPUTER}), or change when it runs if it is a scheduled automation, then resume it. You can also fork or recreate it on a different computer.`,
  },
  [AutomationPausedReason.ComputerDiskFull]: {
    label: 'Paused: computer disk full',
    description:
      "This automation was paused because its Droid Computer ran out of disk space, and the computer's other automations were paused too. Free up space on the computer, then resume each automation.",
  },
  [AutomationPausedReason.ManagedComputersDisabled]: {
    label: 'Paused: managed computers disabled',
    description:
      'This automation was paused because Droid Computers are not available to your organization or account. Ask an admin to check the Droid Computer settings and your plan, then resume the automation.',
  },
  [AutomationPausedReason.OwnerInactive]: {
    label: 'Paused: owner inactive',
    description:
      "This automation was paused because its owner, or the owner of its Droid Computer, is no longer an active member of your organization. To keep it running, fork or recreate it (on a different computer if the computer's owner left), or resume it once the member is active again.",
  },
  // Read only after the org is reactivated (nobody can sign in before), so
  // the CTA is the resume itself.
  [AutomationPausedReason.OrgDeactivated]: {
    label: 'Paused: org deactivated',
    description:
      'This automation was paused because your organization was deactivated. Once the organization is reactivated, resume the automation.',
  },
  [AutomationPausedReason.MissedRuns]: {
    label: 'Paused: missed runs',
    description: `This automation was paused because its scheduled runs have not happened for ${MISSED_RUN_AUTO_PAUSE_DAYS} days. Make sure the machine is awake, online, and running droid, then resume the automation.`,
  },
  [AutomationPausedReason.WorkstreamInactive]: {
    label: 'Paused: linked to a workstream',
    description:
      'This automation was paused because it is linked to a Software Factory workstream. It will not run again. Delete it, or create a new automation that is not linked to a workstream.',
  },
  [AutomationPausedReason.WorkstreamArchived]: {
    label: 'Paused: workstream archived',
    description:
      'This automation was paused because the workstream it belongs to was archived. Unarchiving the workstream resumes it. To keep it running while the workstream stays archived, resume it.',
  },
  [AutomationPausedReason.TargetSessionUnavailable]: {
    label: 'Paused: target session unavailable',
    description:
      "This automation was paused because the session it delivers its runs to no longer exists, could not be reached, or is no longer on this automation's computer, so every run would fail the same way. Choose a different target session, then resume the automation.",
  },
  [AutomationDegradedReason.RetryFailed]: {
    label: 'Retry failed',
    description:
      'A retried run failed again, so this automation was marked degraded. It keeps running; if failures continue, check the machine it runs on.',
  },
  [AutomationDegradedReason.InitialRunFailed]: {
    label: 'Initial run failed',
    description:
      "This automation's first run failed, so it was marked degraded. It keeps running; if failures continue, check the machine it runs on.",
  },
  // Recorded instead of a failed run, from any trigger: a chained start also
  // shows which automation tried to start this one.
  [AutomationSkippedReason.ComputerOffline]: {
    label: 'Computer offline',
    description:
      'A run was skipped because the self-hosted computer this automation runs on was offline. Factory cannot wake a self-hosted computer, so runs start again once it is back online. Open Factory on that computer and check that Remote Control is turned on, or run droid daemon --remote-control on that computer.',
  },
  [AutomationSkippedReason.OwnedByAnotherHost]: {
    label: 'Copy on another machine',
    description:
      "Another machine also has this automation's files. A local automation runs on one machine only, so that machine does not run it, and Factory ignores its run reports. If it runs an older version of droid, update droid there so it stops running the automation. To run the automation on that machine instead, delete it and create it again there.",
  },
  // Chain skips: another automation finished and would have started this
  // one, but the platform chose not to. Never a failure of this automation.
  [AutomationSkippedReason.ChainTargetDeleted]: {
    label: 'Target deleted',
    description:
      "Another automation's run ended and tried to start this one, but this automation had been deleted. To keep running it after that automation, recreate it as a chained automation and pick that automation under Triggered by.",
  },
  [AutomationSkippedReason.ChainTargetPaused]: {
    label: 'Target paused',
    description:
      "Another automation's run ended and tried to start this one, but this automation is paused. Resume it to let chained starts run again.",
  },
  [AutomationSkippedReason.ChainTargetSetupIncomplete]: {
    label: 'Setup not finished',
    description:
      "Another automation's run ended and tried to start this one, but this automation's setup had not finished. Chained starts run once setup completes; if setup stopped, open the setup session to finish it.",
  },
  [AutomationSkippedReason.ChainTargetWorkstreamInactive]: {
    label: 'Workstream inactive',
    description:
      "Another automation's run ended and tried to start this one, but this automation belongs to a workstream that was archived, or is linked to a Software Factory workstream, so it did not start. Unarchive the workstream to resume it, or resume this automation to keep it running while the workstream stays archived. A Software Factory automation cannot run again, so delete it.",
  },
  [AutomationSkippedReason.ChainRunInProgress]: {
    label: 'Run in progress',
    description:
      "Another automation's run ended and tried to start this one, but a run was already in progress, so this start was skipped. Chained starts now run alongside a run in progress; if a self-hosted computer still skips them, update droid on it.",
  },
  [AutomationSkippedReason.ChainTargetInvalid]: {
    label: 'Target invalid',
    description:
      "Another automation's run ended and tried to start this one, but this automation can no longer be started by another automation: its trigger changed, it has a different owner, or it no longer runs on a Droid Computer, an environment, or the organization default. Recreate it as a chained automation to resume chained starts.",
  },
  [AutomationSkippedReason.ChainAutomationsApiDisabled]: {
    label: 'Automations API disabled',
    description:
      "Another automation's run ended and tried to start this one, but automations are disabled for your organization. Ask an admin to enable them.",
  },
  [AutomationSkippedReason.ChainTemplateExecutionDisabled]: {
    label: 'Environment runs disabled',
    description:
      "Another automation's run ended and tried to start this one, but running automations on an environment is disabled for your organization. Ask an admin to enable it, or recreate this automation on a Droid Computer.",
  },
  [AutomationSkippedReason.ChainDaemonIncompatible]: {
    label: 'Computer needs update',
    description:
      "Another automation's run ended and tried to start this one, but droid on the self-hosted computer it runs on is too old to start a chained run. Update droid on that computer to resume chained starts.",
  },
  [AutomationSkippedReason.ChainOrgDefaultUnavailable]: {
    label: 'Organization default unavailable',
    description:
      "Another automation's run ended and tried to start this one, but your organization's default computer and service account could not take the run: the feature or plan is off for your organization, every machine in the delegation pool was busy or none was ready, the default's service account or environment is unavailable or the account lacks access to a repository in that environment, or your organization's compute settings or Droid Computer usage limit prevented a machine from starting. Chained starts resume once that changes; a Manager can check Settings → Delegations, and an admin the compute settings.",
  },
  [AutomationSkippedReason.ChainServiceAccountUnavailable]: {
    label: 'Service account unavailable',
    description:
      "Another automation's run ended and tried to start this one, but the service account it runs as could not take the run: the account is inactive or no longer entitled, its computer or environment is unavailable or busy, it lacks access to a repository in that environment, or Slack automations in your organization run only as a service account and this one still runs as the member who created it. Chained starts resume once that changes; check the automation's service account and target, or recreate it on your organization's default.",
  },
};

/**
 * Reason-agnostic Degraded copy for the Active -> Degraded edge observed by
 * the file sync, which sees the status flip but not which
 * `AutomationDegradedReason` the daemon recorded. Also the fallback for a
 * `degraded` event that arrives without a reason.
 */
export const AUTOMATION_DEGRADED_TRANSITION_COPY: AutomationReasonCopy = {
  label: 'Marked as degraded',
  description:
    "A run on this automation's machine failed, so it was marked degraded. It keeps running; if failures continue, check the machine it runs on.",
};

/**
 * Copy for the delivery-specific reasons an inbound webhook request or Slack
 * message did not start a run. A delivery's `failureReason` may instead be a
 * run failure reason, which reads from {@link AUTOMATION_RUN_FAILURE_COPY};
 * a code in both tables reads from this one.
 */
export const AUTOMATION_DELIVERY_REASON_COPY: Record<
  AutomationDeliveryReason,
  AutomationReasonCopy
> = {
  // Webhook deliveries
  feature_disabled: {
    label: 'Feature disabled',
    description:
      'Webhook automations are not enabled for your organization, so this request did not start a run. Contact Factory support if you expected them to be on.',
  },
  automation_paused: {
    label: 'Automation paused',
    description:
      'This automation was paused when the request arrived, so no run started. Resume the automation to run on new requests.',
  },
  run_in_progress: {
    label: 'Run in progress',
    description:
      'Another run of this automation was still in progress, so this request was dropped rather than queued. Requests are no longer dropped for this reason: each one starts its own run.',
  },
  computer_over_capacity: {
    label: 'Computer over capacity',
    description: `This automation was paused because its Droid Computer has more automations than it can run reliably (at most ${MAX_AUTOMATIONS_PER_COMPUTER} per computer), so this request did not start a run. Delete other automations on this computer (paused ones still count toward the limit of ${MAX_AUTOMATIONS_PER_COMPUTER}), then resume it, or recreate it on a different computer.`,
  },
  execution_not_entitled: {
    label: 'Execution not entitled',
    description:
      'This request did not start a run because environment execution was unavailable for the linked Software Factory workstream.',
  },
  dispatch_exception: {
    label: 'Dispatch exception',
    description:
      'An unexpected error on our side stopped this request from starting a run. Send the request again; if this keeps happening, contact Factory support.',
  },

  // Webhook and Slack deliveries
  org_deactivated: {
    label: 'Org deactivated',
    description:
      'Your organization was deactivated, so this automation was paused and did not start a run. Once the organization is reactivated, resume the automation.',
  },
  owner_inactive: {
    label: 'Owner inactive',
    description:
      "This automation's owner, or the account it runs as, is no longer active in your organization, so it did not run. To keep it running, fork or recreate it, or restore their access.",
  },
  workstream_inactive: {
    label: 'Workstream inactive',
    description:
      'This automation belongs to a workstream that was archived, or is linked to a Software Factory workstream, so it did not start a run. Unarchive the workstream to resume it, or resume the automation to keep it running while the workstream stays archived. A Software Factory automation cannot run again, so delete it.',
  },
  [AutomationSkippedReason.ComputerOffline]: {
    label: 'Computer offline',
    description:
      'The self-hosted computer this automation runs on was offline, so it did not start a run. Factory cannot wake a self-hosted computer. Open Factory on that computer and check that Remote Control is turned on, or run droid daemon --remote-control on that computer.',
  },

  // Slack trigger filters and the duplicate-delivery guard
  message_from_bot: {
    label: 'Message from bot',
    description:
      'This automation does not run on messages from bots, and this message came from a bot. Add "Bot messages" to "Trigger on" if bot messages should start a run.',
  },
  message_from_human: {
    label: 'Message from human',
    description:
      'This automation does not run on messages from people, and this message came from a person. Add "User messages" to "Trigger on" if messages from people should start a run.',
  },
  excluded_keyword: {
    label: 'Excluded keyword',
    description:
      "The message contained one of this automation's excluded keywords, so it was ignored. Edit the excluded keywords if messages like this should start a run.",
  },
  excluded_author: {
    label: 'Excluded author',
    description:
      'The message was posted by a sender this automation excludes, so it was ignored. Edit the excluded senders if messages like this should start a run.',
  },
  keyword_not_matched: {
    label: 'Keyword not matched',
    description:
      "The message did not contain any of this automation's keywords, so it was ignored. Edit the keywords if messages like this should start a run.",
  },
  mentions_bot: {
    label: 'Mentions Factory',
    description:
      'The message @mentioned Factory, so it was answered as a delegation in its thread instead of starting a run. Post without the mention if messages like this should start a run.',
  },
  bot_already_replied: {
    label: 'Bot already replied',
    description:
      "Factory had already replied in this message's thread, so this repeat delivery from Slack was ignored to avoid a duplicate run.",
  },
  queue_already_admitted: {
    label: 'Run already admitted',
    description:
      'A run for this message had already been admitted, so this repeat delivery from Slack was ignored to avoid a duplicate run.',
  },
  already_ran_on_message: {
    label: 'Already ran on this message',
    description:
      'This automation had already started on this message, from the message itself or an earlier reaction, so this one was ignored. Each message starts at most one run of an automation, however many people react.',
  },
  reacted_message_unavailable: {
    label: 'Reacted message unavailable',
    description:
      'Factory could not read the message that was reacted to, so the run did not start. React again to retry; if this keeps happening, check that the Factory app is still in this channel.',
  },

  // Slack dispatch refusals before any session exists
  run_thread_create_failed: {
    label: 'Run thread create failed',
    description:
      'This message matched more than one automation, and Factory could not start the separate Slack thread this run needed, so the run did not start. If this keeps happening, check that the Factory app can still post in this channel.',
  },
  sa_entitlement_unavailable: {
    label: 'Service account entitlement unavailable',
    description:
      'Factory could not confirm that your organization can use service accounts, which require an Enterprise plan, so the run did not start. The next message will try again; without an Enterprise plan, recreate the automation to run as yourself.',
  },
  sa_lookup_failed: {
    label: 'Service account lookup failed',
    description:
      'Factory could not load the service account this automation runs as. The next message will try again; if this keeps happening, contact Factory support.',
  },
  sa_not_found: {
    label: 'Service account not found',
    description:
      'The service account this automation runs as no longer exists, so the run did not start. Recreate the automation to keep it running.',
  },
  sa_inactive: {
    label: 'Service account inactive',
    description:
      "The service account this automation runs as is inactive or deleted, so the run did not start. Ask an admin to reactivate it if it is inactive, or recreate the automation. For an automation on your organization's default, a Manager can also choose another service account in Settings → Delegations.",
  },
  sa_list_computers_failed: {
    label: 'Service account list computers failed',
    description:
      'Factory could not load the Droid Computers of the service account this automation runs as. The next message will try again.',
  },
  sa_no_computers: {
    label: 'Service account no computers',
    description:
      'The service account this automation runs as has no Droid Computers, so the run did not start. Recreate the automation on a different computer to keep it running.',
  },
  sa_computer_not_found: {
    label: 'Service account computer not found',
    description:
      "This automation's Droid Computer no longer exists or no longer belongs to the service account it runs as, so the run did not start. Recreate the automation on a different computer to keep it running.",
  },
  sa_computer_busy: {
    label: 'Service account computer busy',
    description:
      'The Droid Computer this automation runs on was already running as many sessions as it allows, so the run did not start. Runs start again once one of them finishes; the next message will try again.',
  },
  sa_computer_unavailable: {
    label: 'Service account computer unavailable',
    description:
      'The Droid Computer this automation runs on is offline or paused, so the run did not start. Runs start again once it is back; the next message will try again.',
  },
  sa_environment_missing: {
    label: 'Automation environment missing',
    description:
      'The environment this automation runs on is missing or has no ready build yet, so the run did not start. Recreate the automation on another environment, or wait for its build to finish; runs start again once it is ready.',
  },
  sa_environment_repository_access_required: {
    label: 'Service account lacks repository access',
    description:
      "The service account this automation runs as cannot access every repository in the automation's environment, so the run did not start. Give the account access to those repositories, or recreate the automation on another environment or service account.",
  },
  queue_expired: {
    label: 'Queue wait expired',
    description:
      'Every machine stayed busy for as long as a run may wait in line, so this run was dropped. The next message will try again.',
  },
  queue_cancelled: {
    label: 'Queued run cancelled',
    description:
      'Someone cancelled this run from Slack while it was waiting in line for a machine, so it did not start.',
  },
  queue_failed: {
    label: 'Queued run failed to start',
    description:
      'A machine freed up for this run, but the run could not start on it. The next message will try again.',
  },
  sa_required: {
    label: 'Service account required',
    description:
      "Slack automations in your organization run only as a service account, so they never post with a member's own access. This one runs as the member who created it, so the run did not start. Recreate it on your organization's default or as a service account to keep it running.",
  },
  user_not_found: {
    label: 'User not found',
    description:
      'The owner of this automation could not be found in your organization, so the run did not start. Recreate the automation to keep it running.',
  },
  workspaces_disabled: {
    label: 'Workspaces disabled',
    description:
      'This automation runs in a workspace, but workspaces are turned off for your organization. Recreate the automation on a Droid Computer instead.',
  },
  workspace_not_found: {
    label: 'Workspace not found',
    description:
      'The workspace this automation runs in no longer exists. Recreate the automation on a Droid Computer instead.',
  },
  no_target_configured: {
    label: 'No target configured',
    description:
      'This automation has no Droid Computer to run on. Recreate it on a Droid Computer to keep it running.',
  },

  // Dispatch refusals of an automation on the organization default
  org_default_unavailable: {
    label: 'Organization default unavailable',
    description:
      "This automation runs on your organization's default computer and service account, which your organization can't use right now: the feature is turned off or the plan no longer includes delegations. The run did not start; runs start again once that changes.",
  },
  pool_at_capacity: {
    label: 'Pool at capacity',
    description:
      "Every machine in your organization's delegation pool was busy, so the run did not start. Runs start again once a machine frees up; a Manager can raise the pool's capacity in Settings → Delegations.",
  },
  pool_no_computers: {
    label: 'Pool has no machines',
    description:
      "Your organization's delegation pool had no machine ready to run on, so the run did not start. A machine may still be starting; otherwise a Manager can add one in Settings → Delegations.",
  },
  environment_missing: {
    label: 'Environment missing',
    description:
      "The environment your organization's delegations run on is missing or has no ready build yet, so the run did not start. A Manager can choose an environment in Settings → Delegations; runs start again once it is ready.",
  },
  sa_repository_access_required: {
    label: 'Service account lacks repository access',
    description:
      "The service account your organization's delegations run as cannot access every repository in the delegation environment, so the run did not start. A Manager can fix the environment or the account in Settings → Delegations.",
  },
  compute_disallowed: {
    label: 'Compute not allowed',
    description:
      "Your organization's settings or its Droid Computer usage limit prevented Factory from starting a machine, so the run did not start. An admin can review compute settings; runs start again once that changes or the limit resets.",
  },
};

/**
 * Copy for a webhook delivery outcome, read when the delivery carries no
 * `failureReason`. Filtered, deduped, and capped deliveries never carry one:
 * the status is the whole reason.
 */
export const AUTOMATION_WEBHOOK_DELIVERY_STATUS_COPY: Record<
  AutomationWebhookDeliveryStatus,
  AutomationReasonCopy
> = {
  [AutomationWebhookDeliveryStatus.Dispatched]: {
    label: 'Dispatched',
    description: 'This request started a run.',
  },
  [AutomationWebhookDeliveryStatus.Filtered]: {
    label: 'Filtered',
    description:
      "The request body did not match this automation's payload filter, so it was ignored. Edit the filter if requests like this should start a run.",
  },
  // The dedup window lives in the receiver; the copy stays vague on purpose
  // so tuning it never makes this sentence wrong.
  [AutomationWebhookDeliveryStatus.Deduped]: {
    label: 'Deduped',
    description:
      'A request with the same body arrived within the last few minutes, so this one was treated as a repeat and ignored.',
  },
  [AutomationWebhookDeliveryStatus.Capped]: {
    label: 'Capped',
    // The limit is per automation and editable, so the copy names no number:
    // the current setting may differ from the one this delivery hit.
    description:
      'This automation already tried to start as many runs from webhook requests this hour as its runs-per-hour limit allows, so this request was ignored. Requests can start runs again at the top of the next UTC hour.',
  },
  [AutomationWebhookDeliveryStatus.Skipped]: {
    label: 'Skipped',
    description: 'This request did not start a run.',
  },
  [AutomationWebhookDeliveryStatus.Failed]: {
    label: 'Failed',
    description: 'An error stopped this request from starting a run.',
  },
};

/**
 * Copy for a Slack delivery outcome, read when the delivery carries no
 * `failureReason`. Every non-dispatched Slack delivery records one today, so
 * past `Dispatched` these are fallbacks for rows written without it.
 */
export const AUTOMATION_SLACK_DELIVERY_STATUS_COPY: Record<
  AutomationSlackDeliveryStatus,
  AutomationReasonCopy
> = {
  [AutomationSlackDeliveryStatus.Dispatched]: {
    label: 'Dispatched',
    description: 'This message started a run.',
  },
  [AutomationSlackDeliveryStatus.Filtered]: {
    label: 'Filtered',
    description:
      "The message did not match this automation's trigger filters, so it was ignored. Edit the filters if messages like this should start a run.",
  },
  [AutomationSlackDeliveryStatus.Deduped]: {
    label: 'Deduped',
    description:
      'Slack delivered this message again after Factory had already handled it, so the repeat was ignored to avoid a duplicate run.',
  },
  [AutomationSlackDeliveryStatus.Skipped]: {
    label: 'Skipped',
    description: 'This message did not start a run.',
  },
  [AutomationSlackDeliveryStatus.Failed]: {
    label: 'Failed',
    description: 'An error stopped this message from starting a run.',
  },
  [AutomationSlackDeliveryStatus.Queued]: {
    label: 'Queued',
    description:
      'Every machine was busy, so this run is waiting in line and starts as soon as one frees up.',
  },
};

/**
 * Copy for a missed-run outage (backend watchdog), keyed by its state: `open`
 * while scheduled runs are still not happening, otherwise why it closed. The
 * description follows a sentence naming the missed window, which only the
 * renderer can format (the email and the in-app table spell timestamps
 * differently).
 */
export const AUTOMATION_MISSED_RUN_OUTAGE_COPY: Record<
  'open' | AutomationMissedRunClosedReason,
  AutomationReasonCopy
> = {
  open: {
    label: 'Missed runs',
    description: `The machine may be asleep, offline, or not running droid. Make sure it is awake and online; runs resume automatically once it is back. After ${MISSED_RUN_AUTO_PAUSE_DAYS} days of missed runs, the automation is paused.`,
  },
  recovered: {
    label: 'Missed runs (recovered)',
    description: MISSED_RUNS_RECOVERED_DETAIL,
  },
  paused: {
    label: 'Missed runs (paused)',
    description:
      'The automation was then paused, so no more runs are expected until it is resumed.',
  },
  deleted: {
    label: 'Missed runs (deleted)',
    description:
      'The automation was then deleted, so no more runs are expected.',
  },
  schedule_changed: {
    label: 'Missed runs (schedule changed)',
    description:
      "The automation's schedule then changed, so runs are now checked against the new schedule.",
  },
};
