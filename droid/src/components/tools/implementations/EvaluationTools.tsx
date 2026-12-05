import { Box, Text } from 'ink';

import {
  EvaluationListResponseSchema,
  EvaluationTrialOutcome,
} from '@factory/common/api/v0/evaluations';
import { droidCommandLlmId } from '@factory/droid-sdk-core/protocol/tools';
import { toolResultText } from '@factory/utils/messages';
import { getTruncatedItemsCount } from '@factory/utils/text';

import { COLORS } from '@/components/chat/themedColors';
import {
  DefaultTool,
  renderToolResultText,
} from '@/components/tools/implementations/DefaultTool';
import {
  ToolComponent,
  ToolComponentProps,
} from '@/components/tools/registry/types';
import type { DroidCommand } from '@/droid-commands/types';
import type { ToolResultContent } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { createEvalRunCommand } from '@/tools/executors/client/evaluations/create-eval-run';
import { listDatasetsCommand } from '@/tools/executors/client/evaluations/list-datasets';
import { listEvalPresetsCommand } from '@/tools/executors/client/evaluations/list-eval-presets';
import { listEvalRunsCommand } from '@/tools/executors/client/evaluations/list-eval-runs';
import { readDatasetCommand } from '@/tools/executors/client/evaluations/read-dataset';
import { readEvalRunCommand } from '@/tools/executors/client/evaluations/read-eval-run';
import { saveEvalPresetCommand } from '@/tools/executors/client/evaluations/save-eval-preset';
import {
  createEvalRunResultSchema,
  listDatasetsResultSchema,
  listEvalPresetsResultSchema,
  readDatasetResultSchema,
  readEvalRunResultSchema,
  readEvalRunSchema,
  saveEvalPresetResultSchema,
} from '@/tools/executors/client/evaluations/schemas';
import type {
  ReadEvalRunResult,
  SaveEvalPresetResult,
} from '@/tools/executors/client/evaluations/types';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { formatCompactNumber } from '@/utils/tokenFormatting';

import type { EvaluationStatusResponse } from '@factory/common/api/v0/evaluations';
import type { z } from 'zod';

const MAX_ROWS = 5;
const ARTIFACT_PREVIEW_LINES = 4;
const SHORT_ID_LENGTH = 8;
/** Artifact lines can be megabytes (JSONL, base64); cap before Ink measures them. */
const MAX_LINE_CHARS = 500;

type Trial = NonNullable<ReadEvalRunResult['nonPassingTrials']>[number];
type Outcomes = NonNullable<ReadEvalRunResult['outcomes']>;
type Artifact = NonNullable<ReadEvalRunResult['artifacts']>[number];

/** Full length of the array at a JSON path, counting items a preview dropped. */
type LengthOf = (path: string) => number;

function t(key: string, options?: Record<string, unknown>): string {
  return getI18n().t(`common:toolDisplay.evaluation.${key}`, options);
}

function shortId(id: string): string {
  return id.slice(0, SHORT_ID_LENGTH);
}

function joinParts(parts: ReadonlyArray<string | false | null>): string {
  return parts.filter(Boolean).join(' · ');
}

/** `total` counts rows the payload itself omitted, so "+N more" stays truthful. */
function capRows(rows: string[], total: number = rows.length): string[] {
  const shown = rows.slice(0, MAX_ROWS);
  return total > shown.length
    ? [...shown, t('more', { n: total - shown.length })]
    : shown;
}

function scoreLabel({
  score,
  maxScore,
}: Pick<EvaluationStatusResponse, 'score' | 'maxScore'>) {
  return score !== null && maxScore !== null && t('score', { score, maxScore });
}

function presetRow({
  name,
  datasets,
}: Pick<SaveEvalPresetResult, 'name' | 'datasets'>): string {
  return joinParts([
    name,
    ...datasets.flatMap(({ dataset, taskCount, taskNames }) => {
      const count = taskCount ?? taskNames?.length;
      return [
        dataset,
        count === undefined ? t('allTasks') : t('tasks', { count }),
      ];
    }),
  ]);
}

