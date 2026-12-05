import { chunk } from 'lodash-es';

import {
  PULL_REQUEST_LAYER_MANIFEST_INSIGHTS_HEADER,
  PULL_REQUEST_LAYER_MANIFEST_NODE_KINDS_HEADER,
  PULL_REQUEST_METADATA_BATCH_SIZE,
  PULL_REQUEST_METADATA_CONCURRENCY,
  PullRequestArchitectureNodeKind,
  PullRequestBatchGetResponseSchema,
  PullRequestLayerManifestLeaseResponseSchema,
  PullRequestLayerManifestPutResponseSchema,
  PullRequestLayersReadResponseSchema,
  PullRequestDiffUnavailableReason,
} from '@factory/common/api/pull-requests';
import { FetchError } from '@factory/logging/errors';
import { getFirstTaskError, promisePool } from '@factory/utils/promise';
import {
  flattenPullRequestEntries,
  parsePullRequestDiff,
} from '@factory/utils/pull-requests';
import { sleep } from '@factory/utils/time';

import {
  PullRequestChecksReadSchema,
  PullRequestDiffFilesReadSchema,
  PullRequestReviewersReadSchema,
} from '@/api/schemas';
import type {
  PullRequestApiFetch,
  PullRequestChangedFilesRead,
  PullRequestChecksRead,
  PullRequestReviewersRead,
} from '@/api/types';

import type {
  PullRequestBatchGetRequest,
  PullRequestFieldGroup,
  PullRequestMetadataEntry,
  PullRequestLayerManifestLeaseRequest,
  PullRequestLayerManifestLeaseResponse,
  PullRequestLayerManifestPutRequest,
  PullRequestLayerManifestPutResponse,
  PullRequestLayersReadResponse,
} from '@factory/common/api/pull-requests';

const PULL_REQUEST_LAYER_MANIFEST_ENDPOINT =
  '/api/v1/pull-requests/layer-manifest';
const PULL_REQUEST_LAYER_MANIFEST_LEASE_ENDPOINT =
  '/api/v1/pull-requests/layer-manifest-lease';
const PULL_REQUEST_BATCH_GET_ENDPOINT = '/api/v1/pull-requests/batch-get';
const PULL_REQUEST_LAYERS_ENDPOINT = '/api/v1/pull-requests/layers';
const PULL_REQUEST_CHECKS_ENDPOINT = '/api/v1/pull-requests/checks';
const PULL_REQUEST_PARTICIPANTS_ENDPOINT = '/api/v1/pull-requests/participants';
const PULL_REQUEST_DIFF_ENDPOINT = '/api/v1/pull-requests/diff';

async function parseResponse<T>({
  endpoint,
  response,
  parse,
}: {
  endpoint: string;
  response: Response;
  parse: (value: unknown) => T;
}): Promise<T> {
  if (!response.ok) {
    const errorMessage = await response.text();
    throw new FetchError(errorMessage, response, {
      requestUrl: endpoint,
      isFactoryBackendApi: true,
    });
  }
  return parse(await response.json());
}

/**
 * Begins one manifest generation: returns the live revisions and the previous
 * manifest, if any. It gives up when `signal` aborts.
 */
export async function beginPullRequestLayerManifest(options: {
  fetch: PullRequestApiFetch;
  request: PullRequestLayerManifestLeaseRequest;
  signal?: AbortSignal;
}): Promise<PullRequestLayerManifestLeaseResponse> {
  const response = await options.fetch(
    PULL_REQUEST_LAYER_MANIFEST_LEASE_ENDPOINT,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [PULL_REQUEST_LAYER_MANIFEST_INSIGHTS_HEADER]: 'true',
        [PULL_REQUEST_LAYER_MANIFEST_NODE_KINDS_HEADER]: Object.values(
          PullRequestArchitectureNodeKind
        ).join(','),
      },
      body: JSON.stringify(options.request),
      ...(options.signal ? { signal: options.signal } : {}),
    }
  );
  return await parseResponse({
    endpoint: PULL_REQUEST_LAYER_MANIFEST_LEASE_ENDPOINT,
    response,
    parse: (value) => PullRequestLayerManifestLeaseResponseSchema.parse(value),
  });
}

