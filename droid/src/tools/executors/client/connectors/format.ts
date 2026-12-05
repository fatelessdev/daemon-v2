import {
  CONNECTOR_RATE_LIMITED_PREFIX,
  type ConnectorRateLimitScope,
} from '@factory/utils/connectors';

import {
  connectorOf,
  parseConnectorToolName,
} from '@/tools/executors/client/connectors/connector-name';
import {
  AUTHENTICATE_TOOL_PREFIX,
  CONNECT_APP_STATUS_UNKNOWN_NOTICE,
  CONNECT_APP_STATUS_UNKNOWN_REMINDER,
  CONNECTABLE_APPS_HEADER,
  CONNECTOR_CONNECTIVITY_SENTINEL,
  CONNECTOR_RATE_LIMIT_REASONS,
  CONNECTORS_NOT_CONNECTED_GUIDANCE,
  CONNECTORS_NOT_CONNECTED_PREFIX,
} from '@/tools/executors/client/connectors/constants';
import { isReminderWithSentinel } from '@/utils/systemReminderUtils';

import type {
  ConnectorAuthenticationRequired,
  ConnectorTool,
} from '@factory/common/api/connectors';

/**
 * Model-facing text for a rate-limited connector call. It names whose limit
 * was hit and an upper bound on the wait, and tells the model not to re-send:
 * an agent that retries a 429 in a loop only spends the window it is waiting
 * out.
 */
export function formatConnectorRateLimited({
  scope,
  retryAfterSeconds,
  sent,
}: {
  scope: ConnectorRateLimitScope;
  /**
   * Null when no wait is known: the call was sent again once the wait a 429
   * named had passed, and the retry did not answer in time.
   */
  retryAfterSeconds: number | null;
  /** False when the client refused the call locally inside an open window. */
  sent: boolean;
}): string {
  const reason = `${CONNECTOR_RATE_LIMITED_PREFIX} ${CONNECTOR_RATE_LIMIT_REASONS[scope]}.`;
  const dontRetry =
    'Do not retry this call immediately or in a loop. Continue with work that does not need connectors, or tell the user the connector is rate limited';
  if (retryAfterSeconds === null) {
    return [
      reason,
      'It was sent again after the wait the rate limit asked for, and the retry did not answer in time, so when connector tools can be used again is not known.',
      `${dontRetry}.`,
    ].join(' ');
  }
  const unit = retryAfterSeconds === 1 ? 'second' : 'seconds';
  return [
    reason,
    ...(sent ? [] : ['This call was not sent.']),
    `Connector tools can be used again in up to ${retryAfterSeconds} ${unit}.`,
    `${dontRetry} and when it can be used again.`,
  ].join(' ');
}

function dedupeTools(tools: ConnectorTool[]): ConnectorTool[] {
  const seen = new Set<string>();
  const result: ConnectorTool[] = [];
  for (const tool of tools) {
    if (seen.has(tool.name)) {
      continue;
    }
    seen.add(tool.name);
    result.push(tool);
  }
  return result;
}

/**
 * A connect-action tool (`authenticate_<connector>`), not a capability. These
 * are owned by the ConnectApp flow and must never become deferred catalog
 * tools, so both the connectable-apps listing and the catalog merge filter on
 * it.
 */
export function isAuthenticateTool(tool: ConnectorTool): boolean {
  return (
    tool.name.startsWith(AUTHENTICATE_TOOL_PREFIX) && !tool.name.includes('__')
  );
}

/**
 * Sorted app slugs that own at least one capability (non-connect-action) tool.
 * Names that are not connector-shaped are skipped rather than collapsed into
 * the `other` pseudo-connector: they are Merge-level tools belonging to no app,
 * so they are neither an app the user connected nor one ConnectApp can act on
 * (the connector tool registry drops them for the same reason).
 */
function capabilityConnectors(tools: ConnectorTool[]): string[] {
  return [
    ...new Set(
      dedupeTools(tools)
        .filter(
          (tool) =>
            !isAuthenticateTool(tool) && parseConnectorToolName(tool.name)
        )
        .map((tool) => connectorOf(tool.name))
    ),
  ].sort((a, b) => a.localeCompare(b));
}

