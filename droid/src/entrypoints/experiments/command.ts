import { Command, Option } from 'commander';

import {
  EXPERIMENT_SEARCH_CREATORS_MAX,
  RECENT_EXPERIMENT_LIMIT,
} from '@factory/common/api/v0/experiments';

import { addFlagGatedCommand } from '@/entrypoints/bootstrap/gatedCommand';

// Machine-driven, feature-gated surface: the built-in `experiment-ledger`
// skill drives these subcommands and consumes only structured JSON. Commander
// descriptions and option help stay in English (like every other headless CLI
// command), and the runtime output is JSON protocol for the machine rather
// than human-facing prose — a deliberate machine-only exception to CLI
// localization (see apps/cli/README.md).
export function registerCommand(program: Command): void {
  const command = new Command('experiments')
    .description('Record, conclude, and recall experiments')
    .helpOption('-h, --help', 'display help for command')
    .configureOutput({
      outputError: (message, write) => {
        write(
          `${JSON.stringify({
            ok: false,
            code: 'invalid_input',
            error: message.replace(/^error: /, '').trim(),
          })}\n`
        );
      },
    });
  addFlagGatedCommand(program, command, (flags) => flags.ExperimentLedger);

  command
    .command('create')
    .description('Record an experiment hypothesis')
    .requiredOption('--title <text>', 'Concise experiment title')
    .requiredOption(
      '--hypothesis <text>',
      'Expected result recorded before testing'
    )
    .option(
      '--builds-on <experiment-id...>',
      'IDs of earlier experiments this one builds on'
    )
    .option(
      '--baseline-metric <name=value...>',
      'Reference metric values to beat'
    )
    .option(
      '--baseline-experiment <experiment-id>',
      'Earlier experiment the baseline metrics come from'
    )
    .option(
      '--lower-is-better <name...>',
      'Baseline metrics where a lower value is better'
    )
    .option(
      '--primary-metric <name>',
      'Baseline metric that ranks results; required with more than one --baseline-metric'
    )
    .option(
      '--eval-run-id <id...>',
      'IDs of eval runs that test this experiment'
    )
    .option(
      '--target-dataset <selector...>',
      "Datasets the hypothesis is measured on, e.g. 'factory:<name>@<version>'"
    )
    .option(
      '--target-preset <id>',
      'Evaluation preset the hypothesis is measured with; adds its dataset to the target datasets'
    )
    .action(
      async (
        {
          evalRunId,
          targetDataset,
          targetPreset,
          baselineMetric,
          baselineExperiment,
          lowerIsBetter,
          primaryMetric,
          ...options
        },
        create: Command
      ) => {
        if (
          baselineMetric === undefined &&
          (baselineExperiment !== undefined ||
            lowerIsBetter !== undefined ||
            primaryMetric !== undefined)
        ) {
          create.error(
            'error: --baseline-experiment, --lower-is-better, and --primary-metric require --baseline-metric'
          );
        }
        const { parseMetricPairs, runCreateExperiment } =
          await import('./run.js');
        await runCreateExperiment({
          ...options,
          ...(baselineMetric === undefined
            ? {}
            : {
                baseline: {
                  metrics: parseMetricPairs(baselineMetric),
                  experimentId: baselineExperiment,
                  lowerIsBetter,
                  primaryMetric,
                },
              }),
          evalRunIds: evalRunId,
          targetDatasets: targetDataset,
          targetPresetId: targetPreset,
        });
      }
    );

  command
    .command('conclude')
    .description('Record an experiment outcome')
    .argument('<experiment-id>', 'Experiment identifier')
    .requiredOption('--results-text <text>', 'Observed results after testing')
    .option('--results-uri <uri>', 'Optional durable result artifact URI')
    .option('--analysis <text>', 'Optional interpretation of the results')
    .option(
      '--metric <name=value...>',
      'Observed metric values, using the baseline metric names; needs a baseline recorded with --baseline-metric when the experiment was created'
    )
    .option(
      '--eval-run-id <id...>',
      'IDs of eval runs that tested this experiment'
    )
    .option(
      '--target-dataset <selector...>',
      "Datasets the hypothesis is measured on, e.g. 'factory:<name>@<version>'; replaces the recorded target"
    )
    .option(
      '--target-preset <id>',
      'Evaluation preset the hypothesis is measured with; adds its dataset to the target datasets'
    )
    .action(
      async (
        experimentId,
        { evalRunId, targetDataset, targetPreset, metric, ...options }
      ) => {
        const { parseMetricPairs, runConcludeExperiment } =
          await import('./run.js');
        await runConcludeExperiment({
          experimentId,
          ...options,
          ...(metric === undefined
            ? {}
            : { metrics: parseMetricPairs(metric) }),
          evalRunIds: evalRunId,
          targetDatasets: targetDataset,
          targetPresetId: targetPreset,
        });
      }
    );

  command
    .command('list')
    .description(
      `Search experiments and outcomes in pages of ${RECENT_EXPERIMENT_LIMIT}`
    )
    .option('--query <text>', 'Case-insensitive literal text search')
    .option('--cursor <cursor>', 'Continue from the previous nextCursor')
    .addOption(
      new Option('--scope <scope>', 'Whose experiments to search').choices([
        'mine',
        'org',
      ])
    )
    .option(
      '--creator <creator...>',
      `Only experiments these creators made: createdBy IDs, member emails, or member names (at most ${EXPERIMENT_SEARCH_CREATORS_MAX}); searches the organization unless --scope mine`
    )
    .action(async ({ creator, ...options }) => {
      const { runListExperiments } = await import('./run.js');
      await runListExperiments({ ...options, creators: creator });
    });
}
