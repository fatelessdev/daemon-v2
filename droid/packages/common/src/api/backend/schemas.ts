import z from 'zod';

import {
  BugReportSourceSchema,
  readableListSchema,
  wireRole,
} from '@factory/droid-sdk-core/protocol/shared';

import { AutomationPrivacyLevel } from '../../automations/enums';
import { IntegrationType } from '../../integrations/enums';
import { DesktopIntegrationReturnPathSchema } from '../../integrations/schemas';
import { FactoryRegion } from '../../shared/enums';
import { HttpBaseHostSchema } from '../../shared/schemas';
import { SandboxEnvironmentSelectorAliasConstraintSchema } from '../v0/environments/schemas';
import {
  GITHUB_ACCOUNT_POLICY_MAX_ADDED_LOGINS,
  GITHUB_ACCOUNT_POLICY_MAX_ALLOWED_ACCOUNTS,
  MODEL_PROVIDER_TEAM_MAX_LENGTH,
  MODEL_PROVIDER_TEAM_NAME_MAX_LENGTH,
  MODEL_PROVIDER_TEAM_PATTERN,
  SLACK_MESSAGE_PREVIEW_URL_MAX_LENGTH,
  SLACK_MESSAGE_PREVIEWS_MAX_URLS,
} from './constants';
import { BackendTargetType, ModelProviderAccountIssue } from './enums';

import type { FactoryRepository } from '../../repositories/types';
import type { GlobalApiHealth } from '../prem/types';

/** Release identifiers are single, bounded S3 key segments. */
export const BinaryReleaseVersionSchema = wireRole(
  z
    .string()
    .max(128)
    .regex(
      /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
    )
    // The updater's SemVer parser rejects core components above this limit.
    .refine(
      (version) =>
        version
          .replace(/[-+].*$/, '')
          .split('.')
          .every((part) => Number(part) <= Number.MAX_SAFE_INTEGER),
      { message: 'Release version components exceed the supported range.' }
    ),
  'write'
);

/** Response from `GET /api/feature-flags`. */
export const FeatureFlagsApiResponseSchema = z.object({
  flags: z.record(z.boolean()),
  configs: z.record(z.unknown()),
});

/**
 * Discovery is an optional transport optimization, not an identity requirement.
 * Null, missing, or malformed hints select the normal regional backend.
 */
export const PremRoutingDiscoverySchema = z.object({
  premBaseHostV2: HttpBaseHostSchema.optional().catch(undefined),
});

export const BackendTargetSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal(BackendTargetType.Global) }).strict(),
  z
    .object({
      type: z.literal(BackendTargetType.Prem),
      baseHost: HttpBaseHostSchema,
    })
    .strict(),
]);

export const DesktopDownloadFormatSchema = z.enum(['default', 'msix']);

export const UpdateOrganizationCreationDomainPolicyRequestSchema = z
  .object({
    blockOrganizationCreationForVerifiedDomains: z.boolean(),
  })
  .strict();

export const UpdateGitlabSelfHostedSettingsRequestSchema = z
  .object({
    requirePersonalConnection: z.boolean(),
  })
  .strip();

/**
 * GitHub's numeric ids, such as installation, account and repository ids, as
 * canonical decimal strings: positive, with no leading zeros.
 */
export const GithubNumericIdSchema = z.string().regex(/^[1-9]\d{0,19}$/);

/**
 * Detaches one GitHub App installation from the organization. The app stays
 * installed on GitHub.
 */
export const RemoveGithubInstallationRequestSchema = z
  .object({
    installationId: GithubNumericIdSchema,
  })
  .strip();