function trialRow(trial: Trial): string {
  const problem = trial.exceptionType
    ? [trial.exceptionType, trial.exceptionMessage?.split('\n')[0]]
        .filter(Boolean)
        .join(': ')
    : trial.failureMode;
  return joinParts([
    trial.taskName ?? trial.trialName,
    trial.outcome ?? null,
    problem,
    trial.testsTotal !== null &&
      t('tests', { passed: trial.testsPassed ?? 0, total: trial.testsTotal }),
  ]);
}

/** Selected tasks without a reported trial: running, queued, and the rest. */
function progressParts({
  pending,
  running,
  queued,
}: Outcomes): Array<string | false> {
  const notReported = (pending ?? 0) - (running ?? 0) - (queued ?? 0);
  return [
    !!running && t('running', { n: running }),
    !!queued && t('queued', { n: queued }),
    notReported > 0 && t('notReported', { n: notReported }),
  ];
}

function artifactLines(text: string): string[] {
  return text.split('\n').filter((line) => line.trim());
}

function artifactContinuation({
  nextOffset,
  previewLength,
  previewTruncated,
}: Artifact): string | null {
  if (nextOffset !== null)
    return t('continuesAt', { offset: nextOffset, length: previewLength });
  return previewTruncated ? t('previewTruncated') : null;
}

function summarizeReadEvalRun(
  {
    run,
    outcomes,
    usage,
    nonPassingTrials,
    trials,
    unmatchedTrials,
    artifacts,
  }: ReadEvalRunResult,
  lengthOf: LengthOf
): string[] | undefined {
  const [artifact] = artifacts ?? [];
  if (artifacts && lengthOf('artifacts') > 1)
    return [
      t('artifacts', { count: lengthOf('artifacts') }),
      ...capRows(
        artifacts.map((entry) =>
          joinParts([
            shortId(entry.artifactId),
            artifactLines(entry.text)[0] ??
              getI18n().t('common:toolDisplay.default.noResult'),
            artifactContinuation(entry),
          ])
        ),
        lengthOf('artifacts')
      ),
    ];
  if (artifact) {
    const lines = artifactLines(artifact.text).slice(0, ARTIFACT_PREVIEW_LINES);
    const continuation = artifactContinuation(artifact);
    return [
      ...(lines.length
        ? lines
        : [getI18n().t('common:toolDisplay.default.noResult')]),
      ...(continuation ? [continuation] : []),
    ];
  }
  if (!run || !outcomes || !usage) return undefined;

  const counts = Object.values(EvaluationTrialOutcome)
    .filter((key) => key === EvaluationTrialOutcome.Passed || outcomes[key] > 0)
    .map((key) => t(key, { n: outcomes[key] }))
    .join(', ');
  const credits = usage.factoryCredits.total;
  const summary = joinParts([
    run.status,
    counts,
    ...progressParts(outcomes),
    scoreLabel(run),
    credits !== null && t('credits', { credits: formatCompactNumber(credits) }),
  ]);

  if (trials)
    return [
      summary,
      ...capRows(
        trials.map(
          (trial) =>
            `${trialRow(trial)} · ${t('artifacts', { count: trial.artifacts.length })}`
        )
      ),
      ...(unmatchedTrials?.length
        ? [t('notFound', { names: unmatchedTrials.join(', ') })]
        : []),
    ];
  return (
    nonPassingTrials && [
      summary,
      ...capRows(
        nonPassingTrials.map(trialRow),
        outcomes.failed + outcomes.errored + outcomes.unscored
      ),
    ]
  );
}

function prettyJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function sanitize(text: string): string {
  return sanitizeTerminalDisplayText(text, { stripSgr: true });
}

/**
 * Results over the transcript's preview cap arrive compacted, with long arrays
 * ending in a "[... truncated N items]" string. Dropping those markers keeps
 * the result parseable; `lengths` records each array's full length.
 */
