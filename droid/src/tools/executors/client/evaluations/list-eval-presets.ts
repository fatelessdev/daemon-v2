import { EvaluationPresetsResponseSchema } from '@factory/common/api/v0/evaluations';
import { DROID_COMMAND_NAMES } from '@factory/droid-sdk-core/protocol/tools';

import { DroidCommandFailureCode } from '@/droid-commands/enums';
import { DroidCommandError } from '@/droid-commands/errors';
import {
  listEvalPresetsResultSchema,
  listEvalPresetsSchema,
} from '@/tools/executors/client/evaluations/schemas';
import {
  evaluationCommand,
  requestEvaluationsApi,
} from '@/tools/executors/client/evaluations/shared';
import type {
  ListEvalPresetsResult,
  SaveEvalPresetResult,
} from '@/tools/executors/client/evaluations/types';

import type { EvaluationPreset } from '@factory/common/api/v0/evaluations';

/**
 * Reports a preset in the shape the preset tools declare. The per-preset
 * payload (task names, notes) is included only for a `full` read: the list
 * must fit the executor's output limit for every preset in the organization.
 * A `full` read's datasets are the entries evals runs create and evals
 * presets save accept, so they carry no task count.
 */
export function toEvalPresetResult(
  { datasets, skills, notes, ...preset }: EvaluationPreset,
  { full }: { full: boolean }
): SaveEvalPresetResult {
  return {
    ...preset,
    datasets: datasets.map(({ dataset, taskNames }) => ({
      dataset,
      ...(taskNames &&
        (full ? { taskNames } : { taskCount: taskNames.length })),
    })),
    ...(full && notes !== undefined && { notes }),
    skills: skills.map(({ id, name }) => ({ id, name })),
  };
}

export const listEvalPresetsCommand = evaluationCommand({
  name: DROID_COMMAND_NAMES.EvalsPresetsList,
  replaces: ['list-eval-presets-cli', 'ListEvalPresets'],
  description:
    "List the organization's evaluation presets: saved run configurations (datasets with their tasks, and skills) shared by everyone in the organization. Presets never fix the model, reasoning effort, task concurrency, trial count or Droid CLI flags. The list reports each dataset's taskCount in place of its task names, absent when it runs every task; pass presetId to read one preset's task names and notes. To run a preset, pass the datasets from that read unchanged, with its id as presetId and its skill IDs, to evals runs create.",
  input: listEvalPresetsSchema,
  result: listEvalPresetsResultSchema,
  readOnly: true,
  request: {
    action: 'list evaluation presets',
    failureNote: 'This is not an empty preset list.',
  },
  oversizeMessage:
    'The evaluation presets exceed the 64 KB output limit. Pass presetId to read one preset at a time.',
  async run({ presetId }, signal): Promise<ListEvalPresetsResult> {
    const { presets } = await requestEvaluationsApi(
      '/api/v0/evaluations/presets',
      EvaluationPresetsResponseSchema,
      signal
    );
    if (presetId === undefined)
      return {
        presets: presets.map((preset) =>
          toEvalPresetResult(preset, { full: false })
        ),
      };
    const preset = presets.find(({ id }) => id === presetId);
    if (!preset)
      throw new DroidCommandError(
        DroidCommandFailureCode.InvalidInput,
        `No evaluation preset in the organization has ID "${presetId}". Run evals presets list without presetId to list them.`
      );
    return { presets: [toEvalPresetResult(preset, { full: true })] };
  },
});
