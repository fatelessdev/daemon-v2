import { randomUUID } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { rm } from 'node:fs/promises';

import {
  CreateDatasetUploadResponseSchema,
  DatasetVisibility,
  HarborRegistrySnapshotSchema,
  PublishDatasetResponseSchema,
  ResolveDatasetResponseSchema,
} from '@factory/common/api/datasets';
import { ToolExecutionErrorType } from '@factory/common/session';
import { fetch } from '@factory/droid-core/api/fetch';
import { createDatasetSchema } from '@factory/droid-core/tools/definitions/cli';
import { assertNever } from '@factory/utils/errors';
import { canonicalJsonStringify } from '@factory/utils/json';
import { sleep } from '@factory/utils/time';

import { getFactoryApiConfig } from '@/api/config';
import {
  freezeArtifact,
  reviewDataset,
} from '@/tools/executors/client/evaluations/dataset-review';
import { EvaluationToolError } from '@/tools/executors/client/evaluations/errors';
import {
  EvaluationToolExecutor,
  getHttpStatus,
  getRejectionReason,
  isTransient,
  requestEvaluationsApi,
} from '@/tools/executors/client/evaluations/shared';
import type {
  DatasetReview,
  FrozenArtifact,
} from '@/tools/executors/client/evaluations/types';

import type {
  CreateDatasetUploadRequest,
  PublishedDatasetVersion,
  ResolveDatasetResponse,
} from '@factory/common/api/datasets';
import type { CreateDatasetResult } from '@factory/droid-core/tools/definitions/cli';
import type { z } from 'zod';

type ReviewResult = Extract<CreateDatasetResult, { phase: 'review' }>;
type PublishResult = Extract<CreateDatasetResult, { phase: 'publish' }>;

const REVIEW_TASKS_SHOWN = 100;
const TRANSIENT_ATTEMPTS = 3;
const RETRY_DELAY_MS = 5_000;

/** Reviews live only in this process; approving one publishes exactly these bytes. */
const reviews = new Map<string, DatasetReview>();

function reference({ name, version }: CreateDatasetUploadRequest): string {
  return `factory:${name}@${version}`;
}

async function getApiHost(): Promise<string> {
  const config = getFactoryApiConfig();
  const baseUrl = (await config.getBaseUrl?.()) ?? config.baseUrl;
  return baseUrl ? new URL(baseUrl).host : 'the Factory API';
}

/** What the user approves before publish uploads anything. */
export async function describeDatasetPublication(
  reviewId: string
): Promise<string> {
  const review = reviews.get(reviewId);
  if (!review)
    return `Publish dataset review ${reviewId}, which no longer exists; publishing will fail.`;
  const { request, history, unverifiedTasks } = review;
  const audience =
    request.visibility === DatasetVisibility.Private
      ? 'only you'
      : 'your whole organization';
  const unverified = unverifiedTasks.length
    ? ` ${unverifiedTasks.length} of these tasks have not passed droid dataset verify (their reference solution passing and an empty attempt failing).`
    : '';
  return `Publish ${reference(request)} to ${await getApiHost()}: ${request.tasks.length} tasks from commit ${request.git_commit_id.slice(0, 12)}, visible to ${audience}.${unverified} This uploads the full Git history (${history.commitCount} commits since ${history.firstCommitDate}), and the version can never be changed. Approve only if you have the rights to share this content.`;
}

function rejected(step: string, error: unknown, hint: string): never {
  const reason = getRejectionReason(error);
  throw new EvaluationToolError({
    llmError: `${step} was rejected (HTTP ${getHttpStatus(error)})${reason ? `: ${reason}` : ''}. ${hint}`,
    errorType: ToolExecutionErrorType.ExternalAPIError,
  });
}

async function assertUnchanged(artifact: FrozenArtifact): Promise<void> {
  const current = await freezeArtifact(artifact.path).catch(() => undefined);
  if (current?.size !== artifact.size || current.digest !== artifact.digest)
    throw new EvaluationToolError({
      llmError:
        'The reviewed files changed after review, so they are no longer what the user approved. Nothing was uploaded. Run review again and get a new approval.',
    });
}

async function reserve(
  request: CreateDatasetUploadRequest,
  signal: AbortSignal | undefined
) {
  try {
    return await requestEvaluationsApi(
      '/api/v0/datasets/uploads',
      CreateDatasetUploadResponseSchema,
      signal,
      request
    );
  } catch (error) {
    const status = getHttpStatus(error);
    if (status === 400 || status === 413)
      rejected(
        'Reserving the upload',
        error,
        'Nothing was uploaded. Fix the tasks, commit, and run review again.'
      );
    if (status === 409)
      rejected('Reserving the upload', error, 'Call publish again.');
    throw error;
  }
}

