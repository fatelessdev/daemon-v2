import { z } from 'zod';

/**
 * The subset of Slack's app manifest schema that Factory's apps use
 * (https://docs.slack.dev/reference/app-manifest). The committed manifests
 * for the Factory, Droid-Dev and Droid-Local apps and the per-profile managed
 * apps are all built from `buildSlackAppManifestFromConfig` in
 * `@factory/utils/integrations`. The manifest scripts derive their strict
 * artifact validator from this schema, so the type and the validator share
 * one shape.
 */
export const slackAppManifestSchema = z.object({
  display_information: z.object({
    name: z.string(),
    description: z.string(),
    background_color: z.string(),
    long_description: z.string(),
  }),
  features: z.object({
    app_home: z.object({
      home_tab_enabled: z.boolean(),
      messages_tab_enabled: z.boolean(),
      messages_tab_read_only_enabled: z.boolean(),
    }),
    bot_user: z.object({
      display_name: z.string(),
      always_online: z.boolean(),
    }),
    agent_view: z
      .object({
        agent_description: z.string(),
        suggested_prompts: z.array(
          z.object({ title: z.string(), message: z.string() })
        ),
      })
      .optional(),
    code_channels: z.object({ enabled: z.boolean() }).optional(),
  }),
  oauth_config: z.object({
    redirect_urls: z.array(z.string()).optional(),
    scopes: z.object({
      user: z.array(z.string()).optional(),
      bot: z.array(z.string()),
    }),
    pkce_enabled: z.boolean(),
  }),
  settings: z.object({
    event_subscriptions: z
      .object({
        request_url: z.string(),
        bot_events: z.array(z.string()),
      })
      .optional(),
    interactivity: z.object({
      is_enabled: z.boolean(),
      request_url: z.string(),
    }),
    org_deploy_enabled: z.boolean(),
    socket_mode_enabled: z.boolean(),
    token_rotation_enabled: z.boolean(),
    is_mcp_enabled: z.boolean(),
  }),
});
