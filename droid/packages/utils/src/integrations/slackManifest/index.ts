/**
 * Slack app manifests built from Factory's configuration: the committed
 * Factory, Droid-Dev and Droid-Local manifests, and the managed app Factory
 * creates for each agent profile.
 */

import {
  SLACK_BOT_OAUTH_SCOPES,
  SLACK_PROFILE_APP_BOT_EVENTS,
  SLACK_PROFILE_APP_BOT_SCOPES,
  SLACK_PROFILE_APP_POSTING_BOT_EVENTS,
  SLACK_PROFILE_APP_POSTING_BOT_SCOPES,
  SLACK_PROFILE_APP_REQUEST_PARAM,
} from '@factory/common/integrations';

import { SLACK_CODING_SUGGESTED_PROMPTS } from './constants';
import {
  slackProfileAppManifestInputSchema,
  type SlackProfileAppManifestInput,
} from './schemas';

import type {
  SlackAppManifest,
  SlackAppManifestConfig,
  SlackManifestAgentView,
} from '@factory/common/integrations';

const BACKGROUND_COLOR = '#000000';

const SLACK_PROFILE_APP_LONG_DESCRIPTION = [
  'This app is an agent profile in Factory, an AI software engineer.',
  "Mention it in a channel or thread, or send it a direct message, to start a Factory session that runs with this profile's settings.",
  'Factory can make mistakes. Please double-check code and responses.',
].join(' ');

export function buildSlackAppManifestFromConfig(
  config: SlackAppManifestConfig
): SlackAppManifest {
  return {
    display_information: {
      name: config.name,
      description: config.description,
      background_color: BACKGROUND_COLOR,
      long_description: config.longDescription,
    },
    features: {
      app_home: {
        home_tab_enabled: false,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
      bot_user: {
        display_name: config.botDisplayName,
        always_online: config.alwaysOnline,
      },
      ...(config.agentView ? { agent_view: config.agentView } : {}),
      ...(config.codeChannelsEnabled !== undefined
        ? { code_channels: { enabled: config.codeChannelsEnabled } }
        : {}),
    },
    oauth_config: {
      ...(config.redirectUrls.length > 0
        ? { redirect_urls: [...config.redirectUrls] }
        : {}),
      scopes: {
        // Slack's manifest export omits `user` when there are no user
        // scopes, so an empty list must be omitted here too or the drift
        // check would flag every app.
        ...(config.userScopes && config.userScopes.length > 0
          ? { user: [...config.userScopes] }
          : {}),
        bot: [
          ...(config.baseBotScopes ?? SLACK_BOT_OAUTH_SCOPES),
          ...(config.extraBotScopes ?? []),
        ],
      },
      pkce_enabled: false,
    },
    settings: {
      ...(config.botEvents.length > 0
        ? {
            event_subscriptions: {
              request_url: config.webhookUrl,
              bot_events: [...config.botEvents],
            },
          }
        : {}),
      interactivity: {
        is_enabled: true,
        request_url: config.webhookUrl,
      },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
      is_mcp_enabled: config.isMcpEnabled,
    },
  };
}

function slackProfileAppDescription(appName: string): string {
  return `${appName} is an agent profile in Factory. Mention it to start a session with that agent profile.`;
}

function slackProfileAppAgentView(appName: string): SlackManifestAgentView {
  return {
    agent_description: `${appName} is an agent profile in Factory, an AI software engineer. Mention it in any Slack thread to delegate a task: it runs a Factory session with this profile's settings, writes code, opens PRs, and reports back in the thread.`,
    suggested_prompts: SLACK_CODING_SUGGESTED_PROMPTS,
  };
}

/**
 * Request URL for a profile's managed app. Slack's url_verification challenge
 * carries no app id, so the id rides on the URL to tell the webhook which
 * app's signing secret to check.
 */
function slackProfileAppRequestUrl(baseUrl: string, appId: string): string {
  const url = new URL(baseUrl);
  url.searchParams.set(SLACK_PROFILE_APP_REQUEST_PARAM, appId);
  return url.toString();
}

/**
 * Manifest for a profile's managed app; throws on input over Slack's limits.
 * With `appId`, Slack is sent to the app's own request URL; without it, to
 * the plain webhook URL, which only the first create uses.
 */
export function buildSlackProfileAppManifest(
  input: SlackProfileAppManifestInput
): SlackAppManifest {
  const {
    appName,
    botDisplayName,
    webhookUrl,
    appId,
    eventSubscriptions,
    codeChannels,
  } = slackProfileAppManifestInputSchema.parse(input);
  const botEvents = codeChannels
    ? SLACK_PROFILE_APP_BOT_EVENTS
    : SLACK_PROFILE_APP_POSTING_BOT_EVENTS;
  return buildSlackAppManifestFromConfig({
    name: appName,
    description: slackProfileAppDescription(appName),
    longDescription: SLACK_PROFILE_APP_LONG_DESCRIPTION,
    botDisplayName,
    alwaysOnline: true,
    ...(codeChannels && {
      agentView: slackProfileAppAgentView(appName),
      codeChannelsEnabled: true,
    }),
    botEvents: eventSubscriptions ? botEvents : [],
    redirectUrls: [],
    baseBotScopes: codeChannels
      ? SLACK_PROFILE_APP_BOT_SCOPES
      : SLACK_PROFILE_APP_POSTING_BOT_SCOPES,
    webhookUrl: appId
      ? slackProfileAppRequestUrl(webhookUrl, appId)
      : webhookUrl,
    isMcpEnabled: false,
  });
}
