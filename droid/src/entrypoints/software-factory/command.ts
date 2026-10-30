import { Command, InvalidArgumentError, Option } from 'commander';

import {
  markLaunchPath,
  readResolvedPath,
  readTrimmedPath,
} from '@/utils/commanderParsers';

function collectRepeated(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/**
 * A positive integer cap. Anything else is rejected here rather than sent:
 * `parseInt` would turn bad text into `NaN`, which serializes as `null` and
 * the update schema reads as a request to remove the cap.
 */
function parseCapOption(value: string): number {
  if (!/^\d+$/.test(value) || Number(value) < 1) {
    throw new InvalidArgumentError('Expected a positive integer.');
  }
  return Number(value);
}

/** A positive integer cap, or the literal `none` to remove it (`null` clears the column). */
function parseCapUpdateOption(value: string): number | null {
  if (value === 'none') return null;
  try {
    return parseCapOption(value);
  } catch {
    throw new InvalidArgumentError('Expected a positive integer or none.');
  }
}

/** Paged `db-list-*` commands print `nextCursor`; this resumes from one. */
function listCursorOption(): Option {
  return new Option(
    '--cursor <token>',
    'Return the page after an earlier one: pass its nextCursor'
  );
}

function listAllOption(): Option {
  return new Option(
    '--all',
    'Follow nextCursor through the last page and return every row'
  );
}

/**
 * `droid software-factory` (alias `sf`) exposes direct manipulation of the
 * org-scoped Software Factory workstream store (served by the Factory
 * backend) and per-stage memory files. All subcommands emit JSON on stdout so
 * agents and dashboard sync can consume the output programmatically.
 */
export function makeCommand(): Command {
  const sfCmd = new Command('software-factory')
    .alias('sf')
    .description(
      'Manage the Software Factory data model (workstreams, signals, attachments, changes, events, memory)'
    )
    .helpOption('-h, --help', 'display help for command')
    .hook('preAction', async () => {
      const { bootstrapLightweight } =
        await import('@/entrypoints/bootstrap/lightweight');
      await bootstrapLightweight();
    });

  // ── Workstreams ────────────────────────────────────────────────────────

  sfCmd
    .command('activate')
    .description(
      'Activate a workstream (Environment targets publish their scaffold first)'
    )
    .requiredOption('--workstream <id-or-slug>', 'Workstream id or slug')
    .option(
      '--session-id <id>',
      'Your session id; pass it from the creation chat so its Computer stays attached until the final response is saved'
    )
    .action(async (options) => {
      const { runActivate } = await import('./run.js');
      await runActivate(options);
    });

  sfCmd
    .command('creation-targets')
    .description(
      'Read available creation computer, environment, and service-account IDs'
    )
    .option(
      '--service-account-id <id>',
      'Read computers and environments for this service account'
    )
    .action(async (options) => {
      const { runCreationTargets } = await import('./run.js');
      await runCreationTargets(options);
    });

  sfCmd
    .command('creation-stage')
    .description(
      'Report the current creation stage of a draft workstream: building, intake, triage, worker, review, or activation'
    )
    .argument('<stage>', 'Stage now starting; it finishes the stage before it')
    .requiredOption('--workstream <id>', 'Workstream UUID or slug')
    .option('--failed <reason>', 'Mark the stage as failed with a short reason')
    .option(
      '--change <id>',
      'Save the review specification on this change (requires creation-session-id and spec-file)'
    )
    .option(
      '--creation-session-id <id>',
      'Creation session owning the draft specification'
    )
    .addOption(
      markLaunchPath(
        new Option(
          '--spec-file <path>',
          'Full creation specification to save before reporting review'
        ),
        readTrimmedPath
      )
    )
    .action(async (stage: string, options) => {
      const { runCreationStage } = await import('./run.js');
      await runCreationStage(stage, options);
    });

  sfCmd
    .command('db-create-workstream')
    .description('Create a new workstream in draft state')
    .requiredOption('--title <title>', 'Workstream title')
    .requiredOption('--goal <goal>', 'Workstream goal')
    .option('--slug <slug>', 'Explicit slug (derived from title by default)')
    .option('--user-id <userId>', 'Owning user ID')
    .option('--owning-team-id <teamId>', 'Owning team attribution')
    .option(
      '--mission-id <sessionId>',
      'Orchestrator session ID of the mission this workstream is created for'
    )
    .option('--session-id <sessionId>', 'Creation session ID')
    .option(
      '--creation-request-id <requestId>',
      'Stable UUID from the approved interactive creation request'
    )
    .option(
      '--machine-id <machineId>',
      'Host machine that runs the workstream (defaults to this machine)'
    )
    .option(
      '--environment-id <environmentId>',
      'Immutable Factory Environment for workstream automations and workers'
    )
    .addOption(
      new Option(
        '--execution-template-id <executionTemplateId>',
        'Legacy alias of --environment-id'
      ).hideHelp()
    )
    .option('--connectors <json>', 'JSON array of selected connectors')
    .option('--repos <json>', 'JSON array of relevant repositories')
    .option(
      '--worker-concurrency <n>',
      'Max parallel change workers (default 5 with --environment-id, otherwise 2)',
      parseInt
    )
    .option(
      '--steward-concurrency <n>',
      'Max parallel steward workers driving open PRs to green (0 disables; default 5 with --environment-id, otherwise 2)',
      parseInt
    )
    .option(
      '--task-limit <n>',
      'Max open changes before triage stops creating more',
      parseCapOption
    )
    .option(
      '--spec-limit <n>',
      'Max specs awaiting approval before investigations wait',
      parseCapOption
    )
    .option(
      '--pr-limit <n>',
      'Max open PRs before implementations wait',
      parseCapOption
    )
    .option(
      '--autonomy-level <level>',
      'Autonomy preset (1=approve changes, 2=approve specs, 3=approve PRs, 4=auto-merge)'
    )
    .option(
      '--require-change-approval',
      'Pause proposed changes for human review before investigation'
    )
    .option(
      '--require-approval',
      'Pause investigation specifications for human review before implementation'
    )
    .option(
      '--auto-merge',
      'Merge eligible implementation pull requests automatically'
    )
    .option('--reviewers <json>', 'JSON array of PR reviewer handles')
    .action(async (options) => {
      const { runDbCreateWorkstream } = await import('./run.js');
      await runDbCreateWorkstream(options);
    });

  sfCmd
    .command('db-get-workstream')
    .description('Get one workstream by ID or slug')
    .argument('<idOrSlug>', 'Workstream ID or slug')
    .action(async (idOrSlug) => {
      const { runDbGetWorkstream } = await import('./run.js');
      await runDbGetWorkstream(idOrSlug);
    });

  sfCmd
    .command('db-list-workstreams')
    .description('List workstreams')
    .option('--state <state>', 'Filter by state (draft|active|paused|archived)')
    .action(async (options) => {
      const { runDbListWorkstreams } = await import('./run.js');
      await runDbListWorkstreams(options);
    });

  sfCmd
    .command('db-update-workstream')
    .description('Update a workstream (state transitions are validated)')
    .argument('<idOrSlug>', 'Workstream ID or slug')
    .option('--state <state>', 'New state (draft|active|paused|archived)')
    .option('--title <title>', 'New title')
    .option(
      '--owning-team-id <teamId>',
      'Assign any existing team in your organization'
    )
    .option('--clear-owning-team', 'Remove the owning-team attribution')
    .option(
      '--mission-id <sessionId>',
      'Link the workstream to a mission by its orchestrator session ID'
    )
    .option('--clear-mission', 'Detach the workstream from its mission')
    .option(
      '--slug <slug>',
      'New slug (directory name and URL); only allowed while the workstream is a draft'
    )
    .option('--goal <goal>', 'New goal')
    .option('--session-id <sessionId>', 'Creation session ID')
    .option('--machine-id <machineId>', 'Host machine that runs the workstream')
    .option('--connectors <json>', 'JSON array of connectors')
    .option('--repos <json>', 'JSON array of repositories')
    .option('--worker-concurrency <n>', 'Max parallel change workers', parseInt)
    .option(
      '--steward-concurrency <n>',
      'Max parallel steward workers driving open PRs to green (0 disables)',
      parseInt
    )
    .option(
      '--autonomy-level <level>',
      'Autonomy preset (1=approve changes, 2=approve specs, 3=approve PRs, 4=auto-merge)'
    )
    .option('--dashboard-port <n>', 'Dashboard capsule port', parseInt)
    .option(
      '--task-limit <n|none>',
      'Max open changes before triage stops creating more (none removes the cap)',
      parseCapUpdateOption
    )
    .option(
      '--spec-limit <n|none>',
      'Max specs awaiting approval before investigations wait (none removes the cap)',
      parseCapUpdateOption
    )
    .option(
      '--pr-limit <n|none>',
      'Max open PRs before implementations wait (none removes the cap)',
      parseCapUpdateOption
    )
    .option(
      '--require-change-approval',
      'Enable the proposed-change review gate'
    )
    .option(
      '--no-require-change-approval',
      'Disable the proposed-change review gate'
    )
    .option('--require-approval', 'Enable the specification review gate')
    .option('--no-require-approval', 'Disable the specification review gate')
    .option('--auto-merge', 'Enable automatic pull request merging')
    .option('--no-auto-merge', 'Disable automatic pull request merging')
    .option('--reviewers <json>', 'JSON array of PR reviewer handles')
    .option(
      '--skills-template-version <n>',
      'Creation-template version that authored the generated skills',
      parseInt
    )
    .option(
      '--stamp-skills-template-version',
      'Record the version of the creation template built into this CLI, for a creation or regeneration run that just generated the skills (cannot be combined with --skills-template-version)'
    )
    .option(
      '--pin-skills-regeneration',
      'Opt out of automatic skill regeneration'
    )
    .option(
      '--no-pin-skills-regeneration',
      'Opt back in to automatic skill regeneration'
    )
    .action(async (idOrSlug, options) => {
      const { runDbUpdateWorkstream } = await import('./run.js');
      await runDbUpdateWorkstream(idOrSlug, options);
    });

  sfCmd
    .command('db-delete-workstream')
    .description(
      'Permanently delete an archived workstream: store rows (cascade), linked automations, and the workstream directory'
    )
    .argument('<idOrSlug>', 'Workstream ID or slug')
    .action(async (idOrSlug) => {
      const { runDbDeleteWorkstream } = await import('./run.js');
      await runDbDeleteWorkstream(idOrSlug);
    });

  // ── Signals ────────────────────────────────────────────────────────────

  sfCmd
    .command('db-add-signals-batch')
    .description(
      'Insert signals (JSON array or JSONL via --file or stdin); duplicates by (workstream, fingerprint) are skipped'
    )
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .addOption(
      markLaunchPath(
        new Option('--file <path>', 'Read input from file instead of stdin')
      )
    )
    .action(async (options) => {
      const { runDbAddSignalsBatch } = await import('./run.js');
      await runDbAddSignalsBatch(options);
    });

  sfCmd
    .command('db-list-signals')
    .description(
      'List signals for a workstream, or the signals linked to one change'
    )
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .option(
      '--status <status>',
      'Filter by status (new|triaged|duplicate|ignored)'
    )
    .option(
      '--change <changeId>',
      'Only signals linked to this change (the evidence behind it)'
    )
    .option(
      '--limit <n>',
      'Rows per page, newest first (default 100, or 500 with --change; max 500)',
      parseInt
    )
    .addOption(listCursorOption())
    .addOption(listAllOption())
    .action(async (options) => {
      const { runDbListSignals } = await import('./run.js');
      await runDbListSignals(options);
    });

  sfCmd
    .command('db-update-signals-batch')
    .description(
      'Update signal statuses (JSON array or JSONL of {id,status,changeId?} via --file or stdin)'
    )
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .addOption(
      markLaunchPath(
        new Option('--file <path>', 'Read input from file instead of stdin')
      )
    )
    .action(async (options) => {
      const { runDbUpdateSignalsBatch } = await import('./run.js');
      await runDbUpdateSignalsBatch(options);
    });

  sfCmd
    .command('db-attach-signals')
    .description(
      'Attach signals as new evidence to a change that already exists (use instead of marking them duplicate while that change is still open)'
    )
    .argument('<signalIds...>', 'Signal IDs to attach')
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .requiredOption('--change <changeId>', 'Change to attach the evidence to')
    .option(
      '--evidence <kind>',
      'repeat (default): the same problem reported again; recorded, starts nothing. adds: tells the change something its linked signals do not; a running worker is sent it, a specification awaiting review is sent back for revision (once between human reviews), an open pull request gets a revision pass'
    )
    .action(async (signalIds, options) => {
      const { runDbAttachSignals } = await import('./run.js');
      await runDbAttachSignals(signalIds, options);
    });

  sfCmd
    .command('db-get-signal')
    .description('Get one signal by ID')
    .argument('<signalId>', 'Signal ID')
    .action(async (signalId) => {
      const { runDbGetSignal } = await import('./run.js');
      await runDbGetSignal(signalId);
    });

  sfCmd
    .command('db-delete-signal')
    .description('Delete one signal (does not cascade to a linked change)')
    .argument('<signalId>', 'Signal ID')
    .action(async (signalId) => {
      const { runDbDeleteSignal } = await import('./run.js');
      await runDbDeleteSignal(signalId);
    });

  // ── Signal attachments ────────────────────────────────────────────────

  sfCmd
    .command('db-upload-signal-attachment')
    .description('Upload a file as an attachment on a signal')
    .argument('<signalId>', 'Signal ID')
    .addOption(
      markLaunchPath(
        new Option('--file <path>', 'File to upload').makeOptionMandatory(),
        readResolvedPath
      )
    )
    .option('--name <name>', 'Stored filename (defaults to the file basename)')
    .option(
      '--content-type <type>',
      'Media type (inferred from the filename when omitted)'
    )
    .action(async (signalId, options) => {
      const { runDbUploadSignalAttachment } = await import('./run.js');
      await runDbUploadSignalAttachment(signalId, options);
    });

  sfCmd
    .command('db-list-signal-attachments')
    .description('List stored attachments for a signal')
    .argument('<signalId>', 'Signal ID')
    .action(async (signalId) => {
      const { runDbListSignalAttachments } = await import('./run.js');
      await runDbListSignalAttachments(signalId);
    });

  sfCmd
    .command('db-download-signal-attachment')
    .description('Download a stored signal attachment')
    .argument('<attachmentId>', 'Attachment ID')
    .addOption(
      markLaunchPath(
        new Option('--output <path>', 'Destination file').makeOptionMandatory(),
        readResolvedPath
      )
    )
    .option('--force', 'Overwrite the destination when it exists')
    .action(async (attachmentId, options) => {
      const { runDbDownloadSignalAttachment } = await import('./run.js');
      await runDbDownloadSignalAttachment(attachmentId, options);
    });

  sfCmd
    .command('db-delete-signal-attachment')
    .description('Delete a stored signal attachment')
    .argument('<attachmentId>', 'Attachment ID')
    .action(async (attachmentId) => {
      const { runDbDeleteSignalAttachment } = await import('./run.js');
      await runDbDeleteSignalAttachment(attachmentId);
    });

  // ── Changes ────────────────────────────────────────────────────────────

  sfCmd
    .command('db-create-changes-batch')
    .description(
      'Create pending changes (JSON array or JSONL of {title,description,signalIds?} via --file or stdin); linked signals become triaged'
    )
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .addOption(
      markLaunchPath(
        new Option('--file <path>', 'Read input from file instead of stdin')
      )
    )
    .action(async (options) => {
      const { runDbCreateChangesBatch } = await import('./run.js');
      await runDbCreateChangesBatch(options);
    });

  sfCmd
    .command('db-list-changes')
    .description('List changes for a workstream')
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .option(
      '--status <status>',
      'Filter by status (pending|in_progress|in_review|completed|failed|skipped|canceled|declined)'
    )
    .option('--limit <n>', 'Max rows (default 100)', parseInt)
    .action(async (options) => {
      const { runDbListChanges } = await import('./run.js');
      await runDbListChanges(options);
    });

  sfCmd
    .command('db-update-change')
    .description(
      'Update one change; pass --expected-status for compare-and-set transitions'
    )
    .argument('<changeId>', 'Change ID')
    .option(
      '--status <status>',
      'New status (pending|in_progress|in_review|completed|failed|skipped|canceled|declined); in_review and declined are normally driven by the review flow'
    )
    .option('--expected-status <status>', 'Required current status (CAS)')
    .option('--result <text>', 'Outcome description (PR URL, summary, ...)')
    .option(
      '--error <text>',
      'Failure reason a reviewer reads on the task: one or two plain sentences'
    )
    .option('--session-id <sessionId>', 'Worker droid session ID')
    .option('--retry-count <n>', 'Retry counter', parseInt)
    .option(
      '--close-reason <reason>',
      'Why the pull request lifecycle closed the change (merged|pr_closed); pair with --status completed or canceled'
    )
    .action(async (changeId, options) => {
      const { runDbUpdateChange } = await import('./run.js');
      await runDbUpdateChange(changeId, options);
    });

  sfCmd
    .command('db-revise-change')
    .description(
      "Rewrite an open change's title and/or description because new evidence contradicts it; records the superseded text against the change"
    )
    .argument('<changeId>', 'Change ID')
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .requiredOption('--reason <text>', 'Why the specification changed')
    .option('--title <text>', 'New title (unchanged when omitted)')
    .option('--description <text>', 'New description (unchanged when omitted)')
    .addOption(
      markLaunchPath(
        new Option(
          '--description-file <path>',
          'Read the new description from a file'
        )
      )
    )
    .option(
      '--signal <signalId...>',
      'Evidence that motivated the revision; attached to the change'
    )
    .action(async (changeId, options) => {
      const { runDbReviseChange } = await import('./run.js');
      await runDbReviseChange(changeId, options);
    });

  sfCmd
    .command('db-retire-change')
    .description(
      'Close an open change as no longer worth doing and return its evidence to triage (prefer this over db-delete-change, which strands the evidence)'
    )
    .argument('<changeId>', 'Change ID')
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .requiredOption(
      '--reason <text>',
      'Why the change is no longer worth doing'
    )
    .option(
      '--duplicate',
      'Another change already covers this work; records the close reason as duplicate instead of retired'
    )
    .action(async (changeId, options) => {
      const { runDbRetireChange } = await import('./run.js');
      await runDbRetireChange(changeId, options);
    });

  sfCmd
    .command('db-split-change')
    .description(
      'Break one change into several and retire the original (JSON array or JSONL of {title,description,signalIds?} via --file or stdin)'
    )
    .argument('<changeId>', 'Change ID to split')
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .requiredOption(
      '--reason <text>',
      'Why the change describes more than one problem'
    )
    .addOption(
      markLaunchPath(
        new Option('--file <path>', 'Read the parts from file instead of stdin')
      )
    )
    .action(async (changeId, options) => {
      const { runDbSplitChange } = await import('./run.js');
      await runDbSplitChange(changeId, options);
    });

  sfCmd
    .command('db-claim-change')
    .description(
      'Atomically claim the oldest pending change for a worker (FIFO)'
    )
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .requiredOption('--worker-id <workerId>', 'Claiming worker identifier')
    .action(async (options) => {
      const { runDbClaimChange } = await import('./run.js');
      await runDbClaimChange(options);
    });

  sfCmd
    .command('db-get-change')
    .description('Get one change by ID')
    .argument('<changeId>', 'Change ID')
    .action(async (changeId) => {
      const { runDbGetChange } = await import('./run.js');
      await runDbGetChange(changeId);
    });

  sfCmd
    .command('db-delete-change')
    .description(
      'Delete one change; leaves its evidence triaged and pointing at a row nothing returns (use db-retire-change to express a decision)'
    )
    .argument('<changeId>', 'Change ID')
    .action(async (changeId) => {
      const { runDbDeleteChange } = await import('./run.js');
      await runDbDeleteChange(changeId);
    });

  // ── Activities ─────────────────────────────────────────────────────────

  sfCmd
    .command('db-claim-activity')
    .description(
      'Atomically claim the oldest pending activity for a worker (FIFO)'
    )
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .requiredOption('--worker-id <workerId>', 'Claiming worker identifier')
    .option(
      '--kind <kinds>',
      'Restrict claim to comma-separated kinds (change_review|investigation|implementation|steward)'
    )
    .action(async (options) => {
      const { runDbClaimActivity } = await import('./run.js');
      await runDbClaimActivity(options);
    });

  sfCmd
    .command('db-create-activity')
    .description(
      'Create a claimable activity on a change (used by the steward sweep to enqueue steward work)'
    )
    .requiredOption('--change <changeId>', 'Parent change ID')
    .requiredOption(
      '--kind <kind>',
      'Activity kind (change_review|investigation|implementation|steward)'
    )
    .option('--parent <activityId>', 'Parent activity ID')
    .option(
      '--fingerprint <json>',
      'Steward only: the PR state observed when enqueuing (head SHA, required-check states, review decision, comment/thread counts); refused when unchanged since the last pass that found nothing to do'
    )
    .option(
      '--intent <intent>',
      'Steward only: what the pass is for (fix_ci|address_comments|resolve_conflicts|revise)'
    )
    .action(async (options) => {
      const { runDbCreateActivity } = await import('./run.js');
      await runDbCreateActivity(options);
    });

  sfCmd
    .command('db-list-activities')
    .description(
      'List activities (change reviews, investigations, implementations, stewards)'
    )
    .option('--workstream <idOrSlug>', 'Workstream ID or slug')
    .option('--change <changeId>', 'Filter by change ID')
    .option(
      '--status <status>',
      'Filter by status (pending|in_progress|completed|failed|canceled)'
    )
    .option(
      '--kind <kind>',
      'Filter by kind (change_review|investigation|implementation|steward)'
    )
    .option('--awaiting-review', 'Only activities awaiting human review')
    .option(
      '--limit <n>',
      'Rows per page, newest first (default 100, max 500)',
      parseInt
    )
    .addOption(listCursorOption())
    .addOption(listAllOption())
    .action(async (options) => {
      const { runDbListActivities } = await import('./run.js');
      await runDbListActivities(options);
    });

  sfCmd
    .command('db-update-activity')
    .description(
      'Update one activity; pass --expected-status for compare-and-set and --request-review to submit an investigation for human review'
    )
    .argument('<activityId>', 'Activity ID')
    .option(
      '--status <status>',
      'New status (pending|in_progress|completed|failed|canceled)'
    )
    .option('--expected-status <status>', 'Required current status (CAS)')
    .option(
      '--result <text>',
      'Outcome (investigation spec markdown, PR URL, ...)'
    )
    .addOption(
      markLaunchPath(
        new Option('--result-file <path>', 'Read the result from a file')
      )
    )
    .option(
      '--error <text>',
      'Failure reason a reviewer reads on the task: one or two plain sentences, under 300 characters'
    )
    .option('--session-id <sessionId>', 'Worker droid session ID')
    .option('--retry-count <n>', 'Retry counter', parseInt)
    .option(
      '--outcome <outcome>',
      'Steward only: what the pass did (fixed|rerun|replied|no_action_human_gate|no_action_blocked); the sweep uses it to decide whether another pass can help'
    )
    .option(
      '--request-review',
      'Mark as awaiting human review (posts a review request to the inbox)'
    )
    .option(
      '--request-steward',
      'Route the change to `implemented` (PR open, not yet merged) instead of `completed` so the steward sweep can drive it to green and merge'
    )
    .action(async (activityId, options) => {
      const { runDbUpdateActivity } = await import('./run.js');
      await runDbUpdateActivity(activityId, options);
    });

  sfCmd
    .command('db-resolve-review')
    .description(
      'Resolve an awaiting review: approved queues an implementation, commented queues a follow-up investigation, declined closes the change'
    )
    .argument('<activityId>', 'Activity ID awaiting review')
    .requiredOption(
      '--decision <decision>',
      'Decision (approved|declined|commented)'
    )
    .option('--comment <text>', 'Reviewer comment / feedback')
    .option(
      '--creation-session-id <id>',
      'Resolve a draft test review belonging to this creation session; does not dispatch workers'
    )
    .action(async (activityId, options) => {
      const { runDbResolveReview } = await import('./run.js');
      await runDbResolveReview(activityId, options);
    });

  sfCmd
    .command('db-get-activity')
    .description('Get one activity by ID (with its parent change titles)')
    .argument('<activityId>', 'Activity ID')
    .action(async (activityId) => {
      const { runDbGetActivity } = await import('./run.js');
      await runDbGetActivity(activityId);
    });

  sfCmd
    .command('db-delete-activity')
    .description(
      'Delete one activity (does not cascade to follow-up activities)'
    )
    .argument('<activityId>', 'Activity ID')
    .action(async (activityId) => {
      const { runDbDeleteActivity } = await import('./run.js');
      await runDbDeleteActivity(activityId);
    });

  // ── Events ─────────────────────────────────────────────────────────────

  sfCmd
    .command('db-add-event')
    .description('Record a workstream event (feeds the Software Factory inbox)')
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .requiredOption(
      '--stage <stage>',
      'Stage (triage|worker|health|system; intake records pre-v12 events only)'
    )
    .requiredOption('--title <title>', 'Event title')
    .option('--severity <severity>', 'Severity (info|warning|error)', 'info')
    .option('--detail <detail>', 'Longer description')
    .action(async (options) => {
      const { runDbAddEvent } = await import('./run.js');
      await runDbAddEvent(options);
    });

  sfCmd
    .command('db-list-events')
    .description('List events for a workstream')
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .option('--unread', 'Only unread events')
    .option(
      '--limit <n>',
      'Rows per page, newest first (default 100, max 500)',
      parseInt
    )
    .addOption(listCursorOption())
    .addOption(listAllOption())
    .action(async (options) => {
      const { runDbListEvents } = await import('./run.js');
      await runDbListEvents(options);
    });

  sfCmd
    .command('db-mark-events-read')
    .description('Mark events read (all unread by default)')
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .option('--id <eventId>', 'Event ID (repeatable)', collectRepeated, [])
    .action(async (options) => {
      const { runDbMarkEventsRead } = await import('./run.js');
      await runDbMarkEventsRead(options);
    });

  sfCmd
    .command('db-get-event')
    .description('Get one event by ID')
    .argument('<eventId>', 'Event ID')
    .action(async (eventId) => {
      const { runDbGetEvent } = await import('./run.js');
      await runDbGetEvent(eventId);
    });

  sfCmd
    .command('db-delete-event')
    .description('Delete one event')
    .argument('<eventId>', 'Event ID')
    .action(async (eventId) => {
      const { runDbDeleteEvent } = await import('./run.js');
      await runDbDeleteEvent(eventId);
    });

  // ── Teams ──────────────────────────────────────────────────────────────

  sfCmd
    .command('db-create-team')
    .description('Create an org-chart team (optionally nested under a parent)')
    .requiredOption('--name <name>', 'Team name')
    .option('--parent <parentTeamId>', 'Parent team ID')
    .option('--lead <leadId>', 'Team lead ID')
    .option('--emoji <emoji>', 'Team emoji')
    .option('--color <color>', 'Team color')
    .action(async (options) => {
      const { runDbCreateTeam } = await import('./run.js');
      await runDbCreateTeam(options);
    });

  sfCmd
    .command('db-get-team')
    .description('Get one team by ID')
    .argument('<id>', 'Team ID')
    .action(async (id) => {
      const { runDbGetTeam } = await import('./run.js');
      await runDbGetTeam(id);
    });

  sfCmd
    .command('db-list-teams')
    .description('List teams')
    .option('--parent <parentTeamId>', 'Filter by parent team ID')
    .action(async (options) => {
      const { runDbListTeams } = await import('./run.js');
      await runDbListTeams(options);
    });

  sfCmd
    .command('db-update-team')
    .description('Update a team')
    .argument('<id>', 'Team ID')
    .option('--name <name>', 'New name')
    .option('--parent <parentTeamId>', 'New parent team ID')
    .option('--lead <leadId>', 'New team lead ID')
    .option('--emoji <emoji>', 'New emoji')
    .option('--color <color>', 'New color')
    .action(async (id, options) => {
      const { runDbUpdateTeam } = await import('./run.js');
      await runDbUpdateTeam(id, options);
    });

  sfCmd
    .command('db-delete-team')
    .description('Delete a team (does not cascade to child teams)')
    .argument('<id>', 'Team ID')
    .action(async (id) => {
      const { runDbDeleteTeam } = await import('./run.js');
      await runDbDeleteTeam(id);
    });

  sfCmd
    .command('db-list-team-members')
    .description('List team memberships (optionally for one team)')
    .option('--team <teamId>', 'Filter by team ID')
    .action(async (options) => {
      const { runDbListTeamMembers } = await import('./run.js');
      await runDbListTeamMembers(options);
    });

  sfCmd
    .command('db-update-team-members')
    .description('Apply an add/remove membership diff to one team')
    .argument('<teamId>', 'Team ID')
    .option(
      '--add <userId>',
      'Org user ID to add (repeatable)',
      collectRepeated,
      []
    )
    .option(
      '--remove <userId>',
      'Org user ID to remove (repeatable)',
      collectRepeated,
      []
    )
    .action(async (teamId, options) => {
      const { runDbUpdateTeamMembers } = await import('./run.js');
      await runDbUpdateTeamMembers(teamId, options);
    });

  sfCmd
    .command('db-list-org-users')
    .description(
      'List org users (id, name, email) for resolving team leads and members'
    )
    .option('--search <text>', 'Filter by name or email (server-side)')
    .action(async (options) => {
      const { runDbListOrgUsers } = await import('./run.js');
      await runDbListOrgUsers(options);
    });

  // ── Goals ──────────────────────────────────────────────────────────────

  sfCmd
    .command('db-create-goal')
    .description('Create a goal scoped to a team or workstream')
    .requiredOption('--name <name>', 'Goal name')
    .requiredOption('--scope-level <level>', 'Scope level (team|workstream)')
    .requiredOption('--scope-id <id>', 'ID of the scoped team/workstream')
    .option('--description <text>', 'Goal description')
    .option(
      '--status <status>',
      'Status (active|achieved|paused|archived); defaults to active'
    )
    .option('--custom-html <html>', 'Custom HTML body')
    .action(async (options) => {
      const { runDbCreateGoal } = await import('./run.js');
      await runDbCreateGoal(options);
    });

  sfCmd
    .command('db-get-goal')
    .description('Get one goal by ID')
    .argument('<id>', 'Goal ID')
    .action(async (id) => {
      const { runDbGetGoal } = await import('./run.js');
      await runDbGetGoal(id);
    });

  sfCmd
    .command('db-list-goals')
    .description('List goals')
    .option('--scope-level <level>', 'Filter by scope level (team|workstream)')
    .option('--scope-id <id>', 'Filter by scoped entity ID')
    .option(
      '--status <status>',
      'Filter by status (active|achieved|paused|archived)'
    )
    .action(async (options) => {
      const { runDbListGoals } = await import('./run.js');
      await runDbListGoals(options);
    });

  sfCmd
    .command('db-update-goal')
    .description('Update a goal')
    .argument('<id>', 'Goal ID')
    .option('--name <name>', 'New name')
    .option('--scope-level <level>', 'New scope level (team|workstream)')
    .option('--scope-id <id>', 'New scoped entity ID')
    .option('--description <text>', 'New description')
    .option('--status <status>', 'New status (active|achieved|paused|archived)')
    .option('--custom-html <html>', 'New custom HTML body')
    .action(async (id, options) => {
      const { runDbUpdateGoal } = await import('./run.js');
      await runDbUpdateGoal(id, options);
    });

  sfCmd
    .command('db-delete-goal')
    .description('Delete a goal')
    .argument('<id>', 'Goal ID')
    .action(async (id) => {
      const { runDbDeleteGoal } = await import('./run.js');
      await runDbDeleteGoal(id);
    });

  // ── Memory ─────────────────────────────────────────────────────────────

  sfCmd
    .command('memory-read')
    .description(
      'Print a stage memory index: the Notes preamble, the newest run entry, one line per active note, then one line per older entry, and a "Pull what matches this run:" command; or with --pull, the named items. Output never exceeds 24 KiB: an item too large to fit is cut, with a line naming where the whole item lives'
    )
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .requiredOption(
      '--stage <stage>',
      'Stage (triage|worker|health; intake reads pre-v12 memory only)'
    )
    .option(
      '--pull <id>',
      'Pull one item whole: a note ID or run-entry timestamp as the index prints it (repeatable); copy the command from the index\'s "Pull what matches this run:" line',
      collectRepeated,
      []
    )
    .option(
      '--size',
      'Print {"bytes": n, "noteLineBytes": n} (the whole index this stage would print, and its note lines alone) instead of the index; records no read; excludes --pull'
    )
    .action(async (options) => {
      const { runMemoryRead } = await import('./run.js');
      await runMemoryRead(options);
    });

  sfCmd
    .command('db-list-memory-reads')
    .description(
      'List how often each memory note was listed by an index and pulled whole, per stage'
    )
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .option('--stage <stage>', 'Only one stage (triage|worker|health)')
    .option(
      '--limit <n>',
      'Rows per page, first read newest first (default 100, max 500)',
      parseInt
    )
    .addOption(listCursorOption())
    .addOption(listAllOption())
    .action(async (options) => {
      const { runDbListMemoryReads } = await import('./run.js');
      await runDbListMemoryReads(options);
    });

  sfCmd
    .command('memory-append')
    .description(
      'Prepend a run entry (and optionally update durable Notes); prunes to the last 5 runs, safe for parallel workers. Caps: a run entry 4,096 bytes, a durable note 2,048 bytes, the Notes preamble 8 KiB. An entry or preamble cannot contain a "### Run:" or "### Durable note:" line'
    )
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .requiredOption(
      '--stage <stage>',
      'Stage (triage|worker|health; intake writes pre-v12 memory only)'
    )
    .option(
      '--entry <text>',
      'Run entry body, at most 4,096 bytes (or use --file / stdin)'
    )
    .addOption(
      markLaunchPath(
        new Option('--file <path>', 'Read run entry body from file')
      )
    )
    .option(
      '--notes <text>',
      'Replace the durable Notes preamble, at most 8 KiB'
    )
    .option(
      '--note <text>',
      'Append an immutable durable note, at most 2,048 bytes'
    )
    .option('--note-id <id>', 'Stable identifier required with --note')
    .action(async (options) => {
      const { runMemoryAppend } = await import('./run.js');
      await runMemoryAppend(options);
    });

  sfCmd
    .command('memory-retire-note')
    .description(
      'Retire an immutable durable note that no longer holds, replacing its text with the reason'
    )
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .requiredOption(
      '--stage <stage>',
      'Stage (triage|worker|health; intake edits pre-v12 memory only)'
    )
    .requiredOption('--note-id <id>', 'ID of the durable note to retire')
    .requiredOption('--reason <text>', 'Why the note no longer holds')
    .action(async (options) => {
      const { runMemoryRetireNote } = await import('./run.js');
      await runMemoryRetireNote(options);
    });

  sfCmd
    .command('state-publish')
    .description(
      'Publish this Computer portable workstream files with generation fencing'
    )
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .option(
      '--template-regeneration',
      'Publish as a creation-template regeneration: authoritative over skills/ and scripts/, and checked against the template contracts'
    )
    .action(async (options) => {
      const { runStatePublish } = await import('./run.js');
      await runStatePublish(options);
    });

  // ── Skills history ─────────────────────────────────────────────────────

  sfCmd
    .command('skills-history')
    .description(
      'List the retained versions of this workstream skills/ and scripts/ (newest first), for a workstream the daemon runs directly'
    )
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .action(async (options) => {
      const { runSkillsHistory } = await import('./run.js');
      await runSkillsHistory(options);
    });

  sfCmd
    .command('skills-retain')
    .description(
      'Retain a copy of the current skills/ and scripts/ under skills-history/ before editing them by hand'
    )
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .action(async (options) => {
      const { runSkillsRetain } = await import('./run.js');
      await runSkillsRetain(options);
    });

  sfCmd
    .command('skills-restore')
    .description(
      'Replace the live skills/ and scripts/ with a retained version, after retaining what they currently hold'
    )
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .requiredOption(
      '--version <version>',
      'Retained version to restore, as listed by skills-history'
    )
    .action(async (options) => {
      const { runSkillsRestore } = await import('./run.js');
      await runSkillsRestore(options);
    });

  // ── Stats & dashboard ──────────────────────────────────────────────────

  sfCmd
    .command('stats')
    .description('Per-status counts and last activity per stage')
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .action(async (options) => {
      const { runStats } = await import('./run.js');
      await runStats(options);
    });

  sfCmd
    .command('dashboard-publish')
    .description(
      'Rebuild the dashboard snapshot and publish the dashboard/ directory to Conjure, recording the live URL on the workstream'
    )
    .requiredOption('--workstream <idOrSlug>', 'Workstream ID or slug')
    .option(
      '--local',
      'Record the dashboard on the workstream instead of publishing it to Conjure, for hosts that cannot sign in'
    )
    .action(async (options) => {
      const { runDashboardPublish } = await import('./run.js');
      await runDashboardPublish(options);
    });

  sfCmd
    .command('team-dashboard-publish')
    .description(
      'Publish a pre-built dashboard directory to Conjure for a team, recording the live URL on the team'
    )
    .requiredOption('--team <teamId>', 'Team ID')
    .addOption(
      markLaunchPath(
        new Option(
          '--directory <path>',
          'Directory containing the built dashboard site to upload'
        ).makeOptionMandatory(),
        readResolvedPath
      )
    )
    .action(async (options) => {
      const { runTeamDashboardPublish } = await import('./run.js');
      await runTeamDashboardPublish(options);
    });

  return sfCmd;
}