export const UpdateGithubAccountPolicyRequestSchema = z
  .object({
    /**
     * GitHub account ids to allow, each an attached installation's account
     * or an already allowed one; null allows any account.
     */
    allowedAccountIds: z
      .array(GithubNumericIdSchema)
      .max(GITHUB_ACCOUNT_POLICY_MAX_ALLOWED_ACCOUNTS)
      .nullable(),
    organizationAccountsOnly: z.boolean(),
    /**
     * Logins of GitHub accounts to allow as well, looked up on GitHub. Only
     * the server judges a login, refusing one GitHub could not have as an
     * unknown account. Needs an allowed list; a server that predates this
     * field ignores it, so a client checks the saved policy for the account.
     */
    addAllowedAccountLogins: z
      .array(z.string().trim().min(1).max(100))
      .max(GITHUB_ACCOUNT_POLICY_MAX_ADDED_LOGINS)
      .optional(),
    /**
     * The policy this update was made from, as org check reported it. A
     * server refuses (409) an update whose base no longer matches the
     * stored policy, so a stale page cannot undo a change saved since. A
     * server that predates this field ignores it.
     */
    basePolicy: z
      .object({
        allowedAccountIds: z
          .array(GithubNumericIdSchema)
          .max(GITHUB_ACCOUNT_POLICY_MAX_ALLOWED_ACCOUNTS)
          .nullable(),
        organizationAccountsOnly: z.boolean(),
      })
      .strip()
      .optional(),
  })
  .strip();

/**
 * Zod schemas for backend /api/debug endpoint
 */

/**
 * Schema for debug endpoint query parameters
 */
export const DebugRequestSchema = z.object({
  echo: z.string().optional(),
});

/**
 * Schema for debug endpoint response
 */
export const DebugResponseSchema = z.object({
  message: z.string(),
  timestamp: z.string(),
  echo: z.string().optional(),
});

/**
 * Schema for bug report upload request
 */
export const BugReportUploadRequestSchema = z.object({
  zipData: z.string(),
  metadata: z.object({
    sessionId: z.string().optional(),
    userComment: z.string().optional(),
    source: BugReportSourceSchema.optional(),
  }),
});

/**
 * Schema for bug report upload response
 */
export const BugReportUploadResponseSchema = z.object({
  bugReportId: z.string(),
  message: z.string(),
});

/** Response of `GET /api/health` on the Factory API, as the route writes it. */
export const GlobalHealthResponseWriteSchema = wireRole(
  z.object({
    status: z.literal('ok'),
    debugVersion: z
      .number()
      .int()
      .describe('Build marker for diagnostics; carries no other meaning'),
    timestamp: z.string().datetime().describe('Server time'),
    deploySha: z
      .string()
      .nullable()
      .describe(
        'Git commit the deployment was built from, or null outside a Vercel deployment'
      ),
    region: z
      .nativeEnum(FactoryRegion)
      .describe('Data-residency region this deployment serves'),
    clientIp: z
      .string()
      .nullable()
      .describe(
        'The `x-real-ip` header the request reached the deployment with, or null without one'
      ),
  }) satisfies z.ZodType<GlobalApiHealth, z.ZodTypeDef, unknown>,
  'write'
);

/**
 * Zod schemas for backend /api/integrations/oauth-client-ids endpoint
 */

/**
 * Schema for OAuth client IDs response
 */
export const OAuthClientIdsResponseSchema = z.object({
  github: z.string().optional(),
  gitlab: z.string().optional(),
  gitlabPersonal: z.string().optional(),
  bitbucket: z.string().optional(),
  azureDevOps: z.string().optional(),
  slack: z.string().optional(),
  linear: z.string().optional(),
  jira: z.string().optional(),
  notion: z.string().optional(),
  pagerduty: z.string().optional(),
});

/** Port of the loopback relay a client started for a loopback-only provider. */
export const OAuthLoopbackRedirectPortSchema = z
  .number()
  .int()
  .min(1024)
  .max(65535);

/** A client install's agent host ID; a UUID, which also bounds its length. */
export const OAuthAgentHostIdSchema = z.string().uuid();

/** Request body of POST /api/integrations/generate-oauth-state. */
export const GenerateOAuthStateRequestSchema = z.object({
  integration: z.nativeEnum(IntegrationType),
  origin: z.string(),
  /** Set by the Remote Delegations setup flow. */
  forDelegation: z.boolean().optional(),
  /**
   * One-popup GitHub connect. From GitHub personal: continue to the org App
   * installation when the user may install. From GitHub (the App install
   * alone, resuming an interrupted connect): report the result as a
   * GitHubConnectOutcome.
   */
  chainGitHubInstall: z.boolean().optional(),
  /** Desktop route the result deep-links back to. */
  returnPath: DesktopIntegrationReturnPathSchema.optional(),
  /**
   * Desktop starts: the web app origin the start page runs on, so the flow
   * ends in the browser on the same (regional) origin.
   */
  appOrigin: z.string().optional(),
  /** Required by providers with a `loopbackCallbackPath`; ignored otherwise. */
  loopbackRedirectPort: OAuthLoopbackRedirectPortSchema.optional(),
  /**
   * The desktop install's stable host ID, which providers that bind their
   * issued client to a host receive; ignored by other providers. Older
   * clients omit it, and the backend then uses one it keeps per person.
   */
  agentHostId: OAuthAgentHostIdSchema.optional(),
  /**
   * Slack only: authorize the signed-in Manager's own Slack user token for
   * creating the org's agent profile apps, instead of connecting Slack. An
   * older server would ignore it and connect Slack instead, so clients send
   * it only after a profile app response reports `slackManagerGrant.offered`.
   */
  slackManagerGrant: z.boolean().optional(),
});