/**
 * Validates and stores a manifest under its session and generation IDs,
 * retrying transient failures until `signal` aborts.
 */
export async function submitPullRequestLayerManifest(options: {
  fetch: PullRequestApiFetch;
  request: PullRequestLayerManifestPutRequest;
  signal?: AbortSignal;
}): Promise<PullRequestLayerManifestPutResponse> {
  // Replay exactly the same validated payload, never regenerate on transport
  // ambiguity. The backend recognizes an already-accepted submission.
  const body = JSON.stringify(options.request);
  for (let attempt = 0; ; attempt += 1) {
    try {
      const timeout = AbortSignal.timeout(60_000);
      const response = await options.fetch(
        PULL_REQUEST_LAYER_MANIFEST_ENDPOINT,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: options.signal
            ? AbortSignal.any([options.signal, timeout])
            : timeout,
        }
      );
      if (
        attempt < 2 &&
        [408, 429, 500, 502, 503, 504].includes(response.status)
      ) {
        await response.body?.cancel();
        await sleep(1_000 * 2 ** attempt);
        continue;
      }
      const result = await parseResponse({
        endpoint: PULL_REQUEST_LAYER_MANIFEST_ENDPOINT,
        response,
        parse: (value) =>
          PullRequestLayerManifestPutResponseSchema.parse(value),
      });
      if (
        attempt < 2 &&
        result.status === 'unavailable' &&
        result.reason === PullRequestDiffUnavailableReason.ProviderError
      ) {
        await sleep(1_000 * 2 ** attempt);
        continue;
      }
      return result;
    } catch (error) {
      if (
        options.signal?.aborted ||
        attempt >= 2 ||
        !(
          error instanceof TypeError ||
          error instanceof SyntaxError ||
          (error instanceof Error &&
            ['TimeoutError', 'AbortError'].includes(error.name))
        )
      )
        throw error;
      await sleep(1_000 * 2 ** attempt);
      continue;
    }
  }
}

/**
 * GETs `endpoint` for the pull request at `url` and parses the answer, past
 * the backend's cache with `refresh`. It gives up after a minute, or when
 * `signal` aborts.
 */
