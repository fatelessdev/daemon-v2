import {
  SoftwareFactoryCreationStep,
  SoftwareFactoryWorkstreamStage,
} from './enums';

export const SOFTWARE_FACTORY_CREATION_INTRO =
  'Workstreams are a powerful new way to automate large dynamic chunks of work\n\nWhat is your goal for this workstream?';

/** Immutable checkpoint identity and finite journal size for one creation. */
export const SOFTWARE_FACTORY_CREATION_EVENT_TITLE =
  'Workstream creation progress';
export const SOFTWARE_FACTORY_CREATION_MAX_REVISIONS = 256;
export const SOFTWARE_FACTORY_CREATION_REVIEW_MAX_ARTIFACTS = 20;
/** Keeps a test-run specification inside one journal event's detail. */
export const SOFTWARE_FACTORY_CREATION_SPECIFICATION_MAX_CHARS = 20000;
export const SOFTWARE_FACTORY_CREATION_STEPS = [
  SoftwareFactoryCreationStep.Integrations,
  SoftwareFactoryCreationStep.Intake,
  SoftwareFactoryCreationStep.Signals,
  SoftwareFactoryCreationStep.Triage,
  SoftwareFactoryCreationStep.Changes,
  SoftwareFactoryCreationStep.Worker,
  SoftwareFactoryCreationStep.Implementation,
  SoftwareFactoryCreationStep.Steward,
  SoftwareFactoryCreationStep.Dashboard,
  SoftwareFactoryCreationStep.Specification,
  SoftwareFactoryCreationStep.Autonomy,
  SoftwareFactoryCreationStep.Activation,
] as const;

/** Display-only plan shared by the initial view and recorded draft progress. */
export const SOFTWARE_FACTORY_CREATION_UPCOMING_STEPS: readonly {
  id: SoftwareFactoryCreationStep | 'automations' | 'workflow';
  message: string;
  before: SoftwareFactoryCreationStep;
}[] = [
  {
    id: SoftwareFactoryCreationStep.Integrations,
    message: 'Confirm input sources',
    before: SoftwareFactoryCreationStep.Integrations,
  },
  {
    id: 'automations',
    message: 'Build the automations',
    before: SoftwareFactoryCreationStep.Intake,
  },
  {
    id: 'workflow',
    message: 'Make a test run',
    before: SoftwareFactoryCreationStep.Intake,
  },
  {
    id: SoftwareFactoryCreationStep.Activation,
    message: 'Choose autonomy and activate',
    before: SoftwareFactoryCreationStep.Activation,
  },
];

export const SOFTWARE_FACTORY_PORTABLE_MAX_FILE_COUNT = 200;
export const SOFTWARE_FACTORY_PORTABLE_MAX_FILE_BYTES = 512 * 1024;
export const SOFTWARE_FACTORY_PORTABLE_MAX_TOTAL_BYTES = 2 * 1024 * 1024;
/**
 * Each publish can carry both the current and merge-base snapshots. Keeping
 * each serialized file list at 2 MiB leaves room for the second snapshot and
 * request metadata below Vercel Functions' 4.5 MB request-body limit.
 */
export const SOFTWARE_FACTORY_PORTABLE_MAX_SERIALIZED_SNAPSHOT_BYTES =
  2 * 1024 * 1024;
/**
 * `code` of the error a content publish answers when the portable state is
 * over one of the limits above. Retrying cannot help until the files shrink,
 * so the error names the largest of them.
 */
export const SOFTWARE_FACTORY_PORTABLE_STATE_TOO_LARGE_CODE =
  'portable_state_too_large';
/** How many of the largest files a too-large error names. */
export const SOFTWARE_FACTORY_PORTABLE_STATE_TOO_LARGE_MAX_PATHS = 10;
/** Open changes, awaiting specs, or open PRs a workstream may hold at once. */
export const SOFTWARE_FACTORY_WORKSTREAM_OPEN_WORK_LIMIT_MAX = 10_000;
export const SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_COUNT = 50;
export const SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_BYTES = 2 * 1024 * 1024;
export const SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_BASE64_BYTES =
  4 * Math.ceil(SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_BYTES / 3);
