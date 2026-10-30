import { createWriteStream } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import {
  DatasetSourceResponseSchema,
  DatasetTaskFilesResponseSchema,
  DatasetTaskTomlResponseSchema,
  DatasetTasksResponseSchema,
} from '@factory/common/api/datasets';
import {
  EvaluationDatasetScope,
  PublicEvaluationDatasetDetailSchema,
} from '@factory/common/api/v0/evaluations';
import { fetch } from '@factory/droid-core/api/fetch';
import { readDatasetSchema } from '@factory/droid-core/tools/definitions/cli';

import { PUBLISHED_REF } from '@/tools/executors/client/evaluations/constants';
import {
  freezeArtifact,
  gitOutput,
} from '@/tools/executors/client/evaluations/dataset-review';
import { EvaluationToolError } from '@/tools/executors/client/evaluations/errors';
import {
  EvaluationToolExecutor,
  paginate,
  requestEvaluationsApi,
  requireDatasetRef,
} from '@/tools/executors/client/evaluations/shared';

import type {
  DatasetTaskFilesResponse,
  DatasetTasksResponse,
  DatasetVersionParams,
} from '@factory/common/api/datasets';
import type { EvaluationDatasetRef } from '@factory/common/api/v0/evaluations';
import type { ReadDatasetResult } from '@factory/droid-core/tools/definitions/cli';
import type { z } from 'zod';

/** Leaves room for identity and JSON escaping inside the 64 KB tool output cap. */
const TASK_PREVIEW_BUDGET_BYTES = 48_000;

type DatasetIdentity = Omit<
  ReadDatasetResult,
  'reference' | 'scope' | 'tasks' | 'pagination' | 'taskDetails'
>;

type DatasetTask = DatasetTasksResponse['tasks'][number];

interface LoadedDataset {
  identity: DatasetIdentity;
  tasks: DatasetTask[];
}

interface LoadedTask {
  taskToml?: string;
  taskFiles: DatasetTaskFilesResponse;
}

/** A requested path names one file or, as a directory, every file under it. */
function matchesRequestedPath(filePath: string, requested: string): boolean {
  const directory = requested.replace(/\/+$/, '');
  return filePath === directory || filePath.startsWith(`${directory}/`);
}