/**
 * A trimmed HTTPS URL without credentials. Syntax is checked first, so a
 * malformed value reports only that it is not a URL, and the policy check
 * never constructs a URL that cannot be parsed.
 */
function httpsUrlWithoutCredentials(label: string) {
  return z
    .string()
    .trim()
    .superRefine((value, ctx) => {
      if (!URL.canParse(value)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${label} must be a valid URL`,
        });
        return;
      }
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.username || url.password) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${label} must use HTTPS and must not include credentials`,
        });
      }
    });
}

/**
 * Request body for configuring an organization Bitbucket Data Center OAuth
 * application before starting the authorization flow.
 */
export const BitbucketDataCenterSetupRequestSchema = z.object({
  domain: httpsUrlWithoutCredentials('Domain'),
  clientId: z.string().trim().min(1),
  clientSecret: z.string().trim().min(1),
});

/**
 * Request body for connecting an Azure DevOps Server collection with an
 * organization-owned personal access token.
 */
export const AzureDevOpsServerSetupRequestSchema = z.object({
  domain: httpsUrlWithoutCredentials('Collection URL'),
  pat: z.string().trim().min(1),
});

/** Empty success response for Azure DevOps Server setup. */
export const AzureDevOpsServerSetupResponseSchema = z.object({}).strict();

/**
 * Zod schemas for backend /api/desktop/version-check endpoint
 */

/**
 * Schema for desktop version check response
 */
export const MinimumVersionResponseSchema = z.object({
  minimumVersion: z.string(),
});

/**
 * Schema for the cookie consent region response. `country` is the ISO 3166-1
 * alpha-2 code from the edge geolocation header, absent when unknown.
 */
export const ConsentRegionResponseSchema = z.object({
  country: z.string().optional(),
});

/**
 * Schema for desktop latest version response
 */
export const DesktopLatestVersionResponseSchema = z.object({
  latestVersion: z.string(),
});

/**
 * Schema for daemon version check response
 */
export const DaemonVersionResponseSchema = z.object({
  latestVersion: z.string(),
});

/**
 * Response returned after transcribing a voice dictation audio upload.
 */
export const AudioTranscriptionResponseSchema = z
  .object({
    text: z.string(),
    isEmpty: z.boolean(),
  })
  .strict();

/**
 * `AutomationSyncRequest.reportsFieldPresence` on a POST /api/automations/sync
 * body. The body itself is not schema-validated, so the marker is parsed on its
 * own before it is allowed to unlock a durable-field overwrite. A literal `true`
 * is the only accepted value: every other value (a truthy non-boolean, a
 * missing key, a malformed body) fails the parse, which is what keeps the sync
 * route's tag handling fail-closed for senders that cannot express absence.
 */
export const AutomationSyncFieldPresenceMarkerSchema = z.literal(true);

/** `AutomationSyncRequest.appliesPlatformResumes`; only a literal `true` counts. */
export const AutomationSyncPlatformResumeMarkerSchema = wireRole(
  z.literal(true),
  'read'
);

/** Per-copy evidence of an organization pause, absent on older daemons. */
export const AutomationSyncOrganizationPauseEpochSchema = wireRole(
  z.string().optional(),
  'read'
);

/** Pause receipts returned by sync, absent on older backends. */
export const AutomationSyncOrganizationPauseEpochsSchema = wireRole(
  z.record(z.string()).optional(),
  'read'
);

/**
 * One synced file of an automation (a memory file, a skill's supporting
 * file) as the daemon uploads it: what the server reads off a sync body (a
 * writer's schema, `wireRole`).
 */