/** PUTs a frozen artifact to its signed URL, retrying transient failures; `retryHint` ends a final failure. */
export async function upload(
  label: string,
  url: string,
  headers: Record<string, string>,
  artifact: FrozenArtifact,
  signal: AbortSignal | undefined,
  retryHint: string
): Promise<void> {
  // fetch derives Content-Length from the file body.
  const signedHeaders = Object.fromEntries(
    Object.entries(headers).filter(([name]) => name !== 'content-length')
  );
  for (let attempt = 1; ; attempt++) {
    try {
      await fetch(url, {
        method: 'PUT',
        headers: signedHeaders,
        body: await openAsBlob(artifact.path),
        signal,
      });
      return;
    } catch (error) {
      const status = getHttpStatus(error);
      // An earlier attempt for this reservation already stored the object.
      if (status === 412) return;
      if (signal?.aborted) throw error;
      if (!isTransient(status) || attempt === TRANSIENT_ATTEMPTS)
        throw new EvaluationToolError({
          llmError: `Uploading the ${label} failed${status ? ` (HTTP ${status})` : ''}. ${retryHint}`,
          errorType: ToolExecutionErrorType.ExternalAPIError,
        });
      await sleep(RETRY_DELAY_MS);
    }
  }
}

async function finalize(
  uploadId: string,
  signal: AbortSignal | undefined
): Promise<PublishedDatasetVersion> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { dataset } = await requestEvaluationsApi(
        `/api/v0/datasets/uploads/${uploadId}/finalize`,
        PublishDatasetResponseSchema,
        signal,
        {}
      );
      return dataset;
    } catch (error) {
      const status = getHttpStatus(error);
      if (status === 400)
        rejected(
          'Publishing',
          error,
          'Nothing was published. If the reservation expired or an upload did not match, call publish again; otherwise fix the tasks, commit, and run review again.'
        );
      if (status === 404)
        rejected(
          'Publishing',
          error,
          'The upload reservation expired or belongs to another account. Call publish again.'
        );
      if (status === 409)
        rejected(
          'Publishing',
          error,
          'This version already exists with different content. Choose a new version and run review again.'
        );
      if (signal?.aborted || !isTransient(status)) throw error;
      if (attempt === TRANSIENT_ATTEMPTS)
        throw new EvaluationToolError({
          llmError:
            'Publishing did not complete: dataset validation was unavailable or the request failed. Nothing is known to be published. Call publish again with the same reviewId to retry.',
          errorType: ToolExecutionErrorType.ExternalAPIError,
        });
      await sleep(RETRY_DELAY_MS);
    }
  }
}

function findVerificationFailures(
  request: CreateDatasetUploadRequest,
  published: PublishedDatasetVersion,
  resolved: ResolveDatasetResponse
): string[] {
  const failures: string[] = [];
  const expect = (condition: boolean, label: string) => {
    if (!condition) failures.push(label);
  };
  expect(
    published.name === request.name && published.version === request.version,
    'publishing returned this name and version'
  );
  expect(
    published.taskCount === request.tasks.length,
    `publishing reports ${request.tasks.length} tasks`
  );
  expect(
    published.visibility === request.visibility &&
      resolved.visibility === request.visibility,
    `the published version is ${request.visibility}`
  );
  expect(
    resolved.digest === published.digest,
    'the published version has the digest publishing returned'
  );
  expect(
    resolved.sourceCommit === request.git_commit_id,
    'the published source commit is the reviewed commit'
  );
  expect(
    resolved.sourceBundleDigest === request.bundle_digest,
    'the published bundle is the reviewed bundle'
  );
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(resolved.registryJson);
  } catch {
    snapshot = undefined;
  }
  const parsed = HarborRegistrySnapshotSchema.safeParse(snapshot);
  if (!parsed.success) {
    failures.push('the published task list is readable');
    return failures;
  }
  const [entry] = parsed.data;
  const identity = (task: { name: string; path: string; metadata?: unknown }) =>
    canonicalJsonStringify([task.name, task.path, task.metadata ?? null]);
  const reviewed = new Set(request.tasks.map(identity));
  expect(
    entry.description === request.description &&
      entry.tasks.length === reviewed.size &&
      entry.tasks.every((task) => reviewed.has(identity(task))),
    'the published tasks and metadata are the reviewed ones'
  );
  expect(
    entry.tasks.every((task) => task.git_commit_id === request.git_commit_id),
    'every published task pins the reviewed commit'
  );
  return failures;
}

