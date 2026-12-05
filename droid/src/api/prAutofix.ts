import { BackendRoute } from '@factory/common/api/backend';
import {
  PrAutofixBranchPullRequestsResponseSchema,
  PrAutofixMissionResponseSchema,
  PrAutofixMissionUpdateResponseSchema,
  PrAutofixSubscriptionSchema,
  PrAutofixSubscriptionUpsertResponseSchema,
} from '@factory/common/api/pr-autofix';

import type { BackendClient } from '@/api/BackendClient';
import { isAirgapEnabled } from '@/environment';

import type {
  PrAutofixBranchPullRequestsRequest,
  PrAutofixMissionRequest,
  PrAutofixMissionResponse,
  PrAutofixMissionUpdateRequest,
  PrAutofixMissionUpdateResponse,
  PrAutofixSubscription,
  PrAutofixSubscriptionUpsertRequest,
  PrAutofixSubscriptionUpsertResponse,
  PrAutofixWriteSubscriptionRequest,
} from '@factory/common/api/pr-autofix';

/**
 * Whether this CLI can use PR auto-fix: it is not airgapped, and its
 * deployment serves the routes PR auto-fix reads and writes, which customer
 * Prem does not.
 */
export function isPrAutofixAvailable(client: BackendClient): boolean {
  return (
    !isAirgapEnabled() &&
    [
      BackendRoute.PrAutofixSubscriptions,
      BackendRoute.GetPrAutofixMission,
      BackendRoute.UpdatePrAutofixMission,
    ].every((route) => client.isRouteAvailable(route))
  );
}

/** Creates or updates the session's PR auto-fix subscription for one PR. */
export async function upsertPrAutofixSubscription(
  client: BackendClient,
  request: PrAutofixSubscriptionUpsertRequest
): Promise<PrAutofixSubscriptionUpsertResponse> {
  const response = await client.request({
    route: BackendRoute.PrAutofixSubscriptions,
    init: {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    },
  });
  return PrAutofixSubscriptionUpsertResponseSchema.parse(await response.json());
}

/** Subscribes, off, a PR the session wrote to but did not open. */
export async function subscribePrAutofixForWrite(
  client: BackendClient,
  request: PrAutofixWriteSubscriptionRequest
): Promise<PrAutofixSubscription> {
  const response = await client.request({
    route: BackendRoute.PrAutofixWriteSubscriptions,
    init: {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    },
  });
  return PrAutofixSubscriptionSchema.parse(await response.json());
}

/** The open PRs whose head is a branch the session pushed. */
export async function findPrAutofixBranchPullRequests(
  client: BackendClient,
  {
    sessionId,
    repositoryUrl,
    branch,
    baseRepositoryUrls,
  }: PrAutofixBranchPullRequestsRequest
): Promise<string[]> {
  const query = new URLSearchParams({ sessionId, repositoryUrl, branch });
  for (const url of baseRepositoryUrls) query.append('baseRepositoryUrl', url);
  const response = await client.request({
    route: BackendRoute.GetPrAutofixBranchPullRequests,
    query,
  });
  return PrAutofixBranchPullRequestsResponseSchema.parse(await response.json())
    .prUrls;
}

/** A mission's PR auto-fix settings and the state of the PRs it names. */
export async function getPrAutofixMission(
  client: BackendClient,
  { missionId, prUrls }: PrAutofixMissionRequest
): Promise<PrAutofixMissionResponse> {
  const query = new URLSearchParams({ missionId });
  for (const prUrl of prUrls) query.append('prUrl', prUrl);
  const response = await client.request({
    route: BackendRoute.GetPrAutofixMission,
    query,
  });
  return PrAutofixMissionResponseSchema.parse(await response.json());
}

/** Saves a mission's PR auto-fix overrides. */
export async function updatePrAutofixMission(
  client: BackendClient,
  request: PrAutofixMissionUpdateRequest
): Promise<PrAutofixMissionUpdateResponse> {
  const response = await client.request({
    route: BackendRoute.UpdatePrAutofixMission,
    init: {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    },
  });
  return PrAutofixMissionUpdateResponseSchema.parse(await response.json());
}
