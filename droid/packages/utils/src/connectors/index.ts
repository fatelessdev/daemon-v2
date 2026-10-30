import {
  ORG_MANAGED_OAUTH_CONNECTOR_SLUGS,
  type OrgManagedOAuthConnectorSlug,
} from '@factory/common/api/connectors';

import {
  CONNECT_APP_RETIRED_MESSAGE,
  CONNECTOR_AUTH_REQUIRED_PREFIX,
  CONNECTOR_DISPLAY_NAMES,
  CONNECTOR_NEEDS_CONNECTION_SIGNALS,
} from './constants';
import { ConnectAppOutcome } from './enums';

export { CONNECT_APP_RETIRED_MESSAGE } from './constants';
export { ConnectAppOutcome } from './enums';

/** Connector slug embedded in an auth-required result, e.g. `the "slack" connector`. */
const AUTH_RESULT_CONNECTOR_PATTERN = /the "([^"]+)" connector/;
const CONNECTOR_SERVICE_HOSTS = [
  'merge.dev',
  'factorymerge.com',
  'connectors.factory.ai',
  'connectors-api.factory.ai',
];
const URL_PATTERN = /https:\/\/[^\s<>()"'`]+/g;
const TRAILING_URL_PUNCTUATION_PATTERN = /[.,!?:;\]}]+$/;

interface ConnectAppClassification {
  outcome: ConnectAppOutcome;
  /**
   * Connector slug the line should name, when the call targeted one app. Absent
   * for the listing mode, which spans every app.
   */
  connectorSlug?: string;
}

function normalizeSlug(slug: string): string {
  return slug.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Normalizes a connector slug accepted by connector API calls. */
export function normalizeConnectorSlug(slug: string): string {
  return slug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '');
}

/**
 * Returns the slug typed as an org-managed OAuth connector, or `undefined` for
 * connectors that authorize through the connector service's shared app.
 */
export function findOrgManagedOAuthConnector(
  slug: string | undefined
): OrgManagedOAuthConnectorSlug | undefined {
  return ORG_MANAGED_OAUTH_CONNECTOR_SLUGS.find(
    (connector) => connector === slug
  );
}

/**
 * Normalizes connector magic links for display and lookup so punctuation from
 * surrounding prose and cosmetic trailing slashes do not change the URL.
 */
export function normalizeConnectorMagicLinkUrl(url: string): string {
  return url.replace(TRAILING_URL_PUNCTUATION_PATTERN, '').replace(/\/+$/, '');
}

/**
 * Tool results can embed attacker-controlled third-party content, so only
 * HTTPS URLs on the connector auth service hosts are actionable.
 */
export function isConnectorServiceUrl(rawUrl: string): boolean {
  if (!URL.canParse(rawUrl)) {
    return false;
  }
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:') {
    return false;
  }
  return CONNECTOR_SERVICE_HOSTS.some(
    (host) => url.hostname === host || url.hostname.endsWith(`.${host}`)
  );
}

/** Whether a URL is safe to surface as an actionable connector auth link. */
export function isConnectorMagicLinkUrl(rawUrl: string): boolean {
  return isConnectorServiceUrl(rawUrl);
}

/** Extracts normalized, safe connector auth links from tool result text. */
export function extractConnectorMagicLinkUrls(text: string): string[] {
  return (text.match(URL_PATTERN) ?? [])
    .map(normalizeConnectorMagicLinkUrl)
    .filter(isConnectorMagicLinkUrl);
}

/** Human-readable connector name for a slug (e.g. "google_maps" -> "Google Maps"). */
export function connectorDisplayName(slug: string): string {
  const normalized = normalizeSlug(slug);
  const override = CONNECTOR_DISPLAY_NAMES[normalized];
  if (override) {
    return override;
  }
  const words = slug
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean);
  const source = words.length > 0 ? words : [normalized];
  return source
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(' ');
}

/**
 * Connector slug from a `ConnectorSearch` / connector `toolName` input. Both
 * shapes the model uses embed the slug: fully-qualified tool names
 * ("github__list_pull_requests" -> "github") and bare authentication calls
 * ("authenticate_github" -> "github").
 */
export function connectorSlugFromToolName(
  toolName: string
): string | undefined {
  const separatorIndex = toolName.indexOf('__');
  if (separatorIndex > 0) {
    return toolName.slice(0, separatorIndex);
  }
  const authPrefix = 'authenticate_';
  if (toolName.startsWith(authPrefix) && toolName.length > authPrefix.length) {
    return toolName.slice(authPrefix.length);
  }
  return undefined;
}

/**
 * Whether a connector result says the app must be connected (or reconnected)
 * before the call can run, in either the shape Factory formats itself or the
 * shape the connectors provider passes through.
 *
 * Use when a display surface has to tell "this call needs the user to connect
 * the app" apart from an ordinary failure, so it can offer a connect line
 * instead of dumping the provider's payload.
 */
export function connectorResultNeedsConnection(resultText: string): boolean {
  if (resultText.startsWith(CONNECTOR_AUTH_REQUIRED_PREFIX)) {
    return true;
  }
  const haystack = resultText.toLowerCase();
  return CONNECTOR_NEEDS_CONNECTION_SIGNALS.some((signal) =>
    haystack.includes(signal)
  );
}

/**
 * Connector slug named by an auth-required result (`the "slack" connector`), or
 * `undefined` when the text carries none.
 *
 * Use to name the app in a connect line; prefer it over the slug the caller
 * requested, since the result reflects what the backend actually resolved.
 */
export function connectorSlugFromAuthResult(
  resultText: string
): string | undefined {
  return resultText.match(AUTH_RESULT_CONNECTOR_PATTERN)?.[1];
}

function getConnectAppOutcome({
  requestedSlug,
  resultText,
  isError,
}: {
  requestedSlug: string | undefined;
  resultText: string;
  isError: boolean | undefined;
}): ConnectAppOutcome {
  // The retired-tool redirect comes back as an ordinary result, so it would
  // otherwise read as a successful connect.
  if (resultText.startsWith(CONNECT_APP_RETIRED_MESSAGE)) {
    return ConnectAppOutcome.Unavailable;
  }
  if (isError === true) {
    return ConnectAppOutcome.Failed;
  }
  if (!requestedSlug) {
    return ConnectAppOutcome.ListedApps;
  }
  return connectorResultNeedsConnection(resultText)
    ? ConnectAppOutcome.ConnectLinkReady
    : ConnectAppOutcome.AlreadyConnected;
}

/**
 * Classify a `ConnectApp` tool result so CLI and web display surfaces collapse
 * it to the same single line (each rendering the wording in its own way)
 * instead of dumping the app listing or the auth text plus magic link.
 */
export function classifyConnectAppResult({
  app,
  resultText,
  isError,
}: {
  /** The call's `app` input; absent or blank means the listing mode. */
  app?: string;
  resultText: string;
  isError?: boolean;
}): ConnectAppClassification {
  const requestedSlug = app ? normalizeConnectorSlug(app) : undefined;
  const outcome = getConnectAppOutcome({ requestedSlug, resultText, isError });

  // The listing mode spans every app, so no single connector can be named.
  if (outcome === ConnectAppOutcome.ListedApps) {
    return { outcome };
  }

  return {
    outcome,
    connectorSlug:
      connectorSlugFromAuthResult(resultText) || requestedSlug || undefined,
  };
}
