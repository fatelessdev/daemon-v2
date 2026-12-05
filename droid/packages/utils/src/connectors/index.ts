import {
  CONNECTOR_RATE_LIMIT_CODE,
  ORG_MANAGED_OAUTH_CONNECTOR_SLUGS,
  type ConnectorListItem,
  type OrgManagedOAuthConnectorSlug,
} from '@factory/common/api/connectors';

import { getApiErrorCode, isApiRateLimitError } from '../api/getApiErrorDetail';
import { readFieldPath } from '../json';
import { stripErrorEnvelopes } from '../toolCallGrouping/toolCallState';
import {
  CONNECT_APP_RATE_LIMITED_USER_NOTICE,
  CONNECT_APP_RETIRED_MESSAGE,
  CONNECTOR_AUTH_REQUIRED_PREFIX,
  CONNECTOR_DISPLAY_NAMES,
  CONNECTOR_RATE_LIMIT_DEFAULT_SECONDS,
  CONNECTOR_RATE_LIMIT_MAX_SECONDS,
  CONNECTOR_NEEDS_CONNECTION_SIGNALS,
  CONNECTOR_RATE_LIMITED_PREFIX,
  CONNECTOR_RECORD_HOSTS,
  CONNECTOR_RECORD_IDENTITY_HOSTS,
  CONNECTOR_RECORD_URL_TEMPLATES,
  CONNECTOR_URL_RULES,
  SIGN_IN_CONNECT_LINK_LABEL,
  SIGN_IN_REQUIRED_RESULT_PREFIX,
} from './constants';
import { ConnectAppOutcome, ConnectorRateLimitScope } from './enums';

import type {
  ConnectorRecordLink,
  ConnectorRecordUrlTemplate,
  SignInRequiredResult,
} from './types';

export {
  CONNECT_APP_RATE_LIMITED_USER_NOTICE,
  CONNECT_APP_RETIRED_MESSAGE,
  CONNECTOR_RATE_LIMIT_DEFAULT_SECONDS,
  CONNECTOR_RATE_LIMIT_MAX_SECONDS,
  CONNECTOR_RATE_LIMITED_PREFIX,
} from './constants';
export { ConnectAppOutcome, ConnectorRateLimitScope } from './enums';
export type { ConnectorRecordLink, SignInRequiredResult } from './types';

/**
 * Whether a connector holds a credential the connector service still accepts.
 * A connector flagged for reconnection is still linked but cannot run tools,
 * so it neither satisfies a connect prompt nor ends an authorization wait.
 */
export function isConnectorUsable(
  connector: Pick<ConnectorListItem, 'isConnected' | 'needsReconnection'>
): boolean {
  return connector.isConnected && connector.needsReconnection !== true;
}

/** Connector slug embedded in an auth-required result, e.g. `the "slack" connector`. */
const AUTH_RESULT_CONNECTOR_PATTERN = /the "([^"]+)" connector/;
/**
 * The connector a sign-in result's first line names as missing, and the
 * connect link on the line right below it. Anchoring the link to that line
 * keeps a connector-service URL reflected later in the result (the requested
 * page's own address, say) from becoming the card's Connect action.
 */
const SIGN_IN_HEADLINE_PATTERN = new RegExp(
  `^${SIGN_IN_REQUIRED_RESULT_PREFIX}: the "([^"\n]+)" connector is not connected\\.(?:\n${SIGN_IN_CONNECT_LINK_LABEL.replace(/[()]/g, '\\$&')}: (\\S+))?`
);
const CONNECTOR_SERVICE_HOSTS = [
  'merge.dev',
  'factorymerge.com',
  'connectors.factory.ai',
  'connectors-api.factory.ai',
];
const URL_PATTERN = /https:\/\/[^\s<>()"'`]+/g;
const TRAILING_URL_PUNCTUATION_PATTERN = /[.,!?:;\]}]+$/;
const URL_TEMPLATE_FIELD_PATTERN = /\{([\w.|]+)\}/g;
const URL_TEMPLATE_VALUE_DROPPED_PATTERN = /[^A-Za-z0-9_-]/g;
/**
 * Glean MCP servers Factory registers in Merge for one organization. Each
 * customer's server has its own URL, so each gets its own slug: `glean` or
 * `glean_<suffix>`.
 */
const GLEAN_CONNECTOR_SLUG_PATTERN = /^glean(?:_[a-z0-9]+)*$/;

