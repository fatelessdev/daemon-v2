import { createWriteStream } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import {
  DATASET_LATEST_TAG,
  DatasetSourceResponseSchema,
  DatasetTasksResponseSchema,
  PublishedDatasetTaskFilesResponseSchema,
} from '@factory/common/api/datasets';
import { fetch } from '@factory/droid-core/api/fetch';
import { SandboxSideEffect } from '@factory/droid-core/tools/enums';
import {
  DROID_COMMAND_NAMES,
  DROID_COMMAND_EVALS_DATASETS_READ,
  RiskLevel,
} from '@factory/droid-sdk-core/protocol/tools';
import { formatDatasetVersionRef } from '@factory/utils/evaluations';

import { DroidCommandFailureCode } from '@/droid-commands/enums';
import { DroidCommandError } from '@/droid-commands/errors';
import { PUBLISHED_REF } from '@/tools/executors/client/evaluations/constants';
import {
  freezeArtifact,
  gitOutput,
} from '@/tools/executors/client/evaluations/dataset-review';
import {
  checkoutDatasetResultSchema,
  checkoutDatasetSchema,
  readDatasetResultSchema,
  readDatasetSchema,
} from '@/tools/executors/client/evaluations/schemas';
import {
  asRequestFailure,
  evaluationCommand,
  paginate,
  requestEvaluationsApi,
  requireDatasetRef,
} from '@/tools/executors/client/evaluations/shared';
import type {
  CheckoutDatasetResult,
  ReadDatasetResult,
} from '@/tools/executors/client/evaluations/types';

import type { DatasetTasksResponse } from '@factory/common/api/datasets';

/** Leaves room for identity and JSON escaping inside the 64 KB tool output cap. */
const TASK_PREVIEW_BUDGET_BYTES = 48_000;

type DatasetIdentity = Omit<
  ReadDatasetResult,
  'tasks' | 'pagination' | 'taskDetails'
>;

/** Read and checkout split the one ReadDataset tool, so both replace it. */
const REPLACES_READ_DATASET = ['read-dataset-cli', 'ReadDataset'];

type DatasetTask = DatasetTasksResponse['tasks'][number];

interface LoadedDataset {
  identity: DatasetIdentity;
  tasks: DatasetTask[];
}

/** A requested path names one file or, as a directory, every file under it. */
function matchesRequestedPath(filePath: string, requested: string): boolean {
  const directory = requested.replace(/\/+$/, '');
  return filePath === directory || filePath.startsWith(`${directory}/`);
}

type DatasetSelection = ReturnType<typeof requireDatasetRef>;

function datasetPath(
  { name, ref }: DatasetSelection,
  resource: 'tasks' | 'source'
): string {
  const version = formatDatasetVersionRef(ref);
  const query =
    version === DATASET_LATEST_TAG
      ? ''
      : `?${new URLSearchParams({ ref: version })}`;
  return `/api/v0/datasets/${encodeURIComponent(name)}/${resource}${query}`;
}

/** Files of the task as the loaded snapshot holds it, not as `latest` does now. */
function taskFilesPath(name: string, task: DatasetTask): string {
  const query =
    task.digest === undefined
      ? ''
      : `?${new URLSearchParams({ digest: task.digest })}`;
  return `/api/v0/datasets/${encodeURIComponent(name)}/tasks/${encodeURIComponent(task.name)}/files${query}`;
}

async function loadDataset(
  selection: DatasetSelection,
  signal: AbortSignal | undefined
): Promise<LoadedDataset> {
  const dataset = await requestEvaluationsApi(
    datasetPath(selection, 'tasks'),
    DatasetTasksResponseSchema,
    signal
  );
  return {
    identity: {
      name: dataset.name,
      digest: dataset.digest,
      taskCount: dataset.taskCount,
      publishedAt: dataset.publishedAt,
      visibility: dataset.visibility,
      importedFrom: dataset.importedFrom,
      tags: dataset.tags,
    },
    tasks: dataset.tasks,
  };
}

