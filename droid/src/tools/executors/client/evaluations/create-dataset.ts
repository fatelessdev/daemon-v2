import { randomUUID } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { rm } from 'node:fs/promises';

import {
  CreateDatasetUploadResponseSchema,
  DATASET_LATEST_TAG,
  DatasetVisibility,
  HarborRegistrySnapshotSchema,
  PublishDatasetResponseSchema,
  ResolveDatasetResponseSchema,
} from '@factory/common/api/datasets';
import { fetch } from '@factory/droid-core/api/fetch';
import { SandboxSideEffect } from '@factory/droid-core/tools/enums';
import {
  DROID_COMMAND_NAMES,
  RiskLevel,
} from '@factory/droid-sdk-core/protocol/tools';
import { canonicalJsonStringify } from '@factory/utils/json';
import { sleep } from '@factory/utils/time';

import { getFactoryApiConfig, getFactoryApiDestination } from '@/api/config';
import { getHttpStatus, getRejectionReason } from '@/api/schemas';
import type { FactoryApiDestination } from '@/api/types';
import { DroidCommandFailureCode } from '@/droid-commands/enums';
import { DroidCommandError } from '@/droid-commands/errors';
import {
  freezeArtifact,
  reviewDataset,
} from '@/tools/executors/client/evaluations/dataset-review';
import {
  importDatasetResultSchema,
  importDatasetSchema,
  publishDatasetResultSchema,
  publishDatasetSchema,
  reviewDatasetResultSchema,
  reviewDatasetSchema,
} from '@/tools/executors/client/evaluations/schemas';
import {
  evaluationCommand,
  isTransient,
  requestEvaluationsApi,
} from '@/tools/executors/client/evaluations/shared';
import type {
  DatasetReview,
  FrozenArtifact,
  ImportDatasetResult,
  PublishDatasetResult,
  ReviewDatasetResult,
} from '@/tools/executors/client/evaluations/types';

import type {
  CreateDatasetUploadRequest,
  ImportDatasetRequest,
  PublishedDataset,
  ResolveDatasetResponse,
} from '@factory/common/api/datasets';
import type { FactoryApiConfig } from '@factory/droid-core/api/types';
import type { DroidCliCommandPrompt } from '@factory/droid-core/tools/definitions/cli';

const REVIEW_TASKS_SHOWN = 100;
const TRANSIENT_ATTEMPTS = 3;
const RETRY_DELAY_MS = 5_000;

/** Reviews live only in this process; approving one publishes exactly these bytes. */
const reviews = new Map<string, DatasetReview>();

function audience(visibility: DatasetVisibility): string {
  return visibility === DatasetVisibility.Private
    ? 'only you'
    : 'your whole organization';
}

function describeTags(tags: readonly string[]): string {
  return [DATASET_LATEST_TAG, ...tags].join(', ');
}

function describeDestination({
  baseUrl,
  activeOrganizationId,
}: FactoryApiDestination): string {
  return `${new URL(baseUrl).host} for ${activeOrganizationId ? `organization ${activeOrganizationId}` : 'the organization your credentials resolve to'}`;
}

/**
 * What the user approves before publish uploads anything, worded from this
 * prompt's own read of the review. Only the destination it names is approved
 * state: publish reads the review again and works from that read.
 */
async function describePublication(
  reviewId: string
): Promise<DroidCliCommandPrompt<FactoryApiDestination>> {
  const review = reviews.get(reviewId);
  const riskLevelReason =
    "Uploads a dataset's tasks and moves its latest tag to them.";
  if (!review)
    return {
      summary: `Publish dataset review ${reviewId}, which no longer exists; publishing will fail.`,
      riskLevelReason,
    };
  const destination = await getFactoryApiDestination();
  const { request, history, unverifiedTasks } = review;
  const unverified = unverifiedTasks.length
    ? ` ${unverifiedTasks.length} of these tasks have not passed droid dataset verify (their reference solution passing and an empty attempt failing).`
    : '';
  return {
    summary: `Publish dataset ${JSON.stringify(request.name)} to ${describeDestination(destination)}: ${request.tasks.length} tasks from commit ${request.git_commit_id.slice(0, 12)}, visible to ${audience(request.visibility)}, tagged ${describeTags(request.tags)}.${unverified} This uploads the full Git history (${history.commitCount} commits since ${history.firstCommitDate}). Approve only if you have the rights to share this content.`,
    riskLevelReason,
    approved: destination,
  };
}