export const AutomationSyncFileEntrySchema = wireRole(
  z.object({
    /** URL-safe encoding (encodeURIComponent) of the path relative to its root dir. */
    fileId: z.string().min(1),
    content: z.string().optional(),
    contentSynced: z.boolean(),
    /**
     * Opaque change detector the backend compares to skip unchanged docs. A
     * sha256 hex of the raw bytes when the file was read (whether or not its
     * `content` fit the daemon's budget and is present); derived from size and
     * mtime for files too large to read. The backend pairs it with
     * `contentSynced`: unchanged bytes arriving without content leave a
     * content-bearing mirror doc alone, and unchanged bytes arriving with
     * content fill in a doc that only had metadata.
     */
    fingerprint: z.string(),
    sizeBytes: z.number().int().nonnegative(),
    /** File mtime, unix ms. */
    updatedAt: z.number(),
  }),
  'write'
);

/**
 * `AutomationSyncRequest.snapshot`, the full-discovery marker a sync may
 * tombstone from. Deletion-critical, so it is validated whole before any
 * sweep decision branches on it: ids are bounded non-empty strings because
 * anything else can never match a stored id and would read as "nothing
 * exists on this host".
 */
export const AutomationSyncSnapshotMarkerSchema = z.object({
  hostId: z.string().min(1).max(128),
  automationIds: z.array(z.string().min(1).max(128)),
});

/**
 * The verdict on one automation's target session in a sync answer.
 * `disabled`: shared-session delivery is turned off for the organization,
 * so the daemon skips the run locally, without loading the session or
 * reporting it. A status a later server adds reads as `unavailable`, which
 * fails closed instead of rejecting the whole answer or state file.
 */
export const AutomationSyncTargetSessionSchema = z.object({
  targetSessionId: z.string(),
  status: z.enum(['confirmed', 'unavailable', 'disabled']).catch('unavailable'),
});

/**
 * The daemon's reader for a POST /api/automations/sync answer
 * (`AutomationSyncResponse`) from a customer deployment, whose server
 * version the daemon does not control: only the fields the daemon reads,
 * with the ones older servers omit optional. Lists and the target-session
 * map are read entry by entry, so an entry the daemon cannot read is
 * skipped instead of failing the whole answer. Prem's route keeps its own
 * strict schema for the answer it writes.
 */
export const AutomationSyncResponseSchema = z.object({
  synced: z.number(),
  collisions: readableListSchema(z.string()),
  deleted: readableListSchema(z.string()).optional(),
  skipped: readableListSchema(z.string()).optional(),
  adopted: readableListSchema(
    z.object({ reportedId: z.string(), canonicalId: z.string() })
  ).optional(),
  paused: readableListSchema(z.string()).optional(),
  resumed: readableListSchema(z.string()).optional(),
  ownedByAnotherHost: readableListSchema(z.string()).optional(),
  oversized: readableListSchema(z.string()).optional(),
  chainSources: readableListSchema(z.string()).optional(),
  targetSessions: z
    .record(z.unknown())
    .transform((entries) =>
      Object.fromEntries(
        Object.entries(entries).flatMap(
          ([automationId, value]): [
            string,
            z.output<typeof AutomationSyncTargetSessionSchema>,
          ][] => {
            const parsed = AutomationSyncTargetSessionSchema.safeParse(value);
            return parsed.success ? [[automationId, parsed.data]] : [];
          }
        )
      )
    )
    .optional(),
});

/**
 * `AutomationSyncContent.daemonOwnedMemoryFiles` on a POST /api/automations/sync
 * body: the files the daemon itself writes. The body itself is not
 * schema-validated, so the list is parsed on its own before the route merges
 * it into the mirror: a malformed entry holds back its automation without
 * failing the batch or counting that automation as synced. Unknown keys
 * are stripped, not refused (docs/api-compatibility.md).
 */
export const AutomationSyncDaemonOwnedMemoryFilesSchema = wireRole(
  z.array(AutomationSyncFileEntrySchema),
  'write'
);

/**
 * Optional body for POST /api/automations/[automationId]/fork. Older clients
 * POST with no body at all; routes must only validate a body that is present.
 */
