import { MCP_OAUTH_VAULT_STATE_PREFIX } from '@factory/common/api/mcp-oauth-vault';

import type {
  McpOAuthCallbackDelivery,
  McpOAuthCallbackDeliveryParts,
  McpOAuthIssuerReading,
} from './types';
import type { AuthorizationResponseIssuerParameter } from '@factory/droid-sdk-core/protocol/droid';

const MCP_OAUTH_DESKTOP_DELIVERY: McpOAuthCallbackDelivery = 'desktop';
const MCP_OAUTH_DELIVERY_STATE_PREFIX = `${MCP_OAUTH_DESKTOP_DELIVERY}.`;

/**
 * Set on a desktop callback link by a sender that read the redirect's
 * parameters, so a link with it and no `iss` means the redirect had none. A
 * link with neither key comes from a sender that never read them.
 */
const MCP_OAUTH_ISS_RELAYED_PARAM = 'iss_relayed';

function readIssuerParameter<
  Absent extends AuthorizationResponseIssuerParameter | undefined,
>(
  params: Pick<URLSearchParams, 'getAll'>,
  whenAbsent: Absent
): McpOAuthIssuerReading<AuthorizationResponseIssuerParameter | Absent> {
  const issuers = params.getAll('iss');
  if (issuers.length > 1) {
    return { repeated: true };
  }
  const [iss] = issuers;
  return {
    repeated: false,
    issuerParameter: iss === undefined ? whenAbsent : { iss },
  };
}

/** Reads the RFC 9207 `iss` of an authorization redirect. */
export function readAuthorizationResponseIssuer(
  params: Pick<URLSearchParams, 'getAll'>
): McpOAuthIssuerReading<AuthorizationResponseIssuerParameter> {
  return readIssuerParameter<AuthorizationResponseIssuerParameter>(params, {});
}

/** Reads the issuer a desktop callback link carries. */
export function readDesktopCallbackIssuer(
  params: URLSearchParams
): McpOAuthIssuerReading {
  return readIssuerParameter(
    params,
    params.has(MCP_OAUTH_ISS_RELAYED_PARAM) ? {} : undefined
  );
}

/**
 * Writes an issuer observation onto a desktop callback link. `iss` stays
 * literal, so an empty `iss` is compared rather than read as absent.
 */
export function setDesktopCallbackIssuer(
  params: URLSearchParams,
  issuerParameter: AuthorizationResponseIssuerParameter
): void {
  params.set(MCP_OAUTH_ISS_RELAYED_PARAM, '1');
  if (issuerParameter.iss !== undefined) {
    params.set('iss', issuerParameter.iss);
  }
}

export function splitCallbackDelivery(
  uri: string
): McpOAuthCallbackDeliveryParts {
  const url = new URL(uri);
  const delivery =
    url.searchParams.get('delivery') === MCP_OAUTH_DESKTOP_DELIVERY
      ? MCP_OAUTH_DESKTOP_DELIVERY
      : undefined;
  url.search = '';
  url.hash = '';
  return {
    redirectUri: url.toString(),
    ...(delivery !== undefined ? { delivery } : {}),
  };
}

export function encodeDeliveryState(
  delivery: McpOAuthCallbackDelivery | undefined,
  nonce: string
): string {
  return delivery === undefined
    ? nonce
    : `${MCP_OAUTH_DESKTOP_DELIVERY}.${nonce}`;
}

function isVaultNonce(nonce: string): boolean {
  return (
    nonce.startsWith(MCP_OAUTH_VAULT_STATE_PREFIX) &&
    nonce.length > MCP_OAUTH_VAULT_STATE_PREFIX.length
  );
}

export function parseDeliveryState(state: string): {
  delivery?: McpOAuthCallbackDelivery;
  nonce: string;
  /**
   * The state belongs to a connect that Prem started, so the callback goes to
   * Prem instead of to a local sign-in.
   */
  vault?: true;
} {
  if (state.startsWith(MCP_OAUTH_DELIVERY_STATE_PREFIX)) {
    const nonce = state.slice(MCP_OAUTH_DELIVERY_STATE_PREFIX.length);
    if (nonce.length === 0) {
      return { nonce: state };
    }
    return {
      delivery: MCP_OAUTH_DESKTOP_DELIVERY,
      nonce,
      ...(isVaultNonce(nonce) ? { vault: true } : {}),
    };
  }
  return { nonce: state, ...(isVaultNonce(state) ? { vault: true } : {}) };
}
