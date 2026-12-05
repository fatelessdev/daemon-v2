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
 * Query parameter that names the profile app on its request URLs. Slack's
 * `url_verification` body carries no `api_app_id`, so without it the
 * webhook cannot tell which app's signing secret to check.
 */
export const SLACK_PROFILE_APP_REQUEST_PARAM = 'profile_app';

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
export const SLACK_DEV_EXTRA_BOT_SCOPES: readonly string[] = ['emoji:read'];

/**
 * Bot scopes declared on the Droid-Dev and Droid-Local manifests but not yet
 * requested by any OAuth authorize URL. A scope waits here while connecting
 * with it could fail: until Slack accepts it for the app's workspace and each
 * live app config carries it (Droid-Local's is pasted by hand), requesting it
 * would break ordinary dev and localhost Slack connects. Once a real reconnect
 * with the scope works, move it to `SLACK_DEV_EXTRA_BOT_SCOPES`.
 */
export const SLACK_DEV_MANIFEST_ONLY_BOT_SCOPES: readonly string[] = [
  // Manager-app scopes: Droid-Dev and Droid-Local create, configure and
  // install one managed Slack app per agent profile. Slack accepts them only
  // once it enables manager-app support for the app's home workspace.
  'app_configurations:read',
  'app_configurations:write',
  'managed_apps:install',
];

/**
 * User scopes declared on the Droid-Dev and Droid-Local manifests, so the
 * development and localhost backends can offer the per-user manager
 * authorize URL, which requests `SLACK_MANAGER_SCOPES` as `user_scope`. No
 * org-connect authorize URL sends `user_scope`. The Factory app declares the
 * same `SLACK_MANAGER_SCOPES` as its only user scopes.
 */
export const SLACK_DEV_EXTRA_USER_SCOPES: readonly string[] = [
  'app_configurations:read',
  'app_configurations:write',
  'managed_apps:install',
];

/**
 * Scopes that make a Slack app a manager app, which creates, configures and
 * installs one managed app per agent profile. The Factory app declares them
 * as user scopes only: Slack creates a managed app and installs it the first
 * time only with a user token (a bot token can only reinstall,
 * `bot_can_only_reinstall`), every manager call runs on the authorizing
 * person's user token, and no authorize URL requests the bot versions.
 *
 * The org-connect authorize URL never requests them: that URL is built from
 * `SLACK_BOT_OAUTH_SCOPES`, so declaring these changes nothing for existing
 * or new org installs. Slack Marketplace requires scopes outside the main
 * install to be marked optional unless a separate OAuth URL requests them,
 * so only a per-user manager authorize URL, separate from org connect, may
 * request them.
 *
 * Mirrored in the approved lists in
 * `apps/scripts/src/slack-manifest/prod-scope-guard.ts` (CI-enforced).
 */
export const SLACK_MANAGER_SCOPES = [
  'app_configurations:read',
  'app_configurations:write',
  'managed_apps:install',
] as const;

/**
 * Bot scopes of a profile's managed app, one per Slack method it calls when a
 * thread or session posts as the profile:
 *
 * - `app_mentions:read`: `app_mention` events.
 * - `im:history`: `message.im` events, and reading a DM with the app.
 * - `channels:history`, `groups:history`: `conversations.replies` and
 *   `history` when the Factory app is not in the channel.
 * - `channels:read`, `groups:read`, `im:read`: `conversations.info` while
 *   building that thread's context.
 * - `chat:write`: `chat.postMessage`, `update`, `delete`, `postEphemeral`,
 *   and `assistant.threads.setStatus`.
 * - `reactions:write`: `reactions.add` and `remove` on the request message.
 * - `files:read`: `files.info` for files attached to a mention or DM.
 * - `files:write`: `files.getUploadURLExternal` and `completeUploadExternal`.
 * - `users:read`: `users.info` and `bots.info`.
 * - `users:read.email`, `im:write`: `users.lookupByEmail` and
 *   `conversations.open` when a tool posts to a user's DM.
 *
 * Every scope is one the Factory app already holds, so a profile app never
 * asks a workspace for more than the org install already granted. There are
 * no `mpim:*` scopes, so profile apps do not work in group DMs. These are all
 * an app created before code channels asks for, so re-applying its manifest
 * keeps its scopes; `SLACK_PROFILE_APP_BOT_SCOPES` adds the code-channel ones.
 */
export const SLACK_PROFILE_APP_POSTING_BOT_SCOPES = [
  'app_mentions:read',
  'channels:history',
  'channels:read',
  'chat:write',
  'files:read',
  'files:write',
  'groups:history',
  'groups:read',
  'im:history',
  'im:read',
  'im:write',
  'reactions:write',
  'users:read',
  'users:read.email',
] as const;

/**
 * The scopes only an app created with code channels asks for:
 *
 * - `assistant:write`: `agents.sessions.setStatus`, the agent-session
 *   status and Stop button that code channels ride on.
 * - `code_channels:manage`: `agents.conversations.*`, which create, show
 *   and archive the profile's code channels.
 */
const SLACK_PROFILE_APP_CODE_CHANNEL_BOT_SCOPES: readonly string[] = [
  'assistant:write',
  'code_channels:manage',
];

/** Bot scopes of a profile's managed app created with code channels. */
export const SLACK_PROFILE_APP_BOT_SCOPES: readonly string[] = [
  ...SLACK_PROFILE_APP_POSTING_BOT_SCOPES,
  ...SLACK_PROFILE_APP_CODE_CHANNEL_BOT_SCOPES,
].sort();

/** Bot events of a profile's managed app created before code channels. */
export const SLACK_PROFILE_APP_POSTING_BOT_EVENTS = [
  'app_mention',
  'app_uninstalled',
  'message.im',
  'tokens_revoked',
] as const;

/**
 * The events only code channels need. `message.session` carries the
 * messages of code channels the app is in, public and private, and no other
 * channel's, under the history scopes it already holds; the webhook still
 * ignores one outside the profile's own code channels.
 * `agent_session_stopped` is the Stop button on its sessions.
 */
const SLACK_PROFILE_APP_CODE_CHANNEL_BOT_EVENTS: readonly string[] = [
  'agent_session_stopped',
  'message.session',
];

/** Bot events of a profile's managed app created with code channels. */
export const SLACK_PROFILE_APP_BOT_EVENTS: readonly string[] = [
  ...SLACK_PROFILE_APP_POSTING_BOT_EVENTS,
  ...SLACK_PROFILE_APP_CODE_CHANNEL_BOT_EVENTS,
].sort();
