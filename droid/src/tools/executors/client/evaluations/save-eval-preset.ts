import {
  EvaluationPresetSchema,
  EvaluationPresetsResponseSchema,
} from '@factory/common/api/v0/evaluations';
import {
  DROID_COMMAND_NAMES,
  RiskLevel,
} from '@factory/droid-sdk-core/protocol/tools';
import { formatFactoryDatasetRef } from '@factory/utils/evaluations';

import { getHttpStatus, getRejectionReason } from '@/api/schemas';
import { DroidCommandFailureCode } from '@/droid-commands/enums';
import { DroidCommandError } from '@/droid-commands/errors';
import { toEvalPresetResult } from '@/tools/executors/client/evaluations/list-eval-presets';
import {
  saveEvalPresetResultSchema,
  saveEvalPresetSchema,
} from '@/tools/executors/client/evaluations/schemas';
import {
  describeEvaluationDatasets,
  evaluationCommand,
  requestEvaluationsApi,
  requireDatasetRef,
  resolveEvaluationSkills,
} from '@/tools/executors/client/evaluations/shared';
import type { SaveEvalPresetResult } from '@/tools/executors/client/evaluations/types';

import type { EvaluationSkill } from '@factory/common/api/evaluations';
import type {
  EvaluationPreset,
  EvaluationPresetInput,
} from '@factory/common/api/v0/evaluations';

/** An unknown preset reads as no skills; the PUT then reports the 404. */
async function readSavedSkills(
  presetId: string,
  signal: AbortSignal | undefined
): Promise<EvaluationSkill[]> {
  const { presets } = await requestEvaluationsApi(
    '/api/v0/evaluations/presets',
    EvaluationPresetsResponseSchema,
    signal
  );
  return presets.find(({ id }) => id === presetId)?.skills ?? [];
}

export const saveEvalPresetCommand = evaluationCommand({
  name: DROID_COMMAND_NAMES.EvalsPresetsSave,
  replaces: ['save-eval-preset-cli', 'SaveEvalPreset'],
  description:
    'Create, or with presetId replace, an evaluation preset shared by the whole organization. Save only presets the user asked for, with the configuration they agreed to. Names are unique in the organization, ignoring case. Replacing overwrites every field, so pass the current values from evals presets list for fields that should stay. The server pins each dataset to the snapshot its reference selects now, rejects tasks that snapshot does not have, and stores bare task names. Presets never fix the trial count; pass nTrials to evals runs create. Returns the preset as saved.',
  input: saveEvalPresetSchema,
  result: saveEvalPresetResultSchema,
  request: {
    action: 'save the evaluation preset',
  },
  oversizeMessage:
    'The saved preset exceeds the 64 KB output limit. The preset was saved; do not save it again.',
  confirmation({ presetId, name, datasets, skills, notes }) {
    // A replace stores exactly these, so empty skills and absent notes are
    // named to show that the call clears them. The TUI shortens a long
    // summary from the middle, so notes are sized rather than excerpted to
    // keep name, dataset, tasks and skills readable. Approval text has no
    // i18n; en-US fixes the thousands separator to match the editor's
    // "10,000-character limit" copy.
    const noteSize =
      notes === undefined
        ? 'none'
        : `${notes.trim().length.toLocaleString('en-US')} chars`;
    const action =
      presetId === undefined
        ? 'Create organization evaluation preset'
        : `Replace organization evaluation preset ${presetId} with`;
    return {
      impactLevel: RiskLevel.MEDIUM,
      describe: async () => ({
        summary: `${action} "${name}": ${describeEvaluationDatasets(datasets)} · skills: ${skills?.length ? skills.join(', ') : 'none'} · notes: ${noteSize}`,
        riskLevelReason:
          'Writes an evaluation preset that everyone in the organization can see and run.',
      }),
    };
  },
  async run(
    { presetId, skills, ...fields },
    signal
  ): Promise<SaveEvalPresetResult> {
    const datasets = fields.datasets.map((entry) => ({
      ...entry,
      dataset: formatFactoryDatasetRef(requireDatasetRef(entry.dataset)),
    }));
    const pinned =
      presetId !== undefined && skills
        ? await readSavedSkills(presetId, signal)
        : [];
    const body = {
      ...fields,
      datasets,
      skills: skills
        ? await resolveEvaluationSkills(skills, signal, pinned)
        : [],
    } satisfies EvaluationPresetInput;

    let preset: EvaluationPreset;
    try {
      preset =
        presetId === undefined
          ? await requestEvaluationsApi(
              '/api/v0/evaluations/presets',
              EvaluationPresetSchema,
              signal,
              { body }
            )
          : await requestEvaluationsApi(
              `/api/v0/evaluations/presets/${encodeURIComponent(presetId)}`,
              EvaluationPresetSchema,
              signal,
              { body, method: 'PUT' }
            );
    } catch (error) {
      const status = getHttpStatus(error);
      if (status === 400 || status === 404 || status === 409)
        throw new DroidCommandError(
          DroidCommandFailureCode.RequestFailed,
          `The API rejected the preset and nothing was saved: ${getRejectionReason(error) ?? `HTTP ${status}`}`,
          { status }
        );
      if (status === undefined || status >= 500)
        throw new DroidCommandError(
          DroidCommandFailureCode.RequestFailed,
          'The save outcome is unknown: the request failed or returned an invalid response after it may have been accepted. Check evals presets list before saving again.'
        );
      throw error;
    }

    return toEvalPresetResult(preset, { full: true });
  },
});
