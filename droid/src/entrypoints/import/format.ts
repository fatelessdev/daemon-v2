import {
  EXTERNAL_IMPORT_FINAL_JOB_STATES,
  EXTERNAL_IMPORT_RUN_LIMIT,
  EXTERNAL_IMPORT_SOURCE_DISPLAY_NAMES,
  ExternalImportItemState,
  ExternalImportJobState,
  ExternalImportReasonCode,
  ExternalImportRequestErrorCode,
  ExternalImportRunner,
  ExternalImportSessionFlag,
  ExternalImportSourceAvailability,
  ExternalImportSourceState,
} from '@factory/droid-sdk-core/protocol/daemon';

import {
  RELOAD_HINT,
  REMOVE_IN_APP_HINT,
} from '@/entrypoints/import/constants';
import type { ImportUsageError } from '@/entrypoints/import/errors';
import type {
  ImportFilters,
  ListedSource,
  RunSelection,
  ScanOutcome,
} from '@/entrypoints/import/types';
import { isUnreadSource } from '@/entrypoints/import/utils';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type {
  ExternalImportRequestFailure,
  ItemResult,
  JobSnapshot,
  RemoveRunResult,
  SessionItem,
  SourceSummary,
} from '@factory/runtime/external-import';

export function terminalField(text: string): string {
  return sanitizeTerminalDisplayText(text, { stripSgr: true }).replace(
    /[\n\u2028\u2029]+/g,
    ' '
  );
}