function dropTruncationMarkers(
  value: unknown,
  path: string,
  lengths: Map<string, number>
): unknown {
  const childPath = (key: string | number) =>
    path ? `${path}.${key}` : String(key);
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    let dropped = 0;
    for (const item of value) {
      const count = getTruncatedItemsCount(item);
      if (count === undefined) {
        items.push(
          dropTruncationMarkers(item, childPath(items.length), lengths)
        );
      } else {
        dropped += count;
      }
    }
    lengths.set(path, items.length + dropped);
    return items;
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [
        key,
        dropTruncationMarkers(nested, childPath(key), lengths),
      ])
    );
  }
  return value;
}

/**
 * Collapses an evaluation tool's JSON result to a few meaningful lines; the
 * Ctrl+O view keeps the full result. Errors and results that do not match the
 * current schema (e.g. older transcripts) keep the default rendering.
 */
function createEvaluationTool<TSchema extends z.ZodTypeAny>({
  schema,
  summarize,
  getDetail,
  getHeaderLabel = DefaultTool.getHeaderLabel,
}: {
  schema: TSchema;
  summarize: (
    value: z.output<TSchema>,
    lengthOf: LengthOf
  ) => string[] | undefined;
  /** Ctrl+O text in place of the pretty-printed result. */
  getDetail?: (value: z.output<TSchema>) => string | undefined;
  getHeaderLabel?: ToolComponent['getHeaderLabel'];
}): ToolComponent {
  function parse(
    result: ToolResultContent | undefined,
    isError: boolean | undefined
  ) {
    if (isError || result === undefined) return undefined;
    try {
      const raw: unknown = JSON.parse(toolResultText(result));
      const lengths = new Map<string, number>();
      const parsed = schema.safeParse(dropTruncationMarkers(raw, '', lengths));
      if (!parsed.success) return undefined;
      const lines = summarize(parsed.data, (path) => lengths.get(path) ?? 0);
      return lines?.length
        ? {
            lines: lines.map((line) => sanitize(line.slice(0, MAX_LINE_CHARS))),
            detail: sanitize(getDetail?.(parsed.data) ?? prettyJson(raw)),
          }
        : undefined;
    } catch {
      return undefined;
    }
  }

  return {
    ...DefaultTool,
    getHeaderLabel,

    renderResult(props: ToolComponentProps) {
      const display = parse(props.result, props.isError);
      if (!display) return DefaultTool.renderResult(props);
      const [summary, ...rows] = display.lines;
      return (
        <Box flexDirection="column">
          <Text color={COLORS.text.muted} wrap="truncate-end">
            ↳ {summary}
          </Text>
          {rows.map((row, index) => (
            <Text
              key={`${index}:${row}`}
              color={COLORS.text.muted}
              wrap="truncate-end"
            >
              {'  '}
              {row}
            </Text>
          ))}
        </Box>
      );
    },

    renderDetailedView(props: ToolComponentProps) {
      const display = parse(props.result, props.isError);
      return display
        ? renderToolResultText({
            text: display.detail,
            isError: props.isError,
            contentWidth: props.contentWidth,
            mode: 'detailed',
          })
        : DefaultTool.renderDetailedView?.(props);
    },

    getSummaryLine(
      input: Record<string, unknown>,
      result: ToolResultContent,
      isError: boolean
    ): string {
      return (
        parse(result, isError)?.lines[0] ??
        DefaultTool.getSummaryLine(input, result, isError)
      );
    },
  };
}

/**
 * Renderers for the `droid evals` command tools, by tool name: each under its
 * command's tool name and every retired name the command replaces, since a
 * resumed session may hold calls an older CLI made under those names.
 */
