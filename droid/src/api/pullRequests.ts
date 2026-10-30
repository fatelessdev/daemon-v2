import { chunk } from 'lodash-es';

import {
  PULL_REQUEST_LAYER_MANIFEST_INSIGHTS_HEADER,
  PULL_REQUEST_METADATA_BATCH_SIZE,
  PULL_REQUEST_METADATA_CONCURRENCY,
  PullRequestBatchGetResponseSchema,
  PullRequestLayerManifestLeaseReleaseResponseSchema,
  PullRequestLayerManifestLeaseResponseSchema,
  PullRequestLayerManifestPutResponseSchema,
  PullRequestLayersReadResponseSchema,
  PullRequestDiffUnavailableReason,
} from '@factory/common/api/pull-requests';
import { FetchError } from '@factory/logging/errors';
import { getFirstTaskError, promisePool } from '@factory/utils/promise';
import { flattenPullRequestEntries } from '@factory/utils/pull-requests';
import { sleep } from '@factory/utils/time';

import type { PullRequestApiFetch } from '@/api/types';

import type {
  PullRequestBatchGetRequest,
  PullRequestFieldGroup,
  PullRequestMetadataEntry,
  PullRequestLayerManifestLeaseReleaseResponse,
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

/** Acquires one session-owned manifest generation lease. */
export async function beginPullRequestLayerManifest(options: {
  fetch: PullRequestApiFetch;
  request: PullRequestLayerManifestLeaseRequest;
}): Promise<PullRequestLayerManifestLeaseResponse> {
  const response = await options.fetch(
    PULL_REQUEST_LAYER_MANIFEST_LEASE_ENDPOINT,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [PULL_REQUEST_LAYER_MANIFEST_INSIGHTS_HEADER]: 'true',
      },
      body: JSON.stringify(options.request),
    }
  );
  return await parseResponse({
    endpoint: PULL_REQUEST_LAYER_MANIFEST_LEASE_ENDPOINT,
    response,
    parse: (value) => PullRequestLayerManifestLeaseResponseSchema.parse(value),
  });
}

/** Validates and stores a manifest under its session-owned lease. */
export async function submitPullRequestLayerManifest(options: {
  fetch: PullRequestApiFetch;
  request: PullRequestLayerManifestPutRequest;
}): Promise<PullRequestLayerManifestPutResponse> {
  // Replay exactly the same validated payload, never regenerate on transport
  // ambiguity. The backend recognizes an already-accepted submission.
  const body = JSON.stringify(options.request);
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await options.fetch(
        PULL_REQUEST_LAYER_MANIFEST_ENDPOINT,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: AbortSignal.timeout(60_000),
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

/** Reads the stored walkthrough, revalidated against the live pull request. */
export async function getPullRequestLayers(options: {
  fetch: PullRequestApiFetch;
  url: string;
}): Promise<PullRequestLayersReadResponse> {
  const query = new URLSearchParams({ url: options.url });
  const response = await options.fetch(
    `${PULL_REQUEST_LAYERS_ENDPOINT}?${query.toString()}`,
    { method: 'GET', signal: AbortSignal.timeout(60_000) }
  );
  return await parseResponse({
    // Errors name the route without its query, which holds the PR URL.
    endpoint: PULL_REQUEST_LAYERS_ENDPOINT,
    response,
    parse: (value) => PullRequestLayersReadResponseSchema.parse(value),
  });
}

/** Releases one session-owned manifest generation lease. */
export async function releasePullRequestLayerManifest(options: {
  fetch: PullRequestApiFetch;
  request: PullRequestLayerManifestLeaseRequest;
}): Promise<PullRequestLayerManifestLeaseReleaseResponse> {
  const response = await options.fetch(
    PULL_REQUEST_LAYER_MANIFEST_LEASE_ENDPOINT,
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options.request),
    }
  );
  return await parseResponse({
    endpoint: PULL_REQUEST_LAYER_MANIFEST_LEASE_ENDPOINT,
    response,
    parse: (value) =>
      PullRequestLayerManifestLeaseReleaseResponseSchema.parse(value),
  });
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