function words(code: string): string {
  return code.replaceAll('_', ' ');
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Local time, to the minute. */
function formatTime(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function sourceLabel(source: string): string {
  return (
    Object.entries(EXTERNAL_IMPORT_SOURCE_DISPLAY_NAMES).find(
      ([key]) => key === source
    )?.[1] ?? terminalField(source)
  );
}

/** "3 user, 1 automated" from a partial record of counts. */
function countList(counts: Partial<Record<string, number>>): string {
  const parts = Object.entries(counts)
    .filter((entry): entry is [string, number] => (entry[1] ?? 0) > 0)
    .map(([code, count]) => `${count} ${terminalField(words(code))}`);
  return parts.length === 0 ? 'none' : parts.join(', ');
}

/** The title, then the key `--session` takes. */
function sessionLine(item: SessionItem): string {
  const key = terminalField(item.key);
  const title = terminalField(item.title);
  const name = title ? `${title}  ${key}` : key;
  const project =
    item.projectPath === undefined
      ? ''
      : `  (${terminalField(item.projectPath)})`;
  return `    ${formatTime(item.lastActivityMs)}  ${sourceLabel(item.source)}  ${name}${project}`;
}

function windowText(filters: ImportFilters): string {
  return filters.sinceMs === undefined
    ? 'all time'
    : `since ${formatTime(filters.sinceMs)}`;
}

/** What `run` would import, and what it leaves for `--continue`. */
export function planLines(selection: RunSelection): string[] {
  const lines = [
    `A run with these arguments imports ${selection.items.length} session${selection.items.length === 1 ? '' : 's'}:`,
    ...selection.items.map(sessionLine),
  ];
  if (selection.remaining > 0) {
    lines.push(
      `${selection.remaining} more sessions match; a run takes at most ${EXTERNAL_IMPORT_RUN_LIMIT}. The output of the run says how to continue.`
    );
  }
  return lines;
}

function unavailableText(summary: SourceSummary): string {
  return summary.unavailableReason === undefined
    ? 'Not available'
    : `Not available (${terminalField(words(summary.unavailableReason))})`;
}

export function unreadableSourceLines(
  summaries: readonly SourceSummary[]
): string[] {
  return [
    'Could not read any requested import source.',
    ...summaries.map(
      (summary) =>
        `  ${sourceLabel(summary.source)}: ${unavailableText(summary)}`
    ),
  ];
}

/**
 * The requested sources a run that went ahead could not read; a source with
 * no store on this computer is not one of them.
 */
export function unreadSourceLines(
  summaries: readonly SourceSummary[]
): string[] {
  const unread = summaries.filter(isUnreadSource);
  if (unread.length === 0) return [];
  return [
    '',
    'Not imported from these requested sources, which could not be read:',
    ...unread.map(
      (summary) =>
        `  ${sourceLabel(summary.source)}: ${unavailableText(summary)}`
    ),
  ];
}

/**
 * The selectable sessions of one source a default run leaves, which only a
 * named run takes and only the JSON scan lists.
 */
function notInDefaultRunLine(
  listed: ListedSource,
  selected: ReadonlySet<string>
): string | undefined {
  const count = listed.items.filter(
    (item) => item.selectable && !selected.has(item.key)
  ).length;
  if (count === 0) return undefined;
  return `  ${count} more selectable session${count === 1 ? ' is' : 's are'} not in a default run; "droid import scan --json" lists every session with its key`;
}

export function scanLines(
  outcome: ScanOutcome,
  selection: RunSelection,
  filters: ImportFilters
): string[] {
  const selected = new Set(selection.items.map((item) => item.key));
  const lines: string[] = [`Window: ${windowText(filters)}`];
  if (filters.projectPath !== undefined) {
    lines.push(`Folder: ${terminalField(filters.projectPath)} and below`);
  }
  for (const summary of outcome.discover.sources) {
    if (filters.sources && !filters.sources.includes(summary.source)) continue;
    lines.push('', sourceLabel(summary.source));
    if (summary.availability === ExternalImportSourceAvailability.Unavailable) {
      lines.push(`  ${unavailableText(summary)}`);
      continue;
    }
    lines.push(
      `  Folders read: ${summary.roots.map((root) => `${terminalField(root.path)} (${terminalField(root.kind)})`).join(', ')}`,
      `  Files: ${summary.files.total}, ${summary.files.inDefaultWindow} in the default import window`
    );
    const listed = outcome.sources.find(
      (source) => source.source === summary.source
    );
    if (listed !== undefined) {
      lines.push(
        `  Sessions by class: ${countList(listed.counts.byClass)}`,
        `  Sessions by state: ${countList(listed.counts.byPreState)}`,
        `  New since the last import: ${listed.counts.newSinceLastImport}`
      );
      if (!listed.countsComplete) {
        lines.push(
          `  Counts are not complete: ${listed.level1.done} of ${listed.level1.total} files read`
        );
      }
      const notInDefaultRun = notInDefaultRunLine(listed, selected);
      if (notInDefaultRun !== undefined) lines.push(notInDefaultRun);
    }
    for (const excluded of summary.notIncluded ?? []) {
      lines.push(
        `  Not included: ${excluded.count} ${terminalField(words(excluded.code))}`
      );
    }
  }
  lines.push('', ...planLines(selection));
  return lines;
}

/** "Importing 37 of 120 from Claude Code". */
export function progressText(job: JobSnapshot): string {
  let done = 0;
  let total = 0;
  for (const source of job.sources) {
    const { sessions } = source;
    total += sessions.total;
    done +=
      sessions.imported + sessions.updated + sessions.skipped + sessions.failed;
  }
  const current =
    job.current?.source ??
    job.sources.find(
      (source) => source.state === ExternalImportSourceState.Running
    )?.source;
  return current === undefined
    ? `Importing ${done} of ${total}`
    : `Importing ${done} of ${total} from ${sourceLabel(current)}`;
}

function countByState(items: readonly ItemResult[]): Record<string, number> {
  const counts: Record<string, number> = {
    [ExternalImportItemState.Imported]: 0,
    [ExternalImportItemState.Updated]: 0,
    [ExternalImportItemState.Skipped]: 0,
    [ExternalImportItemState.Failed]: 0,
  };
  for (const item of items) counts[item.state] = (counts[item.state] ?? 0) + 1;
  return counts;
}

function countByReason(items: readonly ItemResult[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    const reason = item.reason ?? ExternalImportReasonCode.Unknown;
    counts[reason] = (counts[reason] ?? 0) + 1;
  }
  return counts;
}

function itemName(item: ItemResult): string {
  const key = terminalField(item.key);
  const title = terminalField(item.title ?? '');
  return title ? `${title} (${key})` : key;
}

function stateLine(job: JobSnapshot): string | undefined {
  switch (job.state) {
    case ExternalImportJobState.Completed:
      return undefined;
    case ExternalImportJobState.Cancelled:
      return `The run was cancelled. Run "droid import run --resume ${terminalField(job.importId)}" to import the rest.`;
    case ExternalImportJobState.Interrupted:
      return `The run was interrupted. Run "droid import run --resume ${terminalField(job.importId)}" to import the rest.`;
    case ExternalImportJobState.Failed:
      return `The run failed (${terminalField(words(job.failureReason ?? ExternalImportReasonCode.Unknown))}).`;
    default:
      return `The run is ${terminalField(words(job.state))}.`;
  }
}

/** The results of one run: counts first, then failures, then what is left. */
function jobSummaryLines(
  job: JobSnapshot,
  items: readonly ItemResult[]
): string[] {
  const counts = countByState(items);
  const lines = [
    `Imported ${counts[ExternalImportItemState.Imported]}, updated ${counts[ExternalImportItemState.Updated]}, skipped ${counts[ExternalImportItemState.Skipped]}, failed ${counts[ExternalImportItemState.Failed]}.`,
  ];
  const state = stateLine(job);
  if (state !== undefined) lines.push(state);
  const skipped = items.filter(
    (item) => item.state === ExternalImportItemState.Skipped
  );
  if (skipped.length > 0) {
    lines.push(`Skipped: ${countList(countByReason(skipped))}.`);
  }
  const failed = items.filter(
    (item) => item.state === ExternalImportItemState.Failed
  );
  if (failed.length > 0) {
    lines.push('Failed:');
    for (const item of failed) {
      const stage =
        item.stage === undefined ? '' : ` while ${terminalField(item.stage)}`;
      lines.push(
        `  ${sourceLabel(item.source)}  ${itemName(item)}: ${terminalField(words(item.reason ?? ExternalImportReasonCode.Unknown))}${stage}`
      );
    }
  }
  if (job.next !== undefined && job.next.remaining > 0) {
    lines.push(
      `${job.next.remaining} more sessions match these filters. Run "droid import run --continue ${terminalField(job.importId)}" to import the next ${EXTERNAL_IMPORT_RUN_LIMIT}.`
    );
  }
  const pending = items.filter((item) =>
    item.flags?.includes(ExternalImportSessionFlag.CloudRecordPending)
  ).length;
  if (pending > 0) {
    lines.push(
      `${pending} cloud record${pending === 1 ? ' is' : 's are'} still pending; they are sent later.`
    );
  }
  lines.push(`Import id: ${terminalField(job.importId)}`);
  return lines;
}

/** The summary `run` ends with. */
export function runSummaryLines(
  job: JobSnapshot,
  items: readonly ItemResult[],
  unavailableSources: readonly SourceSummary[] = []
): string[] {
  return [
    ...jobSummaryLines(job, items),
    ...unreadSourceLines(unavailableSources),
    RELOAD_HINT,
  ];
}

function runnerText(runner: ExternalImportRunner | undefined): string {
  return runner === ExternalImportRunner.ThisDaemon
    ? 'in this process'
    : 'in the Factory app or another terminal';
}

function jobLine(job: JobSnapshot): string {
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  let failed = 0;
  for (const { sessions } of job.sources) {
    imported += sessions.imported;
    updated += sessions.updated;
    skipped += sessions.skipped;
    failed += sessions.failed;
  }
  const ended =
    job.endedAtMs === undefined ? '' : `, ended ${formatTime(job.endedAtMs)}`;
  const attention = job.needsAttention ? ', needs attention' : '';
  return `  ${terminalField(job.importId)}  ${terminalField(words(job.state))}  ${runnerText(job.runner)}  imported ${imported}, updated ${updated}, skipped ${skipped}, failed ${failed}  started ${formatTime(job.createdAtMs)}${ended}${attention}`;
}

/** `status` without an id: running, interrupted and recent runs. */
export function runListLines(runs: readonly JobSnapshot[]): string[] {
  if (runs.length === 0) return ['No import runs on this computer.'];
  const running = runs.filter(
    (run) => !EXTERNAL_IMPORT_FINAL_JOB_STATES.has(run.state)
  );
  const interrupted = runs.filter(
    (run) => run.state === ExternalImportJobState.Interrupted
  );
  const recent = runs.filter(
    (run) =>
      EXTERNAL_IMPORT_FINAL_JOB_STATES.has(run.state) &&
      run.state !== ExternalImportJobState.Interrupted
  );
  const groups: [string, JobSnapshot[]][] = [
    ['Running', running],
    ['Interrupted', interrupted],
    ['Recent', recent],
  ];
  const lines: string[] = [];
  for (const [heading, group] of groups) {
    if (group.length === 0) continue;
    if (lines.length > 0) lines.push('');
    lines.push(`${heading}:`, ...group.map(jobLine));
  }
  return lines;
}

/** `status <importId>`. */
export function jobStatusLines(
  job: JobSnapshot,
  items: readonly ItemResult[]
): string[] {
  return [jobLine(job).trimStart(), ...jobSummaryLines(job, items)];
}

function removedLine(item: ItemResult): string {
  const id =
    item.factorySessionId === undefined
      ? ''
      : `  ${terminalField(item.factorySessionId)}`;
  return `  ${sourceLabel(item.source)}  ${itemName(item)}${id}`;
}

function keptLines(kept: readonly ItemResult[]): string[] {
  if (kept.length === 0) return [];
  const lines = [`Kept ${kept.length}:`];
  for (const item of kept) {
    const reason =
      item.reason === ExternalImportReasonCode.ChangedInFactory
        ? ' (changed in Factory)'
        : item.reason === undefined
          ? ''
          : ` (${terminalField(words(item.reason))})`;
    lines.push(`${removedLine(item)}${reason}`);
  }
  if (
    kept.some(
      (item) => item.reason === ExternalImportReasonCode.ChangedInFactory
    )
  ) {
    lines.push(
      'These sessions were changed in Factory after import. To remove them, select them in the Factory app.'
    );
  }
  if (
    kept.some((item) => item.reason === ExternalImportReasonCode.SessionOpen)
  ) {
    lines.push(REMOVE_IN_APP_HINT);
  }
  return lines;
}

/** What `remove` will delete and keep, before it asks. */
export function removePlanLines(preview: RemoveRunResult): string[] {
  return [
    preview.removed.length === 0
      ? 'Nothing to delete.'
      : `Will delete ${preview.removed.length}:`,
    ...preview.removed.map(removedLine),
    ...keptLines(preview.kept),
  ];
}

export function removeResultLines(result: RemoveRunResult): string[] {
  return [`Deleted ${result.removed.length}.`, ...keptLines(result.kept)];
}

/** "--since "30": expected <N>d or YYYY-MM-DD". */
export function usageMessage(error: ImportUsageError): string {
  const subject = [
    error.option,
    error.value === undefined ? undefined : JSON.stringify(error.value),
  ]
    .filter((part) => part !== undefined)
    .join(' ');
  const reason =
    error.sessionReason === undefined ? '' : ` (${words(error.sessionReason)})`;
  return subject === ''
    ? `${error.message}${reason}`
    : `${subject}: ${error.message}${reason}`;
}

/** The terminal's message for a request the library refused. */
export function requestFailureMessage(
  failure: ExternalImportRequestFailure
): string {
  switch (failure.reason) {
    case ExternalImportRequestErrorCode.Forbidden:
      return 'Importing sessions is not available for this account.';
    case ExternalImportRequestErrorCode.PlanExpired:
      return 'The list of sessions expired before the run started. Run the command again.';
    case ExternalImportRequestErrorCode.UnknownImport:
      return 'No import run with that id is known on this computer. "droid import status" lists the runs.';
    case ExternalImportRequestErrorCode.AnotherImportRunning:
      return `Another import is running (${failure.importId ?? 'id unknown'}), ${runnerText(failure.runner)}. Wait for it to finish, then try again.`;
    case ExternalImportRequestErrorCode.OverRunLimit:
      return `A run takes at most ${EXTERNAL_IMPORT_RUN_LIMIT} sessions.`;
    case ExternalImportRequestErrorCode.NotSignedIn:
      return 'You are not signed in to Factory. Run droid to sign in, then try again.';
    case ExternalImportRequestErrorCode.IdentityUnavailable:
      return 'Factory could not be reached to confirm who is signed in. Try again when you are online.';
    case ExternalImportRequestErrorCode.StateUnwritable:
      return "The import's state files in the Factory folder could not be read or written.";
    default:
      return `The request was refused (${words(failure.reason)}).`;
  }
}
