import { EvaluationPresetsResponseSchema } from '@factory/common/api/v0/evaluations';
import { listEvalPresetsSchema } from '@factory/droid-core/tools/definitions/cli';

import { EvaluationToolError } from '@/tools/executors/client/evaluations/errors';
import {
  EvaluationToolExecutor,
  requestEvaluationsApi,
} from '@/tools/executors/client/evaluations/shared';

import type { EvaluationPreset } from '@factory/common/api/v0/evaluations';
import type {
  ListEvalPresetsResult,
  SaveEvalPresetResult,
} from '@factory/droid-core/tools/definitions/cli';
import type { z } from 'zod';

/**
 * Reports a preset in the shape the preset tools declare. The per-preset
 * payload (task names, notes) is included only for a `full` read: the list
 * must fit the executor's output limit for every preset in the organization.
 */
export function toEvalPresetResult(
  { taskNames, skills, notes, ...preset }: EvaluationPreset,
  { full }: { full: boolean }
): SaveEvalPresetResult {
  return {
    ...preset,
    ...(taskNames && {
      taskCount: taskNames.length,
      ...(full && { taskNames }),
    }),
    ...(full && notes !== undefined && { notes }),
    skills: skills.map(({ id, name }) => ({ id, name })),
  };
}

export class ListEvalPresetsCliExecutor extends EvaluationToolExecutor<
  typeof listEvalPresetsSchema,
  ListEvalPresetsResult
> {
  protected readonly inputSchema = listEvalPresetsSchema;

  protected readonly action = 'list evaluation presets';

  protected readonly oversizeMessage =
    'The evaluation presets exceed the 64 KB output limit. Pass presetId to read one preset at a time.';

  protected readonly failureNote = 'This is not an empty preset list.';

  protected async run(
    { presetId }: z.output<typeof listEvalPresetsSchema>,
    signal: AbortSignal | undefined
  ): Promise<ListEvalPresetsResult> {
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
      throw new EvaluationToolError({
        llmError: `No evaluation preset in the organization has ID "${presetId}". Call ListEvalPresets without presetId to list them.`,
      });
    return { presets: [toEvalPresetResult(preset, { full: true })] };
  }
}
