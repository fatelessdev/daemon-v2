import {
  CONNECTORS_API_ROUTES,
  type GetConnectorToolsRevisionResponse,
  GetConnectorToolsRevisionResponseSchema,
  ListConnectorsResponseSchema,
  type ListConnectorToolsResponse,
  ListConnectorToolsResponseSchema,
  type ConnectorListItem,
  type ConnectorTool,
  type ListConnectorToolsRequest,
} from '@factory/common/api/connectors';
import { fetch } from '@factory/droid-core/api/fetch';
import { Metric, Metrics } from '@factory/logging';

import { getConnectorApiConfig } from '@/api/config';
import { resolveConnectorRequestSessionId } from '@/tools/executors/client/connectors/connector-session';
import { JSON_HEADERS } from '@/tools/executors/client/connectors/constants';
import { ConnectorToolsResponseError } from '@/tools/executors/client/connectors/errors';
import type { FetchConnectorToolsOptions } from '@/tools/executors/client/connectors/types';

import type { FactoryApiConfig } from '@factory/droid-core/api/types';

/**
 * The `tools/list` request and its validation, sent with `api`. A startup
 * root sends this same request, so the catalog it offers is validated as
 * this owner's own listing would be.
 *
 * Throws on network/HTTP failure and {@link ConnectorToolsResponseError} on an
 * unexpected payload shape.
 */
export async function requestConnectorToolsCatalog(
  body: ListConnectorToolsRequest,
  init: { signal?: AbortSignal },
  api: FactoryApiConfig
): Promise<ListConnectorToolsResponse> {
  const response = await fetch(
    CONNECTORS_API_ROUTES.toolsList,
    {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
      ...(init.signal ? { signal: init.signal } : {}),
    },
    api
  );
  const parsed = ListConnectorToolsResponseSchema.safeParse(
    await response.json()
  );
  if (!parsed.success) {
    throw new ConnectorToolsResponseError();
  }
  return parsed.data;
}

/**
 * Fetch the connector tools available to the current user via the Merge Agent
 * Handler `tools/list` endpoint.
 *
 * Throws on network/HTTP failure and {@link ConnectorToolsResponseError} on an
 * unexpected payload shape.
 */
export async function fetchConnectorToolsCatalog(
  authenticatedOnly?: boolean,
  options?: FetchConnectorToolsOptions
): Promise<ListConnectorToolsResponse> {
  const startedAt = performance.now();
  let outcome = 'error';
  const { signal, timeoutMs, discoveryOnly } = options ?? {};
  const { api, sessionId } = options?.scope ?? {
    api: getConnectorApiConfig(),
    sessionId: resolveConnectorRequestSessionId(),
  };
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let requestSignal = signal;
  if (timeoutMs != null) {
    const controller = new AbortController();
    timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    // Honor the caller's signal alongside the timeout: aborting it must still
    // abort the request even though the timeout controller's signal is used.
    if (signal) {
      if (signal.aborted) {
        controller.abort();
      } else {
        signal.addEventListener('abort', () => controller.abort(), {
          once: true,
        });
      }
    }
    requestSignal = controller.signal;
  }

  try {
    const body: ListConnectorToolsRequest = {
      authenticatedOnly,
      ...(discoveryOnly ? { discoveryOnly } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
    const catalog = await requestConnectorToolsCatalog(
      body,
      { signal: requestSignal },
      api
    );
    outcome = 'success';
    return catalog;
  } finally {
    Metrics.recordHistogram(
      Metric.CONNECTOR_CATALOG_BACKEND_REQUEST_LATENCY_MS,
      Math.round(performance.now() - startedAt),
      { outcome, transport: 'standalone' }
    );
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

export async function fetchConnectorTools(
  authenticatedOnly?: boolean,
  options?: FetchConnectorToolsOptions
): Promise<ConnectorTool[]> {
  return (await fetchConnectorToolsCatalog(authenticatedOnly, options)).tools;
}

export async function fetchConnectorToolsRevision(
  options?: Pick<FetchConnectorToolsOptions, 'signal' | 'timeoutMs' | 'scope'>
): Promise<GetConnectorToolsRevisionResponse> {
  const startedAt = performance.now();
  let outcome = 'error';
  const { signal, timeoutMs } = options ?? {};
  const api = options?.scope?.api ?? getConnectorApiConfig();
  const controller =
    timeoutMs === undefined ? undefined : new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  if (controller) {
    timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    if (signal?.aborted) {
      controller.abort();
    } else {
      signal?.addEventListener('abort', () => controller.abort(), {
        once: true,
      });
    }
  }
  try {
    const response = await fetch(
      CONNECTORS_API_ROUTES.toolsRevision,
      {
        method: 'GET',
        headers: JSON_HEADERS,
        ...(controller?.signal
          ? { signal: controller.signal }
          : signal
            ? { signal }
            : {}),
      },
      api
    );
    const parsed = GetConnectorToolsRevisionResponseSchema.safeParse(
      await response.json()
    );
    if (!parsed.success) {
      throw new ConnectorToolsResponseError();
    }
    outcome = 'success';
    return parsed.data;
  } finally {
    Metrics.recordHistogram(
      Metric.CONNECTOR_CATALOG_REVISION_REQUEST_LATENCY_MS,
      Math.round(performance.now() - startedAt),
      { outcome }
    );
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

/**
 * Fetch the connectors available to the current user, each flagged with whether
 * they are already authenticated. Powers the `/connectors` TUI screen.
 *
 * Throws on network/HTTP failure and {@link ConnectorToolsResponseError} on an
 * unexpected payload shape.
 */
export async function fetchConnectorList(options?: {
  signal?: AbortSignal;
}): Promise<ConnectorListItem[]> {
  const response = await fetch(
    CONNECTORS_API_ROUTES.list,
    {
      method: 'GET',
      headers: JSON_HEADERS,
      ...(options?.signal ? { signal: options.signal } : {}),
    },
    getConnectorApiConfig()
  );
  const parsed = ListConnectorsResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new ConnectorToolsResponseError();
  }
  return parsed.data.connectors;
}