export class CreateDatasetCliExecutor extends EvaluationToolExecutor<
  typeof createDatasetSchema,
  CreateDatasetResult
> {
  protected readonly inputSchema = createDatasetSchema;

  protected readonly action = 'publish the dataset';

  protected readonly oversizeMessage =
    'The result exceeds the 64 KB output limit.';

  protected readonly failureNote =
    'Check with ReadDataset whether the version was published before calling publish again.';

  protected readonly statusMessages = {
    403: 'Publishing needs a signed-in person, not a service account, in an organization where evaluation datasets are enabled.',
  };

  protected async run(
    params: z.output<typeof createDatasetSchema>,
    signal: AbortSignal | undefined
  ): Promise<CreateDatasetResult> {
    switch (params.phase) {
      case 'review':
        return this.review(params, signal);
      case 'publish':
        return this.publish(params.reviewId, signal);
      default:
        return assertNever(params);
    }
  }

  private async review(
    params: Extract<z.output<typeof createDatasetSchema>, { phase: 'review' }>,
    signal: AbortSignal | undefined
  ): Promise<ReviewResult> {
    const review = await reviewDataset(params, signal);
    // A newer review of the same version replaces any earlier approval target.
    for (const [id, earlier] of reviews) {
      if (reference(earlier.request) !== reference(review.request)) continue;
      reviews.delete(id);
      await rm(earlier.dir, { recursive: true, force: true });
    }
    const reviewId = randomUUID();
    reviews.set(reviewId, review);
    const { request, bundle, taskArchive, history, warnings } = review;
    return {
      phase: 'review',
      reviewId,
      reference: reference(request),
      visibility: request.visibility,
      commit: request.git_commit_id,
      taskCount: request.tasks.length,
      tasks: request.tasks
        .slice(0, REVIEW_TASKS_SHOWN)
        .map(({ name, path, metadata }) => ({
          name,
          path,
          metadata: metadata ?? null,
        })),
      bundle: { digest: bundle.digest, size: bundle.size },
      taskArchive: { digest: taskArchive.digest, size: taskArchive.size },
      history,
      warnings,
      notice: `Nothing was uploaded. ${request.tasks.length > REVIEW_TASKS_SHOWN ? `Only the first ${REVIEW_TASKS_SHOWN} tasks are listed. ` : ''}Before publishing, show the user the task list, representative tasks with their graders, the full-history disclosure, and any warnings. Any change to the repository needs a new review.`,
    };
  }

  private async publish(
    reviewId: string,
    signal: AbortSignal | undefined
  ): Promise<PublishResult> {
    const review = reviews.get(reviewId);
    if (!review)
      throw new EvaluationToolError({
        llmError:
          'This reviewId is unknown: it was replaced by a newer review, already published, or lost when Droid restarted. Run review again.',
      });
    await assertUnchanged(review.bundle);
    await assertUnchanged(review.taskArchive);

    const { request } = review;
    const reservation = await reserve(request, signal);
    const retryHint =
      'Nothing was published; call publish again with the same reviewId.';
    await upload(
      'bundle',
      reservation.upload_url,
      reservation.upload_headers,
      review.bundle,
      signal,
      retryHint
    );
    await upload(
      'task archive',
      reservation.task_archive_upload_url,
      reservation.task_archive_upload_headers,
      review.taskArchive,
      signal,
      retryHint
    );
    const published = await finalize(reservation.upload_id, signal);
    const resolved = await requestEvaluationsApi(
      `/api/v0/datasets/${encodeURIComponent(request.name)}/${encodeURIComponent(request.version)}`,
      ResolveDatasetResponseSchema,
      signal
    );

    const failures = findVerificationFailures(request, published, resolved);
    if (failures.length)
      throw new EvaluationToolError({
        llmError: `${reference(request)} was published but does not match the approved review. Do not use it, and tell the user. Failed checks: ${failures.join('; ')}.`,
        errorType: ToolExecutionErrorType.ExternalAPIError,
      });

    reviews.delete(reviewId);
    await rm(review.dir, { recursive: true, force: true });
    return {
      phase: 'publish',
      reference: reference(request),
      visibility: resolved.visibility,
      apiHost: await getApiHost(),
      digest: published.digest,
      taskCount: published.taskCount,
      sourceCommit: resolved.sourceCommit,
      bundleDigest: resolved.sourceBundleDigest,
      uploadId: reservation.upload_id,
      publishedAt: published.publishedAt,
      notice:
        'Published and verified; the version is immutable. It has not been run: running it needs a separate, explicitly requested CreateEvalRun. Inspect it with ReadDataset.',
    };
  }
}