export const SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_REQUEST_BYTES =
  SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_BASE64_BYTES + 8 * 1024;
/** One attachment downloads from this path followed by `/<attachmentId>`. */
export const SOFTWARE_FACTORY_SIGNAL_ATTACHMENTS_ENDPOINT =
  '/api/v1/software-factory/signal-attachments';
export const SOFTWARE_FACTORY_SNAPSHOT_TOKEN_HEADER =
  'x-factory-sf-snapshot-token';
/**
 * Sent as `true` by a content publish whose client installs the published
 * result over the files it sent. The backend collects expired memory
 * retirement records only for such a publisher. A request header rather than
 * a body field because the publish body schema is strict, so an older backend
 * would reject the field instead of ignoring it.
 */
export const SOFTWARE_FACTORY_INSTALLS_PUBLISHED_HEADER =
  'x-factory-sf-installs-published';
/**
 * Portable directories a template regeneration owns. These are authored from
 * the builtin creation template, so a regeneration is authoritative over them
 * and overwrites divergence instead of failing the publish. `memory/` is
 * deliberately absent: it is agent-accumulated, has its own merge semantics,
 * and no template run may claim authority over it.
 */
export const SOFTWARE_FACTORY_TEMPLATE_AUTHORED_PREFIXES = [
  'skills/',
  'scripts/',
] as const;

/**
 * Generations of template-authored files retained per workstream so a bad
 * regeneration has somewhere to roll back to. Bounded because every retained
 * generation is stored content, not a digest.
 */
export const SOFTWARE_FACTORY_CONTENT_HISTORY_DEPTH = 10;

/**
 * Generations whose snapshot token and digest stay verifiable as a merge
 * base. A worker publishes against the generation it hydrated, possibly hours
 * later since a run may last a day, and every publish in between takes one
 * entry; once its base falls out, the publish fails with "merge base is
 * unavailable" and the finished run halts the queue until it is recovered.
 * Measured over two weeks of production: one workstream peaked at 51
 * publishes an hour (420 in its busiest day), another at 72, and the shortest
 * span of 1024 consecutive publishes was 80 hours. An entry is two short
 * strings, so the ledger stays near 150 KB and a few thousand index entries,
 * well under Firestore's per-document limits.
 */
export const SOFTWARE_FACTORY_GENERATION_LEDGER_DEPTH = 1024;
/** Coordinator runtime threshold and minimum retirement-collection age. */
export const SOFTWARE_FACTORY_MAX_ACTIVITY_RUNTIME_MS = 24 * 60 * 60_000;
/**
 * Plaintext bytes packed into one retained-history document before starting
 * another, measured in decoded file bytes (`sizeBytes`).
 *
 * Firestore's hard limit is 1 MiB per document. A binary file's `content` is
 * already base64 before field encryption base64s the ciphertext again, so
 * stored bytes run up to 16/9 (~1.78x) of `sizeBytes`, not the ~1.33x that
 * encryption alone costs. At this budget a full chunk of binary files stores
 * ~699 KiB, two thirds of the limit. The tight case is a single file above the
 * budget, which is packed alone rather than split: at the 512 KiB per-file cap
 * that is ~932 KiB stored, about 11% under the limit. Raising either this
 * budget or the per-file cap has to be checked against the 1.78x factor.
 *
 * Packing also keeps the write count bounded: a publish transaction already
 * spends up to 200 deletes and 200 writes replacing the live file set, and
 * Firestore allows 500.
 */
export const SOFTWARE_FACTORY_CONTENT_HISTORY_CHUNK_BYTES = 384 * 1024;

// The batch command, because only the skill that reads the sources writes
// signals and a rewrite that dropped it would stop ingestion unremarked; the
// signal-writing rule, because a signal's title is what every list and inbox
// row shows and no later stage rewrites it.
export const SOFTWARE_FACTORY_SOURCE_READING_SKILL_MARKERS: readonly string[] =
  [
    'db-add-signals-batch',
    'Never a URL, a permalink, a message id, or link markup of any kind',
  ];