async function getPullRequestRead<T>({
  fetch,
  endpoint,
  url,
  signal,
  refresh,
  anyArchitectureValue,
  parse,
}: {
  fetch: PullRequestApiFetch;
  endpoint: string;
  url: string;
  signal?: AbortSignal;
  refresh?: boolean;
  anyArchitectureValue?: boolean;
  parse: (value: unknown) => T;
}): Promise<T> {
  const query = new URLSearchParams({ url });
  if (refresh) query.set('refresh', 'true');
  if (anyArchitectureValue) query.set('anyArchitectureValue', 'true');
  const timeout = AbortSignal.timeout(60_000);
  const response = await fetch(`${endpoint}?${query.toString()}`, {
    method: 'GET',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  // Errors name the route without its query, which holds the PR URL.
  return await parseResponse({ endpoint, response, parse });
}

/**
 * Reads the stored walkthrough, revalidated against the live pull request.
 * The parse reads a node kind it does not know as `module` and a change as
 * `context`, so the read asks for the diagram as stored.
 */
export async function getPullRequestLayers(options: {
  fetch: PullRequestApiFetch;
  url: string;
}): Promise<PullRequestLayersReadResponse> {
  return await getPullRequestRead({
    ...options,
    endpoint: PULL_REQUEST_LAYERS_ENDPOINT,
    anyArchitectureValue: true,
    parse: (value) => PullRequestLayersReadResponseSchema.parse(value),
  });
}

/** The CI checks reported for the pull request's head. */
export async function getPullRequestChecks(options: {
  fetch: PullRequestApiFetch;
  url: string;
  signal?: AbortSignal;
  refresh?: boolean;
}): Promise<PullRequestChecksRead> {
  return await getPullRequestRead({
    ...options,
    endpoint: PULL_REQUEST_CHECKS_ENDPOINT,
    parse: (value) => PullRequestChecksReadSchema.parse(value),
  });
}

/** Each reviewer's outstanding request or latest verdict. */
export async function getPullRequestReviewers(options: {
  fetch: PullRequestApiFetch;
  url: string;
  signal?: AbortSignal;
  refresh?: boolean;
}): Promise<PullRequestReviewersRead> {
  return await getPullRequestRead({
    ...options,
    endpoint: PULL_REQUEST_PARTICIPANTS_ENDPOINT,
    parse: (value) => PullRequestReviewersReadSchema.parse(value),
  });
}

/**
 * The pull request's changed files with their line counts, from the diff's
 * first page: its own files counted from their hunks, then the ones it left
 * out, which include every later page's, with the counts the provider gave.
 * The diff itself is not kept.
 */
export async function getPullRequestChangedFiles(options: {
  fetch: PullRequestApiFetch;
  url: string;
  signal?: AbortSignal;
  refresh?: boolean;
}): Promise<PullRequestChangedFilesRead> {
  const read = await getPullRequestRead({
    ...options,
    endpoint: PULL_REQUEST_DIFF_ENDPOINT,
    parse: (value) => PullRequestDiffFilesReadSchema.parse(value),
  });
  if (read.status !== 'ok') return read;
  const files = [
    ...parsePullRequestDiff(read.diff).map(({ path, hunks }) => ({
      path,
      additions: hunks.reduce((sum, hunk) => sum + hunk.newLines.length, 0),
      deletions: hunks.reduce((sum, hunk) => sum + hunk.oldLines.length, 0),
    })),
    ...read.omittedFiles,
  ];
  return {
    status: 'ok',
    headSha: read.headSha,
    files,
    totalFiles: Math.max(files.length, read.totalChangedFiles ?? 0),
  };
}

/**
 * Reads pull requests by URL with `fields` besides `core`, in batches as the
 * review surfaces read them. A URL the provider refused or the user cannot
 * open is listed as unavailable; one the provider failed on is unread, as is
 * every URL of a batch that failed and one an answer left out, such as an
 * entry whose `core` did not decode. It rejects only when every batch fails.
 */
export async function batchGetPullRequests(options: {
  fetch: PullRequestApiFetch;
  urls: readonly string[];
  fields: readonly PullRequestFieldGroup[];
}): Promise<{
  pullRequests: PullRequestMetadataEntry[];
  unavailableUrls: string[];
  unreadUrls: string[];
}> {
  const batches = chunk([...options.urls], PULL_REQUEST_METADATA_BATCH_SIZE);
  const { results, errors } = await promisePool(
    batches.map((urls) => async () => {
      const request: PullRequestBatchGetRequest = {
        urls,
        fields: [...options.fields],
      };
      const response = await options.fetch(PULL_REQUEST_BATCH_GET_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return await parseResponse({
        endpoint: PULL_REQUEST_BATCH_GET_ENDPOINT,
        response,
        parse: (value) => PullRequestBatchGetResponseSchema.parse(value),
      });
    }),
    PULL_REQUEST_METADATA_CONCURRENCY,
    { throwErrors: false }
  );
  const firstError = getFirstTaskError(errors);
  if (firstError && errors.length === batches.length) throw firstError;
  const reads = batches.flatMap((urls, index) => {
    const response = results[index];
    if (!response) return [];
    const pullRequests = flattenPullRequestEntries(response.pullRequests);
    const failedUrls = response.failedUrls ?? [];
    const accounted = new Set([
      ...pullRequests.map(({ url }) => url),
      ...response.unavailableUrls,
      ...failedUrls,
    ]);
    return [
      {
        pullRequests,
        unavailableUrls: response.unavailableUrls,
        unreadUrls: [
          ...failedUrls,
          ...urls.filter((url) => !accounted.has(url)),
        ],
      },
    ];
  });
  return {
    pullRequests: reads.flatMap(({ pullRequests }) => pullRequests),
    unavailableUrls: reads.flatMap(({ unavailableUrls }) => unavailableUrls),
    unreadUrls: [
      ...errors.flatMap(({ index }) => batches[index] ?? []),
      ...reads.flatMap(({ unreadUrls }) => unreadUrls),
    ],
  };
}
