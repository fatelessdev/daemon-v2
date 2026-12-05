import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  EXTERNAL_IMPORT_RUN_LIMIT,
  ExternalImportPreState,
  ExternalImportReasonCode,
  ExternalImportSource,
  ExternalImportSourceAvailability,
} from '@factory/droid-sdk-core/protocol/daemon';
import { isEligibleSession } from '@factory/runtime/external-import';
import { expandTilde } from '@factory/runtime/shell/path-expansion';
import {
  getErrorCode,
  isMissingPathError,
} from '@factory/utils/errors/errorCode';

import { ALL_SELECTION_GROUPS, DAY_MS } from '@/entrypoints/import/constants';
import { ImportSelectionMode } from '@/entrypoints/import/enums';
import { ImportUsageError } from '@/entrypoints/import/errors';
import type {
  ImportFilterCommandOptions,
  ImportFilters,
  ImportRunCommandOptions,
  ImportSelection,
  ListedSelection,
  ListedSource,
  NamedSession,
  RunSelection,
  ScanOutcome,
} from '@/entrypoints/import/types';

import type {
  DiscoverResult,
  ExtraRoot,
  SessionItem,
  SessionKey,
  SourceSummary,
} from '@factory/runtime/external-import';

function readSource(value: string, option: string): ExternalImportSource {
  const source = Object.values(ExternalImportSource).find(
    (candidate) => candidate === value
  );
  if (source === undefined) {
    throw new ImportUsageError(
      'unknown source; use claude-code, codex or cursor',
      { option, value }
    );
  }
  return source;
}

/** `--source a,b`; absent means every source. */
function parseSources(
  value: string | undefined
): ExternalImportSource[] | undefined {
  if (value === undefined) return undefined;
  const names = value
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  if (names.length === 0) {
    throw new ImportUsageError(
      'name at least one of claude-code, codex and cursor',
      { option: '--source' }
    );
  }
  return [...new Set(names.map((name) => readSource(name, '--source')))];
}

/**
 * `--since <N>d` (the last N days) or `--since YYYY-MM-DD` (from local
 * midnight of that day), as the start of the window in epoch milliseconds.
 */
function parseSince(value: string, nowMs: number): number {
  const days = /^(\d+)d$/.exec(value);
  if (days) {
    const count = Number(days[1]);
    if (!Number.isSafeInteger(count) || count < 1) {
      throw new ImportUsageError('give at least 1d', {
        option: '--since',
        value,
      });
    }
    const cutoff = nowMs - count * DAY_MS;
    if (Number.isNaN(new Date(cutoff).getTime())) {
      throw new ImportUsageError('too far back', {
        option: '--since',
        value,
      });
    }
    return cutoff;
  }
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (date) {
    const [year, month, day] = [
      Number(date[1]),
      Number(date[2]),
      Number(date[3]),
    ];
    const start = new Date(year, month - 1, day);
    if (
      start.getFullYear() !== year ||
      start.getMonth() !== month - 1 ||
      start.getDate() !== day
    ) {
      throw new ImportUsageError('not a date', { option: '--since', value });
    }
    if (start.getTime() > nowMs) {
      throw new ImportUsageError('the date is in the future', {
        option: '--since',
        value,
      });
    }
    return start.getTime();
  }
  throw new ImportUsageError('expected <N>d or YYYY-MM-DD', {
    option: '--since',
    value,
  });
}

/** `--root <source>=<path>`, the path made absolute. */
function parseRoots(values: readonly string[]): ExtraRoot[] {
  return values.map((value) => {
    const separator = value.indexOf('=');
    const folder = separator < 0 ? '' : value.slice(separator + 1);
    if (folder === '') {
      throw new ImportUsageError('expected <source>=<path>', {
        option: '--root',
        value,
      });
    }
    return {
      source: readSource(value.slice(0, separator), '--root'),
      path: path.resolve(expandTilde(folder)),
    };
  });
}

