import type { DroidCommand } from '@/droid-commands/types';
import { cancelEvalRunCommand } from '@/tools/executors/client/evaluations/cancel-eval-run';
import {
  importDatasetCommand,
  publishDatasetCommand,
  reviewDatasetCommand,
} from '@/tools/executors/client/evaluations/create-dataset';
import { createEvalRunCommand } from '@/tools/executors/client/evaluations/create-eval-run';
import { listDatasetsCommand } from '@/tools/executors/client/evaluations/list-datasets';
import { listEvalPresetsCommand } from '@/tools/executors/client/evaluations/list-eval-presets';
import { listEvalRunsCommand } from '@/tools/executors/client/evaluations/list-eval-runs';
import {
  checkoutDatasetCommand,
  readDatasetCommand,
} from '@/tools/executors/client/evaluations/read-dataset';
import { readEvalRunCommand } from '@/tools/executors/client/evaluations/read-eval-run';
import { saveEvalPresetCommand } from '@/tools/executors/client/evaluations/save-eval-preset';

export const EVAL_COMMANDS: readonly DroidCommand[] = Object.freeze([
  listEvalRunsCommand,
  readEvalRunCommand,
  createEvalRunCommand,
  cancelEvalRunCommand,
  listDatasetsCommand,
  readDatasetCommand,
  checkoutDatasetCommand,
  reviewDatasetCommand,
  importDatasetCommand,
  publishDatasetCommand,
  listEvalPresetsCommand,
  saveEvalPresetCommand,
]);
