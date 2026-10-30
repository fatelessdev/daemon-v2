import {
  SoftwareFactoryChangeStatus,
  SoftwareFactoryCreationStage,
  SoftwareFactoryCreationStatus,
  SoftwareFactoryCreationStep,
} from '@factory/common/api/software-factory';

/** Maximum `### Run:` entries kept per stage memory file before pruning. */
export const MAX_RUN_ENTRIES = 5;

/**
 * Most bytes one `memory-read` prints, footer included. Tool results over
 * 32 KiB lose their middle, so the output stops well short of that; an item
 * too large to fit alone prints cut, and the footer says how much was cut.
 */
export const MAX_MEMORY_READ_BYTES = 24 * 1024;

/** First-line bytes a durable note shows on its `memory-read` index line. */
export const MAX_NOTE_SUMMARY_BYTES = 160;

/** First-line bytes an older run entry shows on its `memory-read` index line. */
export const MAX_ENTRY_SUMMARY_BYTES = 120;

/** Most bytes a new durable note may hold; notes already written keep theirs. */
export const MAX_NOTE_BYTES = 2048;

/** Most bytes a new run entry's body may hold; entries already written keep theirs. */
export const MAX_RUN_ENTRY_BYTES = 4096;

/** Most bytes `memory-append --notes` may write as the Notes preamble, which every index prints first. */
export const MAX_NOTES_PREAMBLE_BYTES = 8 * 1024;

/**
 * How a merged change's result opens: `Merged <url>`. The steward sweep and
 * `markChangeMerged` write it, and a change closed by a sweep running a
 * template that predates close reasons is known to be merged by it alone,
 * so every reader of that legacy close shares this marker.
 */
export const MERGED_RESULT_PREFIX = 'Merged ';

/** File under the Software Factory home used to wake local lifecycle reconciliation. */
export const WORKSTREAMS_CHANGED_FILE = 'workstreams.changed';

/**
 * Steward retry backoff. A pass that only reran a check (or failed outright)
 * against a PR whose fingerprint has not changed since is a retry; the guard
 * makes the sweep wait `BASE * 2^(retries - 1)` before enqueuing another, and
 * refuses altogether once `MAX` retries have run on the same fingerprint.
 * Later passes that see a new fingerprint start the count over.
 */
export const STEWARD_RETRY_BACKOFF_BASE_MS = 30 * 60 * 1000;
export const STEWARD_RETRY_MAX_ATTEMPTS = 4;
/**
 * How many recent steward passes the guard reads to count consecutive retries.
 * Only passes at the head of the list with the same fingerprint count, so the
 * window needs to cover MAX plus a little slack; more is wasted transfer.
 */
export const STEWARD_GUARD_HISTORY_LIMIT = STEWARD_RETRY_MAX_ATTEMPTS + 2;

/** Static-site directory inside a workstream directory. */
export const DASHBOARD_DIR = 'dashboard';

/** Snapshot the published dashboard page fetches to render itself. */
export const DASHBOARD_SNAPSHOT_FILE = 'dashboard-data.json';

/**
 * Retained copies of a workstream's template-authored files (`skills/`,
 * `scripts/`), one subdirectory per version, inside the workstream directory.
 * Sits outside the portable roots so it is never published or hydrated.
 */
export const SKILLS_HISTORY_DIR = 'skills-history';

/** Per-version metadata file inside a `SKILLS_HISTORY_DIR` entry. */
export const SKILLS_HISTORY_MANIFEST_FILE = 'manifest.json';

/** Journal step and status each `creation-stage` report moves the draft to. */
export const CREATION_STAGE_TARGETS: Record<
  SoftwareFactoryCreationStage,
  {
    step: SoftwareFactoryCreationStep;
    status: SoftwareFactoryCreationStatus;
    message: string;
  }
> = {
  [SoftwareFactoryCreationStage.Building]: {
    step: SoftwareFactoryCreationStep.Intake,
    status: SoftwareFactoryCreationStatus.Building,
    message: 'Building stage skills and automations',
  },
  [SoftwareFactoryCreationStage.Intake]: {
    step: SoftwareFactoryCreationStep.Intake,
    status: SoftwareFactoryCreationStatus.Running,
    message: 'Running the intake test run',
  },
  [SoftwareFactoryCreationStage.Triage]: {
    step: SoftwareFactoryCreationStep.Triage,
    status: SoftwareFactoryCreationStatus.Running,
    message: 'Running the triage test run',
  },
  [SoftwareFactoryCreationStage.Worker]: {
    step: SoftwareFactoryCreationStep.Worker,
    status: SoftwareFactoryCreationStatus.Running,
    message: 'Running the investigation test run',
  },
  [SoftwareFactoryCreationStage.Review]: {
    step: SoftwareFactoryCreationStep.Specification,
    status: SoftwareFactoryCreationStatus.AwaitingConfirmation,
    message:
      'Review the test run, then choose autonomy and whether to activate',
  },
  [SoftwareFactoryCreationStage.Activation]: {
    step: SoftwareFactoryCreationStep.Activation,
    status: SoftwareFactoryCreationStatus.AwaitingConfirmation,
    message: 'Test run approved; ready to activate',
  },
};

/**
 * Changes that hold a slot under `taskLimit`: accepted and still moving.
 * `implemented` (PR open) is counted under `prLimit` instead, so a backlog of
 * PRs waiting on review does not also starve triage. `failed` is finished
 * until a human retries it (which sets it back to `pending`); counting it
 * would let ignored failures hold slots forever and quietly stop triage.
 */
export const OPEN_CHANGE_STATUSES = [
  SoftwareFactoryChangeStatus.Pending,
  SoftwareFactoryChangeStatus.InProgress,
  SoftwareFactoryChangeStatus.InReview,
] as const;
