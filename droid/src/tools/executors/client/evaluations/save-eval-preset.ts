import {
  EvaluationPresetSchema,
  EvaluationPresetsResponseSchema,
} from '@factory/common/api/v0/evaluations';
import { ToolExecutionErrorType } from '@factory/common/session';
import { saveEvalPresetSchema } from '@factory/droid-core/tools/definitions/cli';

import { EvaluationToolError } from '@/tools/executors/client/evaluations/errors';
import { toEvalPresetResult } from '@/tools/executors/client/evaluations/list-eval-presets';
import {
  EvaluationToolExecutor,
  getHttpStatus,
  getRejectionReason,
  requestEvaluationsApi,
  requireDatasetRef,
  resolveEvaluationSkills,
} from '@/tools/executors/client/evaluations/shared';

import type { EvaluationSkill } from '@factory/common/api/evaluations';
import type {
  EvaluationPreset,
  EvaluationPresetInput,
} from '@factory/common/api/v0/evaluations';
import type { SaveEvalPresetResult } from '@factory/droid-core/tools/definitions/cli';
import type { z } from 'zod';

export class SaveEvalPresetCliExecutor extends EvaluationToolExecutor<
  typeof saveEvalPresetSchema,
  SaveEvalPresetResult
> {
  protected readonly inputSchema = saveEvalPresetSchema;

  protected readonly action = 'save the evaluation preset';

  protected readonly oversizeMessage =
    'The saved preset exceeds the 64 KB output limit. The preset was saved; do not save it again.';

  protected async run(
    { presetId, skills, ...fields }: z.output<typeof saveEvalPresetSchema>,
    signal: AbortSignal | undefined
  ): Promise<SaveEvalPresetResult> {
    requireDatasetRef(fields.dataset);
    const pinned =
      presetId !== undefined && skills
        ? await this.readSavedSkills(presetId, signal)
        : [];
    const body = {
      ...fields,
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
              body
            )
          : await requestEvaluationsApi(
              `/api/v0/evaluations/presets/${encodeURIComponent(presetId)}`,
              EvaluationPresetSchema,
              signal,
              body,
              'PUT'
            );
    } catch (error) {
      const status = getHttpStatus(error);
      if (status === 400 || status === 404 || status === 409)
        throw new EvaluationToolError({
          llmError: `The API rejected the preset and nothing was saved: ${getRejectionReason(error) ?? `HTTP ${status}`}`,
          errorType: ToolExecutionErrorType.ExternalAPIError,
        });
      if (status === undefined || status >= 500)
        throw new EvaluationToolError({
          llmError:
            'The save outcome is unknown: the request failed or returned an invalid response after it may have been accepted. Check ListEvalPresets before saving again.',
          errorType: ToolExecutionErrorType.ExternalAPIError,
        });
      throw error;
    }

    return toEvalPresetResult(preset, { full: true });
  }

  /** An unknown preset reads as no skills; the PUT then reports the 404. */
  private async readSavedSkills(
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
}
