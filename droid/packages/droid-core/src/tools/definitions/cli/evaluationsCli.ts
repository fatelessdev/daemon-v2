import {
  TOOL_LLM_ID_CREATE_DATASET,
  ToolExecutionLocation,
} from '@factory/droid-sdk-core/protocol/tools';

import {
  createDatasetLlmSchema,
  createDatasetResultSchema,
  createDatasetSchema,
  createEvalRunResultSchema,
  createEvalRunSchema,
  listDatasetsResultSchema,
  listDatasetsSchema,
  listEvalPresetsResultSchema,
  listEvalPresetsSchema,
  listEvalRunsSchema,
  listEvalRunsResultSchema,
  readDatasetResultSchema,
  readDatasetSchema,
  readEvalRunResultSchema,
  readEvalRunSchema,
  saveEvalPresetResultSchema,
  saveEvalPresetSchema,
} from './schema';
import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

const evaluationToolFields = {
  uiGroupId: ToolUIGroupId.Planning,
  executionLocation: ToolExecutionLocation.Client,
  isVisibleToUser: true,
  isTopLevelTool: true,
  toolkit: Toolkit.Base,
  deferred: true,
  sideEffects: [SandboxSideEffect.Network],
  isToolEnabled: true,
} as const;

const listEvalRunsCliTool = createTool({
  ...evaluationToolFields,
  id: 'list-eval-runs-cli',
  llmId: 'ListEvalRuns',
  displayName: 'List Eval Runs',
  description:
    'List evaluation runs in the organization, newest first. Narrow with dataset, model, status or search instead of paging the whole history, and keep the same filters and sort when passing pagination.nextCursor. Pass an evalRunId to ReadEvalRun for details.',
  inputSchema: listEvalRunsSchema,
  outputSchemas: { result: listEvalRunsResultSchema },
  requiresConfirmation: false,
});

const listDatasetsCliTool = createTool({
  ...evaluationToolFields,
  id: 'list-datasets-cli',
  llmId: 'ListDatasets',
  displayName: 'List Datasets',
  description:
    'List evaluation dataset versions: datasets published by the organization and public Harbor datasets it has imported. Pass a version reference unchanged to ReadDataset or CreateEvalRun. At most 10 versions are listed per dataset. A catalog with status forbidden or failed is unavailable, not empty.',
  inputSchema: listDatasetsSchema,
  outputSchemas: { result: listDatasetsResultSchema },
  requiresConfirmation: false,
});

const readDatasetCliTool = createTool({
  ...evaluationToolFields,
  id: 'read-dataset-cli',
  llmId: 'ReadDataset',
  displayName: 'Read Dataset',
  description:
    "Read one evaluation dataset version: its identity and a paged task list, or with tasks, each task's metadata and file previews (instruction, environment, grading tests). Use files to read the same paths from several tasks in one call, or files a preview omitted. Organization datasets return task.toml among files. checkout clones an organization version's source into a new or empty directory to edit for a new version.",
  inputSchema: readDatasetSchema,
  outputSchemas: { result: readDatasetResultSchema },
  sideEffects: [
    SandboxSideEffect.Network,
    SandboxSideEffect.FilesystemWrite,
    SandboxSideEffect.Process,
  ],
  requiresConfirmation: false,
});

const readEvalRunCliTool = createTool({
  ...evaluationToolFields,
  id: 'read-eval-run-cli',
  llmId: 'ReadEvalRun',
  displayName: 'Read Eval Run',
  description:
    "Read one evaluation run's latest reported status, score, outcome counts, usage, up to 20 non-passing trials, and the names of up to 20 passing trials; an errored run, or a call with trials, also lists runArtifacts, such as the runner log. Pass trials, named from those lists, for full trial rows with their artifact lists, then artifactIds to read those artifacts, such as transcripts and verifier output; read the same file across trials in one call.",
  inputSchema: readEvalRunSchema,
  outputSchemas: { result: readEvalRunResultSchema },
  requiresConfirmation: false,
});

const createEvalRunCliTool = createTool({
  ...evaluationToolFields,
  id: 'create-eval-run-cli',
  llmId: 'CreateEvalRun',
  displayName: 'Create Eval Run',
  description:
    'Submit a paid evaluation run of Factory Droid on a dataset version. Submit only runs the user asked for, with their configuration. Every call starts a new paid run, so after an ambiguous failure check ListEvalRuns before retrying. Returns the evalRunId once submitted; ReadEvalRun returns 404 until the runner first reports.',
  inputSchema: createEvalRunSchema,
  outputSchemas: { result: createEvalRunResultSchema },
  requiresConfirmation: true,
});

const listEvalPresetsCliTool = createTool({
  ...evaluationToolFields,
  id: 'list-eval-presets-cli',
  llmId: 'ListEvalPresets',
  displayName: 'List Eval Presets',
  description:
    "List the organization's evaluation presets: saved run configurations (dataset version, tasks, task concurrency, skills, extra Droid CLI flags) shared by everyone in the organization. Presets never fix the model or reasoning effort. The list omits task names, and taskCount is absent when a preset runs every task; pass presetId to read one preset's task names. To run a preset, pass its dataset, taskNames as tasks, taskConcurrency, skill IDs and droidCliFlags to CreateEvalRun.",
  inputSchema: listEvalPresetsSchema,
  outputSchemas: { result: listEvalPresetsResultSchema },
  requiresConfirmation: false,
});

const saveEvalPresetCliTool = createTool({
  ...evaluationToolFields,
  id: 'save-eval-preset-cli',
  llmId: 'SaveEvalPreset',
  displayName: 'Save Eval Preset',
  description:
    'Create, or with presetId replace, an evaluation preset shared by the whole organization. Save only presets the user asked for, with the configuration they agreed to. Names are unique in the organization, ignoring case. Replacing overwrites every field, so pass the current values from ListEvalPresets for fields that should stay. The server rejects tasks outside the dataset version, stores bare task names, and pins public dataset aliases to the imported version. Returns the preset as saved.',
  inputSchema: saveEvalPresetSchema,
  outputSchemas: { result: saveEvalPresetResultSchema },
  requiresConfirmation: true,
});

const createDatasetCliTool = createTool({
  ...evaluationToolFields,
  id: 'dataset-create-cli',
  llmId: TOOL_LLM_ID_CREATE_DATASET,
  displayName: 'Create Dataset',
  description:
    'Publish an evaluation dataset version for the organization from a committed Harbor task repository. Load the dataset-create skill first, or dataset-update for a new version of an existing dataset; it owns the workflow. Returns a factory:<name>@<version> reference after the publish phase.',
  inputSchema: createDatasetSchema,
  llmInputSchema: createDatasetLlmSchema,
  outputSchemas: { result: createDatasetResultSchema },
  sideEffects: [
    SandboxSideEffect.FilesystemRead,
    SandboxSideEffect.Process,
    SandboxSideEffect.Network,
  ],
  requiresConfirmation: true,
});

/** Every evaluation tool, registered by the CLI as one AutoEvalPipeline-gated group. */
export const EVALUATION_CLI_TOOLS = Object.freeze({
  listEvalRuns: listEvalRunsCliTool,
  listDatasets: listDatasetsCliTool,
  readDataset: readDatasetCliTool,
  readEvalRun: readEvalRunCliTool,
  createEvalRun: createEvalRunCliTool,
  listEvalPresets: listEvalPresetsCliTool,
  saveEvalPreset: saveEvalPresetCliTool,
  createDataset: createDatasetCliTool,
});
