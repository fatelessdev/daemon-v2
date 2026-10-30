/**
 * Canonical incident-response instructions for Slack-triggered sessions.
 *
 * Shared by the Automations UI (prefilled prompt for the Incident Response
 * template) and the backend's legacy auto-run base prompt, which appends a
 * surface-specific AskUser line. Keep this limited to the incident-skill
 * core: automation-scoped runs already get AskUser guidance, repository
 * discovery, and admin-prompt precedence injected by the backend.
 */
export const SLACK_INCIDENT_RESPONSE_PROMPT = [
  'Use the `/incident` skill for Slack incidents and run an RCA if applicable.',
  'If the thread message is an incident or asking for RCA/root-cause analysis, invoke the `incident` skill before investigating.',
].join('\n');

/**
 * Longest accepted wildcard channel rule. Slack caps channel names at 80
 * characters, so a longer pattern could never match anything.
 */
export const SLACK_CHANNEL_PATTERN_MAX_LENGTH = 80;

/**
 * Fewest non-wildcard characters a channel rule must carry.
 *
 * This is the auto-join safety bound. Rejecting only a bare `*` looks like it
 * prevents "join everything", but `*-*` matches essentially every real Slack
 * channel and costs one keystroke more. Requiring a real literal forces a
 * rule to name something, and unlike the editor's match count -- which only
 * sees channels that exist today -- it also bounds what the rule adopts in
 * future.
 */
export const SLACK_CHANNEL_PATTERN_MIN_LITERAL_LENGTH = 3;

/**
 * Most wildcard rules one automation may carry.
 *
 * Every rule is evaluated against every channel the workspace creates, so an
 * unbounded list is both a cost on a hot path and a way to smuggle in the
 * breadth `SLACK_CHANNEL_PATTERN_MIN_LITERAL_LENGTH` refuses per rule.
 */
export const SLACK_CHANNEL_PATTERN_MAX_COUNT = 25;

/**
 * Most channels one automation will adopt through its wildcard rules.
 *
 * `triggerPatternChannels` and `triggerChannelIds` both grow by an entry per
 * adoption and are only ever trimmed by a rule edit, so a long-lived rule in
 * a busy workspace grows without bound. Firestore's 1 MiB cap applies to the
 * whole automation document, and crossing it fails *every* write to that
 * automation -- pausing, renaming, editing -- not just adoption. Refusing
 * past this bound keeps the failure legible and local instead of bricking
 * the document.
 */
export const SLACK_PATTERN_ADOPTED_CHANNEL_LIMIT = 1000;

/**
 * Canonical bot-token OAuth scopes for the Factory Slack apps.
 *
 * Single source of truth shared by the org-connect OAuth authorize URL
 * (`apps/backend/src/services/integrations/oauth/provider-urls.ts`) and the
 * generated Slack app manifests (`apps/scripts/src/slack-manifest/`). Keeping
 * both derived from this list is what prevents the historical drift where the
 * dashboard-declared scopes and the token-granted scopes disagreed (e.g.
 * `assistant:write` present on the app config but missing from granted org
 * tokens, silently breaking assistant-thread status for newly connected
 * orgs).
 *
 * Adding a scope here only affects newly minted org tokens; existing orgs
 * must reconnect the integration to pick it up, so callers of scope-gated
 * Slack APIs must keep degrading gracefully on `missing_scope`.
 *
 * DANGER — this list configures the prod Factory app. A scope added here
 * reaches the prod OAuth authorize URL on the next release, and the Factory
 * manifest must carry the same scope or installation fails for all customers.
 * New scopes should first ship dev-only via `SLACK_DEV_EXTRA_BOT_SCOPES`, be
 * verified on Droid-Dev, and then be promoted here together with the approved
 * list in `apps/scripts/src/slack-manifest/prod-scope-guard.ts` (CI-enforced).
 *
 * The Factory app is Slack Marketplace-approved. Every scope addition must
 * pass Marketplace re-review before promotion to production
 * (https://docs.slack.dev/slack-marketplace/slack-marketplace-review-guide/#updating).
 * See `apps/scripts/src/slack-manifest/AGENTS.md`.
 */
export const SLACK_BOT_OAUTH_SCOPES = [
  'app_mentions:read',
  'assistant:write',
  'channels:history',
  'channels:join',
  'channels:read',
  'chat:write',
  'chat:write.customize',
  'chat:write.public',
  'code_channels:manage',
  'files:read',
  'files:write',
  'groups:history',
  'groups:read',
  'im:history',
  'im:read',
  // Required by `conversations.open` in the `dmUser` path of the
  // slack_post_message / slack_post_file tools, which resolves the requesting
  // user's email to a DM channel before posting or uploading.
  'im:write',
  'mpim:history',
  'mpim:read',
  'reactions:read',
  'reactions:write',
  'team:read',
  'users:read',
  'users:read.email',
] as const;

/**
 * Staging area for bot scopes not yet promoted to the prod Factory app.
 * Scopes listed here are declared on Droid-Dev and Droid-Local and requested
 * by the development and localhost backends' OAuth authorize URLs only; the
 * prod Factory app and prod/staging/preprod authorize URLs never see them.
 *
 * Lifecycle for adding a bot scope:
 * 1. Add it here, build the feature against Droid-Dev with graceful
 *    `missing_scope` degradation.
 * 2. Submit the Factory app update for Slack Marketplace re-review and wait
 *    for approval before promoting the scope to production.
 * 3. Move the scope into `SLACK_BOT_OAUTH_SCOPES` and the approved list in
 *    `apps/scripts/src/slack-manifest/prod-scope-guard.ts` in one PR.
 *
 * See `apps/scripts/src/slack-manifest/AGENTS.md` for the full policy.
 */
export const SLACK_DEV_EXTRA_BOT_SCOPES: readonly string[] = [];
