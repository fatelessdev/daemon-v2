import { BackendRoute } from '@factory/common/api/backend';
import { logWarnOnce } from '@factory/logging';
import {
  getEgressOrganizationId,
  type ActiveOrgVisibility,
} from '@factory/runtime/auth';
import {
  searchSessionsFederated,
  type SessionIndexFederatedSearchResult,
} from '@factory/runtime/session-index';
import {
  cloudSessionSearchRoute,
  planSessionSearchRegex,
  streamCloudSessionSearch,
  type CloudSessionSearchAnswer,
} from '@factory/utils/session-search';

import { BackendClient } from '@/api/BackendClient';
import { getRuntimeAuthConfig } from '@/environment';
import { isCloudSessionSyncEnabled } from '@/services/CloudSyncService';
import { getSettingsService } from '@/services/SettingsService';

import type { CloudSyncSessionSearchRequest } from '@factory/common/api/prem';

/**
 * Session search across this device and the cloud, for every CLI caller:
 * `droid search` and the session search tool. It
 * owns what each caller would otherwise wire itself: whether the cloud may be
 * asked and the routed cloud transport.
 */

/**
 * Whether a search or read may ask the cloud for this caller: never under
 * airgap, only as this process's own organization, and only where messages
 * sync to it.
 */
async function cloudSessionSearchAccess(visibility: ActiveOrgVisibility) {
  const auth = getRuntimeAuthConfig();
  const settings = getSettingsService();
  const authoritative = settings.isOrgPolicyAuthoritative();
  const cloudExcluded =
    visibility.airgapEnabled ||
    auth.airgapEnabled === true ||
    (authoritative &&
      settings.getOrgSettings().general?.cloudSessionSync === false) ||
    !isCloudSessionSyncEnabled();
  const callerOrgId = visibility.activeOrganizationId;
  return {
    cloudExcluded,
    cloudAllowed:
      !cloudExcluded &&
      authoritative &&
      callerOrgId !== undefined &&
      callerOrgId === (await getEgressOrganizationId(auth)),
  };
}

/**
 * The cloud side's request, routed by the rule every client shares. Single
 * literals use literal mode; Prem's existing regex mode accepts literal
 * alternatives, while general regex remains unsupported.
 */
async function requestCloudSessionSearch(
  regexRequest: CloudSyncSessionSearchRequest,
  signal?: AbortSignal
): Promise<CloudSessionSearchAnswer | undefined> {
  const regexPlan =
    regexRequest.mode === 'regex' || regexRequest.match === 'regex'
      ? planSessionSearchRegex(regexRequest.query, {
          caseSensitive: regexRequest.caseSensitive,
        })
      : undefined;
  const request: CloudSyncSessionSearchRequest =
    regexPlan?.ok && regexPlan.literalQuery !== undefined
      ? {
          ...regexRequest,
          query: regexPlan.literalQuery,
          mode: 'literal',
          match: undefined,
        }
      : regexPlan?.ok && regexRequest.match === 'regex'
        ? { ...regexRequest, mode: 'regex', match: undefined }
        : regexRequest;
  const client = new BackendClient();
  const route = cloudSessionSearchRoute({
    premBaseHost: await client.resolvePremBaseHost(),
  });
  const send = async (
    body: CloudSyncSessionSearchRequest,
    callSignal: AbortSignal | undefined,
    accept?: string
  ) => {
    const call = route.call(body);
    return await client.request({
      route: BackendRoute.SearchSessions,
      ...(call.query === undefined ? {} : { query: call.query }),
      init: {
        headers: {
          'Content-Type': 'application/json',
          ...(accept === undefined ? {} : { Accept: accept }),
        },
        ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
        ...(callSignal === undefined ? {} : { signal: callSignal }),
      },
    });
  };
  if (route.call(request).method === 'POST')
    // A Prem POST streams to the end of its window, resuming as Prem asks.
    return await streamCloudSessionSearch({
      request,
      ...(signal === undefined ? {} : { signal }),
      open: async (body, read, segmentSignal) => {
        await read(await send(body, segmentSignal, 'application/x-ndjson'));
      },
    });
  const result = route.response(
    await (await send(request, signal)).json(),
    request
  );
  if (result === undefined)
    logWarnOnce(
      'session-search-cloud-response-invalid',
      'Cloud session search response could not be read',
      { reason: 'invalid_response' }
    );
  return result;
}

/**
 * One federated search: this device's and the cloud's exact matches merged.
 * Airgapped callers stay local.
 */
export async function searchSessionsEverywhere({
  visibility,
  params,
  ...request
}: Omit<
  Parameters<typeof searchSessionsFederated>[0],
  'searchCloud' | 'cloudExcluded'
>): Promise<SessionIndexFederatedSearchResult> {
  // Every side searches the caller's organization, as the lexical arm does;
  // for any other, the cloud is not asked rather than answer for the wrong one.
  const { cloudAllowed, cloudExcluded } =
    await cloudSessionSearchAccess(visibility);
  return await searchSessionsFederated({
    ...request,
    visibility,
    params,
    cloudExcluded: cloudExcluded || !cloudAllowed,
    ...(cloudAllowed ? { searchCloud: requestCloudSessionSearch } : {}),
  });
}