/** `--session <source>:<id>`, deduplicated in the order given. */
function parseSessionKeys(values: readonly string[]): NamedSession[] {
  const byKey = new Map<SessionKey, ExternalImportSource>();
  for (const value of values) {
    const separator = value.indexOf(':');
    const id = separator < 0 ? '' : value.slice(separator + 1);
    if (id === '') {
      throw new ImportUsageError('expected <source>:<id>', {
        option: '--session',
        value,
      });
    }
    const source = readSource(value.slice(0, separator), '--session');
    byKey.set(`${source}:${id}`, source);
  }
  return [...byKey].map(([key, source]) => ({ key, source }));
}

export function parseRunSelection(
  options: ImportRunCommandOptions
): ImportSelection {
  const {
    all,
    continue: continueOf,
    resume,
    session,
    includeRemoved,
    replaceRewritten,
  } = options;
  const modes = [
    all === true,
    session.length > 0,
    continueOf !== undefined,
    resume !== undefined,
  ].filter(Boolean).length;
  if (modes > 1) {
    throw new ImportUsageError(
      'Use only one of --all, --session, --continue and --resume.'
    );
  }
  if (session.length > 0) {
    return {
      mode: ImportSelectionMode.Named,
      sessions: parseSessionKeys(session),
      includeRemoved: includeRemoved === true,
      replaceRewritten: replaceRewritten === true,
    };
  }
  if (includeRemoved || replaceRewritten) {
    throw new ImportUsageError('requires --session', {
      option: includeRemoved ? '--include-removed' : '--replace-rewritten',
    });
  }
  if (continueOf !== undefined || resume !== undefined) {
    if (
      options.source !== undefined ||
      options.since !== undefined ||
      options.project !== undefined ||
      options.root.length > 0
    ) {
      throw new ImportUsageError(
        'uses the filters of the earlier run; drop --source, --since, --project and --root',
        { option: continueOf !== undefined ? '--continue' : '--resume' }
      );
    }
    if (continueOf !== undefined)
      return { mode: ImportSelectionMode.Continue, importId: continueOf };
    if (resume !== undefined)
      return { mode: ImportSelectionMode.Resume, importId: resume };
  }
  return { mode: all ? ImportSelectionMode.All : ImportSelectionMode.Default };
}

/** `--project <path>` as the absolute real path of an existing folder. */
async function resolveProjectPath(
  value: string | undefined
): Promise<string | undefined> {
  if (value === undefined) return undefined;
  let resolved: string;
  try {
    resolved = await realpath(path.resolve(expandTilde(value)));
  } catch (error) {
    throw new ImportUsageError(
      isMissingPathError(error)
        ? 'the folder does not exist'
        : `the folder could not be opened (${getErrorCode(error) ?? 'unknown error'})`,
      { option: '--project', value, cause: error }
    );
  }
  if (!(await stat(resolved)).isDirectory()) {
    throw new ImportUsageError('not a folder', { option: '--project', value });
  }
  return resolved;
}

/**
 * The filters of `scan` and `run`. A named selection can omit the default
 * window so a session can be found regardless of its age.
 */
export async function readFilters(
  options: ImportFilterCommandOptions,
  { nowMs, defaultWindow }: { nowMs: number; defaultWindow: boolean }
): Promise<ImportFilters> {
  const sources = parseSources(options.source);
  const sinceMs =
    options.since === undefined ? undefined : parseSince(options.since, nowMs);
  const extraRoots = parseRoots(options.root);
  const projectPath = await resolveProjectPath(options.project);
  return {
    ...(sources === undefined ? {} : { sources }),
    ...(sinceMs === undefined ? {} : { sinceMs }),
    ...(sinceMs === undefined && defaultWindow ? { defaultWindow: true } : {}),
    ...(projectPath === undefined ? {} : { projectPath }),
    extraRoots,
  };
}

/** The filters with the default window starting where the plan's does. */
export function withPlanWindow(
  filters: ImportFilters,
  discover: DiscoverResult
): ImportFilters {
  return filters.defaultWindow
    ? { ...filters, sinceMs: discover.defaultWindowSinceMs }
    : filters;
}

/**
 * Whether an unavailable source failed to be read, rather than having no
 * store here; a source with no reason counts as having none, as the runner
 * reads it.
 */
export function isUnreadSource(summary: SourceSummary): boolean {
  return (
    summary.availability === ExternalImportSourceAvailability.Unavailable &&
    (summary.unavailableReason ?? ExternalImportReasonCode.NotFound) !==
      ExternalImportReasonCode.NotFound
  );
}

