import { logWarn } from '@factory/logging';
import {
  connectorDisplayName,
  connectorSlugForUrl,
  extractConnectorMagicLinkUrls,
  formatSignInRequiredHeadline,
} from '@factory/utils/connectors';

import { fetchConnectorList } from '@/tools/executors/client/connectors/client';
import {
  authenticateConnector,
  throwIfCallerAborted,
} from '@/tools/executors/client/connectors/connector-call';
import { canSessionConnectApps } from '@/utils/toolAvailability';

import type { ConnectorListItem } from '@factory/common/api/connectors';
import type { FetchUrlToolResult } from '@factory/droid-core/tools/definitions';

const CONNECTOR_LOOKUP_TIMEOUT_MS = 5_000;
const CONNECT_LINK_TIMEOUT_MS = 10_000;

/**
 * Hosts that serve nothing but sign-in flows. Identity vendors' own domains
 * (okta.com, auth0.com, ...) are left out: they also host public docs, and
 * their tenants' sign-in flows already match by host label or path
 * (`/oauth2/v1/authorize`, `/u/login`, `sso.jumpcloud.com`).
 */
const IDENTITY_PROVIDER_HOSTS = [
  'id.atlassian.com',
  'accounts.google.com',
  'login.microsoftonline.com',
  'login.live.com',
];

/** First host labels that mark a dedicated sign-in host (login.example.com). */
const SIGN_IN_HOST_LABELS = new Set(['login', 'signin', 'sso', 'auth', 'idp']);

const SIGN_IN_PATH_SEGMENT =
  /^(?:login|login2|log-in|signin|sign-in|sign_in|sso|saml|saml2|adfs|oauth|oauth2|authorize|servicelogin|login\.action|login\.jsp|dologin\.action)$/i;

/** A redirect destination titled like a sign-in step ("Sign in - Example"). */
const SIGN_IN_TITLE = /^\s*(?:log\s?in|sign\s?in)\b/i;

/**
 * A title that is nothing but a sign-in form's ("Log in to continue",
 * "Sign in - Google Accounts"), optionally followed by a short site-name
 * segment. A document whose title only starts with the words ("Sign in best
 * practices") does not match.
 */
const SIGN_IN_FORM_TITLE =
  /^\s*(?:log\s?in|sign\s?in)(?:\s+(?:to\s+continue|to\s+your\s+account|with\s+[\w ]{1,40}\s+account))?\s*(?:[-|·–—:]\s*[^-|·–—:]{1,40}){0,2}$/i;

/** What the session knows about the connector that covers a URL. */
type ConnectorAvailability =
  | { kind: 'connected'; slug: string; name: string }
  | { kind: 'not-connected'; slug: string; name: string }
  /** Offered, but an organization manager must set it up before anyone connects. */
  | { kind: 'needs-admin-setup'; slug: string; name: string }
  | { kind: 'not-offered' }
  | { kind: 'unknown'; slug?: string };

function parseUrl(url: string): URL | undefined {
  return URL.canParse(url) ? new URL(url) : undefined;
}

