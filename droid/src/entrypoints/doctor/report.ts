/**
 * Text output for `droid doctor`. In a terminal, every selected category
 * shows as a row that changes from pending to a spinner to its result. Each
 * category's details print above the rows in report order, as soon as that
 * category and every category before it are done. The finished row is also
 * the header of its details, so it stays where the live row was. Without a
 * terminal, only the headers and details print, in the same order.
 */
import chalk from 'chalk';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Queue from 'effect/Queue';
import * as Stdio from 'effect/Stdio';
import * as Stream from 'effect/Stream';

import {
  DiagnosticStatus,
  sanitizeDiagnosticText,
  summarizeDiagnostics,
  type DiagnosticDataValue,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';
import { truncateString } from '@factory/utils/text';

import { SPINNER_FRAMES } from '@/constants/constants';
import {
  CATEGORY_DEFINITIONS,
  MAX_REPORT_DETAIL_LENGTH,
} from '@/entrypoints/doctor/constants';
import { DoctorCategory } from '@/entrypoints/doctor/enums';
import { monotonicMillis } from '@/entrypoints/doctor/probe';
import type {
  CategoryProgress,
  DoctorReporter,
} from '@/entrypoints/doctor/types';

import type * as Cause from 'effect/Cause';

const SPINNER_INTERVAL_MS = 80;
/** Moves the cursor to the start of the line `lines` rows up. */
const cursorUp = (lines: number) => `\u001b[${lines}F`;
const ERASE_TO_END = '\u001b[J';
// Terminals that support synchronized output paint a redraw at once instead
// of showing the erased rows; other terminals ignore these sequences.
const BEGIN_SYNCHRONIZED_UPDATE = '\u001b[?2026h';
const END_SYNCHRONIZED_UPDATE = '\u001b[?2026l';

const STATUS_SYMBOLS: Record<DiagnosticStatus, string> = {
  [DiagnosticStatus.Pass]: chalk.green('\u2713'),
  [DiagnosticStatus.Warn]: chalk.yellow('!'),
  [DiagnosticStatus.Fail]: chalk.red('\u2717'),
  [DiagnosticStatus.Skip]: chalk.gray('-'),
};

export function sanitizeReportField(value: string): string {
  return sanitizeDiagnosticText(value);
}

function formatDataValue(value: DiagnosticDataValue): string {
  if (Array.isArray(value)) {
    return value.map((entry) => formatDataValue(entry)).join(', ');
  }
  if (typeof value === 'object' && value !== null) {
    return JSON.stringify(value);
  }
  return String(value);
}

/** The detail, cut to `limit`, followed by the full reason for the verdict. */
function describeResult(
  result: DiagnosticResult,
  limit = Number.POSITIVE_INFINITY
): string {
  const detail = result.detail ? sanitizeReportField(result.detail) : '';
  const shown =
    detail.length > limit ? `${truncateString(detail, limit - 1)}…` : detail;
  if (!result.reason) return shown;
  const reason = sanitizeReportField(result.reason);
  return shown ? `${shown}${/[.…]$/.test(shown) ? '' : '.'} ${reason}` : reason;
}

/** One concise, indented line per sub-check, in report order. */
function compactCategoryResults(
  category: DoctorCategory,
  results: DiagnosticResult[]
): string[] {
  return results.map((result) => {
    if (result.id === `${category}.opt-in`) {
      const name =
        CATEGORY_DEFINITIONS.find((entry) => entry.category === category)
          ?.name ?? category;
      return `  ${STATUS_SYMBOLS[DiagnosticStatus.Skip]} opt-in: --checks ${name} (can cost money)`;
    }
    const server =
      category === DoctorCategory.Mcp ? result.data?.server : undefined;
    const label =
      typeof server === 'string'
        ? `${sanitizeReportField(server)}${result.data?.disabled === true ? ' (disabled)' : ''}`
        : sanitizeReportField(result.label);
    const { transport, target } = result.data ?? {};
    const context =
      typeof server === 'string' &&
      typeof transport === 'string' &&
      typeof target === 'string'
        ? chalk.dim(
            ` (${sanitizeReportField(transport)} ${sanitizeReportField(target)})`
          )
        : '';
    const showDetail =
      result.status !== DiagnosticStatus.Pass ||
      category === DoctorCategory.Environment ||
      category === DoctorCategory.Binaries ||
      category === DoctorCategory.Updates ||
      category === DoctorCategory.Filesystem ||
      category === DoctorCategory.Git;
    const detail = showDetail
      ? describeResult(result, MAX_REPORT_DETAIL_LENGTH)
      : '';
    const duration =
      result.durationMs !== undefined
        ? chalk.gray(` (${result.durationMs}ms)`)
        : '';
    return `  ${STATUS_SYMBOLS[result.status]} ${label}${context}${detail ? `: ${detail}` : ''}${duration}`;
  });
}

function formatFlatResults({
  category,
  results,
  verbose,
}: {
  category: DoctorCategory;
  results: DiagnosticResult[];
  verbose: boolean;
}): string[] {
  if (!verbose) return compactCategoryResults(category, results);
  const lines: string[] = [];
  for (const result of results) {
    const description = describeResult(result);
    const detail = description ? chalk.dim(` \u2014 ${description}`) : '';
    const duration =
      verbose && result.durationMs !== undefined
        ? chalk.gray(` (${result.durationMs}ms)`)
        : '';
    lines.push(
      `  ${STATUS_SYMBOLS[result.status]} ${sanitizeReportField(result.label)}${detail}${duration}`
    );
    if (
      result.remediation &&
      (result.status === DiagnosticStatus.Warn ||
        result.status === DiagnosticStatus.Fail)
    ) {
      lines.push(
        chalk.dim(`      \u21b3 ${sanitizeReportField(result.remediation)}`)
      );
    }
    if (result.data) {
      for (const [key, value] of Object.entries(result.data)) {
        lines.push(
          chalk.dim(
            `      ${sanitizeReportField(key)}: ${sanitizeReportField(formatDataValue(value))}`
          )
        );
      }
    }
  }
  return lines;
}

function formatCategoryResults({
  category,
  results,
  verbose,
}: {
  category: DoctorCategory;
  results: DiagnosticResult[];
  verbose: boolean;
}): string[] {
  const format = (entries: DiagnosticResult[]) =>
    formatFlatResults({ category, results: entries, verbose });
  const nested = (entries: DiagnosticResult[]) =>
    format(entries).map((line) => `  ${line}`);

  if (category === DoctorCategory.Connectivity) {
    const hosts = new Map<string, DiagnosticResult[]>();
    const other: DiagnosticResult[] = [];
    for (const result of results) {
      const { host, step } = result.data ?? {};
      if (typeof host !== 'string' || typeof step !== 'string') {
        other.push(result);
        continue;
      }
      const entries = hosts.get(host) ?? [];
      entries.push(verbose ? result : { ...result, label: step });
      hosts.set(host, entries);
    }
    return [
      ...Array.from(hosts, ([host, entries]) => [
        `  ${sanitizeReportField(host)}`,
        ...nested(entries),
      ]).flat(),
      ...format(other),
    ];
  }

  if (category === DoctorCategory.Mcp) {
    return results.flatMap((result) => {
      const { phase, connectMs, toolsListMs, toolCount } = result.data ?? {};
      if (phase !== 'connect' && phase !== 'tools/list')
        return format([result]);
      const initialized = phase === 'tools/list';
      const listed = typeof toolCount === 'number';
      const steps: DiagnosticResult[] = [
        {
          id: `${result.id}.initialize`,
          category,
          label: 'Initialize',
          status: initialized ? DiagnosticStatus.Pass : result.status,
          detail: initialized ? undefined : result.detail,
          durationMs: typeof connectMs === 'number' ? connectMs : undefined,
        },
        {
          id: `${result.id}.tools-list`,
          category,
          label: `tools/list${typeof toolCount === 'number' ? ` (${toolCount} tools)` : ''}`,
          status: listed
            ? DiagnosticStatus.Pass
            : initialized
              ? result.status
              : DiagnosticStatus.Skip,
          detail: !initialized
            ? 'not attempted'
            : listed
              ? undefined
              : result.detail,
          durationMs: typeof toolsListMs === 'number' ? toolsListMs : undefined,
        },
      ];
      return [
        ...format([
          verbose
            ? result
            : {
                ...result,
                detail: listed ? result.detail : undefined,
                durationMs: undefined,
              },
        ]),
        ...nested(steps),
      ];
    });
  }
  return format(results);
}

export function formatSummary(results: DiagnosticResult[]): string[] {
  const summary = summarizeDiagnostics(results);
  if (summary.fail > 0) {
    return [
      '',
      chalk.red(
        `${summary.fail} check(s) failed${
          summary.warn > 0 ? `, ${summary.warn} warning(s)` : ''
        }`
      ),
    ];
  }
  if (summary.warn > 0) {
    return [
      '',
      chalk.yellow(`All checks passed with ${summary.warn} warning(s)`),
    ];
  }
  return ['', chalk.green('All checks passed')];
}

/**
 * One category row: a status icon, the title padded to `titleWidth`, and a
 * note (elapsed time or result counts), so the notes of all rows line up.
 */
function categoryRow({
  title,
  titleWidth,
  progress,
  frame,
  nowMs,
}: {
  title: string;
  titleWidth: number;
  progress: CategoryProgress;
  frame: number;
  nowMs: number;
}): string {
  const row = (icon: string, note: string) =>
    note === ''
      ? `${icon} ${chalk.bold(title)}`
      : `${icon} ${chalk.bold(title.padEnd(titleWidth))}  ${chalk.dim(note)}`;
  switch (progress.state) {
    case 'pending':
      return row(chalk.gray('\u25cb'), '');
    case 'running': {
      const seconds = Math.floor((nowMs - progress.startedAtMs) / 1000);
      const spinner = SPINNER_FRAMES[frame % SPINNER_FRAMES.length] ?? '';
      return row(chalk.cyan(spinner), seconds >= 1 ? `${seconds}s` : '');
    }
    case 'done': {
      const summary = summarizeDiagnostics(progress.results);
      const status =
        summary.fail > 0
          ? DiagnosticStatus.Fail
          : summary.warn > 0
            ? DiagnosticStatus.Warn
            : summary.pass === 0 && summary.skip > 0
              ? DiagnosticStatus.Skip
              : DiagnosticStatus.Pass;
      const counts = [
        summary.fail > 0 ? `${summary.fail} failed` : '',
        summary.warn > 0 ? `${summary.warn} warning(s)` : '',
        summary.pass > 0 ? `${summary.pass} passed` : '',
        summary.skip > 0 ? `${summary.skip} skipped` : '',
      ].filter(Boolean);
      return row(STATUS_SYMBOLS[status], counts.join(', '));
    }
    default: {
      const exhaustive: never = progress;
      return exhaustive;
    }
  }
}

/** A change the render fiber applies before it redraws. */
type ReporterEvent =
  | { readonly _tag: 'Plan'; readonly categories: readonly DoctorCategory[] }
  | {
      readonly _tag: 'Start';
      readonly category: DoctorCategory;
      readonly startedAtMs: number;
    }
  | {
      readonly _tag: 'Results';
      readonly category: DoctorCategory;
      readonly results: DiagnosticResult[];
    }
  | { readonly _tag: 'Tick' };

/**
 * Builds the text reporter. One scoped fiber owns the progress state and is
 * the only writer, so events from concurrent categories never interleave a
 * redraw. With `live`, a second scoped fiber sends a tick for the spinner.
 * When the scope closes, the render fiber writes every queued event before
 * the scope finishes.
 */
export const makeTextReporter = Effect.fnUntraced(function* ({
  live,
  verbose,
  categoryTitle,
}: {
  live: boolean;
  verbose: boolean;
  categoryTitle: (category: DoctorCategory) => string;
}) {
  const stdio = yield* Stdio.Stdio;
  const events = yield* Queue.unbounded<ReporterEvent, Cause.Done>();

  // Only the render fiber reads or changes this state.
  const state = {
    progress: new Map<DoctorCategory, CategoryProgress>(),
    order: [] as readonly DoctorCategory[],
    titleWidth: 0,
    committedCount: 0,
    liveRowCount: 0,
    frame: 0,
  };

  const apply = (event: ReporterEvent) => {
    switch (event._tag) {
      case 'Plan':
        state.order = event.categories;
        state.titleWidth = Math.max(
          0,
          ...event.categories.map((category) => categoryTitle(category).length)
        );
        for (const category of event.categories) {
          state.progress.set(category, { state: 'pending' });
        }
        return;
      case 'Start':
        state.progress.set(event.category, {
          state: 'running',
          startedAtMs: event.startedAtMs,
        });
        return;
      case 'Results':
        state.progress.set(event.category, {
          state: 'done',
          results: event.results,
        });
        return;
      case 'Tick':
        state.frame++;
        return;
      default: {
        const exhaustive: never = event;
        return exhaustive;
      }
    }
  };

  const redraw = Effect.fnUntraced(function* () {
    const nowMs = yield* monotonicMillis;
    const row = (category: DoctorCategory) =>
      categoryRow({
        title: categoryTitle(category),
        titleWidth: state.titleWidth,
        progress: state.progress.get(category) ?? { state: 'pending' },
        frame: state.frame,
        nowMs,
      });
    const committed: string[] = [];
    for (const category of state.order.slice(state.committedCount)) {
      const categoryProgress = state.progress.get(category);
      if (categoryProgress?.state !== 'done') break;
      committed.push(
        '',
        row(category),
        ...formatCategoryResults({
          category,
          results: categoryProgress.results,
          verbose,
        })
      );
      state.committedCount++;
    }
    const rows = live
      ? state.order.slice(state.committedCount).map((category) => row(category))
      : [];
    if (rows.length > 0) rows.unshift('');
    // The rows are short enough never to wrap, so the cursor goes back
    // exactly one terminal line per row.
    const erase =
      state.liveRowCount > 0 ? cursorUp(state.liveRowCount) + ERASE_TO_END : '';
    state.liveRowCount = rows.length;
    const lines = [...committed, ...rows];
    if (erase === '' && lines.length === 0) return;
    const body = erase + lines.map((line) => `${line}\n`).join('');
    yield* Stream.make(
      live ? BEGIN_SYNCHRONIZED_UPDATE + body + END_SYNCHRONIZED_UPDATE : body
    ).pipe(Stream.run(stdio.stdout()), Effect.orDie);
  });

  yield* Effect.acquireRelease(
    Effect.forkChild(
      Stream.fromQueue(events).pipe(
        Stream.runForEach((event) => {
          apply(event);
          return redraw();
        })
      )
    ),
    (renderer) => Queue.end(events).pipe(Effect.andThen(Fiber.join(renderer)))
  );

  // Finalizers run in reverse order, so the ticker stops before the render
  // fiber drains the queue.
  if (live) {
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.sleep(SPINNER_INTERVAL_MS).pipe(
          Effect.andThen(Queue.offer(events, { _tag: 'Tick' }))
        )
      )
    );
  }

  const send = (event: ReporterEvent) =>
    Effect.asVoid(Queue.offer(events, event));

  const reporter: DoctorReporter<never> = {
    onPlan: (categories) => send({ _tag: 'Plan', categories }),
    onCategoryStart: (category) =>
      Effect.flatMap(monotonicMillis, (startedAtMs) =>
        send({ _tag: 'Start', category, startedAtMs })
      ),
    onResults: (category, results) =>
      send({ _tag: 'Results', category, results }),
  };
  return reporter;
});