interface ConnectAppClassification {
  outcome: ConnectAppOutcome;
  /**
   * Connector slug the line should name, when the call targeted one app. Absent
   * for the listing mode, which spans every app.
   */
  connectorSlug?: string;
}

/**
 * `table`'s own entry for `key`. Slugs arrive from persisted artifacts, so
 * `constructor` or `__proto__` must not read an inherited property.
 */
function getOwnEntry<T>(
  table: Readonly<Record<string, T>>,
  key: string
): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function normalizeSlug(slug: string): string {
  return slug.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Whose limit a connector 429 reports, from the public `code` on its body.
 * A 429 without a known code is `Unknown`.
 */
export function connectorRateLimitScopeOf(
  code: unknown
): ConnectorRateLimitScope {
  switch (code) {
    case CONNECTOR_RATE_LIMIT_CODE.User:
      return ConnectorRateLimitScope.User;
    case CONNECTOR_RATE_LIMIT_CODE.Organization:
      return ConnectorRateLimitScope.Organization;
    case CONNECTOR_RATE_LIMIT_CODE.Upstream:
      return ConnectorRateLimitScope.Upstream;
    default:
      return ConnectorRateLimitScope.Unknown;
  }
}

/**
 * What a `Retry-After` value says: the wait it names in ms, 0 or less once
 * that wait is over, and whether it is written as RFC 9110 has a server
 * write it, in whole seconds of digits only or as an IMF-fixdate such as
 * `Mon, 09 Nov 2026 12:00:45 GMT`. Undefined for a value that names no wait.
 */
function readRetryAfter(
  value: string | null | undefined,
  now: number
): { waitMs: number; isWellFormed: boolean } | undefined {
  if (!value) {
    return undefined;
  }
  const seconds = Number(value);
  if (!Number.isNaN(seconds)) {
    return Number.isFinite(seconds)
      ? { waitMs: seconds * 1000, isWellFormed: /^\d+$/.test(value) }
      : undefined;
  }
  const deadline = Date.parse(value);
  if (Number.isNaN(deadline)) {
    return undefined;
  }
  return {
    waitMs: deadline - now,
    // `toUTCString` writes an IMF-fixdate, so only a value in that form that
    // names a real date and its weekday equals it. It writes a year past
    // 9999 in five digits or more, which the form's 29 characters rule out.
    isWellFormed:
      value.length === 29 && new Date(deadline).toUTCString() === value,
  };
}

/**
 * Milliseconds a `Retry-After` header asks a client to wait, from either a
 * delta-seconds value or an HTTP date; `undefined` when absent, malformed, or
 * already past. Reads whatever `Number` or `Date.parse` accepts, so `1.5` is
 * 1500; {@link parseStrictRetryAfterMs} reads only what a server may send.
 */
export function parseRetryAfterMs(
  value: string | null | undefined,
  now: number = Date.now()
): number | undefined {
  const retryAfter = readRetryAfter(value, now);
  return retryAfter === undefined || retryAfter.waitMs <= 0
    ? undefined
    : retryAfter.waitMs;
}

/**
 * Milliseconds a `Retry-After` header asks a client to wait, and 0 when that
 * wait is already over, which {@link parseRetryAfterMs} does not tell from a
 * header that names none. `undefined` when absent or not written as RFC 9110
 * has a server write it, such as `1.5`, `-5` or `1, 2`.
 */
export function parseStrictRetryAfterMs(
  value: string | null | undefined,
  now: number = Date.now()
): number | undefined {
  const retryAfter = readRetryAfter(value, now);
  return retryAfter?.isWellFormed ? Math.max(0, retryAfter.waitMs) : undefined;
}

/**
 * Whole seconds a client waits after a connector 429 with this
 * `Retry-After`: the header rounded up, a full window when it names none,
 * and never more than {@link CONNECTOR_RATE_LIMIT_MAX_SECONDS}.
 */
export function connectorRateLimitWaitSeconds(
  retryAfter: string | null | undefined,
  now: number = Date.now()
): number {
  const retryAfterMs = parseRetryAfterMs(retryAfter, now);
  return Math.min(
    CONNECTOR_RATE_LIMIT_MAX_SECONDS,
    retryAfterMs === undefined
      ? CONNECTOR_RATE_LIMIT_DEFAULT_SECONDS
      : Math.ceil(retryAfterMs / 1000)
  );
}

/**
 * Whose limit a rate-limited connector request hit and how many seconds to
 * wait before sending another, or `undefined` when `error` is not a 429. A
 * 429 without Retry-After waits a full window.
 */
export function getConnectorRateLimit(
  error: unknown,
  now: number = Date.now()
): { scope: ConnectorRateLimitScope; retryAfterSeconds: number } | undefined {
  if (!isApiRateLimitError(error)) {
    return undefined;
  }
  return {
    scope: connectorRateLimitScopeOf(getApiErrorCode(error)),
    retryAfterSeconds: connectorRateLimitWaitSeconds(
      error.response?.headers.get('retry-after'),
      now
    ),
  };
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

/**
 * Whether a slug names a Glean MCP server registered for an organization
 * (`glean` or `glean_<suffix>`), which shows as Glean whatever its suffix.
 */
export function isGleanConnectorSlug(slug: string): boolean {
  return GLEAN_CONNECTOR_SLUG_PATTERN.test(slug);
}

/**
 * Human-readable name for a configured MCP server alias, spelled like the
 * connector it matches (e.g. "github" -> "GitHub"). Unlike
 * {@link connectorDisplayName}, a `glean_<suffix>` alias keeps its suffix,
 * because its user chose it to tell their own servers apart.
 */
export function mcpServerDisplayName(serverName: string): string {
  const normalized = normalizeSlug(serverName);
  const override = getOwnEntry(CONNECTOR_DISPLAY_NAMES, normalized);
  if (override) {
    return override;
  }
  const words = serverName
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean);
  const source = words.length > 0 ? words : [normalized];
  return source
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(' ');
}

/** Human-readable connector name for a slug (e.g. "google_maps" -> "Google Maps"). */
export function connectorDisplayName(slug: string): string {
  // A Glean slug's suffix only tells organizations' servers apart.
  return isGleanConnectorSlug(slug) ? 'Glean' : mcpServerDisplayName(slug);
}

/** The string or number at a dotted `path` in `record`. */
function getRecordField(
  record: Record<string, unknown>,
  path: string
): string | undefined {
  const value = readFieldPath(record, path);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' ? value : undefined;
}

/**
 * The value a template slot stands for: the first of its fields
 * (`{ts|timestamp}`) held in the form the template takes, looked up in each
 * of `sources` in turn.
 */
function getTemplateSlotValue(
  template: ConnectorRecordUrlTemplate,
  slot: string,
  sources: readonly Record<string, unknown>[]
): string | undefined {
  for (const source of sources) {
    for (const path of slot.split('|')) {
      const value = getRecordField(source, path);
      const pattern = getOwnEntry(template.fieldPatterns ?? {}, path);
      if (value !== undefined && (!pattern || pattern.test(value))) {
        return value;
      }
    }
  }
  return undefined;
}

/**
 * The page a connected app's record lives at, built from the record's fields
 * by the app's entry in {@link CONNECTOR_RECORD_URL_TEMPLATES}, with the title
 * the entry names. A field the record lacks is read from `input`, the call
 * that answered with it, which names what an answer can leave out (the
 * organization a Sentry event's issue lives in). Undefined when the app has
 * no template or neither has a field it needs.
 */
export function getConnectorRecordLink(
  connector: string,
  record: Record<string, unknown>,
  input?: Record<string, unknown>
): ConnectorRecordLink | undefined {
  const template = getOwnEntry(CONNECTOR_RECORD_URL_TEMPLATES, connector);
  if (!template) return undefined;
  const sources = input ? [record, input] : [record];
  let isComplete = true;
  const url = template.url.replaceAll(
    URL_TEMPLATE_FIELD_PATTERN,
    (_placeholder, slot: string) => {
      const value = getTemplateSlotValue(template, slot, sources)?.replaceAll(
        URL_TEMPLATE_VALUE_DROPPED_PATTERN,
        ''
      );
      if (!value) isComplete = false;
      return value ?? '';
    }
  );
  if (!isComplete) return undefined;
  const title = template.titleFields
    ?.map((path) => getRecordField(record, path))
    .find((value) => value?.trim());
  return title === undefined ? { url } : { url, title };
}

/**
 * Whether the session's artifacts list `connector`'s records (see
 * {@link CONNECTOR_RECORD_HOSTS}).
 */
export function isConnectorRecordApp(connector: string): boolean {
  return getOwnEntry(CONNECTOR_RECORD_HOSTS, connector) !== undefined;
}

/**
 * Whether `hostname` is one `connector`'s record pages live on, or a
 * subdomain of one (see {@link CONNECTOR_RECORD_HOSTS}).
 */
export function isConnectorRecordHost(
  connector: string,
  hostname: string
): boolean {
  const lower = hostname.toLowerCase();
  return (getOwnEntry(CONNECTOR_RECORD_HOSTS, connector) ?? []).some(
    (host) => lower === host || lower.endsWith(`.${host}`)
  );
}

/**
 * The connected app whose record pages live on `hostname`, or on a host it
 * is a subdomain of (see {@link CONNECTOR_RECORD_HOSTS}); undefined for any
 * other host.
 */
export function getConnectorRecordApp(hostname: string): string | undefined {
  return Object.keys(CONNECTOR_RECORD_HOSTS).find((connector) =>
    isConnectorRecordHost(connector, hostname)
  );
}

/**
 * Slug of the connector that can read `url`, when a known app hosts it (see
 * {@link CONNECTOR_URL_RULES}).
 */
export function connectorSlugForUrl(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  const hostname = parsed.hostname.toLowerCase();
  return CONNECTOR_URL_RULES.find(
    (rule) =>
      rule.domains.some(
        (domain) => hostname === domain || hostname.endsWith(`.${domain}`)
      ) &&
      (rule.pathPrefix === undefined ||
        parsed.pathname.startsWith(rule.pathPrefix))
  )?.slug;
}

/**
 * The host a connected app's record is identified under: the app's entry in
 * {@link CONNECTOR_RECORD_IDENTITY_HOSTS} for a workspace subdomain of it
 * (`slack.com` for `acme.slack.com`), else the record's own host.
 */
export function getConnectorRecordHost(
  connector: string,
  hostname: string
): string {
  const identityHost = getOwnEntry(CONNECTOR_RECORD_IDENTITY_HOSTS, connector);
  return identityHost && hostname.endsWith(`.${identityHost}`)
    ? identityHost
    : hostname;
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
 * Opening lines of the FetchUrl error for a page behind a sign-in wall. Naming
 * the connector that can read the page, when it is not connected, is what
 * lets display surfaces offer to connect it, and the connect link minted for
 * it goes on the next line; {@link parseSignInRequiredResult} reads this
 * exact shape back.
 */
export function formatSignInRequiredHeadline(
  missingConnectorSlug?: string,
  connectLink?: string
): string {
  if (!missingConnectorSlug) {
    return `${SIGN_IN_REQUIRED_RESULT_PREFIX}.`;
  }
  const headline = `${SIGN_IN_REQUIRED_RESULT_PREFIX}: the "${missingConnectorSlug}" connector is not connected.`;
  return connectLink
    ? `${headline}\n${SIGN_IN_CONNECT_LINK_LABEL}: ${connectLink}`
    : headline;
}

/**
 * Reads a FetchUrl error that reports a sign-in wall: the connector that must
 * be connected to read the page, and the connect link the result carries when
 * the session could hand one out. Undefined for any other result. Stored
 * error results may carry one or more `Error: ` envelopes ahead of the text.
 */
export function parseSignInRequiredResult(
  resultText: string
): SignInRequiredResult | undefined {
  const text = resultText.trimStart().replace(/^(?:Error:\s*)+/i, '');
  if (!text.startsWith(SIGN_IN_REQUIRED_RESULT_PREFIX)) {
    return undefined;
  }
  const match = text.match(SIGN_IN_HEADLINE_PATTERN);
  const connectorSlug = match?.[1];
  if (!connectorSlug) {
    return {};
  }
  const rawLink = match[2];
  const connectLink =
    rawLink === undefined ? undefined : normalizeConnectorMagicLinkUrl(rawLink);
  return connectLink && isConnectorMagicLinkUrl(connectLink)
    ? { connectorSlug, connectLink }
    : { connectorSlug };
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

/**
 * Whether a failed ConnectApp result is the connectors API's rate-limit
 * notice: the model's notice a stored result carries, or the user's notice a
 * live call streams.
 */
function isConnectAppRateLimitedResult(resultText: string): boolean {
  const notice = stripErrorEnvelopes(resultText);
  return (
    notice.startsWith(CONNECTOR_RATE_LIMITED_PREFIX) ||
    notice === CONNECT_APP_RATE_LIMITED_USER_NOTICE
  );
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
    return isConnectAppRateLimitedResult(resultText)
      ? ConnectAppOutcome.RateLimited
      : ConnectAppOutcome.Failed;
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