function hostMatches(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

function locationKey(url: URL): string {
  return `${url.hostname}${url.pathname.replace(/\/+$/, '')}`.toLowerCase();
}

function isSignInLocation(url: URL): boolean {
  const hostname = url.hostname.toLowerCase();
  if (IDENTITY_PROVIDER_HOSTS.some((host) => hostMatches(hostname, host))) {
    return true;
  }
  if (SIGN_IN_HOST_LABELS.has(hostname.split('.')[0] ?? '')) {
    return true;
  }
  return url.pathname
    .split('/')
    .some((segment) => SIGN_IN_PATH_SEGMENT.test(segment));
}

/**
 * Whether a fetch landed on a sign-in wall instead of the requested page.
 * A redirect to a different location counts when the destination looks like a
 * sign-in flow (identity-provider host, sign-in path, or sign-in title).
 * Without a redirect, only a known app's page whose whole title is a sign-in
 * form's counts, so a readable document that merely mentions signing in in
 * its title is never flagged.
 */
export function isSignInWall(
  requestedUrl: string,
  result: Pick<FetchUrlToolResult, 'effectiveUrl' | 'title'>
): boolean {
  const requested = parseUrl(requestedUrl);
  const effective = parseUrl(result.effectiveUrl);
  if (!requested || !effective) return false;
  const { title } = result;
  if (locationKey(requested) !== locationKey(effective)) {
    return (
      isSignInLocation(effective) ||
      (title !== null && SIGN_IN_TITLE.test(title))
    );
  }
  return (
    title !== null &&
    SIGN_IN_FORM_TITLE.test(title) &&
    connectorSlugForUrl(requestedUrl) !== undefined
  );
}

async function resolveConnectorAvailability(
  url: string,
  abortSignal: AbortSignal | undefined
): Promise<ConnectorAvailability> {
  const slug = connectorSlugForUrl(url);
  if (slug === undefined) return { kind: 'unknown' };
  let connectors: ConnectorListItem[];
  try {
    const timeout = AbortSignal.timeout(CONNECTOR_LOOKUP_TIMEOUT_MS);
    connectors = await fetchConnectorList({
      signal: abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout,
    });
  } catch (error) {
    throwIfCallerAborted(error, abortSignal);
    logWarn('[Tool] Connector lookup for sign-in wall failed', {
      toolName: 'FetchUrl',
      errorMessage: error instanceof Error ? error.message : 'Unknown error',
    });
    return { kind: 'unknown', slug };
  }
  const connector = connectors.find((item) => item.slug === slug);
  if (!connector) return { kind: 'not-offered' };
  const { name } = connector;
  if (connector.isConnected) return { kind: 'connected', slug, name };
  return connector.requiresAdminConfiguration
    ? { kind: 'needs-admin-setup', slug, name }
    : { kind: 'not-connected', slug, name };
}

/** Outcome of asking the connectors backend for a connect link. */
type ConnectLinkRequest =
  | { kind: 'link'; url: string }
  | { kind: 'connected' }
  | { kind: 'failed' };

/**
 * Mints the connect link the same way ConnectApp does, so the fetch result
 * itself carries it and the user gets one connect card instead of waiting on
 * a follow-up ConnectApp call.
 */
async function requestConnectLink(
  slug: string,
  abortSignal: AbortSignal | undefined
): Promise<ConnectLinkRequest> {
  const timeout = AbortSignal.timeout(CONNECT_LINK_TIMEOUT_MS);
  try {
    const outcome = await authenticateConnector(slug, {
      signal: abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout,
    });
    if (outcome.isError) return { kind: 'failed' };
    // Connected since the list was read, typically just now in another window.
    if (!outcome.authRequired) return { kind: 'connected' };
    const url = extractConnectorMagicLinkUrls(outcome.value)[0];
    return url ? { kind: 'link', url } : { kind: 'failed' };
  } catch (error) {
    throwIfCallerAborted(error, abortSignal);
    logWarn('[Tool] Connect link for sign-in wall failed', {
      toolName: 'FetchUrl',
      errorMessage: error instanceof Error ? error.message : 'Unknown error',
    });
    return { kind: 'failed' };
  }
}

function describeNextStep({
  availability,
  canConnectApps,
  connectLink,
}: {
  availability: ConnectorAvailability;
  canConnectApps: boolean;
  connectLink: string | undefined;
}): string {
  const shareContentInstead =
    'tell the user the page requires sign-in and ask them to share its content another way (for example, paste or attach it)';
  switch (availability.kind) {
    case 'connected': {
      const { name } = availability;
      return `The ${name} connector is connected: load its tools with ToolSearch (for example query "${availability.slug}") and read the page through them.`;
    }
    case 'not-connected': {
      const { name, slug } = availability;
      if (connectLink) {
        return `The ${name} connector can read this page, but it is not connected. The user already sees the connect link above with this result, so do not repeat it. Ask them to connect ${name} and tell you when they are done, then load the ${name} tools with ToolSearch (query "${slug}") and read the page through them.`;
      }
      return canConnectApps
        ? `The ${name} connector can read this page, but it is not connected. Call ConnectApp with app="${slug}" so the user gets a connect link, then read the page through the ${name} tools once they connect.`
        : `The ${name} connector can read this page, but it is not connected, and this session cannot show the user a connect link. Tell the user explicitly that the ${name} connector is not connected and that connecting it in Factory (Settings > Connectors) lets Droid read this page; until then, ask them to share the content another way.`;
    }
    case 'needs-admin-setup':
      return `The ${availability.name} connector can read this page, but an organization manager must configure it in Factory (Settings > Connectors) before anyone can connect it, so do not call ConnectApp for it. Tell the user that, and until it is set up, ask them to share the content another way (for example, paste or attach it).`;
    case 'not-offered':
      return `No connector this organization offers covers this site, so ${shareContentInstead}.`;
    default: {
      if (availability.slug === undefined) {
        return canConnectApps
          ? `Call ConnectApp with no arguments to check whether a connector covers this site; if none does, ${shareContentInstead}.`
          : `Tell the user the page requires sign-in and ask them to share its content another way (for example, paste or attach it).`;
      }
      const name = connectorDisplayName(availability.slug);
      return canConnectApps
        ? `Call ConnectApp with no arguments to check whether the ${name} connector is offered; if it is, call ConnectApp with app="${availability.slug}" to get a connect link for the user.`
        : `Tell the user the page requires sign-in; if their organization offers the ${name} connector, connecting it in Factory (Settings > Connectors) lets Droid read this page.`;
    }
  }
}

/**
 * Model- and user-facing messages for a page behind a sign-in wall. Names the
 * connector that can read the page and whether it is connected. When it is
 * not and the session can show the user a link, the result carries a fresh
 * connect link that display surfaces render as a connect card.
 */
export async function buildSignInRequiredError({
  url,
  reason,
  modelId,
  abortSignal,
}: {
  url: string;
  /** Clause completing "<url> ...", e.g. "redirected to a sign-in page". */
  reason: string;
  modelId: string;
  abortSignal: AbortSignal | undefined;
}): Promise<{ llmError: string; userError: string }> {
  let availability = await resolveConnectorAvailability(url, abortSignal);
  const canConnectApps = canSessionConnectApps(modelId);
  let connectLink: string | undefined;
  if (availability.kind === 'not-connected' && canConnectApps) {
    const request = await requestConnectLink(availability.slug, abortSignal);
    if (request.kind === 'link') {
      connectLink = request.url;
    } else if (request.kind === 'connected') {
      availability = { ...availability, kind: 'connected' };
    }
  }
  const missingConnector =
    availability.kind === 'not-connected' ? availability : undefined;
  // The headline leads the model-facing text too: transcripts keep only that
  // text, and display surfaces read the missing connector from it.
  const llmError = [
    formatSignInRequiredHeadline(missingConnector?.slug, connectLink),
    `${url} ${reason}, so FetchUrl could not read it. FetchUrl only reads public pages. Do not treat the sign-in page as the document, and do not retry with curl or a browser: they reach the same sign-in wall.`,
    describeNextStep({ availability, canConnectApps, connectLink }),
  ].join('\n\n');
  return {
    llmError,
    // The live tool row shows this text, so it carries the headline its
    // Connect notice reads, as the saved transcript does.
    userError: missingConnector
      ? formatSignInRequiredHeadline(missingConnector.slug, connectLink)
      : 'This page requires sign-in',
  };
}
