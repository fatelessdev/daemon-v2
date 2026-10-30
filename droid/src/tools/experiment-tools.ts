import { z } from 'zod';

import {
  ExperimentLedgerCaller,
  ExperimentLedgerOperation,
} from '@factory/common/api/v0/experiments';
import { ToolExecutionErrorType } from '@factory/common/session';
import { experimentCliTool } from '@factory/droid-core/tools/definitions';
import { experimentCliSchema } from '@factory/droid-core/tools/definitions/cli/schema';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { toError } from '@factory/utils/errors';

import {
  concludeExperiment,
  createExperiment,
  resolveExperimentTarget,
  searchExperiments,
  trackExperimentOperation,
} from '@/api/experiments';
import type { ExperimentCaller, ExperimentRequestResult } from '@/api/types';
import { getTUIToolRegistry } from '@/tools/registry';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type { Experiment } from '@factory/common/api/v0/experiments';
import type { ExperimentParams } from '@factory/droid-core/tools/definitions/cli';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

function errorFeedback(
  message: string,
  errorType: ToolExecutionErrorType
): DraftToolFeedback<string> {
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType,
    userError: message,
    llmError: message,
  };
}

function formatZodError(error: z.ZodError): string {
  return `Invalid Experiment Ledger input: ${error.issues
    .map(({ path, message }) => `${path.join('.')}: ${message}`)
    .join('; ')}`;
}

function formatMetrics(metrics: Record<string, number>): string {
  return Object.entries(metrics)
    .map(([name, value]) => `${name}=${value}`)
    .join(', ');
}

function formatExperiment(experiment: Experiment): string {
  const lines = [
    `- ${experiment.id} | ${experiment.createdAt} | ${experiment.title}`,
    `  Created by: ${experiment.createdBy}`,
    `  Hypothesis: ${experiment.hypothesis}`,
  ];
  if (experiment.buildsOn) {
    lines.push(`  Builds on: ${experiment.buildsOn.join(', ')}`);
  }
  lines.push(
    experiment.resultsText === null
      ? '  Status: open (no results recorded)'
      : `  Results: ${experiment.resultsText}`
  );
  if (experiment.analysis !== null) {
    lines.push(`  Analysis: ${experiment.analysis}`);
  }
  if (experiment.resultsUri !== null) {
    lines.push(`  Results URI: ${experiment.resultsUri}`);
  }
  if (experiment.baseline) {
    const reference = experiment.baseline.experimentId;
    lines.push(
      `  Baseline${reference ? ` (${reference})` : ''}: ${formatMetrics(experiment.baseline.metrics)}`
    );
    if (experiment.baseline.primaryMetric) {
      lines.push(`  Primary metric: ${experiment.baseline.primaryMetric}`);
    }
    if (experiment.baseline.lowerIsBetter) {
      lines.push(
        `  Lower is better: ${experiment.baseline.lowerIsBetter.join(', ')}`
      );
    }
  }
  if (experiment.metrics) {
    lines.push(`  Metrics: ${formatMetrics(experiment.metrics)}`);
  }
  if (experiment.evalRunIds) {
    lines.push(`  Eval runs: ${experiment.evalRunIds.join(', ')}`);
  }
  if (experiment.targetDatasets) {
    lines.push(
      `  Target datasets: ${experiment.targetDatasets.join(', ')}${
        experiment.targetPreset
          ? ` (preset ${experiment.targetPreset.name})`
          : ''
      }`
    );
  }
  return lines.join('\n');
}

// Authentication, permission, and rate-limit failures are 4xx but say nothing
// about the caller's parameters.
const NON_INPUT_CLIENT_ERROR_STATUSES = new Set([401, 403, 429]);

function isCallerInputStatus(status: number): boolean {
  return (
    status >= 400 &&
    status < 500 &&
    !NON_INPUT_CLIENT_ERROR_STATUSES.has(status)
  );
}

type ExperimentActionResult =
  | { ok: true; value: string }
  | Extract<ExperimentRequestResult<unknown>, { ok: false }>;

function mapResult<T>(
  result: ExperimentRequestResult<T>,
  format: (data: T) => string
): ExperimentActionResult {
  return result.ok ? { ok: true, value: format(result.data) } : result;
}

