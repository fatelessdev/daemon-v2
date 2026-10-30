import { z } from 'zod';

import { GitHubConnectOutcome, IntegrationType } from './enums';

/**
 * Browser-tab context for returning an OAuth failure to its initiating UI: a
 * settings page, the onboarding plan step, or a session (provider reconnect).
 * Each pattern is a fixed same-origin route, so a stored context cannot
 * redirect off-site or out of these routes.
 */
export const OAuthReturnContextSchema = z.object({
  attemptId: z.string().uuid(),
  returnTo: z
    .string()
    .regex(
      /^(?:\/settings(?:\/[a-z0-9-]+)*|\/welcome|\/sessions\/[A-Za-z0-9_-]+(?:\?[A-Za-z0-9_.~%=&+-]*)?)$/
    ),
});

/**
 * App route a desktop GitHub connect deep-links back to. Restricted to session
 * routes so a forged state cannot steer the desktop app elsewhere.
 */
export const GitHubConnectReturnPathSchema = z
  .string()
  .regex(/^\/sessions(?:\/[A-Za-z0-9_-]+)*$/);

export const GitHubConnectOutcomeSchema = z.nativeEnum(GitHubConnectOutcome);

/**
 * Browser-tab context for returning a failed desktop GitHub connect to the
 * desktop route that started it. Expires so a reused tab cannot later send
 * an unrelated failure to the app.
 */
export const DesktopGitHubConnectReturnSchema = z.object({
  returnPath: GitHubConnectReturnPathSchema,
  expiresAt: z.number(),
});

/** Failure notifications are scoped to one attempt, never all open org tabs. */
export const OAuthResultMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('OAUTH_FAILURE'),
    attemptId: z.string().uuid(),
    message: z.string().min(1),
  }),
  z.object({
    type: z.literal('OAUTH_SUCCESS'),
    attemptId: z.string().uuid().optional(),
    githubConnectOutcome:
      GitHubConnectOutcomeSchema.optional().catch(undefined),
  }),
]);

export type OAuthReturnContext = z.infer<typeof OAuthReturnContextSchema>;

/** Personal SCM integrations served natively by customer-hosted Private. */
export const PremUserIntegrationSchema = z.enum([
  IntegrationType.BITBUCKET_PERSONAL,
]);

export type PremUserIntegration = z.infer<typeof PremUserIntegrationSchema>;
