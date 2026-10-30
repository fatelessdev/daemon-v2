import { PremBitbucketIntegrationSchema } from '@factory/common/api/prem';
import {
  ORG_SCM_INTEGRATION_TYPES,
  USER_LEVEL_INTEGRATIONS,
  IntegrationType,
  PremUserIntegrationSchema,
} from '@factory/common/integrations';
import { DelegationSurface } from '@factory/common/integrations-delegations';
import { SessionCreatedLocation } from '@factory/common/session';
import { Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';

import type { PremBitbucketIntegration } from '@factory/common/api/prem';
import type { LocalSignalsIssueTracker } from '@factory/common/api/v0/local-signals';
import type {
  SCMIntegrationType,
  PremUserIntegration,
} from '@factory/common/integrations';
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
  integration: IntegrationType
): integration is SCMIntegrationType {
  return ORG_SCM_INTEGRATION_TYPES.some(
    (candidate) => candidate === integration
  );
}

/** Narrows an integration type to the Bitbucket integrations Private serves. */
export function isPremBitbucketIntegration(
  integration: unknown
): integration is PremBitbucketIntegration {
  return PremBitbucketIntegrationSchema.safeParse(integration).success;
}

/** Narrows an integration type to the personal integrations Private governs. */
export function isPremUserIntegration(
  integration: unknown
): integration is PremUserIntegration {
  return PremUserIntegrationSchema.safeParse(integration).success;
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
