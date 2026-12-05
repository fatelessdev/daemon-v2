import { PREM_LEGACY_SCM_INTEGRATIONS } from '@factory/common/api/prem';
import {
  DESKTOP_INTEGRATION_RETURN_PATH,
  GITHUB_CONNECT_OUTCOME_PARAM,
  DesktopIntegrationReturnPathSchema,
  MICROSOFT_TEAMS_CONNECTED_QUERY,
  GitHubConnectOutcomeSchema,
  ORG_SCM_INTEGRATION_TYPES,
  SCM_OAUTH_CALLBACK_TICKET_PARAM,
  USER_LEVEL_INTEGRATIONS,
  IntegrationType,
} from '@factory/common/integrations';
import { DelegationSurface } from '@factory/common/integrations-delegations';
import { SessionCreatedLocation } from '@factory/common/session';
import { Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';

import type { LocalSignalsIssueTracker } from '@factory/common/api/v0/local-signals';
import type { SCMIntegrationType } from '@factory/common/integrations';
import type { FirestoreOrganization } from '@factory/common/organization';
import type { MetricLabels } from '@factory/logging/metrics/types';

export {
  getCloseIntegrationFlowStage,
  getIntegrationFlowStage,
  getIntegrationStartFlowStage,
} from './integrationFlowStage';
export { splitBodyAndSemanticDiff } from './splitBodyAndSemanticDiff';
export {
  matchesSlackChannelPattern,
  validateSlackChannelPattern,
} from './slackChannelPatterns';
export {
  isValidSlackEmojiName,
  normalizeSlackEmojiName,
  resolveSlackTriggerEvents,
  slackMessageSourceForTriggerEvents,
  slackTriggerConfigProblem,
} from './slackTriggerEvents';
export { SLACK_NAMES_FOR_SHADOWED_GEMOJI_NAMES } from './slackTriggerEvents/constants';
export { SlackTriggerConfigProblem } from './slackTriggerEvents/enums';
export {
  buildSlackAppManifestFromConfig,
  buildSlackProfileAppManifest,
} from './slackManifest';
export { SLACK_CODING_SUGGESTED_PROMPTS } from './slackManifest/constants';
export type { SlackProfileAppManifestInput } from './slackManifest/schemas';

export function isUserLevelIntegration(integration: IntegrationType): boolean {
  return USER_LEVEL_INTEGRATIONS.includes(integration);
}

/** A sole connected issue tracker fixes the provider; other integrations do not count. */
export function getSingleConnectedIssueProvider(
  integrations: FirestoreOrganization['activeIntegrations'] | undefined
): LocalSignalsIssueTracker | undefined {
  const linear = integrations?.[IntegrationType.LINEAR] === true;
  const jira = integrations?.[IntegrationType.JIRA] === true;
  if (linear === jira) return undefined;
  return linear ? IntegrationType.LINEAR : IntegrationType.JIRA;
}

/**
 * Narrows `integration` to an organization SCM integration, so a following
 * `switch` can end in a `never` default that fails typecheck when a provider
 * is added to `ORG_SCM_INTEGRATION_TYPES` without a case.
 */
export function isOrgScmIntegrationType(
  integration: string
): integration is SCMIntegrationType {
  return ORG_SCM_INTEGRATION_TYPES.some(
    (candidate) => candidate === integration
  );
}

/**
 * Whether a customer-hosted Private deployment serves `integration` itself.
 * `reported` is the list the deployment reports; one that predates the report
 * serves {@link PREM_LEGACY_SCM_INTEGRATIONS}.
 */
export function isPremScmIntegration(
  integration: unknown,
  reported: readonly string[] | undefined
): boolean {
  return (reported ?? PREM_LEGACY_SCM_INTEGRATIONS).some(
    (candidate) => candidate === integration
  );
}

/** A sealed token: compact JWE segments, which need no URL encoding. */
const CALLBACK_TICKET_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * Whether two Private secret stores are the same store: a SecretStore and a
 * ClusterSecretStore with the same name are different stores.
 */
export function isSameProviderSecretStore(
  a: { name: string; kind: string },
  b: { name: string; kind: string }
): boolean {
  return a.name === b.name && a.kind === b.kind;
}

function hasOnlyParam(params: URLSearchParams, name: string): boolean {
  return [...params.keys()].every((key) => key === name) && params.size === 1;
}

/** Whether `path` is the Settings page or one of its sub-routes. */
export function isSettingsRoutePath(path: string): boolean {
  return (
    path === DESKTOP_INTEGRATION_RETURN_PATH ||
    path.startsWith(`${DESKTOP_INTEGRATION_RETURN_PATH}/`)
  );
}

/**
 * Integration start, callback and error pages under this prefix drive a
 * connection flow instead of showing Settings, so a result sent to one would
 * start the flow again rather than show its outcome.
 */
const INTEGRATION_FLOW_ROUTE_PREFIX = `${DESKTOP_INTEGRATION_RETURN_PATH}/integrations/`;

/**
 * Whether a desktop return path is a settings page: only those handle the
 * result of a connection that is not a chained GitHub connect.
 */
export function isDesktopSettingsReturnPath(path: string): boolean {
  return (
    isSettingsRoutePath(path) && !path.startsWith(INTEGRATION_FLOW_ROUTE_PREFIX)
  );
}

/** The query a hand-off may launch `pathname` with, or undefined. */
function getIntegrationHandoffQuery({
  pathname,
  searchParams,
  callbackTicket,
}: {
  pathname: string;
  searchParams: URLSearchParams;
  callbackTicket: boolean;
}): string | undefined {
  const ticket = callbackTicket
    ? searchParams.get(SCM_OAUTH_CALLBACK_TICKET_PARAM)
    : null;
  if (ticket !== null) {
    return pathname === DESKTOP_INTEGRATION_RETURN_PATH &&
      searchParams.get('oauth') === '1' &&
      searchParams.size === 2 &&
      CALLBACK_TICKET_PATTERN.test(ticket)
      ? `oauth=1&${SCM_OAUTH_CALLBACK_TICKET_PARAM}=${ticket}`
      : undefined;
  }
  if (isDesktopSettingsReturnPath(pathname)) {
    if (
      hasOnlyParam(searchParams, 'oauth') &&
      searchParams.get('oauth') === '1'
    ) {
      return 'oauth=1';
    }
    if (searchParams.toString() === MICROSOFT_TEAMS_CONNECTED_QUERY) {
      return MICROSOFT_TEAMS_CONNECTED_QUERY;
    }
  }
  const outcome = GitHubConnectOutcomeSchema.safeParse(
    searchParams.get(GITHUB_CONNECT_OUTCOME_PARAM)
  );
  if (
    !hasOnlyParam(searchParams, GITHUB_CONNECT_OUTCOME_PARAM) ||
    !outcome.success
  ) {
    return undefined;
  }
  return `${GITHUB_CONNECT_OUTCOME_PARAM}=${outcome.data}`;
}

/**
 * The desktop deep link an integration flow may hand back to, rebuilt from
 * its checked parts; `undefined` for anything else. Hand-off pages are
 * public, so only the routes an integration callback returns to may launch,
 * and only with the parameters that callback sets: any other link (such as
 * `new?prompt=...`, which the desktop app submits on its own) is refused.
 * `origins` are the desktop deep-link origins the caller accepts, such as
 * `factory-desktop://`. With `callbackTicket`, the settings link may also
 * carry the sealed provider callback a Factory Private desktop app finishes.
 */
export function parseIntegrationHandoffDeepLink(
  value: unknown,
  origins: readonly string[],
  { callbackTicket = false }: { callbackTicket?: boolean } = {}
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const origin = origins.find((candidate) => value.startsWith(candidate));
  if (!origin) return undefined;
  const candidate = `https://desktop.invalid/${value.slice(origin.length)}`;
  if (!URL.canParse(candidate)) return undefined;
  const url = new URL(candidate);
  if (url.hash) return undefined;
  const { pathname, searchParams } = url;
  if (!DesktopIntegrationReturnPathSchema.safeParse(pathname).success) {
    return undefined;
  }
  const query = getIntegrationHandoffQuery({
    pathname,
    searchParams,
    callbackTicket,
  });
  return query === undefined
    ? undefined
    : `${origin}${pathname.slice(1)}?${query}`;
}

// Re-export DelegationSurface enum from common since it's needed by consumers
export { DelegationSurface } from '@factory/common/integrations-delegations';

interface DelegationMetricOptions extends Omit<
  MetricLabels,
  'delegationSurface'
> {
  delegationSurface: DelegationSurface;
  delegationActivityType?: string;
  session?: { id: string; sessionLocation?: string | null } | null;
}

/**
 * Enhanced delegation metrics helper with proper types.
 *
 * Automatically maps delegation surfaces to their corresponding session locations:
 * - DelegationSurface.Slack -> SessionCreatedLocation.SlackThreadDelegation
 * - DelegationSurface.Linear -> SessionCreatedLocation.LinearAgentDelegation
 * - DelegationSurface.Jira -> SessionCreatedLocation.JiraDelegation
 * - DelegationSurface.MicrosoftTeams -> SessionCreatedLocation.MicrosoftTeamsDelegation
 * - DelegationSurface.GoogleChat -> SessionCreatedLocation.GoogleChatDelegation
 * - DelegationSurface.IMessage -> SessionCreatedLocation.IMessageDelegation
 *
 * For unconditional tracking (Linear agents, webhooks):
 * trackDelegationMetrics(Metric.DELEGATION_POST_ACTIVITY_COUNT, {
 *   delegationSurface: DelegationSurface.Linear,
 *   webhookOrgId: firestoreOrgId,
 *   delegationActivityType: content.type,
 * });
 *
 * For conditional tracking (tool executors):
 * trackDelegationMetrics(Metric.DELEGATION_POST_ACTIVITY_COUNT, {
 *   delegationSurface: DelegationSurface.Slack,
 *   session,
 *   webhookOrgId: firestoreOrgId,
 *   delegationActivityType: 'post_message',
 * });
 */
// Mapping from delegation surface to expected session location
const DELEGATION_SURFACE_TO_SESSION_LOCATION_MAP = {
  [DelegationSurface.App]: SessionCreatedLocation.Unknown,
  [DelegationSurface.DroidApi]: SessionCreatedLocation.DroidExecutionApi,
  [DelegationSurface.Jira]: SessionCreatedLocation.JiraDelegation,
  [DelegationSurface.Slack]: SessionCreatedLocation.SlackThreadDelegation,
  [DelegationSurface.Linear]: SessionCreatedLocation.LinearAgentDelegation,
  [DelegationSurface.MicrosoftTeams]:
    SessionCreatedLocation.MicrosoftTeamsDelegation,
  [DelegationSurface.GoogleChat]: SessionCreatedLocation.GoogleChatDelegation,
  [DelegationSurface.IMessage]: SessionCreatedLocation.IMessageDelegation,
} as const;

export function trackDelegationMetrics(
  metric: Metric,
  options: DelegationMetricOptions
): void {
  const { delegationSurface, delegationActivityType, session, ...otherLabels } =
    options;

  // If session is provided, check if session location matches the expected delegation surface
  if (session) {
    const expectedSessionLocation =
      DELEGATION_SURFACE_TO_SESSION_LOCATION_MAP[delegationSurface];
    if (session.sessionLocation !== expectedSessionLocation) {
      return; // Don't track if condition not met
    }
  }

  // Build labels object with delegationSurface and other labels
  const labels: MetricLabels & { delegationSurface: DelegationSurface } = {
    ...otherLabels,
    delegationSurface,
    webhookSessionId: session?.id || undefined,
    ...(delegationActivityType && { delegationActivityType }),
  };

  // Track the metric
  Metrics.addToCounter(metric, 1, labels);
}
