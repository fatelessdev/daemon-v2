import { z } from 'zod';

import {
  SLACK_PROFILE_APP_HANDLE_MAX_LENGTH,
  SLACK_PROFILE_APP_NAME_MAX_LENGTH,
} from '@factory/common/api/organization/agent-profiles/slack-app';

/** Slack's limits from https://docs.slack.dev/reference/app-manifest. */
export const slackProfileAppManifestInputSchema = z.object({
  /** App name shown in Slack, for example "Factory Engineering". */
  appName: z.string().trim().min(1).max(SLACK_PROFILE_APP_NAME_MAX_LENGTH),
  /** Slack derives the bot's @-handle from this display name. */
  botDisplayName: z
    .string()
    .trim()
    .min(1)
    .max(SLACK_PROFILE_APP_HANDLE_MAX_LENGTH),
  /**
   * This environment's Slack webhook URL, shared with the Factory app. Slack
   * stores a request URL verbatim, so surrounding whitespace would break
   * delivery.
   */
  webhookUrl: z
    .string()
    .trim()
    .max(3500)
    .url()
    .refine((url) => url.startsWith('https://'), 'must use https'),
  /**
   * The app Slack created, once known. Its request URL carries the id; the
   * first create has none, and sends no event subscriptions either.
   */
  appId: z.string().trim().min(1).optional(),
  /**
   * False leaves event subscriptions out, so Slack sends no URL verification
   * before Factory has stored the new app's signing secret. A later
   * `apps.manifest.update` with the default turns them on.
   */
  eventSubscriptions: z.boolean().default(true),
  /**
   * True adds agent view, code channels and the scopes and events they need.
   * An app Slack created without them stays without them, so re-applying its
   * manifest never asks the workspace for new scopes.
   */
  codeChannels: z.boolean(),
});

export type SlackProfileAppManifestInput = z.input<
  typeof slackProfileAppManifestInputSchema
>;