/** What the user approves before an import copies and publishes a source. */
async function describeImport(
  request: ImportDatasetRequest
): Promise<DroidCliCommandPrompt<FactoryApiDestination>> {
  const destination = await getFactoryApiDestination();
  return {
    summary: `Import ${JSON.stringify(request.source)} as the dataset of its name to ${describeDestination(destination)}, visible to ${audience(request.visibility)}, tagged ${describeTags(request.tags)}. Factory copies the source's files at a pinned revision. Approve only if you have the rights to share this content.`,
    riskLevelReason: "Copies a source and publishes it as a dataset's tasks.",
    approved: destination,
  };
}

function rejected(step: string, error: unknown, hint: string): never {
  const status = getHttpStatus(error);
  const reason = getRejectionReason(error);
  throw new DroidCommandError(
    DroidCommandFailureCode.RequestFailed,
    `${step} was rejected (HTTP ${status})${reason ? `: ${reason}` : ''}. ${hint}`,
    { status }
  );
}

async function assertUnchanged(artifact: FrozenArtifact): Promise<void> {
  const current = await freezeArtifact(artifact.path).catch(() => undefined);
  if (current?.size !== artifact.size || current.digest !== artifact.digest)
    throw new DroidCommandError(
      DroidCommandFailureCode.InvalidInput,
      'The reviewed files changed after review, so they are no longer what the user approved. Nothing was uploaded. Run review again and get a new approval.'
    );
}

async function reserve(
  request: CreateDatasetUploadRequest,
  signal: AbortSignal | undefined,
  config: FactoryApiConfig
) {
  try {
    return await requestEvaluationsApi(
      '/api/v0/datasets/uploads',
      CreateDatasetUploadResponseSchema,
      signal,
      { body: request, config }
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
        throw new DroidCommandError(
          DroidCommandFailureCode.RequestFailed,
          `Uploading the ${label} failed${status ? ` (HTTP ${status})` : ''}. ${retryHint}`,
          { status }
        );
      await sleep(RETRY_DELAY_MS);
    }
  }
}

async function finalize(
  uploadId: string,
  signal: AbortSignal | undefined,
  config: FactoryApiConfig
): Promise<PublishedDataset> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { dataset } = await requestEvaluationsApi(
        `/api/v0/datasets/uploads/${uploadId}/finalize`,
        PublishDatasetResponseSchema,
        signal,
        { body: {}, config }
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
          'The dataset name is taken, archived, linked to a repository, or has another visibility. Choose another name or visibility and run review again.'
        );
      if (signal?.aborted || !isTransient(status)) throw error;
      if (attempt === TRANSIENT_ATTEMPTS)
        throw new DroidCommandError(
          DroidCommandFailureCode.RequestFailed,
          'Publishing did not complete: dataset validation was unavailable or the request failed. Nothing is known to be published. Call publish again with the same reviewId to retry.'
        );
      await sleep(RETRY_DELAY_MS);
    }
  }
}