export const ForkAutomationRequestSchema = z
  .object({
    /**
     * Computer the forked automation should run on, mirroring
     * `CreateAutomationRequest.computerId` semantics: a BYOM computer (a user
     * machine running its own daemon) keeps a scheduled fork local-class, and
     * a droid computer makes it remote-class. Chained, Slack, and webhook
     * forks have no on-disk form, so they are remote-class on any computer
     * (BYOM runs go over the relay) and need a computer or an environment.
     * Omitted when a scheduled fork targets the forking machine and that
     * machine is not registered as a computer.
     */
    computerId: z.string().trim().min(1).max(128).optional(),
    /**
     * Execution template the forked automation provisions a fresh Computer
     * from on every run, mirroring `CreateAutomationRequest.executionTemplateId`.
     * Mutually exclusive with `computerId`; a template fork is always
     * remote-class and never scaffolded onto a persistent machine.
     */
    executionTemplateId: z.string().trim().min(1).max(128).optional(),
    environmentId: z.string().trim().min(1).max(128).optional(),
    /**
     * Service account a template fork runs as. Only meaningful with
     * `executionTemplateId`: a computer fork's run identity is the target
     * computer's owner, so the client never names it there.
     */
    serviceAccountId: z.string().trim().min(1).max(128).optional(),
    /**
     * When true the client owns file scaffolding (it holds a live connection
     * to the target's daemon and calls its fork RPC directly), so the route
     * must not push a scaffold to the computer. Mirrors
     * `CreateAutomationRequest.deferScaffold`.
     */
    deferScaffold: z.boolean().optional(),
    /**
     * Record-level visibility of the fork, mirroring
     * `CreateAutomationRequest.privacyLevel` (absent = private). The client
     * decides this; the route never derives it from the target computer.
     */
    privacyLevel: z.nativeEnum(AutomationPrivacyLevel).optional(),
  })
  .strip()
  .transform(({ executionTemplateId, ...request }, context) => {
    const aliases = SandboxEnvironmentSelectorAliasConstraintSchema.safeParse({
      canonical: request.environmentId,
      legacy: executionTemplateId,
    });
    if (!aliases.success)
      for (const issue of aliases.error.issues) context.addIssue(issue);
    const environmentId =
      request.environmentId !== undefined
        ? request.environmentId
        : executionTemplateId;
    return {
      ...request,
      ...(environmentId !== undefined ? { environmentId } : {}),
    };
  })
  .superRefine((body, ctx) => {
    if (body.computerId && body.environmentId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'A fork can target either a computer or an environment, not both.',
        path: ['environmentId'],
      });
    }
    if (body.serviceAccountId && !body.environmentId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'serviceAccountId is only accepted together with environmentId.',
        path: ['serviceAccountId'],
      });
    }
  });

/**
 * Public row of GET /api/integrations/slack/channels. Deliberately narrower
 * than the backend's internal `SlackChannel` record: clients only need the
 * identity and the two flags that decide whether a channel can be picked.
 */
export const SlackChannelListItemSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  is_private: z.boolean().optional().catch(undefined),
  is_archived: z.boolean().optional().catch(undefined),
});

/** Response of GET /api/integrations/:provider/credential. */
export const ModelProviderCredentialLeaseResponseSchema = z.object({
  accessToken: z.string(),
  /** Epoch milliseconds at which the provider stops accepting `accessToken`. */
  expiresAt: z.number(),
  /**
   * Provider team the person chose to bill requests to (a Vercel team slug or
   * ID), for providers whose tokens must name one. Absent when none is set.
   */
  team: z.string().optional(),
});

/** Body of PUT /api/integrations/:provider/team. An empty `team` clears it. */
export const UpdateModelProviderTeamRequestSchema = z.object({
  team: z
    .string()
    .trim()
    .max(MODEL_PROVIDER_TEAM_MAX_LENGTH)
    .refine((team) => team === '' || MODEL_PROVIDER_TEAM_PATTERN.test(team), {
      message: 'Enter a team slug or ID using letters, numbers, - or _',
    }),
  /** How settings show the team, when it was picked from the provider's list. */
  teamName: z
    .string()
    .trim()
    .max(MODEL_PROVIDER_TEAM_NAME_MAX_LENGTH)
    .optional(),
});

