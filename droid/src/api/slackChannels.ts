import {
  SlackChannelsResponseSchema,
  type SlackChannelsResponse,
} from '@factory/common/api/backend';
import { fetch } from '@factory/droid-core/api/fetch';
import { MetaError } from '@factory/logging/errors';

/**
 * Telemetry-safe shape describing an unexpected response without leaking
 * Slack channel names, settings, or other user-generated content. Logs only
 * the top-level keys (no values), so we can debug parser drift without
 * shipping API payloads to telemetry.
 */
function describeInvalidResponse(data: unknown): string[] {
  if (data === null || typeof data !== 'object') {
    return [];
  }
  return Object.keys(data as Record<string, unknown>);
}

/** Fetch the Slack channels the bot has access to, plus the bot's identity. */
export async function fetchSlackChannelDirectory(): Promise<SlackChannelsResponse> {
  const url = '/api/integrations/slack/channels';
  const response = await fetch(url);
  const data: unknown = await response.json();
  const parsed = SlackChannelsResponseSchema.safeParse(data);
  if (!parsed.success) {
    throw new MetaError(`Invalid response from ${url}`, {
      keys: describeInvalidResponse(data),
      issuesJson: JSON.stringify(
        parsed.error.issues.map(({ path, code }) => ({ path, code }))
      ),
    });
  }
  return parsed.data;
}