function findVerificationFailures(
  request: CreateDatasetUploadRequest,
  published: PublishedDataset,
  resolved: ResolveDatasetResponse
): string[] {
  const failures: string[] = [];
  const expect = (condition: boolean, label: string) => {
    if (!condition) failures.push(label);
  };
  expect(published.name === request.name, 'publishing returned this name');
  expect(
    published.taskCount === request.tasks.length,
    `publishing reports ${request.tasks.length} tasks`
  );
  expect(
    published.visibility === request.visibility &&
      resolved.visibility === request.visibility,
    `the published dataset is ${request.visibility}`
  );
  expect(
    resolved.digest === published.digest,
    'the published dataset has the digest publishing returned'
  );
  expect(
    request.tags.every((tag) =>
      resolved.tags.some(
        (pointer) => pointer.tag === tag && pointer.digest === published.digest
      )
    ),
    'every reviewed tag points at the published tasks'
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
  const identity = (task: { name: string; path: string }) =>
    canonicalJsonStringify([task.name, task.path]);
  const reviewed = new Set(request.tasks.map(identity));
  expect(
    entry.description === request.description &&
      entry.tasks.length === reviewed.size &&
      entry.tasks.every((task) => reviewed.has(identity(task))),
    'the published tasks are the reviewed ones'
  );
  expect(
    entry.tasks.every((task) => task.git_commit_id === request.git_commit_id),
    'every published task pins the reviewed commit'
  );
  return failures;
}

/**
 * The retired tool all three dataset commands took over; sessions from CLIs
 * released before them still contain its calls.
 */
const REPLACES_CREATE_DATASET = ['dataset-create-cli', 'CreateDataset'];

const OVERSIZE_MESSAGE = 'The result exceeds the 64 KB output limit.';

/** What a request that publishes a dataset's tasks is refused for. */
const PUBLISH_STATUS_MESSAGES = {
  403: 'Publishing needs a signed-in person, not a service account, in an organization where evaluation datasets are enabled.',
};

export const reviewDatasetCommand = evaluationCommand({
  replaces: REPLACES_CREATE_DATASET,
  oversizeMessage: OVERSIZE_MESSAGE,
  name: DROID_COMMAND_NAMES.EvalsDatasetsReview,
  description:
    "Validate a committed Harbor task repository and freeze it for the user to approve before publishing it as an evaluation dataset for the organization, or as the new tasks of an existing one; nothing is uploaded. Load the dataset-create skill first, or dataset-update to change an existing dataset; it owns the workflow. Returns the reviewId evals datasets publish takes. Refused while the sandbox is on, because it reads the repository and runs git outside the sandbox's checks. The review lasts only while this Droid process runs.",
  input: reviewDatasetSchema,
  result: reviewDatasetResultSchema,
  sideEffects: [SandboxSideEffect.FilesystemRead, SandboxSideEffect.Process],
  sessionOnly: true,
  async run(params, signal): Promise<ReviewDatasetResult> {
    const review = await reviewDataset(params, signal);
    // A newer review of the same dataset replaces any earlier approval target.
    for (const [id, earlier] of reviews) {
      if (earlier.request.name !== review.request.name) continue;
      reviews.delete(id);
      await rm(earlier.dir, { recursive: true, force: true });
    }
    const reviewId = randomUUID();
    reviews.set(reviewId, review);
    const { request, bundle, history, warnings } = review;
    return {
      reviewId,
      dataset: request.name,
      visibility: request.visibility,
      tags: request.tags,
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
      history,
      warnings,
      notice: `Nothing was uploaded. ${request.tasks.length > REVIEW_TASKS_SHOWN ? `Only the first ${REVIEW_TASKS_SHOWN} tasks are listed. ` : ''}Before publishing, show the user the task list, representative tasks with their graders, the full-history disclosure, and any warnings. Any change to the repository needs a new review.`,
    };
  },
});

export const publishDatasetCommand = evaluationCommand({
  replaces: REPLACES_CREATE_DATASET,
  oversizeMessage: OVERSIZE_MESSAGE,
  request: {
    action: 'publish the dataset',
    failureNote:
      'Check with evals datasets read whether the tasks were published before calling evals datasets publish again.',
    statusMessages: PUBLISH_STATUS_MESSAGES,
  },
  name: DROID_COMMAND_NAMES.EvalsDatasetsPublish,
  description:
    "Publish a review from evals datasets review after the user approves it, uploading exactly the reviewed files as the dataset's tasks and pointing its latest tag, and any tags the review named, at them. Refused while the sandbox is on, because it uploads the reviewed files from disk outside the sandbox's checks. A review lasts only while the Droid process that made it runs.",
  input: publishDatasetSchema,
  result: publishDatasetResultSchema,
  sideEffects: [
    SandboxSideEffect.FilesystemRead,
    SandboxSideEffect.ExternalService,
  ],
  sessionOnly: true,
  confirmation({ reviewId }) {
    return {
      impactLevel: RiskLevel.HIGH,
      describe: () => describePublication(reviewId),
    };
  },
  async run({ reviewId }, signal, approved): Promise<PublishDatasetResult> {
    // The destination is the one the prompt named; without a prompt
    // (auto-approved), it is read here.
    const review = reviews.get(reviewId);
    if (!review)
      throw new DroidCommandError(
        DroidCommandFailureCode.InvalidInput,
        'This reviewId is unknown: it was replaced by a newer review, already published, or lost when Droid restarted. Run review again.'
      );
    await assertUnchanged(review.bundle);
    const destination = approved ?? (await getFactoryApiDestination());
    const config = getFactoryApiConfig(destination);

    const { request } = review;
    const reservation = await reserve(request, signal, config);
    await upload(
      'bundle',
      reservation.upload_url,
      reservation.upload_headers,
      review.bundle,
      signal,
      'Nothing was published; call publish again with the same reviewId.'
    );
    const published = await finalize(reservation.upload_id, signal, config);
    const resolved = await requestEvaluationsApi(
      `/api/v0/datasets/${encodeURIComponent(request.name)}`,
      ResolveDatasetResponseSchema,
      signal,
      { config }
    );

    const failures = findVerificationFailures(request, published, resolved);
    if (failures.length)
      throw new DroidCommandError(
        DroidCommandFailureCode.RequestFailed,
        `Dataset ${JSON.stringify(request.name)} was published but does not match the approved review. Do not use it, and tell the user. Failed checks: ${failures.join('; ')}.`
      );

    reviews.delete(reviewId);
    await rm(review.dir, { recursive: true, force: true });
    return {
      dataset: request.name,
      visibility: resolved.visibility,
      apiHost: new URL(destination.baseUrl).host,
      digest: published.digest,
      taskCount: published.taskCount,
      sourceCommit: resolved.sourceCommit,
      bundleDigest: request.bundle_digest,
      uploadId: reservation.upload_id,
      publishedAt: published.publishedAt,
      notice:
        "Published and verified; these are now the dataset's latest tasks. They have not been run: running them needs a separate, explicitly requested evals runs create. Inspect them with evals datasets read.",
    };
  },
});

export const importDatasetCommand = evaluationCommand({
  replaces: REPLACES_CREATE_DATASET,
  oversizeMessage: OVERSIZE_MESSAGE,
  request: {
    action: 'import the dataset',
    failureNote:
      'Check with evals datasets read whether the tasks were published before importing again.',
    statusMessages: PUBLISH_STATUS_MESSAGES,
  },
  name: DROID_COMMAND_NAMES.EvalsDatasetsImport,
  description:
    "Import a public Harbor source (Git repository, registry.json URL, or Harbor Hub dataset) as the organization's evaluation dataset of the source's name, or as the new latest tasks of an existing one. Factory copies the source at a pinned revision, validates it, and publishes it. Load the dataset-create skill first; import only a source the user approved.",
  input: importDatasetSchema,
  result: importDatasetResultSchema,
  confirmation(params) {
    return {
      impactLevel: RiskLevel.HIGH,
      describe: () => describeImport(params),
    };
  },
  async run(request, signal, approved): Promise<ImportDatasetResult> {
    const destination = approved ?? (await getFactoryApiDestination());
    let dataset: PublishedDataset;
    try {
      ({ dataset } = await requestEvaluationsApi(
        '/api/v0/datasets/imports',
        PublishDatasetResponseSchema,
        signal,
        { body: request, config: getFactoryApiConfig(destination) }
      ));
    } catch (error) {
      const status = getHttpStatus(error);
      if (status === 400)
        rejected(
          'Importing',
          error,
          'Nothing was published. Fix the source and import again.'
        );
      if (status === 409)
        rejected(
          'Importing',
          error,
          'Nothing was published. Import again with another visibility or source.'
        );
      throw error;
    }
    return {
      dataset: dataset.name,
      visibility: dataset.visibility,
      apiHost: new URL(destination.baseUrl).host,
      digest: dataset.digest,
      taskCount: dataset.taskCount,
      importedFrom: dataset.importedFrom,
      publishedAt: dataset.publishedAt,
      notice:
        "Imported, validated, and published as the dataset's latest tasks. They have not been run: running them needs a separate, explicitly requested evals runs create. Inspect them with evals datasets read.",
    };
  },
});