async function assertEmptyDirectory(directory: string): Promise<void> {
  const entries = await readdir(directory).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  );
  if (entries.length)
    throw new DroidCommandError(
      DroidCommandFailureCode.InvalidInput,
      `${directory} is not empty. Pass a new or empty directory.`
    );
}

/**
 * The downloaded bytes. A failure reading them is a failed request, like the
 * fetch's own; a failure writing them into the scratch directory is not, so
 * only the read is worded as one.
 */
async function* readDownload(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<Uint8Array> {
  try {
    for await (const chunk of body) yield chunk;
  } catch (error) {
    throw asRequestFailure(error);
  }
}

/** Clones the published bundle so `main` is the published commit and no remote points back at storage. */
async function checkoutSource(
  selection: DatasetSelection,
  directory: string,
  signal: AbortSignal | undefined
): Promise<string> {
  const source = await requestEvaluationsApi(
    datasetPath(selection, 'source'),
    DatasetSourceResponseSchema,
    signal
  );
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'dataset-source-'));
  try {
    const bundlePath = path.join(scratch, 'source.bundle');
    const response = await fetch(source.bundleUrl, {
      method: 'GET',
      signal,
    }).catch((error: unknown) => {
      throw asRequestFailure(error);
    });
    if (!response.body)
      throw new DroidCommandError(
        DroidCommandFailureCode.RequestFailed,
        'The dataset source download was empty. Try again.'
      );
    await pipeline(readDownload(response.body), createWriteStream(bundlePath));
    if ((await freezeArtifact(bundlePath)).digest !== source.bundleDigest)
      throw new DroidCommandError(
        DroidCommandFailureCode.RequestFailed,
        'The downloaded source does not match the published digest, so nothing was checked out. Try again.'
      );
    const git = (cwd: string, args: string[]) => gitOutput(cwd, args, signal);
    await git(scratch, [
      'clone',
      '--quiet',
      '--branch',
      'main',
      bundlePath,
      directory,
    ]);
    await git(directory, ['remote', 'remove', 'origin']);
    await git(directory, ['update-ref', PUBLISHED_REF, source.commit]);
    if ((await git(directory, ['rev-parse', 'HEAD'])) !== source.commit)
      throw new DroidCommandError(
        DroidCommandFailureCode.InvalidInput,
        `The checkout in ${directory} is not at the published commit ${source.commit}. Delete it and try again.`
      );
    return source.commit;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export const readDatasetCommand = evaluationCommand({
  name: DROID_COMMAND_EVALS_DATASETS_READ,
  replaces: REPLACES_READ_DATASET,
  description:
    "Read one evaluation dataset: its identity, its tags, and a paged list of the tasks the reference selects (its latest tasks for a bare name), or with tasks, each task's metadata and file previews (instruction, environment, grading tests). Use files to read the same paths from several tasks in one call, or files a preview omitted. Files include task.toml. To edit its tasks, clone it with evals datasets checkout.",
  input: readDatasetSchema,
  result: readDatasetResultSchema,
  readOnly: true,
  request: {
    action: 'read the evaluation dataset',
    statusMessages: {
      404: 'The dataset or task was not found, or is not visible to this organization. Check the dataset name with evals datasets list and the task name with evals datasets read.',
    },
  },
  oversizeMessage:
    'Dataset output exceeds the 64 KB limit. Retry with a smaller limit, fewer tasks, or files to read only the paths you need.',
  async run(
    { dataset, tasks, files: requestedFiles, limit, cursor },
    signal
  ): Promise<ReadDatasetResult> {
    const selection = requireDatasetRef(dataset);
    if (requestedFiles !== undefined && tasks === undefined)
      throw new DroidCommandError(
        DroidCommandFailureCode.InvalidInput,
        'files requires tasks.'
      );
    const { identity, tasks: datasetTasks } = await loadDataset(
      selection,
      signal
    );

    if (tasks === undefined) {
      const { page, pagination } = paginate(datasetTasks, limit, cursor);
      return {
        ...identity,
        tasks: page.map((task) => ({
          name: task.name,
          path: task.path,
          metadata: task.metadata ?? null,
        })),
        pagination,
      };
    }

    const loadedTasks = await Promise.all(
      tasks.map(async (task) => {
        const detail = datasetTasks.find((entry) => entry.name === task);
        if (!detail)
          throw new DroidCommandError(
            DroidCommandFailureCode.InvalidInput,
            `Task "${task}" is not in ${dataset}. List its tasks with evals datasets read.`
          );
        return {
          detail,
          taskFiles: await requestEvaluationsApi(
            taskFilesPath(selection.name, detail),
            PublishedDatasetTaskFilesResponseSchema,
            signal
          ),
        };
      })
    );
    let remainingBytes = TASK_PREVIEW_BUDGET_BYTES;
    const fitsBudget = (content: string) => {
      const size = Buffer.byteLength(content, 'utf8');
      if (size > remainingBytes) return false;
      remainingBytes -= size;
      return true;
    };
    return {
      ...identity,
      taskDetails: loadedTasks.map(({ detail, taskFiles }) => {
        const selected =
          requestedFiles === undefined
            ? taskFiles.files
            : taskFiles.files.filter((entry) =>
                requestedFiles.some((requested) =>
                  matchesRequestedPath(entry.path, requested)
                )
              );
        return {
          name: detail.name,
          path: detail.path,
          metadata: detail.metadata ?? null,
          files: selected.map((entry) =>
            entry.content === undefined || fitsBudget(entry.content)
              ? entry
              : {
                  path: entry.path,
                  size: entry.size,
                  reason: 'omitted' as const,
                }
          ),
          filesTruncated: taskFiles.truncated,
          ...(requestedFiles && {
            missingFiles: requestedFiles.filter(
              (requested) =>
                !selected.some((entry) =>
                  matchesRequestedPath(entry.path, requested)
                )
            ),
          }),
        };
      }),
    };
  },
});

export const checkoutDatasetCommand = evaluationCommand({
  name: DROID_COMMAND_NAMES.EvalsDatasetsCheckout,
  replaces: REPLACES_READ_DATASET,
  description:
    "Clone one evaluation dataset's source into a new or empty directory to edit its tasks, with main at the commit the selected tasks (its latest tasks for a bare name) were published from and no remote. Refused while the sandbox is on, because it runs git and writes outside the sandbox's checks.",
  input: checkoutDatasetSchema,
  result: checkoutDatasetResultSchema,
  sideEffects: [
    SandboxSideEffect.ExternalService,
    SandboxSideEffect.FilesystemRead,
    SandboxSideEffect.FilesystemWrite,
    SandboxSideEffect.Process,
  ],
  request: {
    action: 'check out the evaluation dataset',
    statusMessages: {
      404: 'The dataset was not found, or is not visible to this organization. Check the dataset name with evals datasets list.',
    },
  },
  confirmation: ({ dataset, directory }) => ({
    impactLevel: RiskLevel.LOW,
    describe: async () => ({
      summary: `Check out evaluation dataset ${dataset} into ${directory}`,
      riskLevelReason:
        "Downloads the dataset's source and writes it into a new or empty directory.",
    }),
  }),
  oversizeMessage: 'The checkout result exceeds the 64 KB output limit.',
  async run({ dataset, directory }, signal): Promise<CheckoutDatasetResult> {
    const selection = requireDatasetRef(dataset);
    await assertEmptyDirectory(directory);
    const { identity } = await loadDataset(selection, signal);
    return {
      ...identity,
      directory,
      commit: await checkoutSource(selection, directory, signal),
    };
  },
});