export function createEvaluationTools(): Array<[string, ToolComponent]> {
  const renderers: Array<[DroidCommand, ToolComponent]> = [
    [
      listEvalRunsCommand,
      createEvaluationTool({
        schema: EvaluationListResponseSchema,
        summarize: ({ evaluations, pagination }, lengthOf) => [
          joinParts([
            t('runs', { count: lengthOf('evaluations') }),
            pagination.hasMore && t('moreAvailable'),
          ]),
          ...capRows(
            evaluations.map((run) =>
              joinParts([
                shortId(run.evalRunId),
                run.status,
                run.dataset,
                run.model,
                scoreLabel(run),
              ])
            ),
            lengthOf('evaluations')
          ),
        ],
      }),
    ],
    [
      listDatasetsCommand,
      createEvaluationTool({
        schema: listDatasetsResultSchema,
        summarize: ({ datasets, links, pagination }, lengthOf) => [
          joinParts([
            t('datasets', {
              count: lengthOf('datasets') + lengthOf('links'),
            }),
            pagination.hasMore && t('moreAvailable'),
          ]),
          ...capRows(
            [
              ...datasets.map(({ name, taskCount }) =>
                joinParts([name, t('tasks', { count: taskCount })])
              ),
              ...links.map(({ name, url }) => joinParts([name, url])),
            ],
            lengthOf('datasets') + lengthOf('links')
          ),
        ],
      }),
    ],
    [
      readDatasetCommand,
      createEvaluationTool({
        schema: readDatasetResultSchema,
        summarize: (
          { name, taskCount, tasks = [], taskDetails, pagination },
          lengthOf
        ) =>
          taskDetails
            ? [
                joinParts([
                  name,
                  t('tasks', { count: lengthOf('taskDetails') }),
                ]),
                ...capRows(
                  taskDetails.map((task, index) =>
                    joinParts([
                      task.name,
                      t('files', {
                        count: lengthOf(`taskDetails.${index}.files`),
                      }),
                      !!task.missingFiles?.length &&
                        t('notFound', { names: task.missingFiles.join(', ') }),
                    ])
                  ),
                  lengthOf('taskDetails')
                ),
              ]
            : [
                joinParts([
                  name,
                  t('tasks', { count: taskCount }),
                  pagination?.hasMore === true && t('moreAvailable'),
                ]),
                ...capRows(
                  tasks.map((entry) => entry.name),
                  lengthOf('tasks')
                ),
              ],
      }),
    ],
    [
      readEvalRunCommand,
      createEvaluationTool({
        schema: readEvalRunResultSchema,
        summarize: summarizeReadEvalRun,
        getDetail: ({ artifacts }) =>
          artifacts?.length === 1
            ? artifacts[0].text
            : artifacts
                ?.map(({ artifactId, text }) => `${artifactId}\n${text}`)
                .join('\n\n'),
        getHeaderLabel(input) {
          const parsed = readEvalRunSchema.safeParse(input);
          if (!parsed.success) return DefaultTool.getHeaderLabel(input);
          const { evalRunId, trials, artifactIds, offset } = parsed.data;
          return joinParts([
            shortId(evalRunId),
            trials !== undefined && trials.join(', '),
            artifactIds !== undefined &&
              t('artifact', { id: artifactIds.map(shortId).join(', ') }),
            offset !== undefined && offset > 0 && t('fromOffset', { offset }),
          ]);
        },
      }),
    ],
    [
      createEvalRunCommand,
      createEvaluationTool({
        schema: createEvalRunResultSchema,
        summarize: ({ runs }) =>
          capRows(runs.map(({ evalRunId }) => t('submitted', { evalRunId }))),
      }),
    ],
    [
      listEvalPresetsCommand,
      createEvaluationTool({
        schema: listEvalPresetsResultSchema,
        summarize: ({ presets }, lengthOf) => [
          t('presets', { count: lengthOf('presets') }),
          ...capRows(presets.map(presetRow), lengthOf('presets')),
        ],
      }),
    ],
    [
      saveEvalPresetCommand,
      createEvaluationTool({
        schema: saveEvalPresetResultSchema,
        summarize: (preset) => [
          t('savedPreset', { preset: presetRow(preset) }),
        ],
      }),
    ],
  ];
  return renderers.flatMap(([command, renderer]) =>
    [droidCommandLlmId(command.name), ...(command.replaces ?? [])].map(
      (name): [string, ToolComponent] => [name, renderer]
    )
  );
}