/**
 * The requested sources discovery found unavailable, and whether the
 * request failed: none of them was listed and one could not be read.
 */
export function requestedSourcesUnavailable(
  outcome: ScanOutcome,
  sources: readonly ExternalImportSource[]
): { unavailableSources: SourceSummary[]; unreadable: boolean } {
  const unavailableSources = outcome.discover.sources.filter(
    (summary) =>
      sources.includes(summary.source) &&
      summary.availability === ExternalImportSourceAvailability.Unavailable
  );
  return {
    unavailableSources,
    unreadable:
      outcome.sources.length === 0 && unavailableSources.some(isUnreadSource),
  };
}

function newestFirst(items: readonly SessionItem[]): SessionItem[] {
  return [...items].sort((a, b) => b.lastActivityMs - a.lastActivityMs);
}

function capped(items: readonly SessionItem[]): RunSelection {
  const sorted = newestFirst(items);
  return {
    items: sorted.slice(0, EXTERNAL_IMPORT_RUN_LIMIT),
    remaining: Math.max(0, sorted.length - EXTERNAL_IMPORT_RUN_LIMIT),
  };
}

/**
 * Bulk selection leaves sessions that need an explicit opt-in for a named
 * selection, matching the sessions a continuation can take. The default
 * selection is the plan's while the window is the plan's; in a window the
 * user gave, whose older part the plan's selection never reaches, it is every
 * session a continuation of the run would take.
 */
export function chooseSessions(
  listed: readonly ListedSource[],
  selection: ListedSelection,
  { explicitWindow }: { explicitWindow: boolean } = { explicitWindow: false }
): RunSelection {
  const items = listed.flatMap((source) => source.items);
  if (selection.mode === ImportSelectionMode.Named) {
    const byKey = new Map(items.map((item) => [item.key, item]));
    const rewritten: SessionKey[] = [];
    const named = selection.sessions.map(({ key }) => {
      const item = byKey.get(key);
      if (item === undefined) {
        throw new ImportUsageError(
          'not among the listed sessions; "droid import scan --json" lists every session with its key',
          { option: '--session', value: key }
        );
      }
      if (
        !item.selectable &&
        item.reason === ExternalImportReasonCode.SessionOpen
      ) {
        throw new ImportUsageError(
          'the terminal cannot tell whether this imported session is open; update or replace it in the Factory app',
          { option: '--session', value: key, reason: item.reason }
        );
      }
      if (!item.selectable) {
        throw new ImportUsageError('this session cannot be imported', {
          option: '--session',
          value: key,
          ...(item.reason === undefined ? {} : { reason: item.reason }),
        });
      }
      if (
        item.preState === ExternalImportPreState.RemovedByUser &&
        !selection.includeRemoved
      ) {
        throw new ImportUsageError(
          'this session was removed; pass --include-removed to import it again',
          {
            option: '--session',
            value: key,
          }
        );
      }
      if (item.preState === ExternalImportPreState.SourceRewritten) {
        if (!selection.replaceRewritten) {
          throw new ImportUsageError(
            'the source history was rewritten; pass --replace-rewritten to replace the existing import',
            {
              option: '--session',
              value: key,
            }
          );
        }
        rewritten.push(key);
      }
      return item;
    });
    if (named.length > EXTERNAL_IMPORT_RUN_LIMIT) {
      throw new ImportUsageError(
        `a run takes at most ${EXTERNAL_IMPORT_RUN_LIMIT} sessions`,
        {
          option: '--session',
        }
      );
    }
    return {
      items: newestFirst(named),
      remaining: 0,
      ...(selection.includeRemoved || rewritten.length > 0
        ? {
            options: {
              ...(selection.includeRemoved ? { includeRemoved: true } : {}),
              ...(rewritten.length > 0 ? { replaceRewritten: rewritten } : {}),
            },
          }
        : {}),
    };
  }
  if (selection.mode === ImportSelectionMode.All) {
    return capped(
      items.filter((item) => isEligibleSession(item, ALL_SELECTION_GROUPS))
    );
  }
  return capped(
    items.filter((item) =>
      explicitWindow
        ? isEligibleSession(item, [])
        : item.selectable && item.defaultSelected
    )
  );
}