// The schema's superRefine guarantees the per-action required fields, but the
// inferred type keeps them optional, so they are re-validated by the API client.
async function runAction(
  parameters: ExperimentParams,
  caller: ExperimentCaller
): Promise<ExperimentActionResult> {
  switch (parameters.action) {
    case 'create': {
      const target = await resolveExperimentTarget({
        targetDatasets: parameters.targetDatasets,
        targetPresetId: parameters.targetPreset,
      });
      if (!target.ok) return target;
      return mapResult(
        await createExperiment(
          {
            title: parameters.title ?? '',
            hypothesis: parameters.hypothesis ?? '',
            buildsOn: parameters.buildsOn,
            evalRunIds: parameters.evalRunIds,
            ...target.data,
            baseline: parameters.baseline,
          },
          caller
        ),
        (experiment) =>
          `Created experiment ${experiment.id}: ${experiment.title}\nUse this ID with action "conclude" once results are observed.`
      );
    }
    case 'conclude': {
      const target = await resolveExperimentTarget({
        targetDatasets: parameters.targetDatasets,
        targetPresetId: parameters.targetPreset,
      });
      if (!target.ok) return target;
      return mapResult(
        await concludeExperiment(
          {
            experimentId: parameters.experimentId ?? '',
            resultsText: parameters.resultsText ?? '',
            ...(parameters.resultsUri === undefined
              ? {}
              : { resultsUri: parameters.resultsUri }),
            ...(parameters.analysis === undefined
              ? {}
              : { analysis: parameters.analysis }),
            metrics: parameters.metrics,
            evalRunIds: parameters.evalRunIds,
            ...target.data,
          },
          caller
        ),
        (experiment) =>
          `Concluded experiment ${experiment.id}: ${experiment.title}`
      );
    }
    case 'search': {
      const { query, cursor, scope, creators } = parameters;
      const result = await searchExperiments(
        {
          ...(query === undefined ? {} : { query }),
          ...(cursor === undefined ? {} : { cursor }),
          ...(scope === undefined ? {} : { scope }),
          ...(creators === undefined ? {} : { creators }),
        },
        caller
      );
      return mapResult(result, ({ experiments, nextCursor }) => {
        const matching =
          query === undefined
            ? 'recent experiments'
            : `experiments matching "${query}"`;
        const subject =
          creators === undefined
            ? matching
            : `${matching} created by ${creators.join(', ')}`;
        if (experiments.length === 0) {
          return `No ${subject} found.`;
        }
        return [
          `Found ${experiments.length} ${subject}:`,
          ...experiments.map(formatExperiment),
          nextCursor === null
            ? 'No more results.'
            : `nextCursor: ${nextCursor} (pass as cursor with the same query, scope, and creators for the next page)`,
        ].join('\n');
      });
    }
    default: {
      const unreachable: never = parameters.action;
      throw new MetaError('Unknown Experiment action', {
        value: String(unreachable),
      });
    }
  }
}

const TOOL_ACTION_OPERATIONS: Record<
  ExperimentParams['action'],
  ExperimentLedgerOperation
> = {
  create: ExperimentLedgerOperation.Create,
  conclude: ExperimentLedgerOperation.Conclude,
  search: ExperimentLedgerOperation.Search,
};

function createExperimentExecutor(): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  z.input<typeof experimentCliSchema>
> {
  return {
    async *execute(
      dependencies: CliClientToolDependencies,
      parameters: z.input<typeof experimentCliSchema>
    ): AsyncGenerator<DraftToolFeedback<string>> {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      try {
        // Dispatch normally validated the input already; parsing applies the
        // schema's trims, and a missing or invalid field such as the title
        // reaches the ZodError branch below.
        const input = experimentCliSchema.parse(parameters);
        const result = await trackExperimentOperation(
          ExperimentLedgerCaller.AgentTool,
          TOOL_ACTION_OPERATIONS[input.action],
          async () =>
            await runAction(input, {
              sessionId: dependencies.sessionId,
              toolCallId: dependencies.toolCallId,
              surface: ExperimentLedgerCaller.AgentTool,
            })
        );
        if (!result.ok) {
          yield errorFeedback(
            `Experiment Ledger request failed (HTTP ${result.status}): ${result.error}`,
            isCallerInputStatus(result.status)
              ? ToolExecutionErrorType.InvalidParameterLLMError
              : ToolExecutionErrorType.ExternalAPIError
          );
          return;
        }
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value: result.value,
        };
      } catch (error) {
        if (error instanceof z.ZodError) {
          yield errorFeedback(
            formatZodError(error),
            ToolExecutionErrorType.InvalidParameterLLMError
          );
          return;
        }
        yield errorFeedback(
          toError(error).message,
          ToolExecutionErrorType.ExternalAPIError
        );
      }
    },
  };
}

export function registerExperimentTools(): void {
  getTUIToolRegistry().register({
    tool: experimentCliTool,
    executorFactory: createExperimentExecutor,
  });
}