/**
 * Full, untruncated listing of the apps the user can connect (used by the
 * ConnectApp tool). Lists every connectable slug so the model can pick the
 * right one, plus the apps already connected (whose tools are in the unified
 * tool list).
 *
 * `allTools` is the unfiltered listing (the only place `authenticate_*` connect
 * actions appear), while `authenticatedTools` is the same listing restricted to
 * connectors with working credentials. A connector present in the first but not
 * the second is not callable: either the user never connected it (the usual
 * state of a connector the organization enabled) or its credential expired,
 * since Merge keeps advertising a linked connector's tools. The listings look
 * the same for both, so it is reported as not connected, in wording that fits
 * either, rather than as connected, which is what previously led the model to
 * call an app's tools and collect auth failures before routing back through
 * ConnectApp.
 * Pass `null` when the authenticated listing could not be fetched: connectivity
 * is then unknown, and the listing claims no connector as connected or
 * disconnected ({@link CONNECT_APP_STATUS_UNKNOWN_NOTICE}), with what to do
 * next for the model alone in `llmReminders`.
 */
export function formatConnectableAppsList(
  allTools: ConnectorTool[],
  authenticatedTools: ConnectorTool[] | null
): { value: string; llmReminders?: string[] } {
  const connectableSlugs = dedupeTools(allTools)
    .filter(isAuthenticateTool)
    .map((tool) => tool.name.slice(AUTHENTICATE_TOOL_PREFIX.length))
    .sort((a, b) => a.localeCompare(b));

  const lines: string[] =
    connectableSlugs.length > 0
      ? [CONNECTABLE_APPS_HEADER, connectableSlugs.join(', ')]
      : ['There are no additional connectors available to connect right now.'];

  lines.push('');
  if (authenticatedTools === null) {
    lines.push(CONNECT_APP_STATUS_UNKNOWN_NOTICE);
    return {
      value: lines.join('\n'),
      llmReminders: [CONNECT_APP_STATUS_UNKNOWN_REMINDER],
    };
  }

  const advertisedConnectors = capabilityConnectors(allTools);
  const connectedConnectors = capabilityConnectors(authenticatedTools);
  const connectedSet = new Set(connectedConnectors);
  const notConnected = advertisedConnectors.filter(
    (connector) => !connectedSet.has(connector)
  );

  lines.push(
    connectedConnectors.length > 0
      ? `Already connected connectors: ${connectedConnectors.join(', ')}. Their connector tools are in the unified tool list — load them with ToolSearch.`
      : 'No connectors are connected yet.'
  );

  if (notConnected.length > 0) {
    lines.push('');
    lines.push(
      `${CONNECTORS_NOT_CONNECTED_PREFIX} ${notConnected.join(', ')}. ${CONNECTORS_NOT_CONNECTED_GUIDANCE}`
    );
  }

  return { value: lines.join('\n') };
}

/**
 * Whether a text block is a legacy connectivity reminder (any connected
 * state). No longer emitted, but persisted copies in older transcripts are
 * still recognized so compaction can drop them.
 */
export function isConnectivityReminder(text: string): boolean {
  return isReminderWithSentinel(text, CONNECTOR_CONNECTIVITY_SENTINEL);
}

/**
 * Whether a text block is the legacy connector instructions reminder (which
 * routes the model through the retired ConnectorSearch tool). Anchored to the
 * reminder's stable first line rather than a mid-text phrase search, so a
 * block that merely quotes the reminder (e.g. a serialized summary) is never
 * mistaken for it, while persisted copies from older CLI versions with drifted
 * later wording are still recognized. Used to prune stale copies from resumed
 * transcripts, where they would contradict the unified deferred-tools reminder.
 */
export function isConnectorInstructionsReminder(text: string): boolean {
  return isReminderWithSentinel(text, 'Connector tools let you act on');
}

export function formatAuthRequired(
  data: ConnectorAuthenticationRequired
): string {
  return [
    `Authentication required: the "${data.connector}" connector must be connected before this tool can run.`,
    `Share this link with the user and ask them to connect:\n${data.magicLinkUrl}`,
    data.message,
    'Once they confirm they have connected, retry the same tool call.',
  ]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join('\n\n');
}

export function formatCallToolResult(content: string): string {
  const trimmed = content.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return content;
    }
  }
  return content;
}