function privateVersionPath({ name, version }: DatasetVersionParams): string {
  return `/api/v0/datasets/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
}

function privateTasksPath(params: DatasetVersionParams): string {
  return `${privateVersionPath(params)}/tasks`;
}

async function assertEmptyDirectory(directory: string): Promise<void> {
  if (!path.isAbsolute(directory))
    throw new EvaluationToolError({
      llmError: 'checkout must be an absolute path.',
    });
  const entries = await readdir(directory).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  );
  if (entries.length)
    throw new EvaluationToolError({
      llmError: `${directory} is not empty. Pass a new or empty directory.`,
    });
}

/** Clones the published bundle so `main` is the published commit and no remote points back at storage. */
async function checkoutSource(
  params: DatasetVersionParams,
  directory: string,
  signal: AbortSignal | undefined
): Promise<string> {
  const source = await requestEvaluationsApi(
    `${privateVersionPath(params)}/source`,
    DatasetSourceResponseSchema,
    signal
  );
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'dataset-source-'));
  try {
    const bundlePath = path.join(scratch, 'source.bundle');
    const response = await fetch(source.bundleUrl, { method: 'GET', signal });
    if (!response.body)
      throw new EvaluationToolError({
        llmError: 'The dataset source download was empty. Try again.',
      });
    await pipeline(response.body, createWriteStream(bundlePath));
    if ((await freezeArtifact(bundlePath)).digest !== source.bundleDigest)
      throw new EvaluationToolError({
        llmError:
          'The downloaded source does not match the published digest, so nothing was checked out. Try again.',
      });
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
      throw new EvaluationToolError({
        llmError: `The checkout in ${directory} is not at the published commit ${source.commit}. Delete it and try again.`,
      });
    return source.commit;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export class ReadDatasetCliExecutor extends EvaluationToolExecutor<
  typeof readDatasetSchema,
  ReadDatasetResult
> {
  protected readonly inputSchema = readDatasetSchema;

  protected readonly action = 'read the evaluation dataset';

  protected readonly oversizeMessage =
    'Dataset output exceeds the 64 KB limit. Retry with a smaller limit, fewer tasks, or files to read only the paths you need.';

  protected readonly statusMessages = {
    404: 'The dataset version or task was not found, or is not visible to this organization. Check the reference with ListDatasets and the task name with ReadDataset.',
  };

  protected async run(
    {
      reference,
      tasks,
      files: requestedFiles,
      limit,
      cursor,
      checkout,
    }: z.output<typeof readDatasetSchema>,
    signal: AbortSignal | undefined
  ): Promise<ReadDatasetResult> {
    const ref = requireDatasetRef(reference);
    if (requestedFiles !== undefined && tasks === undefined)
      throw new EvaluationToolError({ llmError: 'files requires tasks.' });

    if (checkout !== undefined) {
      if (tasks !== undefined)
        throw new EvaluationToolError({
          llmError: 'Pass checkout or tasks, not both.',
        });
      if (ref.scope !== EvaluationDatasetScope.Organization)
        throw new EvaluationToolError({
          llmError:
            'Only organization datasets (factory:<name>@<version>) can be checked out.',
        });
      await assertEmptyDirectory(checkout);
      const { identity } = await this.loadDataset(ref, signal);
      return {
        reference,
        scope: ref.scope,
        ...identity,
        checkout: {
          directory: checkout,
          commit: await checkoutSource(ref.params, checkout, signal),
        },
      };
    }

    if (tasks === undefined) {
      const { identity, tasks: datasetTasks } = await this.loadDataset(
        ref,
        signal
      );
      const { page, pagination } = paginate(datasetTasks, limit, cursor);
      return {
        reference,
        scope: ref.scope,
        ...identity,
        tasks: page.map(({ name, path: taskPath, metadata }) => ({
          name,
          path: taskPath,
          metadata: metadata ?? null,
        })),
        pagination,
      };
    }

    const [{ identity, tasks: datasetTasks }, loadedTasks] = await Promise.all([
      this.loadDataset(ref, signal),
      Promise.all(
        tasks.map(async (task) => ({
          task,
          ...(await this.loadTask({
            ref,
            task,
            withTaskToml: requestedFiles === undefined,
            signal,
          })),
        }))
      ),
    ]);
    let remainingBytes = TASK_PREVIEW_BUDGET_BYTES;
    const fitsBudget = (content: string) => {
      const size = Buffer.byteLength(content, 'utf8');
      if (size > remainingBytes) return false;
      remainingBytes -= size;
      return true;
    };
    return {
      reference,
      scope: ref.scope,
      ...identity,
      taskDetails: loadedTasks.map(({ task, taskToml, taskFiles }) => {
        const detail = datasetTasks.find((entry) => entry.name === task);
        if (!detail)
          throw new EvaluationToolError({
            llmError: `Task "${task}" is not in ${reference}. List its tasks with ReadDataset.`,
          });
        const selected =
          requestedFiles === undefined
            ? taskFiles.files
            : taskFiles.files.filter((entry) =>
                requestedFiles.some((requested) =>
                  matchesRequestedPath(entry.path, requested)
                )
              );
        remainingBytes -= Buffer.byteLength(taskToml ?? '', 'utf8');
        return {
          name: detail.name,
          path: detail.path,
          metadata: detail.metadata ?? null,
          taskToml: taskToml ?? null,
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
  }

  private async loadDataset(
    ref: EvaluationDatasetRef,
    signal: AbortSignal | undefined
  ): Promise<LoadedDataset> {
    if (ref.scope === EvaluationDatasetScope.Organization) {
      const dataset = await requestEvaluationsApi(
        privateTasksPath(ref.params),
        DatasetTasksResponseSchema,
        signal
      );
      return {
        identity: {
          name: dataset.name,
          version: dataset.version,
          digest: dataset.digest,
          taskCount: dataset.taskCount,
          publishedAt: dataset.publishedAt,
          visibility: dataset.visibility,
        },
        tasks: dataset.tasks,
      };
    }
    const dataset = await requestEvaluationsApi(
      `/api/v0/evaluations/datasets/public/version?${new URLSearchParams(ref.params)}`,
      PublicEvaluationDatasetDetailSchema,
      signal
    );
    return {
      identity: {
        source: dataset.source,
        name: dataset.name,
        version: dataset.version,
        digest: dataset.digest ?? null,
        taskCount: dataset.taskCount,
        description: dataset.description,
        sourceUrl: dataset.sourceUrl,
        hub: dataset.hub,
      },
      tasks: dataset.tasks,
    };
  }

  private async loadTask({
    ref,
    task,
    withTaskToml,
    signal,
  }: {
    ref: EvaluationDatasetRef;
    task: string;
    withTaskToml: boolean;
    signal: AbortSignal | undefined;
  }): Promise<LoadedTask> {
    if (ref.scope === EvaluationDatasetScope.Organization) {
      return {
        taskFiles: await requestEvaluationsApi(
          `${privateTasksPath(ref.params)}/${encodeURIComponent(task)}/files`,
          DatasetTaskFilesResponseSchema,
          signal
        ),
      };
    }
    const taskQuery = new URLSearchParams({ ...ref.params, taskName: task });
    const [taskToml, taskFiles] = await Promise.all([
      withTaskToml
        ? requestEvaluationsApi(
            `/api/v0/evaluations/datasets/public/task?${taskQuery}`,
            DatasetTaskTomlResponseSchema,
            signal
          )
        : undefined,
      requestEvaluationsApi(
        `/api/v0/evaluations/datasets/public/task/files?${taskQuery}`,
        DatasetTaskFilesResponseSchema,
        signal
      ),
    ]);
    return { taskToml: taskToml?.taskToml, taskFiles };
  }
}