/** Response of GET /api/integrations/model-providers. */
export const ConnectedModelProvidersResponseSchema = z.object({
  /** Providers the caller can lease from; clients ignore ones they do not know. */
  connections: z.array(
    z.object({
      provider: z.string(),
      /**
       * Upstream model ids the connected account can use now, sent only when
       * the request sets `includeAvailableModels=true` and the provider
       * listed them. Absent means unknown, so clients offer every model they
       * can route to the provider.
       */
      availableModels: z.array(z.string()).optional(),
      /**
       * Set alongside `availableModels` when the provider reports the
       * account can run none of them now. Clients that do not know the
       * value ignore it.
       */
      accountIssue: z
        .nativeEnum(ModelProviderAccountIssue)
        .optional()
        .catch(undefined),
    })
  ),
  /**
   * False when the caller's credential can never lease (a service account,
   * or a sandbox, delegation, or verifier key), so an empty list says nothing
   * about the user's connections. Absent from older backends.
   */
  canLease: z.boolean().optional(),
});

/** Response of GET /api/integrations/slack/channels. */
export const SlackChannelsResponseSchema = z.object({
  /** Channels the org's Slack app has joined, sorted by name. */
  channels: z.array(SlackChannelListItemSchema),
  /**
   * Mention name of the org's Slack app without the leading `@`, so clients
   * can tell users to `/invite @<botMentionName>` in missing channels. Absent
   * from backends that predate the field.
   */
  botMentionName: z.string().optional(),
});

/** Body of POST /api/integrations/slack/message-previews. */
export const SlackMessagePreviewsRequestSchema = z.object({
  urls: z
    .array(z.string().url().max(SLACK_MESSAGE_PREVIEW_URL_MAX_LENGTH))
    .max(SLACK_MESSAGE_PREVIEWS_MAX_URLS),
});

const SlackMessagePreviewSchema = z.object({
  /** The link exactly as the request named it. */
  url: z.string(),
  /** Who wrote the message, as Slack names them. */
  authorName: z.string().optional(),
  /** The channel's name without the leading `#`. */
  channelName: z.string().optional(),
  /** The start of the message as a person reads it, mentions named. */
  text: z.string().optional(),
  /** ISO 8601 time the message was posted. */
  postedAt: z.string().optional(),
});

/**
 * Response of POST /api/integrations/slack/message-previews. A link the org's
 * Slack app cannot read, or that names a conversation the caller may not see
 * in Slack, comes back in `unavailableUrls`, never as an error.
 */
export const SlackMessagePreviewsResponseSchema = z.object({
  /** A preview this client cannot read is dropped; the others still show. */
  previews: z.preprocess(
    (value) =>
      Array.isArray(value)
        ? value.filter(
            (entry) => SlackMessagePreviewSchema.safeParse(entry).success
          )
        : value,
    z.array(SlackMessagePreviewSchema)
  ),
  unavailableUrls: z.array(z.string()),
});

/**
 * A provider whose access check failed while
 * `GET /api/integrations/scm/repositories` was answered, so the repositories
 * the caller can open there are missing from the list.
 */
export const ScmDegradedIntegrationSchema = z.object({
  /** An `IntegrationType` value, read as a string so one a later server adds is kept. */
  integration: z.string(),
  /**
   * Hostname of the provider or self-hosted instance, such as `gitlab.com`,
   * never a URL. Empty when the server could not tell which instance failed.
   */
  host: z.string(),
  /**
   * `timed_out` when the check ran out of time, `unavailable` for any other
   * failure. A reason a later server adds reads as `unavailable`; an entry
   * whose reason is not a string cannot be read.
   */
  reason: z
    .string()
    .pipe(z.enum(['timed_out', 'unavailable']).catch('unavailable')),
});

/**
 * Response of `GET /api/integrations/scm/repositories?includeDegraded=true`.
 * Without the parameter, and from a server that does not know it, the
 * response is the bare `FactoryRepository[]`.
 */
export const ScmRepositoriesWithDegradedResponseSchema = z.object({
  /** Passed through as sent: the catalog entries have no runtime schema. */
  repositories: z.array(z.custom<FactoryRepository>()),
  /**
   * Empty when every check answered. An entry this client cannot read is
   * skipped; the others still show.
   */
  degradedIntegrations: readableListSchema(ScmDegradedIntegrationSchema),
});

/** Body an E2B setup step sends with its build token. Unknown keys are stripped. */
export const E2BBuildSecretResolutionRequestSchema = z.object({
  organizationId: z.string().min(1).max(128),
  secretId: z.string().min(1).max(1_024),
});
