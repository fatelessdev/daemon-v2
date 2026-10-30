/**
 * The process's startup identity request and the answers its owners claim,
 * sent together so none waits on another: `GET /api/cli/whoami` and each
 * part's request as its owner supplies it.
 */

import { FactoryRegion } from '@factory/common/shared';
import { MetaError } from '@factory/logging/errors';

import { CliBootstrapPartName } from './enums';
import { resolveCliApiBaseUrl } from './resolveCliApiBaseUrl';
import { credentialHeaders, fetchWhoami } from './whoami';

import type {
  CliBootstrapPartOutcome,
  CliBootstrapPartRequests,
  CliBootstrapPartResult,
  CliBootstrapPartValue,
  CliBootstrapResult,
  IdentityRequestParams,
  RuntimeAuthConfig,
} from './types';
import type { FactoryApiConfig } from '@factory/utils/api';

/**
 * One part's request, settled and never rejected: a failed request carries
 * the error the owner's own request would have thrown.
 */
function settlePart<Name extends CliBootstrapPartName>(
  part: Name,
  request: Promise<CliBootstrapPartValue<Name>>
): Promise<CliBootstrapPartOutcome<Name, CliBootstrapPartValue<Name>>> {
  type Outcome = CliBootstrapPartOutcome<Name, CliBootstrapPartValue<Name>>;
  return request.then(
    (value): Outcome => ({ part, ok: true, value }),
    (error: unknown): Outcome => ({
      part,
      ok: false,
      error: error instanceof Error ? error : new MetaError(String(error)),
    })
  );
}

interface SentParts {
  parts: Promise<CliBootstrapPartResult>[];
  /** Aborts every part still in flight. */
  release: () => void;
}

function sendParts(
  api: FactoryApiConfig,
  signal: AbortSignal | undefined,
  requests: CliBootstrapPartRequests
): SentParts {
  const released = new AbortController();
  const partSignal = signal
    ? AbortSignal.any([signal, released.signal])
    : released.signal;
  const send = <Name extends CliBootstrapPartName>(part: Name) =>
    settlePart(part, requests[part]({ signal: partSignal }, api));
  return {
    parts: [
      send(CliBootstrapPartName.FeatureFlags),
      send(CliBootstrapPartName.ManagedSettings),
      send(CliBootstrapPartName.ConnectorCatalog),
    ],
    release: () => {
      released.abort(new MetaError('CLI bootstrap parts released'));
    },
  };
}

/**
 * Each part once, as its response settles. Ending or closing the iteration
 * releases whatever is still in flight, including a `return()` before the
 * first `next()`, which never enters an async generator's body.
 */
function inSettlementOrder({
  parts,
  release,
}: SentParts): AsyncGenerator<CliBootstrapPartResult, void, undefined> {
  const pending = new Map(
    parts.map((part, index) => [
      index,
      part.then((result) => ({ index, result })),
    ])
  );
  const settled = (async function* () {
    try {
      while (pending.size > 0) {
        const { index, result } = await Promise.race(pending.values());
        pending.delete(index);
        yield result;
      }
    } finally {
      release();
    }
  })();
  const close = settled.return.bind(settled);
  settled.return = (value) => {
    release();
    return close(value);
  };
  return settled;
}

/**
 * Sends the identity request and every part's request at once, with the
 * same credential and organization headers. The identity is the whoami
 * answer exactly as `fetchWhoami` gives it; the parts are aborted whenever it
 * is not a verified identity. A verified identity in another region aborts
 * the parts sent to `baseUrl` and sends them once more to that region's host.
 * Each part then fails or succeeds as its owner's own request would, never
 * affecting the identity or another part.
 */
export async function fetchCliBootstrap({
  baseUrl,
  credential,
  activeOrganizationId,
  signal,
  clientHeaders,
  config,
  requests,
}: IdentityRequestParams & {
  /**
   * The client's attribution (client type, installed version) every
   * standalone part request carries; the flags endpoint evaluates client-
   * and version-targeted flags from it.
   */
  clientHeaders?: Record<string, string>;
  config: RuntimeAuthConfig;
  requests: CliBootstrapPartRequests;
}): Promise<CliBootstrapResult> {
  if (signal?.aborted) throw signal.reason;
  const headers = {
    ...clientHeaders,
    ...credentialHeaders({ credential, activeOrganizationId }),
  };
  const partsAt = (host: string): SentParts =>
    sendParts(
      { baseUrl: host, getHeaders: async () => headers },
      signal,
      requests
    );

  let sent = partsAt(baseUrl);
  let whoami;
  try {
    whoami = await fetchWhoami({
      baseUrl,
      credential,
      activeOrganizationId,
      signal,
    });
  } catch (error) {
    sent.release();
    throw error;
  }
  if (!whoami.ok) {
    sent.release();
    return whoami;
  }
  const regionalBaseUrl = resolveCliApiBaseUrl(
    config,
    whoami.data.region ?? FactoryRegion.Global
  );
  if (regionalBaseUrl !== baseUrl) {
    sent.release();
    sent = partsAt(regionalBaseUrl);
  }
  return { ok: true, data: whoami.data, parts: inSettlementOrder(sent) };
}