/**
 * Contract markers a regenerated skill must retain, keyed by portable path.
 *
 * Regeneration is a non-deterministic authoring step over the only copy of a
 * running workstream's instructions, and a paraphrase that drops a contract is
 * the one defect no later stage catches: the runtime agent has only the
 * generated skill to go by. The creation template already asks the generating
 * agent to verify these by reading its own output back; enforcing them at
 * publish time makes that self-check an invariant instead of an instruction.
 *
 * Enforced only for publications that declare themselves a template
 * regeneration. A human editing their own workstream's skills is exercising a
 * supported path and is not held to the template's contract.
 *
 * Membership also decides which skills a regeneration may not silently drop: a
 * regeneration is authoritative over `skills/` and deletion wins, so a path
 * absent from this map disappears from the published set unremarked. Only the
 * skills the creation template generates unconditionally are listed. The
 * conditional ones are deliberately excluded even though they are template
 * output, because the template stops emitting them for legitimate
 * configurations and a false rejection would leave such a workstream unable to
 * regenerate at all: `skills/steward/SKILL.md` and
 * `skills/steward-sweep/SKILL.md` exist only when `stewardConcurrency > 0` and
 * the workstream has cloned repos, and `skills/investigate/SKILL.md` folds into
 * `skills/implement/SKILL.md` for a workstream with neither approval gate.
 */
export const SOFTWARE_FACTORY_REQUIRED_SKILL_MARKERS: Readonly<
  Record<string, readonly string[]>
> = {
  // No markers: these declare no contract worth pinning a phrase to, so the
  // entry exists to make their disappearance a rejection.
  'skills/implement/SKILL.md': [],
  'skills/health/SKILL.md': [],
  // The source-reading markers, then the labelled-block list every change
  // description must carry, because that description is what a human
  // reviewer reads to decide whether the work happens at all.
  'skills/triage/SKILL.md': [
    ...SOFTWARE_FACTORY_SOURCE_READING_SKILL_MARKERS,
    'Impact:',
    'Evidence:',
    'Not confirmed:',
    'Decision needed:',
    'References:',
  ],
};

export const SOFTWARE_FACTORY_ACTIVITY_COMPUTER_WORKER_PREFIX =
  'template-computer:';
/**
 * Upper bound on a steward activity's pull-request fingerprint: the head SHA,
 * required-check states, review decision, and the ids plus last-edited
 * timestamps of open review feedback the sweep observed when it enqueued the
 * pass. A bound exists so a sweep cannot store a whole check-run dump in
 * place of the summary the guard compares.
 */
export const SOFTWARE_FACTORY_ACTIVITY_FINGERPRINT_MAX_CHARS = 4000;
/**
 * Upper bound on an activity's `result`: a specification or an implementation
 * report. Clients that read a result from disk check it before sending.
 */
export const SOFTWARE_FACTORY_ACTIVITY_RESULT_MAX_CHARS = 100_000;
/**
 * @deprecated Bounds the legacy pull-request-metadata compatibility route;
 * new clients use `PULL_REQUEST_METADATA_MAX_URLS` from `api/pull-requests`.
 */
export const SOFTWARE_FACTORY_PULL_REQUEST_METADATA_MAX_URLS = 500;
/**
 * The store's cap on a request's operations, a create's items, a list page,
 * and an `in`/`notIn` filter's values; a client with more splits by it.
 */
export const SOFTWARE_FACTORY_STORE_MAX_ITEMS = 500;
/** The stages that have a memory file; `system` is an event stage only. */
export const SOFTWARE_FACTORY_MEMORY_STAGES = [
  SoftwareFactoryWorkstreamStage.Intake,
  SoftwareFactoryWorkstreamStage.Triage,
  SoftwareFactoryWorkstreamStage.Worker,
  SoftwareFactoryWorkstreamStage.Health,
] as const;
