import z from 'zod';

import {
  BugReportSourceSchema,
  wireRole,
} from '@factory/droid-sdk-core/protocol/shared';

import { BackendTargetType } from './enums';
import { AutomationPrivacyLevel } from '../../automations/enums';
import { IntegrationType } from '../../integrations/enums';
import { GitHubConnectReturnPathSchema } from '../../integrations/schemas';
import { HttpBaseHostSchema } from '../../shared/schemas';
import { SandboxEnvironmentSelectorAliasConstraintSchema } from '../v0/environments/schemas';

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

/**
 * Zod schemas for backend /api/workspaces/[workspaceId]/sandbox/create endpoint
 */

/**
 * Schema for sandbox creation response
 */
export const CreateSandboxFromWorkspaceResponseSchema = z.object({
  sandboxId: z.string(),
});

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
  /** Desktop route the GitHub connect result deep-links back to. */
  returnPath: GitHubConnectReturnPathSchema.optional(),
});

/**
 * Request body for configuring an organization Bitbucket Data Center OAuth
 * application before starting the authorization flow.
 */
export const BitbucketDataCenterSetupRequestSchema = z
  .object({
    domain: z
      .string()
      .trim()
      .url()
      .refine((value) => {
        const url = new URL(value);
        return (
          (url.protocol === 'http:' || url.protocol === 'https:') &&
          !url.username &&
          !url.password
        );
      }, 'Domain must use HTTP or HTTPS and must not include credentials'),
    clientId: z.string().trim().min(1),
    clientSecret: z.string().trim().min(1),
  })
  .strict();

/**
 * Request body for connecting an Azure DevOps Server collection with an
 * organization-owned personal access token.
 */
export const AzureDevOpsServerSetupRequestSchema = z
  .object({
    domain: z
      .string()
      .trim()
      .url()
      .refine((value) => {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password;
      }, 'Collection URL must use HTTPS and must not include credentials'),
    pat: z.string().trim().min(1),
  })
  .strict();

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
 * A response list that keeps every item it can read and skips the rest, so
 * one item from a newer server never fails the whole response.
 */
function readableListSchema<Item extends z.ZodTypeAny>(item: Item) {
  return z.array(z.unknown()).transform((values): z.output<Item>[] =>
    values.flatMap((value) => {
      const parsed = item.safeParse(value);
      return parsed.success ? [parsed.data] : [];
    })
  );
}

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
 * Optional body for POST /api/automations/[automationId]/fork. Older clients
 * POST with no body at all; routes must only validate a body that is present.
 */
export const ForkAutomationRequestSchema = z
  .object({
    /**
     * Computer the forked automation should run on, mirroring
     * `CreateAutomationRequest.computerId` semantics: a BYOM computer (a user
     * machine running its own daemon) keeps the fork local-class, a droid
     * computer makes it remote-class. Omitted when the fork targets the
     * forking machine and that machine is not registered as a computer.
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
  is_private: z.boolean().optional(),
  is_archived: z.boolean().optional(),
});

/** Response of GET /api/integrations/:provider/credential. */
export const ModelProviderCredentialLeaseResponseSchema = z.object({
  accessToken: z.string(),
  /** Epoch milliseconds at which the provider stops accepting `accessToken`. */
  expiresAt: z.number(),
});

/** Response of GET /api/integrations/model-providers. */
export const ConnectedModelProvidersResponseSchema = z.object({
  /** Providers the caller can lease from; clients ignore ones they do not know. */
  connections: z.array(z.object({ provider: z.string() })),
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
