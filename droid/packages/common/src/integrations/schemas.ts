import { z } from 'zod';

import { USER_SCM_INTEGRATION_TYPES } from './constants';
import { GitHubConnectOutcome } from './enums';

/**
 * Browser-tab context for returning an OAuth failure to its initiating UI: a
 * settings page, the onboarding plan step, a session (provider reconnect),
 * Code Review, or the admin onboarding source control step. Each pattern is a
 * fixed same-origin route, so a stored context cannot redirect off-site or out
 * of these routes.
 */
export const OAuthReturnContextSchema = z.object({
  attemptId: z.string().uuid(),
  returnTo: z
    .string()
    .regex(
      /^(?:\/settings(?:\/[a-z0-9-]+)*|\/welcome|\/review|\/admin-onboarding\/source-control|\/sessions\/[A-Za-z0-9_-]+(?:\?[A-Za-z0-9_.~%=&+-]*)?)$/
    ),
});

/**
 * App route a desktop integration flow deep-links back to: the session,
 * Code Review, settings, onboarding or admin onboarding page it started from. Restricted to
 * those routes so a forged state cannot steer the desktop app elsewhere.
 */
export const DesktopIntegrationReturnPathSchema = z
  .string()
  .regex(
    /^\/(?:review|sessions(?:\/[A-Za-z0-9_-]+)*|settings(?:\/[a-z0-9-]+)*|welcome|admin-onboarding(?:\/[a-z]+(?:-[a-z]+)*)?)$/
  );

export const GitHubConnectOutcomeSchema = z.nativeEnum(GitHubConnectOutcome);

/**
 * Browser-tab context for returning a failed desktop integration flow to the
 * desktop route that started it. Expires so a reused tab cannot later send
 * an unrelated failure to the app.
 */
export const DesktopIntegrationReturnSchema = z.object({
  returnPath: DesktopIntegrationReturnPathSchema,
  /** Absent in returns saved before other flows were recorded. */
  githubConnect: z.boolean().optional(),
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

/**
 * Personal SCM integrations whose availability customer-hosted Private
 * governs, including ones it does not serve yet, as the hosted backend does.
 */
export const PremUserIntegrationSchema = z.enum(USER_SCM_INTEGRATION_TYPES);
