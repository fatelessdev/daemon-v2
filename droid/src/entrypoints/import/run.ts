import { randomUUID } from 'node:crypto';

import {
  EXTERNAL_IMPORT_MAX_PAGE_SIZE,
  EXTERNAL_IMPORT_RUN_LIMIT,
  ExternalImportItemState,
  ExternalImportJobState,
  ExternalImportReasonCode,
  ExternalImportRequestErrorCode,
  ExternalImportRetryItems,
  ExternalImportSource,
  ExternalImportSourceAvailability,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import {
  createDefaultImporterHost,
  createExternalImportService,
  ExternalImportRequestFailure,
  ImporterHostKind,
} from '@factory/runtime/external-import';

import {
  ALL_SELECTION_GROUPS,
  CLEAR_LINE,
} from '@/entrypoints/import/constants';
import {
  ImportExitCode,
  ImportSelectionMode,
} from '@/entrypoints/import/enums';
import { ImportUsageError } from '@/entrypoints/import/errors';
import {
  jobStatusLines,
  planLines,
  progressText,
  removePlanLines,
  removeResultLines,
  requestFailureMessage,
  runListLines,
  runSummaryLines,
  scanLines,
  terminalField,
  unreadableSourceLines,
  unreadSourceLines,
  usageMessage,
} from '@/entrypoints/import/format';
import type {
  ImportFilterCommandOptions,
  ImportFilters,
  ImportRemoveCommandOptions,
  ImportRunCommandOptions,
  ImportRunControls,
  ImportSelection,
  ImportStatusCommandOptions,
  ListedSource,
  ProgressLine,
  ScanOutcome,
} from '@/entrypoints/import/types';
import {
  chooseSessions,
  parseRunSelection,
  readFilters,
  requestedSourcesUnavailable,
  withPlanWindow,
} from '@/entrypoints/import/utils';
import { getRuntimeAuthConfig } from '@/environment';
import { PromptClosedError, PromptInterruptedError } from '@/utils/errors';
import { exitWithCode } from '@/utils/exitWithCode';
import { promptForYesNo } from '@/utils/prompt';

import type {
  ExternalImportService,
  GetJobResult,
  ItemResult,
  JobSnapshot,
  ListSessionsResult,
  SourceSummary,
  StartParams,
} from '@factory/runtime/external-import';

function print(lines: readonly string[]): void {
  process.stdout.write(`${lines.join('\n')}\n`);
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function writeError(
  json: boolean | undefined,
  message: string,
  data: Record<string, string>
): void {
  process.stderr.write(
    json
      ? `${JSON.stringify({ error: { ...data, message } })}\n`
      : `error: ${terminalField(message)}\n`
  );
}

function createService(): ExternalImportService {
  return createExternalImportService(
    createDefaultImporterHost({
      kind: ImporterHostKind.Terminal,
      getRuntimeAuthConfig,
    })
  );
}

function exitCodeForRequest(
  reason: ExternalImportRequestErrorCode
): ImportExitCode {
  switch (reason) {
    case ExternalImportRequestErrorCode.AnotherImportRunning:
      return ImportExitCode.AnotherImportRunning;
    case ExternalImportRequestErrorCode.NotSignedIn:
      return ImportExitCode.NotSignedIn;
    case ExternalImportRequestErrorCode.UnknownImport:
    case ExternalImportRequestErrorCode.OverRunLimit:
      return ImportExitCode.Usage;
    default:
      return ImportExitCode.Failed;
  }
}

/** A code for the log; never the error's text. */
function failureReason(error: unknown): string {
  if (error instanceof ExternalImportRequestFailure) return error.reason;
  if (error instanceof ImportUsageError) return 'usage';
  return 'unexpected';
}

function reportFailure(
  error: unknown,
  json: boolean | undefined
): ImportExitCode {
  if (error instanceof ExternalImportRequestFailure) {
    writeError(json, requestFailureMessage(error), {
      reason: error.reason,
      ...(error.importId === undefined ? {} : { importId: error.importId }),
      ...(error.runner === undefined ? {} : { runner: error.runner }),
    });
    return exitCodeForRequest(error.reason);
  }
  if (error instanceof ImportUsageError) {
    writeError(json, usageMessage(error), { reason: 'usage' });
    return ImportExitCode.Usage;
  }
  // The user's own terminal; the log gets only the code.
  writeError(json, error instanceof Error ? error.message : String(error), {
    reason: ExternalImportReasonCode.InternalError,
  });
  return ImportExitCode.Failed;
}

async function finish(
  json: boolean | undefined,
  action: () => Promise<ImportExitCode>
): Promise<void> {
  let code: ImportExitCode;
  try {
    code = await action();
  } catch (error) {
    const reason = failureReason(error);
    if (reason !== ExternalImportRequestErrorCode.StateUnwritable) {
      logWarn('[ExternalImport] CLI command ended with an error', { reason });
    }
    code = reportFailure(error, json);
  }
  await exitWithCode(code);
}

function isInteractive(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

/** Refuses before any work when the command would have to ask and cannot. */
function requireConfirmable(options: { yes?: boolean; json?: boolean }): void {
  if (options.yes) return;
  if (options.json) {
    throw new ImportUsageError(
      '--json cannot ask for confirmation; pass --yes as well.'
    );
  }
  if (!isInteractive()) {
    throw new ImportUsageError(
      'Not on a terminal, so the command cannot ask for confirmation; pass --yes.'
    );
  }
}

/**
 * Asks before a change; `undefined` to go ahead, otherwise the exit code.
 * Ctrl-C at the prompt stops as it does during a run, and input that ends
 * before an answer declines.
 */
async function confirm(
  question: string,
  declined: string
): Promise<ImportExitCode | undefined> {
  try {
    if (await promptForYesNo(question, { defaultValue: false })) {
      return undefined;
    }
  } catch (error) {
    if (error instanceof PromptInterruptedError) {
      process.stdout.write('\n');
      return ImportExitCode.Interrupted;
    }
    if (!(error instanceof PromptClosedError)) throw error;
    process.stdout.write('\n');
  }
  print([declined]);
  return ImportExitCode.Usage;
}

async function listSource(
  service: ExternalImportService,
  planId: string,
  source: ListedSource['source'],
  filters: ImportFilters
): Promise<ListedSource> {
  const items: ListedSource['items'] = [];
  let cursor: string | undefined;
  let page: ListSessionsResult;
  do {
    page = await service.listItems({
      planId,
      source,
      ...(filters.sinceMs === undefined
        ? {}
        : { window: { sinceMs: filters.sinceMs } }),
      ...(filters.projectPath === undefined
        ? {}
        : { projectPath: filters.projectPath }),
      ...(cursor === undefined ? {} : { cursor }),
      limit: EXTERNAL_IMPORT_MAX_PAGE_SIZE,
      waitForCounts: true,
    });
    for (const item of page.items) items.push(item);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return {
    source,
    items,
    counts: page.counts,
    countsComplete: page.countsComplete,
    level1: page.level1,
  };
}

async function scan(
  service: ExternalImportService,
  filters: ImportFilters
): Promise<ScanOutcome> {
  const discover = await service.discover(
    filters.extraRoots.length === 0 ? {} : { extraRoots: filters.extraRoots }
  );
  const listed = withPlanWindow(filters, discover);
  const sources: ListedSource[] = [];
  for (const summary of discover.sources) {
    if (filters.sources && !filters.sources.includes(summary.source)) continue;
    if (summary.availability !== ExternalImportSourceAvailability.Available) {
      continue;
    }
    sources.push(
      await listSource(service, discover.planId, summary.source, listed)
    );
  }
  return { discover, sources };
}

async function getWithResults(
  service: ExternalImportService,
  importId: string
): Promise<{ job: JobSnapshot; items: ItemResult[] }> {
  const items: ItemResult[] = [];
  let cursor: string | undefined;
  let page: GetJobResult;
  do {
    page = await service.get({
      importId,
      results: {
        limit: EXTERNAL_IMPORT_MAX_PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor }),
      },
    });
    for (const item of page.results?.items ?? []) items.push(item);
    cursor = page.results?.nextCursor;
  } while (cursor !== undefined);
  return { job: page.job, items };
}

function createProgressLine(enabled: boolean): ProgressLine {
  let shown = false;
  return {
    show(text) {
      if (!enabled) return;
      process.stdout.write(`${CLEAR_LINE}${text}`);
      shown = true;
    },
    clear() {
      if (!shown) return;
      process.stdout.write(CLEAR_LINE);
      shown = false;
    },
  };
}

function exitCodeForJob(
  job: JobSnapshot,
  items: readonly ItemResult[]
): ImportExitCode {
  if (job.state !== ExternalImportJobState.Completed) {
    return ImportExitCode.Failed;
  }
  return items.some((item) => item.state === ExternalImportItemState.Failed)
    ? ImportExitCode.Failed
    : ImportExitCode.Ok;
}

/**
 * Starts the run and waits for it. The first Ctrl-C cancels after the
 * sessions being written and still prints the summary; a second one (or one
 * before the run started) stops at once.
 */
async function execute(
  service: ExternalImportService,
  params: StartParams,
  json: boolean,
  unavailableSources: readonly SourceSummary[] = []
): Promise<ImportExitCode> {
  const { importId } = params;
  const progress = createProgressLine(!json && process.stdout.isTTY === true);
  let started = false;
  let interrupts = 0;
  let exiting = false;
  const onSigint = (): void => {
    interrupts += 1;
    progress.clear();
    if (!started || interrupts > 1) {
      exiting = true;
      // Synchronous: marks the run interrupted and frees the lease before
      // the process goes.
      service.shutdown();
      void exitWithCode(ImportExitCode.Interrupted);
      return;
    }
    process.stderr.write(
      'Stopping after the sessions being written. Press Ctrl-C again to stop now.\n'
    );
    service.cancel({ importId }).catch((error: unknown) => {
      const reason = failureReason(error);
      if (reason !== ExternalImportRequestErrorCode.StateUnwritable) {
        logWarn('[ExternalImport] CLI cancel request failed', { reason });
      }
    });
  };
  process.on('SIGINT', onSigint);
  try {
    try {
      await service.start(params, ({ job }) => {
        if (exiting || interrupts > 0) return;
        progress.show(progressText(job));
      });
    } catch (error) {
      // A press before the run began shut the service down, which stops
      // the start as well.
      if (exiting) return ImportExitCode.Interrupted;
      throw error;
    }
    started = true;
    const final = await service.waitForJob(importId);
    if (exiting) return ImportExitCode.Interrupted;
    progress.clear();
    const { items } = await getWithResults(service, importId);
    if (json) {
      printJson({
        job: final,
        items,
        ...(unavailableSources.length === 0 ? {} : { unavailableSources }),
      });
    } else {
      print(runSummaryLines(final, items, unavailableSources));
    }
    return interrupts > 0
      ? ImportExitCode.Interrupted
      : exitCodeForJob(final, items);
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}

export async function runScan(
  options: ImportFilterCommandOptions
): Promise<void> {
  await finish(options.json, async () => {
    const filters = await readFilters(options, {
      nowMs: Date.now(),
      defaultWindow: true,
    });
    const outcome = await scan(createService(), filters);
    const selection = chooseSessions(
      outcome.sources,
      { mode: ImportSelectionMode.Default },
      { explicitWindow: filters.sinceMs !== undefined }
    );
    if (options.json) {
      printJson(outcome);
    } else {
      print(
        scanLines(outcome, selection, withPlanWindow(filters, outcome.discover))
      );
    }
    const { unreadable } = requestedSourcesUnavailable(
      outcome,
      filters.sources ?? Object.values(ExternalImportSource)
    );
    return unreadable ? ImportExitCode.Failed : ImportExitCode.Ok;
  });
}

async function runSelected(
  requested: ImportSelection,
  options: ImportFilterCommandOptions & ImportRunControls
): Promise<ImportExitCode> {
  if (!options.dryRun) requireConfirmable(options);
  const service = createService();
  const importId = randomUUID();
  let start: StartParams;
  let plan: string[];
  let planJson: Record<string, unknown>;
  let unavailableSources: SourceSummary[] = [];
  if (requested.mode === ImportSelectionMode.Continue) {
    const { job } = await service.get({ importId: requested.importId });
    const remaining = job.next?.remaining ?? 0;
    if (remaining === 0) {
      if (options.json) printJson({ job: null, items: [] });
      else
        print([
          `Run ${terminalField(requested.importId)} left no sessions to continue.`,
        ]);
      return ImportExitCode.Ok;
    }
    plan = [
      `Continue run ${terminalField(requested.importId)}: import the next ${Math.min(remaining, EXTERNAL_IMPORT_RUN_LIMIT)} of the ${remaining} sessions it left.`,
    ];
    planJson = { continueOf: job };
    start = {
      importId,
      selection: { sessions: { continueOf: requested.importId } },
    };
  } else if (requested.mode === ImportSelectionMode.Resume) {
    const { job } = await service.get({ importId: requested.importId });
    plan = [
      `Resume run ${terminalField(requested.importId)} (${terminalField(job.state)}): import the sessions it did not finish.`,
    ];
    planJson = { retryOf: job };
    start = {
      importId,
      selection: { sessions: [] },
      retry: {
        of: requested.importId,
        items: ExternalImportRetryItems.Unfinished,
      },
    };
  } else {
    const filters = await readFilters(options, {
      nowMs: Date.now(),
      defaultWindow: requested.mode !== ImportSelectionMode.Named,
    });
    const sources =
      filters.sources ??
      (requested.mode === ImportSelectionMode.Named
        ? [...new Set(requested.sessions.map(({ source }) => source))]
        : Object.values(ExternalImportSource));
    const outcome = await scan(service, { ...filters, sources });
    const availability = requestedSourcesUnavailable(outcome, sources);
    unavailableSources = availability.unavailableSources;
    if (availability.unreadable) {
      if (options.json) printJson({ job: null, items: [], unavailableSources });
      else print(unreadableSourceLines(unavailableSources));
      return ImportExitCode.Failed;
    }
    const selection = chooseSessions(outcome.sources, requested, {
      explicitWindow: filters.sinceMs !== undefined,
    });
    if (selection.items.length === 0) {
      if (options.json) {
        printJson({
          job: null,
          items: [],
          ...(unavailableSources.length === 0 ? {} : { unavailableSources }),
        });
      } else {
        print(['Nothing to import.']);
      }
      return ImportExitCode.Ok;
    }
    plan = [...planLines(selection), ...unreadSourceLines(unavailableSources)];
    planJson = {
      sessions: selection.items,
      remaining: selection.remaining,
      ...(unavailableSources.length === 0 ? {} : { unavailableSources }),
    };
    start = {
      importId,
      planId: outcome.discover.planId,
      selection: {
        sessions: selection.items.map((item) => ({
          source: item.source,
          sourceSessionId: item.sourceSessionId,
        })),
      },
      ...(selection.options === undefined
        ? {}
        : { options: selection.options }),
    };
    if (requested.mode === ImportSelectionMode.All) {
      start.sources = sources;
      start.groups = [...ALL_SELECTION_GROUPS];
    } else if (requested.mode === ImportSelectionMode.Default) {
      start.groups = [];
    }
  }

  if (options.dryRun) {
    if (options.json) printJson({ dryRun: true, ...planJson });
    else print(plan);
    return ImportExitCode.Ok;
  }
  if (!options.json) print(plan);
  if (!options.yes) {
    const declined = await confirm(
      'Start the import? [y/N] ',
      'Nothing was imported.'
    );
    if (declined !== undefined) return declined;
  }
  return await execute(
    service,
    start,
    options.json === true,
    unavailableSources
  );
}

export async function runRun(options: ImportRunCommandOptions): Promise<void> {
  await finish(options.json, () =>
    runSelected(parseRunSelection(options), options)
  );
}

export async function runStatus(
  importId: string | undefined,
  options: ImportStatusCommandOptions
): Promise<void> {
  await finish(options.json, async () => {
    const service = createService();
    if (importId === undefined) {
      const runs: JobSnapshot[] = [];
      let cursor: string | undefined;
      do {
        const page = await service.listRuns(
          cursor === undefined ? {} : { cursor }
        );
        for (const run of page.runs) runs.push(run);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      if (options.json) printJson({ runs });
      else print(runListLines(runs));
      return ImportExitCode.Ok;
    }
    // `listRuns` recovers runs whose process is gone; `get` alone does not.
    await service.listRuns({ limit: 1 });
    const { job, items } = await getWithResults(service, importId);
    if (options.json) printJson({ job, items });
    else print(jobStatusLines(job, items));
    return ImportExitCode.Ok;
  });
}

export async function runRemove(
  importId: string,
  options: ImportRemoveCommandOptions
): Promise<void> {
  await finish(options.json, async () => {
    requireConfirmable(options);
    const service = createService();
    const request = { importId };
    const preview = await service.remove({ ...request, dryRun: true });
    if (preview.removed.length === 0) {
      if (options.json) printJson(preview);
      else print(removePlanLines(preview));
      return ImportExitCode.Ok;
    }
    if (!options.json) print(removePlanLines(preview));
    if (!options.yes) {
      const declined = await confirm(
        `Delete ${preview.removed.length} session${preview.removed.length === 1 ? '' : 's'}? [y/N] `,
        'Nothing was deleted.'
      );
      if (declined !== undefined) return declined;
    }
    const result = await service.remove(request);
    if (options.json) printJson(result);
    else print(removeResultLines(result));
    return ImportExitCode.Ok;
  });
}
