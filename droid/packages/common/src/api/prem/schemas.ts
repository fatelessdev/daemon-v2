import { z } from 'zod';

import {
  SessionSearchDocKind,
  DaemonSearchSessionsResultSchema,
  MachineType,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  ApiProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  GoogleChatSpaceTypeSchema,
  MicrosoftTeamsConversationTypeSchema,
  MissionV2SessionKind,
  SESSION_ARTIFACTS_MAX,
  MISSION_V2_SESSION_TAG,
  MissionV2SessionTagPointerSchema,
  isMissionPointerConsistentWithSession,
  SessionArtifactSchema,
  SessionArtifactsSchema,
  SessionWorktreeMetadataSchema,
  SessionPlatform,
  SessionSourceSchema,
  SessionTagSchema,
} from '@factory/droid-sdk-core/protocol/session';
import {
  DocCommentThreadRefSchema,
  DocumentBlockSchema,
  FactoryDroidMessageSchema,
  ImageBlockSchema,
  MessageReactionSchema,
  MessageRole,
  MessageRoleNoSystem,
  RedactedThinkingBlockSchema,
  TextBlockSchema,
  ThinkingBlockSchema,
  ToolResultContentSchema,
  ToolResultSchema,
  ToolUseSchema,
  WORK_UPDATE_SENDER_KIND,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  filterInvalidArrayEntries,
  isPostgresText,
  readableListSchema,
  tolerantPinnedOptional,
} from '@factory/droid-sdk-core/protocol/shared';

import { DeploymentEnv } from '../../environment/enums';
import { ApiKeyExpiresAtSchema } from '../../factoryApiKeys/schemas';
import { WorkosMembershipRole } from '../../organization/enums';
import {
  DroidExecutionStatus,
  FactoryMissionArtifactMetadataSchema,
  MachineConnectionType,
  MESSAGE_ID_MAX_LENGTH,
  MESSAGE_ID_WRITE_MAX_LENGTH,
  MissionAgentAttentionSchema,
  ROOT_MESSAGE_ID,
  MIN_SESSION_SEARCH_QUERY_LENGTH,
  SessionCreatedLocation,
  SessionPrivacyLevel,
  SessionUsageSummarySchema,
  TranscriptMessageIdSchema,
} from '../../session';
import { SessionSettingsSchema } from '../../session/settings';
import {
  BULK_SESSION_MAX_PER_REQUEST,
  BulkArchiveRequestSchema,
  BulkArchiveResponseSchema,
  BulkPreviewResponseSchema,
  FactoryDroidSessionListItemSchema,
  FactoryDroidSessionSchema,
  PaginatedSessionListResponseSchema,
  PaginatedSessionsResponseSchema,
  SessionPaginationSchema,
} from '../../sessionV2';
import { EffectivePool } from '../../usage/enums';
import { UpdateSessionMissionSyncMode } from '../backend/enums';
import { DecisionModelId } from '../decision-models/enums';
import { PrincipalKindSchema } from '../service-accounts/schemas';
import {
  BulkSessionFilterSchema,
  DEFAULT_SESSIONS_INITIAL_LIMIT,
  MAX_SESSION_ARCHIVE_STATE_IDS,
  MAX_SESSION_LIST_ITEMS_BY_IDS,
  MAX_SESSIONS_PAGE_SIZE,
  SESSION_TITLE_MAX_LENGTH,
  SessionFilterParamsSchema,
  SessionSidebarKind,
  SessionsTableTypeFilter,
  sessionMetadataTimestampSchema,
} from '../sessions';
import { RequestExecutionMode } from '../shared/enums';
import { PaginationMetaSchema } from '../v0/pagination/schemas';
import {
  CLOUD_SYNC_CURSOR_MAX_LENGTH,
  CLOUD_SYNC_BATCH_MAX_MESSAGES,
  CLOUD_SYNC_BATCH_MAX_MESSAGES_PER_OPERATION,
  CLOUD_SYNC_BATCH_MAX_OPERATIONS,
  CLOUD_SYNC_MESSAGE_REACTIONS_MAX,
  CLOUD_SYNC_SESSION_METADATA_MAX_TAGS,
  CLOUD_SYNC_SESSION_METADATA_MAX_TAGS_BYTES,
  CLOUD_SYNC_SESSION_READ_MAX_MESSAGES,
  CLOUD_SYNC_SESSION_TAG_METADATA_VALUE_MAX_LENGTH,
  POSTGRES_TEXT_MESSAGE,
  PREM_AUTH_ENDPOINT_PATHS,
  PREM_FEDERATED_AUTH_PROTOCOL_VERSION,
  USER_PREFERENCES_REQUEST_MAX_BYTES,
  USER_PREFERENCES_SCHEMA_VERSION,
} from './constants';
import {
  CloudSessionSearchCoverageReason,
  CloudSessionSemanticSearchStatus,
  CloudSyncBatchOperationStatus,
  CloudSyncBatchOperationType,
  PremDeploymentMode,
  PremUserAuthProvider,
} from './enums';
import { SessionTitleSchema } from './session-title.schemas';

const PREM_ID_MAX_LENGTH = 128;
const CLOUD_SYNC_QUERY_MAX_LENGTH = 500;
const CLOUD_SYNC_SEARCH_MAX_SESSIONS = 100;
const CLOUD_SYNC_SEARCH_MAX_HITS_PER_SESSION = 20;
const CLOUD_SYNC_SEARCH_MAX_CONTEXT_CHARS = 1000;
const CLOUD_SYNC_SEARCH_DEFAULT_SESSIONS = 50;
const CLOUD_SYNC_SEARCH_DEFAULT_HITS_PER_SESSION = 3;
const CLOUD_SYNC_SEARCH_DEFAULT_CONTEXT_CHARS = 80;
const PREM_AUTH_TOKEN_MAX_LENGTH = 32_768;
const USER_PREFERENCES_MODEL_ID_MAX_LENGTH = 512;
const USER_PREFERENCES_COMPACTION_TOKEN_LIMIT_MAX = 2_000_000;
const USER_PREFERENCES_TIMEOUT_MS_MAX = 2_147_483_647;
const USER_PREFERENCES_MODEL_MAP_MAX_ENTRIES = 256;

export const OrganizationHomeStateResponseSchema = z.object({
  organizationId: z.string(),
  eligible: z.boolean(),
  actions: z.array(z.string()),
});

/** Hosted-compatible work-item mutation; null explicitly clears the link. */
export const CloudSyncUpdateWorkItemRequestSchema = z
  .object({ workItemUrl: z.string().nullable() })
  .strict();

/** Canonical URL persisted by a successful work-item mutation. */
export const CloudSyncUpdateWorkItemResponseSchema = z
  .object({
    success: z.literal(true),
    linkedWorkItemUrl: z.string().nullable(),
  })
  .strict();

/** Runtime contracts shared by Prem and hosted Cloud Sync. */

/**
 * Chat- or image-model form of a Prem usage admission request. Image models
 * are admitted like chat models, under their own id space.
 */
export const PremChatUsageRequestSchema = z
  .object({
    // May be a runtime launch id, which only the reader's live registry can
    // tell from an unknown id, so the route resolves it.
    modelId: z.string().min(1),
    reasoningEffort: z.nativeEnum(ReasoningEffort),
  })
  .strict();

/**
 * Metadata-only managed admission request sent from Prem to global, for a
 * chat model or a decision model. Discriminated so validation errors name
 * the invalid field; a plain union reports only "Invalid input".
 */
export const PremCheckUsageRequestSchema = z.discriminatedUnion(
  'decisionModelId',
  [
    PremChatUsageRequestSchema.extend({ decisionModelId: z.undefined() }),
    z.object({ decisionModelId: z.nativeEnum(DecisionModelId) }).strict(),
  ]
);

/** Global's billing-pool decision after enforcing the caller's usage limits. */
export const PremCheckUsageResponseSchema = z.object({
  effectivePool: z.nativeEnum(EffectivePool),
});

/** Health response returned by the Factory global API. */
export const GlobalApiHealthSchema = z
  .object({
    status: z.string(),
    debugVersion: z.number(),
    timestamp: z.string(),
    deploySha: z.string().nullable(),
    region: z.string(),
    clientIp: z.string().nullable(),
  })
  .passthrough();

/** Default Credits source, independent of health and other deployment features. */
export const PremCreditsConfigSchema = z
  .object({ defaultToPostgres: z.boolean() })
  .strict();

/** Query of the Prem health endpoint. `error` and `silence` are diagnostic controls. */
export const HealthQuerySchema = z.object({
  error: z
    .enum(['400', '500'])
    .optional()
    .describe(
      'Diagnostic control: answers this error status, to verify error tracking.'
    ),
  silence: z
    .enum(['true', 'false'])
    .optional()
    .describe(
      'Diagnostic control: with `error=500`, logs the error and answers the normal health response.'
    ),
  providerConfiguration: z
    .string()
    .optional()
    .describe(
      'On Factory Private, a provider configuration revision whose availability the response reports.'
    ),
});

/** Full diagnostic response returned by the Prem health endpoint. */
export const HealthResponseSchema = z.object({
  timestamp: z.string(),
  version: z.string(),
  deploySha: z.string().nullable(),
  env: z.nativeEnum(DeploymentEnv),
  deploymentMode: z.nativeEnum(PremDeploymentMode),
  database: z.enum(['connected', 'disconnected']),
  // The global API health payload is owned independently. Keep legacy
  // fields compatible when supplied, but Prem now reports an empty object
  // without probing the global API.
  globalApi: GlobalApiHealthSchema.partial(),
  // The configured global API origin (GLOBAL_API_URL env var), surfaced for
  // deployment identification without probing the global API.
  globalHost: z.string(),
  clientIp: z.string().optional(),
  traceId: z.string().optional(),
  spanId: z.string().optional(),
  providerConfiguration: z
    .object({
      revision: z.string().uuid().optional(),
      available: z.boolean(),
    })
    .optional(),
  // Present only when an ingress CA bundle is configured: whether Prem can
  // load it for the managed computers it provisions.
  ingressTrust: z.object({ available: z.boolean() }).optional(),
  // The managed-settings document version this build understands. The
  // release floor check rejects an alias whose owner reports no document
  // version or one below the required minimum.
  managedSettingsDocument: z.number().optional(),
});

export const premIdSchema = z.string().min(1).max(PREM_ID_MAX_LENGTH);
const premAuthTokenSchema = z.string().min(1).max(PREM_AUTH_TOKEN_MAX_LENGTH);
const premAuthUuidSchema = z.string().uuid();
const premAuthEpochMillisecondsSchema = z
  .number()
  .finite()
  .int()
  .positive()
  .max(8_640_000_000_000_000);
const premFederatedAuthProtocolVersionSchema = z.literal(
  PREM_FEDERATED_AUTH_PROTOCOL_VERSION
);

/** Client responses strip additive fields; request schemas remain strict. */
/** Organization access embedded in Prem identity and access-token contracts. */
export const PremOrganizationGrantSchema = z
  .object({
    organizationId: premIdSchema,
    rootOrganizationId: premIdSchema,
    role: z.nativeEnum(WorkosMembershipRole),
    // Display metadata is additive and never embedded in access JWT claims.
    name: z.string().optional(),
    fullName: z.string().optional(),
  })
  .strip();

/** Current human identity and organization grants returned by Prem. */
export const PremWhoamiResponseSchema = z
  .object({
    activeOrganization: PremOrganizationGrantSchema.optional(),
    /** Missing on older Private servers; never grants access when absent. */
    canReadUsers: z.boolean().optional(),
    /** Missing on Private servers without the Groups routes; never grants access when absent. */
    canManageDirectoryGroups: z.boolean().optional(),
    /**
     * The deployment's `PREM_HIDE_API_KEY_LAST_USED` kill switch, reported so
     * customer-hosted clients hide the API-key last-use area alongside the
     * key-list responses that omit `lastAuthenticatedAt`. Missing on older
     * Private servers, whose lists always show the timestamp.
     */
    hideApiKeyLastUsed: z.boolean().optional(),
    /** IdP-asserted email, when the ID token carried one. */
    email: z.string().optional(),
    idpIssuer: z.string().url(),
    kind: z.literal(PrincipalKindSchema.enum.human),
    /**
     * IdP-asserted display name, when the ID token carried one. Present only on
     * exchange and refresh identities: the Prem access token does not embed it,
     * so the whoami endpoint omits it.
     */
    name: z.string().optional(),
    organizationGrants: z.array(PremOrganizationGrantSchema).min(1),
    protocolVersion: premFederatedAuthProtocolVersionSchema,
    /**
     * Integration types whose SCM routes this deployment serves, reported only
     * by WHOAMI. Plain strings, so a provider unknown to this reader still
     * parses. Missing on older Private servers, which serve
     * `PREM_LEGACY_SCM_INTEGRATIONS`.
     */
    scmIntegrations: z.array(z.string()).optional(),
    sessionId: premAuthUuidSchema,
    userId: premIdSchema,
  })
  .strip();

/**
 * A live native API-key identity snapshot, not a session or an offline grant.
 * Readers tolerate future discriminants; callers must check supported semantics.
 */
export const PremApiKeyVerificationResponseSchema = z.object({
  version: z.number(),
  authority: z.string(),
  authType: z.string(),
  principal: z.object({
    kind: z.string(),
    id: z.string(),
    displayName: z.string(),
    email: z.string(),
    role: z.string().optional(),
    issuer: z.string().optional(),
  }),
  organization: z.object({
    organizationId: z.string(),
    rootOrganizationId: z.string(),
    name: z.string(),
  }),
  apiKey: z.object({
    id: z.string(),
    expiresAt: z
      .number()
      .optional()
      .describe('Unix timestamp, in milliseconds, when the API key expires.'),
  }),
  capabilities: z.object({ canManageServiceAccounts: z.boolean() }),
});

export const CreatePersonalApiKeyRequestSchema = z.object({
  name: z.string().trim().min(1).max(128),
  expiresAt: ApiKeyExpiresAtSchema,
});

export const CreatedPersonalApiKeySchema = z.object({
  id: z.string(),
  value: z.string(),
  fingerprint: z.string(),
  name: z.string(),
  /** Epoch-ms expiry the key was stored with, including one the org's lifetime cap supplied. */
  expiresAt: z.number().optional(),
});

export const PersonalApiKeyListSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    fingerprint: z.string(),
    createdAt: z.number(),
    expiresAt: z.number().optional(),
    isRevoked: z.boolean(),
    revokedAt: z.number().optional(),
    /**
     * Epoch milliseconds of the most recent observed successful validation of
     * this key's credential. Absent on keys never observed since tracking
     * began: absent means unknown, not never used.
     */
    lastAuthenticatedAt: z.number().optional(),
    /**
     * Creation-context marker: true only when this key was minted by a
     * tracking-enabled backend on a selected personal or service-account
     * path. Absent on legacy rows and keys with unknown history - it is
     * creation context, not tracking capability.
     */
    createdWithAuthTracking: z.boolean().optional(),
  })
);

export const DeletePersonalApiKeyRequestSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{32}$/),
});

export const OrganizationPersonalApiKeyListSchema = readableListSchema(
  PersonalApiKeyListSchema.element.extend({
    ownerId: z.string(),
    ownerIssuer: z.string().optional(),
    ownerEmail: z.string().optional(),
    ownerRole: z.string().optional(),
  })
);

export const DeletedPersonalApiKeySchema = z.object({
  id: z.string(),
  deleted: z.boolean(),
});

const premAuthEndpointsSchema = z
  .object({
    exchange: z.literal(PREM_AUTH_ENDPOINT_PATHS.exchange),
    logout: z.literal(PREM_AUTH_ENDPOINT_PATHS.logout),
    refresh: z.literal(PREM_AUTH_ENDPOINT_PATHS.refresh),
    whoami: z.literal(PREM_AUTH_ENDPOINT_PATHS.whoami),
  })
  .strip();

/** Public, non-secret authentication metadata exposed by Prem. */
export const PremAuthConfigSchema = z.discriminatedUnion('provider', [
  z
    .object({
      protocolVersion: premFederatedAuthProtocolVersionSchema,
      provider: z.literal(PremUserAuthProvider.GlobalBackend),
    })
    .strip(),
  z
    .object({
      clientId: z.string().min(1),
      deviceAuthorizationEndpoint: z.string().url(),
      endpoints: premAuthEndpointsSchema,
      protocolVersion: premFederatedAuthProtocolVersionSchema,
      provider: z.literal(PremUserAuthProvider.Oidc),
      scopes: z.array(z.string().min(1)).min(1),
      tokenEndpoint: z.string().url(),
    })
    .strip(),
]);

/** Exchanges a device-authorization ID token for Prem credentials. */
export const PremAuthExchangeRequestSchema = z
  .object({
    idToken: premAuthTokenSchema,
  })
  .strict();

const premAuthCredentialResponseFields = {
  accessToken: premAuthTokenSchema,
  accessTokenExpiresAt: premAuthEpochMillisecondsSchema.describe(
    'Unix timestamp, in milliseconds, when the access token expires.'
  ),
  identity: PremWhoamiResponseSchema,
  protocolVersion: premFederatedAuthProtocolVersionSchema,
  refreshToken: premAuthTokenSchema,
  sessionExpiresAt: premAuthEpochMillisecondsSchema.describe(
    'Unix timestamp, in milliseconds, when the refresh session expires.'
  ),
  tokenType: z.literal('Bearer'),
};

/** Prem credentials minted after a successful ID-token exchange. */
export const PremAuthExchangeResponseSchema = z
  .object(premAuthCredentialResponseFields)
  .strip();

/** Rotates a Prem refresh token into a fresh credential pair. */
export const PremAuthRefreshRequestSchema = z
  .object({
    refreshToken: premAuthTokenSchema,
  })
  .strict();

/** Fresh Prem credentials returned by refresh-token rotation. */
export const PremAuthRefreshResponseSchema = z
  .object(premAuthCredentialResponseFields)
  .strip();

/** Empty body for revoking the session identified by the Prem access JWT. */
export const PremAuthLogoutRequestSchema = z.object({}).strict();

/** Acknowledgement returned after a Prem session is revoked. */
export const PremAuthLogoutResponseSchema = z
  .object({
    protocolVersion: premFederatedAuthProtocolVersionSchema,
    success: z.literal(true),
  })
  .strip();

/** Path parameter used by every session-scoped Cloud Sync endpoint. */
export const CloudSyncSessionIdSchema = z.string().uuid();
// Public query validators must return strings: next-rest-framework rewrites
// the URL from their output before invoking the handler.
export const CloudSyncSessionIdsQuerySchema = z
  .string()
  .min(1)
  .max(MAX_SESSION_LIST_ITEMS_BY_IDS * 37 - 1)
  .refine((value) => {
    const ids = value.split(',');
    return (
      ids.length <= MAX_SESSION_LIST_ITEMS_BY_IDS &&
      ids.every((id) => CloudSyncSessionIdSchema.safeParse(id).success)
    );
  }, 'Must contain 1 to 100 comma-separated UUIDs without whitespace');
const cloudSyncUuidSchema = CloudSyncSessionIdSchema;
const finiteEpochMillisecondsSchema = z
  .number()
  .finite()
  .int()
  .nonnegative()
  .max(8_640_000_000_000_000);
/**
 * Epoch milliseconds carrying Postgres's microsecond precision as a fraction.
 * `timestamptz` stores microseconds but the pg driver's Date conversion
 * truncates to whole milliseconds, so tuple cursors built from truncated
 * values can skip rows created inside the same millisecond (automation
 * dispatch bursts). Values stay far below 2^53, so the fraction is exact.
 */
export const finiteEpochPreciseMillisecondsSchema = z
  .number()
  .finite()
  .nonnegative()
  .max(8_640_000_000_000_000);
const optionalQueryBooleanSchema = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true')
  .or(z.boolean());

/**
 * Opaque cursor envelope. The server owns its payload and encoding; callers
 * may only retain and replay this bounded token.
 */
export const CloudSyncCursorSchema = z
  .string()
  .min(1)
  .max(CLOUD_SYNC_CURSOR_MAX_LENGTH)
  .regex(/^[A-Za-z0-9_-]+$/, 'Cursor must be base64url encoded');

const cloudSyncFilterOverrides = {
  // Workspace filtering is presence-only: null (no-workspace) and undefined
  // (unspecified) behave identically, so null is not accepted (defensive
  // coding — 0 / null / undefined / "" are the same unset state everywhere).
  workspaceId: z.string().min(1).optional(),
  query: z.string().max(CLOUD_SYNC_QUERY_MAX_LENGTH).optional(),
  cwd: z.string().max(CLOUD_SYNC_QUERY_MAX_LENGTH).optional(),
  computerId: premIdSchema.optional(),
  hostId: premIdSchema.optional(),
};

/**
 * Comma-separated session kinds. Closed on purpose: a kind this build does
 * not know fails the request, so a newer client falls back to filtering by
 * itself instead of having a shown kind ignored, which would drop its
 * sessions.
 */
const cloudSyncSessionKindsSchema = z
  .string()
  .max(CLOUD_SYNC_QUERY_MAX_LENGTH)
  .transform((value) => value.split(',').filter(Boolean))
  .pipe(z.array(z.nativeEnum(SessionSidebarKind)));

/**
 * Shared query contract for active and archived session lists. Unknown
 * params are stripped, so a build ignores filters added after it; a client
 * may send a new filter only when it still lists correctly without it.
 */
export const CloudSyncSessionListQuerySchema = SessionFilterParamsSchema.omit({
  status: true,
})
  .extend({
    ...cloudSyncFilterOverrides,
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_SESSIONS_PAGE_SIZE)
      .default(DEFAULT_SESSIONS_INITIAL_LIMIT),
    cursor: CloudSyncCursorSchema.optional(),
    // Compatibility for the public v0 API's session-ID pagination.
    cursorSessionId: z.string().optional(),
    sessionIds: CloudSyncSessionIdsQuerySchema.transform((value) => [
      ...new Set(value.toLowerCase().split(',')),
    ]).optional(),
    updatedBefore: z.coerce
      .number()
      .pipe(finiteEpochMillisecondsSchema)
      .optional(),
    updatedAfter: z.coerce
      .number()
      .pipe(finiteEpochMillisecondsSchema)
      .optional(),
    hasMessages: optionalQueryBooleanSchema.optional(),
    includeChildSessions: optionalQueryBooleanSchema.optional(),
    missionSessions: optionalQueryBooleanSchema.optional(),
    missionVersion: z.enum(['v1', 'v2']).optional(),
    // Sidebar filters. The sidebar applies them again itself, so a server
    // that keeps extra sessions only makes its pages shorter.
    includeLocalSessions: optionalQueryBooleanSchema.optional(),
    shownSessionKinds: cloudSyncSessionKindsSchema.optional(),
    hiddenSessionKinds: cloudSyncSessionKindsSchema.optional(),
    // A top-level session id: keeps the sessions on its watch list. An older
    // build strips it and lists everything, so lite pages echo
    // `watchedByApplied` and callers refuse a page without it.
    watchedBy: z.string().uuid().optional(),
    lite: optionalQueryBooleanSchema.default(false),
    // Opt-in because readers that parse rows with the strict
    // FactoryDroidSessionListItemSchema would reject the extra field.
    includeAttention: optionalQueryBooleanSchema.optional(),
  })
  .strip();

/**
 * Query contract for reading a session's Slack context. `lite` omits the
 * messages for callers that only need the session's metadata. Unknown params
 * are stripped.
 */
export const CloudSyncSlackContextQuerySchema = z.object({
  lite: optionalQueryBooleanSchema.default(false),
});

/**
 * Query contract for reading one session: the Slack context's, plus paging.
 * With any of the three paging params the read returns one page with
 * `messagesPagination`; with none it returns the whole transcript. At most
 * one anchor may be given.
 */
export const CloudSyncSessionReadQuerySchema =
  CloudSyncSlackContextQuerySchema.extend({
    /** Most messages to return in one page. */
    messagesLimit: z.coerce
      .number()
      .int()
      .min(1)
      .max(CLOUD_SYNC_SESSION_READ_MAX_MESSAGES)
      .optional(),
    /**
     * Return the messages just before this message id, exclusive. With
     * neither anchor, the page is the newest messages.
     */
    messagesBefore: z.string().min(1).optional(),
    /** Return the messages just after this message id, exclusive. */
    messagesAfter: z.string().min(1).optional(),
  });

/**
 * Trims literal and terms_any queries before checking their length; a regex
 * keeps its exact text, so leading and trailing spaces stay part of the
 * pattern and count toward the limit.
 */
function trimSearchQuery<
  T extends { query: string; match?: string; mode?: string },
>(request: T, context: z.RefinementCtx): T {
  const regex = (request.match ?? request.mode) === 'regex';
  const query = regex ? request.query : request.query.trim();
  if (!query || query.length > CLOUD_SYNC_QUERY_MAX_LENGTH) {
    context.addIssue({
      ...(query
        ? {
            code: z.ZodIssueCode.too_big,
            maximum: CLOUD_SYNC_QUERY_MAX_LENGTH,
          }
        : { code: z.ZodIssueCode.too_small, minimum: 1 }),
      type: 'string',
      inclusive: true,
      path: ['query'],
    });
    return z.NEVER;
  }
  return { ...request, query };
}

/** Hosted-compatible query contract for Cloud Sync session message search. */
export const CloudSyncSessionSearchQuerySchema = z.object({
  query: z
    .string()
    .trim()
    .min(MIN_SESSION_SEARCH_QUERY_LENGTH)
    .max(CLOUD_SYNC_QUERY_MAX_LENGTH),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(CLOUD_SYNC_SEARCH_MAX_SESSIONS)
    .default(CLOUD_SYNC_SEARCH_DEFAULT_SESSIONS),
  limitHitsPerSession: z.coerce
    .number()
    .int()
    .min(1)
    .max(CLOUD_SYNC_SEARCH_MAX_HITS_PER_SESSION)
    .default(CLOUD_SYNC_SEARCH_DEFAULT_HITS_PER_SESSION),
  contextChars: z.coerce
    .number()
    .int()
    .min(0)
    .max(CLOUD_SYNC_SEARCH_MAX_CONTEXT_CHARS)
    .default(CLOUD_SYNC_SEARCH_DEFAULT_CONTEXT_CHARS),
  updatedAfterMs: z.coerce
    .number()
    .pipe(finiteEpochMillisecondsSchema)
    .optional(),
  updatedBeforeMs: z.coerce
    .number()
    .pipe(finiteEpochMillisecondsSchema)
    .optional(),
});

const CloudSyncSessionSearchRequestFieldsSchema = z.object({
  // Streams cap hits per session, not sessions; the client caps sessions.
  ...CloudSyncSessionSearchQuerySchema.omit({ limit: true }).shape,
  /** At most 500 characters, after trimming unless `match` is regex. */
  query: z.string().min(1),
  /**
   * Overrides `mode` when present. `terms_any`: whitespace-separated terms
   * (each needs 3 consecutive letters/digits), any of which matches as a
   * substring. Each hit carries its session's `matchScore` (distinct terms,
   * then the exact phrase); hits stream as they are verified, so the client
   * ranks them. Prem does not search `regex`: it reports
   * `unsupported_mode` coverage. Each message is verified against at most its
   * 32 KB indexed prefix.
   */
  match: z.enum(['terms_any', 'regex']).optional(),
  /**
   * The session list's type facet, applied server-side before hit caps
   * and cursors, so the stream holds only matches of that type.
   */
  sessionType: SessionFilterParamsSchema.shape.sessionType,
  /**
   * Searches only this owned session and its descendants (callingSessionId
   * chain, up to 32 levels and the 1,000 most recently updated sessions; a
   * larger tree reports `scan_budget`). Applied before caps and cursors.
   */
  rootSessionId: CloudSyncSessionIdSchema.optional(),
  includeArchived: z.boolean().default(false),
  includeChildren: z.boolean().default(true),
  kind: z.nativeEnum(SessionSearchDocKind).optional(),
  mode: z.enum(['literal', 'regex']).default('literal'),
  caseSensitive: z.boolean().default(false),
  wholeWord: z.boolean().default(false),
  /** Sessions never returned, such as the one asking. */
  excludeSessionIds: z.array(CloudSyncSessionIdSchema).max(100).optional(),
  /**
   * All Sessions Type values, ORed like the table's Type facet and classified
   * as `getSessionsTableSessionTypes` does; applied before caps and cursors.
   */
  sessionTypes: z
    .array(z.nativeEnum(SessionsTableTypeFilter))
    .max(Object.values(SessionsTableTypeFilter).length)
    .optional(),
  /** Absent or `interactive`; a `batch` body is a prewarm request instead. */
  executionMode: z.literal(RequestExecutionMode.Interactive).optional(),
  /** Opaque cursor from a `resume` frame of the same request. */
  cursor: z.string().min(1).max(CLOUD_SYNC_CURSOR_MAX_LENGTH).optional(),
});

/**
 * POST body for Cloud Sync session search: the query-string fields plus
 * request-only options. Unknown keys are stripped rather than rejected, so a
 * newer client's optional field reaches an older Prem harmlessly.
 */
export const CloudSyncSessionSearchRequestSchema =
  CloudSyncSessionSearchRequestFieldsSchema.transform(trimSearchQuery);

/**
 * `executionMode: batch` marks an event-time window for search: optional
 * bounds with exactly the search request's validation; no window marks nothing.
 */
export const CloudSyncSessionSearchPrewarmRequestSchema =
  CloudSyncSessionSearchRequestFieldsSchema.pick({
    updatedAfterMs: true,
    updatedBeforeMs: true,
  }).extend({ executionMode: z.literal(RequestExecutionMode.Batch) });

/** The POST search body: a search, or a batch-mode prewarm. */
export const CloudSyncSessionSearchPostRequestSchema = z.union([
  CloudSyncSessionSearchPrewarmRequestSchema,
  CloudSyncSessionSearchRequestSchema,
]);

/** Why search coverage is partial; readers drop a reason they do not know. */
const cloudSyncSessionSearchCoverageReasonSchema = z
  .nativeEnum(CloudSessionSearchCoverageReason)
  .optional()
  .catch(undefined);

/** `complete` once every event of the window is marked; until then the
 * call has started or joined marking that continues after it returns. */
export const CloudSyncSessionSearchPrewarmResponseSchema = z.object({
  complete: z.boolean(),
  /** Effective event-time range, inclusive lower and exclusive upper. */
  window: z
    .object({ updatedAfterMs: z.number(), updatedBeforeMs: z.number() })
    .optional(),
  /** Why the window was not marked, when the server refused to mark it. */
  reason: cloudSyncSessionSearchCoverageReasonSchema,
});

/** Whether one search arm saw every eligible session. Unknown reasons are ignored. */
export const CloudSyncSessionSearchCoverageSchema = z
  .object({
    complete: z.boolean(),
    /** Oldest fully searched boundary, in epoch milliseconds; absent for all history. */
    searchedBackTo: z.number().optional(),
    /** When the search started reading, epoch ms; present only for complete results. */
    completeAsOf: z.number().optional(),
    reason: cloudSyncSessionSearchCoverageReasonSchema,
  })
  .describe(
    'Whether the arm exhausted its defined searchable scope. Exact search covers a 32,768-character serialized prefix. completeAsOf is when the search started reading, not an atomic snapshot, and does not prove that older events were indexed.'
  );

/** Cloud semantic arm result, kept apart from lexical sessions. */
export const CloudSyncSemanticSearchResultSchema = z.object({
  status: z
    .nativeEnum(CloudSessionSemanticSearchStatus)
    .catch(CloudSessionSemanticSearchStatus.Denied),
  sessions: z.array(
    z.object({
      sessionId: z.string(),
      title: z.string().optional(),
      updatedAt: z.number().optional(),
      /** Cosine similarity of the session's best span. */
      score: z.number(),
      snippet: z.string().optional(),
      /** The best span's first message, for opening the session there. */
      firstEventId: z.string(),
      /** The session that started this one, so a client can collapse lineage. */
      callingSessionId: z.string().optional(),
    })
  ),
  coverage: CloudSyncSessionSearchCoverageSchema,
});

/** One verified hit per event; clients group by sessionId and sort for display. */
const cloudSyncStreamExactHitSchema = z.intersection(
  DaemonSearchSessionsResultSchema.shape.sessions
    .innerType()
    .element.shape.hits.innerType().element,
  z.object({
    type: z.literal('hit'),
    arm: z.literal('exact'),
    sessionId: z.string(),
    title: z.string().optional(),
    updatedAt: z.number().optional(),
    /** terms_any only: the session's matchScore over every hit verified so far;
     * a later frame of the same session supersedes it. */
    matchScore: z.number().optional().catch(undefined),
    /** A session title or working-directory hit, rather than message content. */
    summaryField: z.enum(['title', 'cwd']).optional().catch(undefined),
  })
);
const cloudSyncStreamSemanticHitSchema =
  CloudSyncSemanticSearchResultSchema.shape.sessions.element.extend({
    type: z.literal('hit'),
    arm: z.literal('semantic'),
  });

/** Unknown future events are ignored rather than failing an entire NDJSON stream. */
export const CloudSyncSessionSearchStreamEventSchema = z
  .union([
    cloudSyncStreamExactHitSchema,
    cloudSyncStreamSemanticHitSchema,
    z.object({
      type: z.literal('coverage'),
      searchedBackTo: z.number(),
      reason: CloudSyncSessionSearchCoverageSchema.shape.reason,
    }),
    z.object({
      type: z.literal('done'),
      coverage: CloudSyncSessionSearchCoverageSchema,
    }),
    /** Scan progress: the first frame, one per finished batch, and a heartbeat
     * at least every 10 s. `cursor` resumes after everything sent so far. */
    z.object({
      type: z.literal('progress'),
      searchedBackTo: z.number(),
      cursor: z.string().optional(),
    }),
    /** The scan stopped at a server bound; re-send the request with `cursor`. */
    z.object({
      type: z.literal('resume'),
      cursor: z.string(),
    }),
  ])
  .optional()
  .catch(undefined);

/**
 * Hosted-compatible response for Cloud Sync session search. Lexical sessions
 * are ordered newest first; clients merge by session.
 */
const CloudSyncSessionSearchSessionSchema =
  DaemonSearchSessionsResultSchema.shape.sessions.innerType().element.extend({
    /**
     * terms_any only: 2 per distinct term matched plus 1 for the exact phrase,
     * over every hit the server verified for the session, not just those sent.
     */
    matchScore: z.number().optional().catch(undefined),
  });

export const CloudSyncSessionSearchResponseSchema =
  DaemonSearchSessionsResultSchema.extend({
    sessions: filterInvalidArrayEntries(CloudSyncSessionSearchSessionSchema),
    /**
     * Streams only, sent in the `resume` frame while the requested window
     * has unscanned history; pass it back as `cursor`.
     */
    nextCursor: z.string().optional(),
    // A block that does not parse drops only itself, never the exact matches.
    coverage: CloudSyncSessionSearchCoverageSchema.optional().catch(undefined),
    semantic: CloudSyncSemanticSearchResultSchema.optional().catch(undefined),
  }).describe('Hosted-compatible session search response');

const cloudSyncSessionListItemOverrides = {
  id: cloudSyncUuidSchema,
  messagesCount: z.number().int().nonnegative().optional(),
  createdAt: finiteEpochMillisecondsSchema,
  updatedAt: finiteEpochMillisecondsSchema,
};
const CloudSyncSessionListItemSchema = FactoryDroidSessionListItemSchema.extend(
  cloudSyncSessionListItemOverrides
);

/**
 * Query contract for the automation run-history listing.
 *
 * Unlike the owner-scoped list endpoints this uses an explicit
 * `(createdBefore, beforeId)` tuple cursor instead of an opaque one: the
 * hosted backend merge-paginates Prem rows against pre-cutover Firestore
 * history, so it must be able to resume from an arbitrary emitted row rather
 * than only from the last row Prem itself returned. When the resumption row
 * exists only in hosted Firestore its id is not a UUID Prem can compare
 * against, so `beforeId` is optional: a timestamp-only cursor resumes
 * strictly before `createdBefore` (equal-timestamp rows are deliberately
 * excluded rather than duplicated).
 *
 * `scope=organization` returns every run row in the org regardless of owner
 * or privacy level; Prem grants it only to callers presenting the
 * global-backend service secret (the dual-write ingest trust boundary), and
 * the hosted backend requests it only after verifying the product's
 * private-run visibility rule.
 */
export const CloudSyncAutomationRunSessionsQuerySchema = z
  .object({
    automationId: premIdSchema,
    scope: z.enum(['caller', 'organization']).default('caller'),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_SESSIONS_PAGE_SIZE)
      .default(DEFAULT_SESSIONS_INITIAL_LIMIT),
    // Precise (fractional) milliseconds: the cursor must resume at the row's
    // full stored precision or same-millisecond rows get skipped.
    createdBefore: z.coerce
      .number()
      .pipe(finiteEpochPreciseMillisecondsSchema)
      .optional(),
    beforeId: cloudSyncUuidSchema.optional(),
  })
  .strict()
  .refine(
    (query) =>
      query.beforeId === undefined || query.createdBefore !== undefined,
    { message: 'beforeId requires createdBefore' }
  );

/**
 * Run-history session row. `createdAtPreciseMs` carries the row's full stored
 * timestamp precision (fractional ms) for cursor construction; `createdAt`
 * keeps the driver-truncated integer every other session surface returns.
 */
const CloudSyncAutomationRunSessionItemSchema =
  CloudSyncSessionListItemSchema.extend({
    createdAtPreciseMs: finiteEpochPreciseMillisecondsSchema.optional(),
  });

/** Automation run-history page; `hasMore` pairs with the tuple cursor above. */
export const CloudSyncAutomationRunSessionsResponseSchema = z
  .object({
    sessions: z.array(CloudSyncAutomationRunSessionItemSchema),
    pagination: z.object({ hasMore: z.boolean() }).strict(),
  })
  .strict();

/**
 * The run-history page as the hosted backend consumes it: row identity and
 * ordering, lifecycle status, title, credits, and the visibility fields the
 * hosted listing filters on, nothing else (archived rows stay listed, so
 * `archivedAt` is deliberately not consumed). Kept beside the served shape so
 * Prem's route test can parse its real response with the consumer's schema.
 */
export const CloudSyncAutomationRunSessionsReadSchema = z
  .object({
    sessions: z.array(
      CloudSyncAutomationRunSessionItemSchema.pick({
        id: true,
        createdAt: true,
        // Full-precision createdAt (fractional ms): the merge cursor must
        // resume at the row's stored microseconds or same-ms rows get
        // skipped. Optional so an older Prem deploy stays parseable.
        createdAtPreciseMs: true,
        updatedAt: true,
        droidStatus: true,
        title: true,
        owner: true,
        ownerPrincipalKind: true,
        privacyLevel: true,
        tags: true,
        hostId: true,
        factoryCredits: true,
      }).strip()
    ),
    pagination: z.object({ hasMore: z.boolean() }).strip(),
  })
  .strip();

/**
 * Query contract for listing the caller's sessions that hang off one parent
 * session (a mission's agents): live ones by default, archived ones too with
 * `includeArchived`. The whole roster comes back in one response, oldest
 * first by `(createdAt, id)`; the hosted children route forwards it as is.
 */
export const CloudSyncChildSessionsQuerySchema = z
  .object({
    callingSessionId: cloudSyncUuidSchema,
    // Archived children too, each with its archivedAt; the response's
    // archivedIncluded acknowledges it. A Prem that predates it rejected the
    // query, which was strict then. Stripping also drops the `limit` an older
    // backend still sends.
    includeArchived: z.enum(['true', 'false']).optional(),
    // `member`: the children of a service account's parent that a human
    // caller inherits membership of, instead of the caller's own. A Prem that
    // predates it strips it, or rejects it if it predates includeArchived too,
    // and the hosted backend then lists the caller's own, which are none.
    access: z.enum(['member']).optional(),
  })
  .strip();

/** Saved worktree metadata may outpace this reader; writes remain unchanged. */
const cloudSyncSessionWorktreeReadSchema = SessionWorktreeMetadataSchema.extend(
  {
    repoRoot: z.string().optional(),
    lifecycle: tolerantPinnedOptional(
      SessionWorktreeMetadataSchema.shape.lifecycle
    ),
  }
).optional();

/**
 * Every child session of a parent, oldest first by `(createdAt, id)`. Rows
 * also carry what each mission agent is waiting on and its usage rolled up
 * with its Task subagents.
 */
export const CloudSyncChildSessionsResponseSchema = z
  .object({
    sessions: z.array(
      CloudSyncSessionListItemSchema.extend({
        worktree: cloudSyncSessionWorktreeReadSchema,
        attention: MissionAgentAttentionSchema.nullable().optional(),
        usage: SessionUsageSummarySchema.nullable().optional(),
      })
    ),
    /** Present when the list includes archived children, as includeArchived=true asks for. */
    archivedIncluded: z.literal(true).optional(),
  })
  .strict();

const cloudSyncMessageIdSchema = TranscriptMessageIdSchema.max(
  MESSAGE_ID_MAX_LENGTH
);

const CloudSyncMessageParentIdSchema = z.union([
  z.literal(ROOT_MESSAGE_ID),
  cloudSyncMessageIdSchema,
]);

/**
 * Current V2 message wire shape, tightened for relational persistence.
 * Message IDs are bounded tokens (see {@link cloudSyncMessageIdSchema}),
 * root is the parent sentinel, and all persisted timestamps must be finite
 * epoch milliseconds.
 *
 * Not `.strict()`: the CLI auto-updates on a faster cadence than Prem
 * deployments, so a newer CLI routinely sends fields an older Prem does not
 * know. Stripping unknown keys (Zod default) keeps the write path
 * forward-compatible instead of 400-ing every message.
 */
export const CloudSyncV2MessageSchema = FactoryDroidMessageSchema.extend({
  id: cloudSyncMessageIdSchema,
  createdAt: finiteEpochMillisecondsSchema,
  updatedAt: finiteEpochMillisecondsSchema,
  parentId: CloudSyncMessageParentIdSchema.optional(),
});

const cloudSyncMessageWriteIdSchema = z
  .string()
  .min(1)
  .max(MESSAGE_ID_WRITE_MAX_LENGTH);

/** New-message admission stays narrow until older replication workers retire. */
export const CloudSyncV2MessageWriteSchema = CloudSyncV2MessageSchema.extend({
  id: cloudSyncMessageWriteIdSchema,
  parentId: cloudSyncMessageWriteIdSchema.optional(),
  // Strict, unlike the read: storing the `unknown` variant would lose the
  // doc a newer client named, so an unreadable thread is dropped instead.
  docCommentThread: tolerantPinnedOptional(
    DocCommentThreadRefSchema.optional()
  ),
});

export const CloudSyncSessionSchema = FactoryDroidSessionSchema.extend({
  ...cloudSyncSessionListItemOverrides,
  messages: z.array(CloudSyncV2MessageSchema),
});

/**
 * A session version (`updated_at` in epoch milliseconds) an answer reports;
 * 0 is the version of a session that does not exist yet.
 */
const cloudSyncSessionVersionSchema = tolerantPinnedOptional(
  z.number().finite().int().nonnegative().optional()
);

/**
 * The created session, and for a caller that opts in the versions the create
 * moved it between: `previousUpdatedAtMs` is 0 when the create inserted the
 * session, the replaced record's version when it replaced one registered
 * with sync off, and absent when the create cannot tell what it found.
 */
export const CloudSyncCreateSessionResponseSchema = z.object({
  session: CloudSyncSessionSchema,
  previousUpdatedAtMs: cloudSyncSessionVersionSchema,
  updatedAtMs: cloudSyncSessionVersionSchema,
});

const cloudSyncSessionArtifactReadSchema = SessionArtifactSchema.extend({
  id: z.string(),
  url: z.string(),
  title: z.string().optional(),
  externalId: z.string().optional(),
  createdAt: z.string(),
}).strip();

/** Read artifacts without write-time bounds; skip only unrecognized entries. */
export const CloudSyncSessionArtifactsReadSchema = z.preprocess(
  (value) =>
    Array.isArray(value)
      ? value.filter(
          (item) => cloudSyncSessionArtifactReadSchema.safeParse(item).success
        )
      : value,
  z.array(cloudSyncSessionArtifactReadSchema)
);

const CloudSyncPaginationSchema = SessionPaginationSchema.extend({
  nextBefore: CloudSyncCursorSchema.nullable(),
  /** Lets public-list adapters fail closed when an older Prem ignores session-ID cursors. */
  sessionIdCursorSupported: z.boolean().optional(),
  /** Opt-in proof that an older peer did not silently ignore the ID filter. */
  sessionIdsFilterSupported: z.boolean().optional(),
  /** Set on a lite page the `watchedBy` filter narrowed. */
  watchedByApplied: z.boolean().optional(),
});

/**
 * What a listed session waits on, sent only with `includeAttention=true`:
 * null when it waits on nothing. A stored value this build cannot read is
 * left out instead of failing the page, so readers must treat a missing value
 * as unknown (as from an older Prem that ignores the flag), not as null.
 */
const cloudSyncSessionListAttentionSchema = tolerantPinnedOptional(
  MissionAgentAttentionSchema.nullable().optional()
);

export const CloudSyncPaginatedSessionsResponseSchema =
  PaginatedSessionsResponseSchema.extend({
    sessions: z.array(
      CloudSyncSessionSchema.extend({
        worktree: cloudSyncSessionWorktreeReadSchema,
        attention: cloudSyncSessionListAttentionSchema,
      })
    ),
    pagination: CloudSyncPaginationSchema,
  });

export const CloudSyncPaginatedSessionListResponseSchema =
  PaginatedSessionListResponseSchema.extend({
    sessions: z.array(
      CloudSyncSessionListItemSchema.extend({
        worktree: cloudSyncSessionWorktreeReadSchema,
        machineConnectionType: tolerantPinnedOptional(
          CloudSyncSessionListItemSchema.shape.machineConnectionType
        ),
        privacyLevel: tolerantPinnedOptional(
          CloudSyncSessionListItemSchema.shape.privacyLevel
        ),
        droidStatus: tolerantPinnedOptional(
          CloudSyncSessionListItemSchema.shape.droidStatus
        ),
        mission: tolerantPinnedOptional(
          CloudSyncSessionListItemSchema.shape.mission
        ),
        artifacts: CloudSyncSessionArtifactsReadSchema.optional(),
        attention: cloudSyncSessionListAttentionSchema,
      }).strip()
    ),
    pagination: CloudSyncPaginationSchema.strip(),
  }).strip();

/**
 * The session version a status, title or settings write was made against:
 * the `updatedAtMs` its sender last read from an answer for the session,
 * or 0 when it had read none. Every write that lands moves the version
 * strictly forward, so the write is refused once the session has moved past
 * it, unless the sender's own earlier writes in the same request moved it. A
 * write without a fence applies as it arrives.
 */
export const CloudSyncWriteFenceSchema = z.object({
  updatedAtMs: finiteEpochMillisecondsSchema,
});

/**
 * The value a session state lane holds, named by the write type that sets
 * it. Values read whole, so a reader comparing one with a value it sent
 * cannot mistake a newer peer's value for its own: a status as its string,
 * known to this build or not, and settings with their unknown keys.
 */
export const CloudSyncLaneValueSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal(CloudSyncBatchOperationType.UpdateDroidStatus),
    droidStatus: z.string().nullable(),
    droidProcessId: z.number().finite().int().nonnegative().nullable(),
  }),
  z.object({
    type: z.literal(CloudSyncBatchOperationType.UpdateTitle),
    title: z.string().nullable(),
    isManuallySet: z.boolean(),
  }),
  z.object({
    type: z.literal(CloudSyncBatchOperationType.UpdateSettings),
    sessionSettings: z.record(z.string(), z.unknown()).nullable(),
  }),
]);

/**
 * A fenced state write refused because the session had moved past the
 * version it was made against: the value the write's lane holds. A held
 * value this build cannot read reads as absent, a value the writer cannot
 * know.
 */
export const CloudSyncSupersededSchema = z.object({
  held: tolerantPinnedOptional(CloudSyncLaneValueSchema.optional()),
});

/**
 * The answer to a title or settings write: the session's `updatedAtMs` as
 * the write found it and afterwards, and `superseded` when the write was
 * refused. One this build cannot read reads as absent. Create, message and
 * status answers carry the same fields, so a writer reads its versions from
 * any of them with this schema.
 */
export const CloudSyncLaneWriteResponseSchema = z.object({
  previousUpdatedAtMs: cloudSyncSessionVersionSchema,
  updatedAtMs: cloudSyncSessionVersionSchema,
  superseded: tolerantPinnedOptional(CloudSyncSupersededSchema.optional()),
});

/**
 * Text Prem can store: PostgreSQL jsonb rejects NUL characters and unpaired
 * surrogates, which would fail the write on every retry.
 */
function jsonbText(schema: z.ZodString) {
  return schema.refine(isPostgresText, POSTGRES_TEXT_MESSAGE);
}

/**
 * Idempotent create projection emitted by the current CLI CloudSyncService.
 *
 * Not `.strict()`: same forward-compatibility rationale as
 * {@link CloudSyncV2MessageSchema} — the CLI outpaces Prem deployments, and
 * stripping unknown keys keeps session creates from being rejected.
 */
export const CloudSyncCreateSessionRequestSchema = z.object({
  id: cloudSyncUuidSchema,
  title: jsonbText(z.string().max(SESSION_TITLE_MAX_LENGTH)),
  /** Whether a person set `title`. */
  titleManuallySet: z.boolean().optional(),
  isStarted: z.literal(false),
  version: z.literal(2),
  machineConnectionType: z.nativeEnum(MachineConnectionType),
  parent: cloudSyncUuidSchema.optional(),
  callingSessionId: cloudSyncUuidSchema.optional(),
  callingToolUseId: premIdSchema.optional(),
  hostId: premIdSchema.optional(),
  computerId: premIdSchema.optional(),
  location: z.nativeEnum(SessionCreatedLocation).optional(),
  sessionSource: SessionSourceSchema.optional(),
  tags: z.array(SessionTagSchema).optional(),
  privacyLevel: z.nativeEnum(SessionPrivacyLevel).optional(),
  selectedWorkspaceId: z.string().min(1).optional(),
  workspaceSandboxId: z.string().min(1).optional(),
  originalWorkingDirectory: z.string().min(1).optional(),
});

/** `attention` omitted leaves the stored value, null clears it, an object replaces it. */
export const CloudSyncUpdateDroidStatusRequestSchema = z.object({
  droidStatus: z.nativeEnum(DroidExecutionStatus),
  droidProcessId: z.number().finite().int().nonnegative().nullable(),
  droidRequestId: premIdSchema.optional(),
  attention: MissionAgentAttentionSchema.nullable().optional(),
  fence: CloudSyncWriteFenceSchema.optional(),
});

/**
 * The status the session holds after the write; `superseded` when the write
 * was refused and changed nothing. A status this build does not know reads as
 * absent, so a newer peer's answer still reads; a reader acting on the status
 * must then do nothing.
 */
export const CloudSyncUpdateDroidStatusResponseSchema = z.object({
  sessionId: cloudSyncUuidSchema,
  droidStatus: tolerantPinnedOptional(
    z.nativeEnum(DroidExecutionStatus).nullable().optional()
  ),
  droidProcessId: z.number().finite().int().nonnegative().nullable(),
  previousUpdatedAtMs: cloudSyncSessionVersionSchema,
  updatedAtMs: cloudSyncSessionVersionSchema,
  superseded: tolerantPinnedOptional(CloudSyncSupersededSchema.optional()),
});

export const CloudSyncUpdateTitleRequestSchema = z.object({
  title: SessionTitleSchema,
  /**
   * Sticky when true: later automatic title updates must not clear an
   * explicit user rename.
   */
  isManuallySet: z.boolean().optional(),
  fence: CloudSyncWriteFenceSchema.optional(),
});

export const CloudSyncUpdateSettingsRequestSchema = z.object({
  sessionSettings: SessionSettingsSchema,
  fence: CloudSyncWriteFenceSchema.optional(),
});

export const CloudSyncUpdateMissionRequestSchema = z.object({
  mission: FactoryMissionArtifactMetadataSchema,
  syncMode: z.nativeEnum(UpdateSessionMissionSyncMode).optional(),
});

/**
 * Cumulative artifacts snapshot from the session's machine. The store merges
 * by `id` rather than replacing, so a replayed or stale snapshot never
 * removes an artifact another writer already recorded.
 */
export const CloudSyncUpdateArtifactsRequestSchema = z
  .object({
    // Non-empty is checked before unknown entries are dropped: a snapshot made
    // only of entries this build does not understand is a no-op, not a bad
    // request. A preprocess rather than a pipe keeps the OpenAPI spec
    // describing the artifact items instead of unknown values.
    artifacts: z.preprocess(
      (value) => (Array.isArray(value) && value.length === 0 ? null : value),
      SessionArtifactsSchema
    ),
  })
  .strict();

/**
 * Every reaction on every message of the session, replacing the stored list:
 * the newest snapshot wins, and an empty one clears it. Entries this build
 * cannot read (such as an emoji form a newer writer admits) are dropped before
 * the cap applies, so one of them never fails the whole snapshot.
 */
export const CloudSyncUpdateMessageReactionsRequestSchema = z.object({
  messageReactions: z.preprocess(
    (value) =>
      Array.isArray(value)
        ? value.filter(
            (entry) => MessageReactionSchema.safeParse(entry).success
          )
        : value,
    z.array(MessageReactionSchema).max(CLOUD_SYNC_MESSAGE_REACTIONS_MAX)
  ),
});

export const CloudSyncUpdatePrivacyRequestSchema = z.object({
  privacyLevel: z.nativeEnum(SessionPrivacyLevel),
});

/** Hosted-compatible response for title, settings, and mission updates. */
export const CloudSyncEmptyResponseSchema = z.object({}).strict();

/** Shared response for successful Cloud Sync mutations. */
export const CloudSyncMutationResponseSchema = z
  .object({ success: z.literal(true) })
  .strict();

/**
 * Message write result. Prem sends `created` and the session versions only
 * to readers that opt in to each.
 */
export const PremSessionMessageResponseSchema = z.object({
  success: z.literal(true),
  created: z.boolean().optional(),
  previousUpdatedAtMs: cloudSyncSessionVersionSchema,
  updatedAtMs: cloudSyncSessionVersionSchema,
});

export const CloudSyncPinnedSessionIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);

/** Read-only projection: write limits and enum evolution must not lose pins. */
const pinnedSessionReadSchema = FactoryDroidSessionListItemSchema.extend({
  machineConnectionType: tolerantPinnedOptional(
    FactoryDroidSessionListItemSchema.shape.machineConnectionType
  ),
  ownerPrincipalKind: tolerantPinnedOptional(
    FactoryDroidSessionListItemSchema.shape.ownerPrincipalKind
  ),
  privacyLevel: tolerantPinnedOptional(
    FactoryDroidSessionListItemSchema.shape.privacyLevel
  ),
  droidStatus: tolerantPinnedOptional(
    FactoryDroidSessionListItemSchema.shape.droidStatus
  ),
  sessionLocation: tolerantPinnedOptional(
    FactoryDroidSessionListItemSchema.shape.sessionLocation
  ),
  tags: z
    .array(
      z.object({ name: z.string(), metadata: z.record(z.string()).optional() })
    )
    .optional(),
  worktree: cloudSyncSessionWorktreeReadSchema,
  mission: tolerantPinnedOptional(
    FactoryMissionArtifactMetadataSchema.extend({
      createdAt: z.string().optional(),
      updatedAt: z.string().optional(),
    }).optional()
  ),
  artifacts: CloudSyncSessionArtifactsReadSchema.optional(),
}).strip();

const pinnedSessionRowsReadSchema = z
  .preprocess(
    (value) =>
      Array.isArray(value)
        ? value.filter(
            (item) => pinnedSessionReadSchema.safeParse(item).success
          )
        : value,
    z.array(pinnedSessionReadSchema)
  )
  .optional();

/** Retain every saved ID and isolate malformed or unsupported metadata rows. */
export const CloudSyncPinnedSessionsResponseSchema = z.object({
  sessionIds: z.array(z.string()),
  sessions: pinnedSessionRowsReadSchema,
  /**
   * Pinned sessions shared with the caller that their Shared list shows,
   * never in `sessions`. Absent on servers that let only owners pin.
   */
  sharedSessions: pinnedSessionRowsReadSchema,
});

/** Direct GET reads saved metadata without changing mutation or transcript contracts. */
export const CloudSyncSessionReadResponseSchema = CloudSyncSessionSchema.extend(
  {
    worktree: cloudSyncSessionWorktreeReadSchema,
    machineConnectionType: tolerantPinnedOptional(
      FactoryDroidSessionListItemSchema.shape.machineConnectionType
    ),
    privacyLevel: tolerantPinnedOptional(
      FactoryDroidSessionListItemSchema.shape.privacyLevel
    ),
    // Keep the control signal so older enum-strict backends fail closed.
    droidStatus: z.string().nullish(),
    mission: pinnedSessionReadSchema.shape.mission,
    artifacts: CloudSyncSessionArtifactsReadSchema.optional(),
    /** Present only when the read asked for a page. */
    messagesPagination: PaginationMetaSchema.optional(),
  }
).strip();

const savedThinkingBlockSchema = ThinkingBlockSchema.extend({
  signatureProvider:
    ThinkingBlockSchema.shape.signatureProvider.catch(undefined),
  durationMs: z.number().optional(),
});

const savedToolResultSchema = ToolResultSchema.extend({
  content: z
    .union([
      z.string(),
      readableListSchema(ToolResultContentSchema.options[1].element),
    ])
    .optional(),
});

export const CloudSyncMessageReadContentBlockSchema = z.discriminatedUnion(
  'type',
  [
    TextBlockSchema,
    ImageBlockSchema,
    savedThinkingBlockSchema,
    RedactedThinkingBlockSchema,
    ToolUseSchema,
    savedToolResultSchema,
    DocumentBlockSchema,
  ]
);

const savedMessageSenderSchema = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal(MissionV2SessionKind.Orchestrator),
        sessionId: z.string(),
      })
      .passthrough(),
    z
      .object({
        kind: z.literal(MissionV2SessionKind.Agent),
        title: z.string(),
        sessionId: z.string(),
      })
      .passthrough(),
    z
      .object({
        kind: z.literal(MissionV2SessionKind.TopLevel),
        sessionId: z.string(),
      })
      .passthrough(),
    z
      .object({
        kind: z.literal(WORK_UPDATE_SENDER_KIND),
        sessions: z
          .array(
            z.object({ sessionId: z.string(), title: z.string() }).passthrough()
          )
          .min(1),
      })
      .passthrough(),
  ])
  .optional()
  .catch(undefined);

/** Saved message reads are not new-message admission. */
export const CloudSyncMessageReadSchema = FactoryDroidMessageSchema.extend({
  content: readableListSchema(CloudSyncMessageReadContentBlockSchema),
  seq: z.number().optional(),
  userMessageSource:
    FactoryDroidMessageSchema.shape.userMessageSource.catch(undefined),
  interactionMode:
    FactoryDroidMessageSchema.shape.interactionMode.catch(undefined),
  visibility: FactoryDroidMessageSchema.shape.visibility.catch(undefined),
  openaiPhase: FactoryDroidMessageSchema.shape.openaiPhase.catch(undefined),
  chatCompletionReasoningField:
    FactoryDroidMessageSchema.shape.chatCompletionReasoningField.catch(
      undefined
    ),
  apiProvider: FactoryDroidMessageSchema.shape.apiProvider.catch(undefined),
  reasoningEffort:
    FactoryDroidMessageSchema.shape.reasoningEffort.catch(undefined),
  hookStatus: FactoryDroidMessageSchema.shape.hookStatus.catch(undefined),
  sender: savedMessageSenderSchema,
  author: FactoryDroidMessageSchema.shape.author.catch(undefined),
  hookCommands: readableListSchema(
    FactoryDroidMessageSchema.shape.hookCommands.unwrap().element
  )
    .optional()
    .catch(undefined),
  hookResults: readableListSchema(
    FactoryDroidMessageSchema.shape.hookResults.unwrap().element
  )
    .optional()
    .catch(undefined),
}).passthrough();

/** Only the stored Slack origin fields used by requester attribution. */
export const CloudSyncSlackToolsSourceSchema = z.object({
  platform: z.string(),
  userId: z.string().nullish().catch(undefined),
  automationId: z.string().nullish().catch(undefined),
  channel: z.string().nullish().catch(undefined),
  threadTs: z.string().nullish().catch(undefined),
  delegationSessionId: z.string().nullish().catch(undefined),
});

/** Caller-readable metadata; only the exact owner receives a Slack origin. */
export const CloudSyncSlackToolsSessionSchema = z.object({
  id: z.string(),
  owner: z.string(),
  ownerPrincipalKind: z.string(),
  privacyLevel: z.string().nullable(),
  sessionLocation: z.string().nullable(),
  slackSource: CloudSyncSlackToolsSourceSchema.nullable(),
});

const slackToolsOkResourceSchema = z.object({
  outcome: z.literal('ok'),
  session: CloudSyncSlackToolsSessionSchema,
});
const slackToolsMetadataOnlyResourceSchema = z.object({
  outcome: z.literal('metadata_only'),
  session: CloudSyncSlackToolsSessionSchema,
});
const slackToolsMissingResourceSchema = z.object({
  outcome: z.literal('missing'),
});
const slackToolsDeletedResourceSchema = z.object({
  outcome: z.literal('deleted'),
});
const slackToolsPurgedResourceSchema = z.object({
  outcome: z.literal('purged'),
});
const slackToolsUnreadableResourceSchema = z.object({
  outcome: z.literal('unreadable'),
});
const slackToolsUnavailableResourceSchema = z.object({
  outcome: z.literal('unavailable'),
});

/** Resource outcomes are not authentication or storage failures. */
export const CloudSyncSlackToolsResourceResponseSchema = z
  .discriminatedUnion('outcome', [
    slackToolsOkResourceSchema,
    slackToolsMetadataOnlyResourceSchema,
    slackToolsMissingResourceSchema,
    slackToolsDeletedResourceSchema,
    slackToolsPurgedResourceSchema,
    slackToolsUnreadableResourceSchema,
    slackToolsUnavailableResourceSchema,
  ])
  .catch({ outcome: 'unavailable' });

const slackToolsReadAcknowledgment = {
  view: z.literal('slack-tools-v1'),
  sessionId: z.string(),
  lite: z.boolean(),
};

/** Preserve every row and known tool call; only future enum-only blocks may be skipped. */
const slackToolsSavedMessageSchema = CloudSyncMessageReadSchema.extend({
  role: z.union([
    z.literal(MessageRole.User),
    z.literal(MessageRole.Assistant),
    z.literal(MessageRole.Tool),
    z.literal(MessageRole.System),
  ]),
  content: filterInvalidArrayEntries(
    z.intersection(
      z.object({ type: z.string() }),
      CloudSyncMessageReadContentBlockSchema
    )
  ),
});

export const CloudSyncSlackToolsFullResponseSchema =
  slackToolsOkResourceSchema.extend({
    ...slackToolsReadAcknowledgment,
    lite: z.literal(false),
    messages: z.array(slackToolsSavedMessageSchema),
  });
export const CloudSyncSlackToolsLiteResponseSchema =
  slackToolsOkResourceSchema.extend({
    ...slackToolsReadAcknowledgment,
    lite: z.literal(true),
  });
export const CloudSyncSlackToolsMetadataOnlyResponseSchema =
  slackToolsMetadataOnlyResourceSchema.extend(slackToolsReadAcknowledgment);
export const CloudSyncSlackToolsMissingResponseSchema =
  slackToolsMissingResourceSchema.extend(slackToolsReadAcknowledgment);
export const CloudSyncSlackToolsDeletedResponseSchema =
  slackToolsDeletedResourceSchema.extend(slackToolsReadAcknowledgment);
export const CloudSyncSlackToolsPurgedResponseSchema =
  slackToolsPurgedResourceSchema.extend(slackToolsReadAcknowledgment);
export const CloudSyncSlackToolsUnreadableResponseSchema =
  slackToolsUnreadableResourceSchema.extend(slackToolsReadAcknowledgment);
const slackToolsUnavailableResponseSchema =
  slackToolsUnavailableResourceSchema.extend(slackToolsReadAcknowledgment);

/** Opt-in ACK is mandatory; an unsupported peer is never optional absence. */
export const CloudSyncSlackToolsReadResponseSchema = z
  .union([
    CloudSyncSlackToolsFullResponseSchema,
    CloudSyncSlackToolsLiteResponseSchema,
    CloudSyncSlackToolsMetadataOnlyResponseSchema,
    CloudSyncSlackToolsMissingResponseSchema,
    CloudSyncSlackToolsDeletedResponseSchema,
    CloudSyncSlackToolsPurgedResponseSchema,
    CloudSyncSlackToolsUnreadableResponseSchema,
    slackToolsUnavailableResponseSchema,
  ])
  .catch({
    view: 'slack-tools-v1',
    sessionId: '',
    lite: false,
    outcome: 'unavailable',
  });

/** Owner-only work-item reads use typed resource outcomes after authentication. */
export const CloudSyncWorkItemReadResponseSchema = z
  .union([
    z.object({
      outcome: z.literal('ok'),
      sessionId: z.string(),
      linkedWorkItemUrl:
        CloudSyncUpdateWorkItemResponseSchema.shape.linkedWorkItemUrl,
    }),
    z.object({
      outcome: z
        .enum([
          'session_not_found',
          'session_purged',
          'forbidden',
          'unavailable',
        ])
        .catch('unavailable'),
      sessionId: z.string(),
    }),
  ])
  .catch({ outcome: 'unavailable', sessionId: '' });

const cloudSyncSessionOwnershipRefusals = [
  'session_not_found',
  'session_purged',
  'forbidden',
] as const;

const cloudSyncSessionOwnershipOutcomes = new Set<unknown>([
  'ok',
  ...cloudSyncSessionOwnershipRefusals,
]);

/**
 * Whether the caller owns a session, with the metadata only its owner may act
 * on. `parent` is the fork parent the owner recorded, unverified. An outcome
 * this reader does not know reads as `forbidden`, so it denies access.
 */
export const CloudSyncSessionOwnershipResponseSchema = z.union([
  z.object({
    outcome: z.literal('ok'),
    ownerCheckedBeforeLifecycle: z.boolean().optional().catch(undefined),
    parent: z.string().nullable(),
    computerId: z.string().optional(),
    // The machine the session runs on. It outlives the computers registered
    // on it, so it places a session a stale or absent computerId cannot.
    hostId: z.string().optional(),
    machineConnectionType:
      CloudSyncSessionReadResponseSchema.shape.machineConnectionType,
    callingSessionId: z.string().optional(),
    // A status this reader does not know reads as absent, so owned actions
    // that depend on it fail closed.
    droidStatus: tolerantPinnedOptional(
      FactoryDroidSessionListItemSchema.shape.droidStatus
    ),
    tags: z.array(SessionTagSchema).optional(),
  }),
  z.object({
    // `ok` passes through and fails here, so an owned session whose metadata
    // does not decode is an unreadable answer rather than a refusal.
    outcome: z.preprocess(
      (value) =>
        cloudSyncSessionOwnershipOutcomes.has(value) ? value : 'forbidden',
      z.enum(cloudSyncSessionOwnershipRefusals)
    ),
    // Absent on older peers that can hide a foreign retained session.
    ownerCheckedBeforeLifecycle: z.boolean().optional().catch(undefined),
  }),
]);

/**
 * Session ids whose archive state the caller wants, regardless of host. Ids
 * are not required to be UUIDs: an id Prem cannot hold is simply absent from
 * the response.
 */
export const CloudSyncSessionArchiveStateRequestSchema = z
  .object({
    sessionIds: z
      .array(z.string().min(1))
      .min(1)
      .max(MAX_SESSION_ARCHIVE_STATE_IDS),
  })
  .strip();

/** A requested session's archive state; `archivedAt` is null while it is active. */
export const CloudSyncSessionArchiveStateEntrySchema = z
  .object({ id: z.string(), archivedAt: z.string().nullable() })
  .strip();

/**
 * One entry per requested session the caller owns, archived and child
 * sessions included. Deleted, purged, unknown, and unreadable sessions are
 * absent.
 */
export const CloudSyncSessionArchiveStateResponseSchema = z
  .object({ sessions: z.array(CloudSyncSessionArchiveStateEntrySchema) })
  .strip();

const CloudSyncBulkSessionFilterSchema = BulkSessionFilterSchema.extend({
  ...cloudSyncFilterOverrides,
  updatedBefore: z.coerce
    .number()
    .pipe(finiteEpochMillisecondsSchema)
    .optional(),
  updatedAfter: z.coerce
    .number()
    .pipe(finiteEpochMillisecondsSchema)
    .optional(),
});

export const CloudSyncBulkPreviewQuerySchema =
  CloudSyncBulkSessionFilterSchema.extend({
    hasMessages: optionalQueryBooleanSchema.optional(),
    includeChildSessions: optionalQueryBooleanSchema.optional(),
  });

/**
 * The sessions one sidebar project group holds on one machine, placed as the
 * sidebar places a session it reads from Prem alone: top-level, non-mission,
 * not in a workspace, and not shared with the caller, with `path` as their
 * working directory, on the machine their host or legacy Computer fields
 * name. `hostId` is the host whose sessions the client places on that
 * machine, if any.
 */
export const CloudSyncBulkProjectFilterSchema = z.object({
  path: z.string().min(1).max(CLOUD_SYNC_QUERY_MAX_LENGTH),
  machine: z.discriminatedUnion('type', [
    z.object({
      type: z.literal(MachineType.Computer),
      computerId: premIdSchema,
      hostId: premIdSchema.optional(),
    }),
    z.object({
      type: z.literal(MachineType.Local),
      hostId: premIdSchema.optional(),
    }),
  ]),
});

export const CloudSyncBulkMutationRequestSchema =
  BulkArchiveRequestSchema.extend({
    sessionIds: z
      .array(cloudSyncUuidSchema)
      .min(1)
      .max(BULK_SESSION_MAX_PER_REQUEST)
      .optional(),
    // Only mutations take a project: it is not a query parameter.
    filter: CloudSyncBulkSessionFilterSchema.extend({
      project: CloudSyncBulkProjectFilterSchema.optional(),
    }).optional(),
    excludeSessionIds: z
      .array(cloudSyncUuidSchema)
      .max(BULK_SESSION_MAX_PER_REQUEST)
      .optional(),
  }).superRefine((request, context) => {
    const hasIds = request.sessionIds !== undefined;
    const hasFilter = request.filter !== undefined;
    if (hasIds === hasFilter) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide exactly one of sessionIds or filter',
      });
    }
    if (hasIds && request.excludeSessionIds !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'excludeSessionIds requires a filter',
        path: ['excludeSessionIds'],
      });
    }
  });

export const CloudSyncBulkMutationResponseSchema =
  BulkArchiveResponseSchema.extend({
    affectedCount: z.number().int().nonnegative(),
    failedSessionIds: z.array(cloudSyncUuidSchema),
  }).strict();

export const CloudSyncBulkPreviewResponseSchema =
  BulkPreviewResponseSchema.extend({
    matchCount: z
      .number()
      .int()
      .nonnegative()
      .max(BULK_SESSION_MAX_PER_REQUEST),
    capped: z.boolean(),
    sampleSessions: z
      .array(
        z
          .object({
            id: cloudSyncUuidSchema,
            title: z.string(),
            updatedAt: finiteEpochMillisecondsSchema,
          })
          .strict()
      )
      .max(5),
  });

export const CloudSyncMessagesResponseSchema = z
  .object({ messages: z.array(CloudSyncV2MessageSchema) })
  .strict();

/**
 * `organizationAccess` also admits sessions shared with the caller or their
 * organization, as the session read does; without it only the owner reads.
 */
export const CloudSyncMessagePageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().optional(),
  role: z.nativeEnum(MessageRoleNoSystem).optional(),
  organizationAccess: optionalQueryBooleanSchema.optional(),
});

export const CloudSyncMessageReadParamsSchema = z.object({
  sessionId: CloudSyncSessionIdSchema,
  messageId: z.string().min(1),
});

// Resource outcomes happen only after Native authenticates the request.
// HTTP rejections retain the transport's caller-versus-service error policy.
const messageReadFailureSchema = z
  .object({
    kind: z
      .enum([
        'session_not_found',
        'session_purged',
        'forbidden',
        'message_not_found',
        'unavailable',
      ])
      .catch('unavailable'),
    sessionId: z.string(),
  })
  .passthrough();

export const CloudSyncMessagePageResponseSchema = z
  .union([
    z
      .object({
        kind: z.literal('ok'),
        sessionId: z.string(),
        messages: readableListSchema(CloudSyncMessageReadSchema),
        pagination: PaginationMetaSchema.passthrough(),
      })
      .passthrough(),
    messageReadFailureSchema,
  ])
  .catch({ kind: 'unavailable', sessionId: '' });

export const CloudSyncMessageReadResponseSchema = z
  .union([
    z
      .object({
        kind: z.literal('ok'),
        sessionId: z.string(),
        message: CloudSyncMessageReadSchema,
      })
      .passthrough(),
    messageReadFailureSchema,
  ])
  .catch({ kind: 'unavailable', sessionId: '' });

export const CloudSyncCreateMessageRequestSchema = z.object({
  message: CloudSyncV2MessageWriteSchema,
});

// Batch requests drop only the entries this build cannot read.
const cloudSyncBatchArtifactsSchema = z.preprocess((value) => {
  if (!Array.isArray(value)) return value;
  // Same empty-snapshot rule as CloudSyncUpdateArtifactsRequestSchema.
  if (value.length === 0) return null;
  return value.filter(
    (entry) => SessionArtifactSchema.safeParse(entry).success
  );
}, z.array(SessionArtifactSchema).max(SESSION_ARTIFACTS_MAX));

const CLOUD_SYNC_SESSION_TAG_TEXT_MAX_LENGTH = 256;
const CLOUD_SYNC_SESSION_TAG_METADATA_MAX_ENTRIES = 32;

const cloudSyncMetadataIdSchema = jsonbText(premIdSchema);
// Teams personal-chat conversation ids, and the thread keys built from them,
// can run past the 128-character Prem id limit.
const CLOUD_SYNC_SESSION_SOURCE_ID_MAX_LENGTH = 512;
const cloudSyncSourceIdSchema = jsonbText(
  z.string().min(1).max(CLOUD_SYNC_SESSION_SOURCE_ID_MAX_LENGTH)
);
const optionalCloudSyncSourceIdSchema = cloudSyncSourceIdSchema.nullish();

export const CloudSyncSessionMetadataTagSchema = SessionTagSchema.extend({
  name: jsonbText(
    z.string().min(1).max(CLOUD_SYNC_SESSION_TAG_TEXT_MAX_LENGTH)
  ),
  metadata: z
    .record(
      jsonbText(z.string().max(CLOUD_SYNC_SESSION_TAG_TEXT_MAX_LENGTH)),
      jsonbText(
        z.string().max(CLOUD_SYNC_SESSION_TAG_METADATA_VALUE_MAX_LENGTH)
      )
    )
    .refine(
      (metadata) =>
        Object.keys(metadata).length <=
        CLOUD_SYNC_SESSION_TAG_METADATA_MAX_ENTRIES,
      `Tag metadata must not exceed ${CLOUD_SYNC_SESSION_TAG_METADATA_MAX_ENTRIES} entries`
    )
    .optional(),
});

/**
 * Session sources a sync-off record may carry: surface-only sources, automation
 * runs reduced to their automation and computer ids, and delegated sources
 * reduced to the opaque ids that identify their thread, issue, or (for
 * iMessage) Factory user. These client claims are not authoritative routing bindings.
 * Readable fields such as issue URLs, identifiers and keys are stripped.
 * Every field a session source requires is kept, so the stored source still
 * parses as one on read.
 */
export const CloudSyncSessionMetadataSourceSchema = z.discriminatedUnion(
  'platform',
  [
    z.object({ platform: z.literal(SessionPlatform.Tui) }),
    z.object({ platform: z.literal(SessionPlatform.Desktop) }),
    z.object({ platform: z.literal(SessionPlatform.Acp) }),
    z.object({ platform: z.literal(SessionPlatform.Unknown) }),
    z.object({
      platform: z.literal(SessionPlatform.Automation),
      automationId: cloudSyncSourceIdSchema,
      // Locally scheduled runs have no computer and send an empty id.
      computerId: cloudSyncSourceIdSchema.or(z.literal('')),
    }),
    z.object({
      platform: z.literal(SessionPlatform.Api),
      delegationSessionId: cloudSyncSourceIdSchema,
    }),
    z.object({
      platform: z.literal(SessionPlatform.Slack),
      delegationSessionId: cloudSyncSourceIdSchema,
      teamId: optionalCloudSyncSourceIdSchema,
      channel: optionalCloudSyncSourceIdSchema,
      threadTs: optionalCloudSyncSourceIdSchema,
      userId: optionalCloudSyncSourceIdSchema,
      automationId: optionalCloudSyncSourceIdSchema,
    }),
    z.object({
      platform: z.literal(SessionPlatform.Linear),
      delegationSessionId: cloudSyncSourceIdSchema,
      agentSessionId: cloudSyncSourceIdSchema,
      issueId: optionalCloudSyncSourceIdSchema,
      organizationId: optionalCloudSyncSourceIdSchema,
      userId: optionalCloudSyncSourceIdSchema,
    }),
    z.object({
      platform: z.literal(SessionPlatform.Jira),
      delegationSessionId: cloudSyncSourceIdSchema,
      cloudId: cloudSyncSourceIdSchema,
      issueId: cloudSyncSourceIdSchema,
      userId: optionalCloudSyncSourceIdSchema,
    }),
    z.object({
      platform: z.literal(SessionPlatform.MicrosoftTeams),
      delegationSessionId: cloudSyncSourceIdSchema,
      tenantId: cloudSyncSourceIdSchema,
      conversationId: cloudSyncSourceIdSchema,
      // Regional Bot Connector endpoint; replies cannot be addressed without it.
      serviceUrl: cloudSyncSourceIdSchema,
      conversationType: MicrosoftTeamsConversationTypeSchema.nullish(),
      rootMessageId: optionalCloudSyncSourceIdSchema,
      teamId: optionalCloudSyncSourceIdSchema,
      channelId: optionalCloudSyncSourceIdSchema,
      userId: optionalCloudSyncSourceIdSchema,
      aadObjectId: optionalCloudSyncSourceIdSchema,
    }),
    z.object({
      platform: z.literal(SessionPlatform.GoogleChat),
      delegationSessionId: cloudSyncSourceIdSchema,
      customerId: cloudSyncSourceIdSchema,
      spaceName: cloudSyncSourceIdSchema,
      spaceType: GoogleChatSpaceTypeSchema.nullish(),
      threadName: optionalCloudSyncSourceIdSchema,
      userId: optionalCloudSyncSourceIdSchema,
    }),
    z.object({
      platform: z.literal(SessionPlatform.IMessage),
      delegationSessionId: cloudSyncSourceIdSchema,
    }),
  ]
);

/**
 * Content-free record of a session whose owner has cloud sync off: enough to
 * know the session exists, where it runs, when it was active and who owns it.
 * It never carries messages, settings or working directory, and ownership
 * always comes from auth. A title is only honored when the org enables
 * `allowSessionTitleInMetadata`; servers drop it otherwise. The store marks
 * the record as registered with sync off itself, since that is what this
 * registration means. Not
 * `.strict()`, for the same CLI-outpaces-server reason as
 * {@link CloudSyncV2MessageSchema}.
 */
export const CloudSyncSessionMetadataSchema = z
  .object({
    createdAt: sessionMetadataTimestampSchema,
    updatedAt: sessionMetadataTimestampSchema,
    computerId: cloudSyncMetadataIdSchema.optional(),
    hostId: cloudSyncMetadataIdSchema.optional(),
    parentSessionId: cloudSyncUuidSchema.optional(),
    callingSessionId: cloudSyncUuidSchema.optional(),
    callingToolUseId: cloudSyncMetadataIdSchema.optional(),
    sessionSource: CloudSyncSessionMetadataSourceSchema.optional(),
    machineConnectionType: z.nativeEnum(MachineConnectionType).optional(),
    privacyLevel: z.nativeEnum(SessionPrivacyLevel).optional(),
    tags: z
      .array(CloudSyncSessionMetadataTagSchema)
      .max(CLOUD_SYNC_SESSION_METADATA_MAX_TAGS)
      .refine(
        (tags) =>
          new TextEncoder().encode(JSON.stringify(tags)).byteLength <=
          CLOUD_SYNC_SESSION_METADATA_MAX_TAGS_BYTES,
        `Tags must not exceed ${CLOUD_SYNC_SESSION_METADATA_MAX_TAGS_BYTES} serialized bytes`
      )
      .optional(),
    title: SessionTitleSchema.optional(),
    /** Whether a person set `title`; kept and cleared with it. */
    titleManuallySet: z.boolean().optional(),
    /** When a person set `title`; a newer one replaces an older one. */
    titleUpdatedAt: sessionMetadataTimestampSchema.optional(),
  })
  .refine(({ createdAt, updatedAt }) => updatedAt >= createdAt, {
    message: 'updatedAt must not precede createdAt',
    path: ['updatedAt'],
  });

function refineRegisterMetadataOperation(
  sessionId: string,
  metadata: z.infer<typeof CloudSyncSessionMetadataSchema>,
  context: z.RefinementCtx
) {
  if (metadata.callingSessionId === sessionId) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['metadata', 'callingSessionId'],
      message: 'A session cannot call itself',
    });
  }
  // A session can carry the bare mission tag it was created with beside the
  // one holding its identity, and readers skip the bare one, so only tags
  // with a pointer are checked; at least one must be present.
  let hasMissionTag = false;
  let hasPointer = false;
  for (const [index, tag] of (metadata.tags ?? []).entries()) {
    if (tag.name !== MISSION_V2_SESSION_TAG) continue;
    hasMissionTag = true;
    const pointer = MissionV2SessionTagPointerSchema.safeParse(tag.metadata);
    if (!pointer.success) continue;
    hasPointer = true;
    if (
      !isMissionPointerConsistentWithSession({
        id: sessionId,
        callingSessionId: metadata.callingSessionId,
        pointer: pointer.data,
      })
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['metadata', 'tags', index, 'metadata'],
        message: 'Mission pointer must match the session and its caller',
      });
    }
  }
  if (hasMissionTag && !hasPointer) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['metadata', 'tags'],
      message: 'A mission tag must carry the mission pointer',
    });
  }
}

const cloudSyncBatchOperationBaseShape = {
  /** Caller-chosen correlation id, echoed in the operation's result. */
  opId: premIdSchema,
  sessionId: cloudSyncUuidSchema,
};

/**
 * One write in a Cloud Sync session batch. Each payload reuses the request
 * schema of the single-operation route it replaces. Not `.strict()`, for the
 * same CLI-outpaces-server reason as {@link CloudSyncV2MessageSchema}.
 */
export const CloudSyncBatchOperationSchema = z
  .discriminatedUnion('type', [
    z.object({
      ...cloudSyncBatchOperationBaseShape,
      type: z.literal(CloudSyncBatchOperationType.Create),
      session: CloudSyncCreateSessionRequestSchema,
    }),
    z.object({
      ...cloudSyncBatchOperationBaseShape,
      type: z.literal(CloudSyncBatchOperationType.AppendMessages),
      // Same admission limits as the single-message route, so a message the
      // store would refuse fails validation before any message commits.
      messages: z
        .array(CloudSyncV2MessageWriteSchema)
        .min(1)
        .max(CLOUD_SYNC_BATCH_MAX_MESSAGES_PER_OPERATION),
    }),
    z.object({
      ...cloudSyncBatchOperationBaseShape,
      type: z.literal(CloudSyncBatchOperationType.UpdateSettings),
      ...CloudSyncUpdateSettingsRequestSchema.shape,
    }),
    z.object({
      ...cloudSyncBatchOperationBaseShape,
      type: z.literal(CloudSyncBatchOperationType.UpdateTitle),
      ...CloudSyncUpdateTitleRequestSchema.shape,
    }),
    z.object({
      ...cloudSyncBatchOperationBaseShape,
      type: z.literal(CloudSyncBatchOperationType.UpdateDroidStatus),
      ...CloudSyncUpdateDroidStatusRequestSchema.shape,
      // The shared attention schema is strict; a newer writer's extra
      // attention fields are stripped rather than failing the operation.
      attention: MissionAgentAttentionSchema.strip().nullable().optional(),
    }),
    z.object({
      ...cloudSyncBatchOperationBaseShape,
      type: z.literal(CloudSyncBatchOperationType.UpdateArtifacts),
      ...CloudSyncUpdateArtifactsRequestSchema.shape,
      artifacts: cloudSyncBatchArtifactsSchema,
    }),
    z.object({
      ...cloudSyncBatchOperationBaseShape,
      type: z.literal(CloudSyncBatchOperationType.UpdatePullRequestLinks),
      ...CloudSyncUpdateArtifactsRequestSchema.shape,
      artifacts: cloudSyncBatchArtifactsSchema,
    }),
    z.object({
      ...cloudSyncBatchOperationBaseShape,
      type: z.literal(CloudSyncBatchOperationType.UpdateMissionMetadata),
      ...CloudSyncUpdateMissionRequestSchema.shape,
    }),
    z.object({
      ...cloudSyncBatchOperationBaseShape,
      type: z.literal(CloudSyncBatchOperationType.UpdateMessageReactions),
      ...CloudSyncUpdateMessageReactionsRequestSchema.shape,
    }),
    z.object({
      ...cloudSyncBatchOperationBaseShape,
      type: z.literal(CloudSyncBatchOperationType.RegisterMetadata),
      metadata: CloudSyncSessionMetadataSchema,
    }),
  ])
  .superRefine((operation, context) => {
    if (
      operation.type === CloudSyncBatchOperationType.Create &&
      operation.session.id !== operation.sessionId
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['session', 'id'],
        message: 'session.id must equal sessionId',
      });
    }
    if (operation.type === CloudSyncBatchOperationType.RegisterMetadata) {
      refineRegisterMetadataOperation(
        operation.sessionId,
        operation.metadata,
        context
      );
    }
  });

function refineBatchOperations(
  {
    operations,
  }: {
    operations: ReadonlyArray<{
      opId: string;
      type?: unknown;
      messages?: unknown;
    }>;
  },
  context: z.RefinementCtx
) {
  const seen = new Set<string>();
  let messageCount = 0;
  for (const [index, { opId, type, messages }] of operations.entries()) {
    if (seen.has(opId)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['operations', index, 'opId'],
        message: 'opId must be unique within a batch',
      });
    }
    seen.add(opId);
    if (
      type === CloudSyncBatchOperationType.AppendMessages &&
      Array.isArray(messages)
    ) {
      messageCount += messages.length;
    }
  }
  if (messageCount > CLOUD_SYNC_BATCH_MAX_MESSAGES) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['operations'],
      message: `A batch may append at most ${CLOUD_SYNC_BATCH_MAX_MESSAGES} messages`,
    });
  }
}

/** Full request contract for writers; servers parse the envelope below instead. */
export const CloudSyncBatchRequestSchema = z
  .object({
    operations: z
      .array(CloudSyncBatchOperationSchema)
      .min(1)
      .max(CLOUD_SYNC_BATCH_MAX_OPERATIONS),
  })
  .superRefine(refineBatchOperations);

/**
 * Server-side batch envelope. Only the correlation ids are validated here;
 * each operation is parsed on its own so one unknown or invalid operation
 * yields its own result instead of failing the whole batch.
 */
export const CloudSyncBatchRequestEnvelopeSchema = z
  .object({
    operations: z
      .array(z.object({ opId: premIdSchema }).passthrough())
      .min(1)
      .max(CLOUD_SYNC_BATCH_MAX_OPERATIONS),
  })
  .superRefine(refineBatchOperations);

const cloudSyncBatchOperationStatuses = new Set<unknown>(
  Object.values(CloudSyncBatchOperationStatus)
);

/**
 * Result of one batch operation. Tolerant for readers: unknown keys are
 * stripped, an unknown status reads as `error`, and malformed optional
 * details are dropped. Preprocess rather than `.catch()` because the OpenAPI
 * generator does not support ZodCatch.
 */
export const CloudSyncBatchOperationResultSchema = z.object({
  opId: z.string(),
  status: z.preprocess(
    (value) =>
      cloudSyncBatchOperationStatuses.has(value)
        ? value
        : CloudSyncBatchOperationStatus.Error,
    z.nativeEnum(CloudSyncBatchOperationStatus)
  ),
  /** HTTP status the equivalent single-operation route would have returned. */
  httpStatus: tolerantPinnedOptional(z.number().int().optional()),
  errorCode: tolerantPinnedOptional(z.string().optional()),
  /** The session's `updatedAtMs` as the operation found it, when known. */
  previousUpdatedAtMs: cloudSyncSessionVersionSchema,
  /** The session's `updatedAtMs` after the operation, when it read the session. */
  updatedAtMs: cloudSyncSessionVersionSchema,
  /** What a `superseded` status write, title or settings write found. */
  superseded: tolerantPinnedOptional(CloudSyncSupersededSchema.optional()),
});

/**
 * One result per request operation, in request order. An unreadable result is
 * skipped so the others stay usable; the reader sees its operation as one
 * without a result and retries it.
 */
export const CloudSyncBatchResponseSchema = z.object({
  results: z.preprocess(
    (value) =>
      Array.isArray(value)
        ? value.filter(
            (entry) =>
              CloudSyncBatchOperationResultSchema.safeParse(entry).success
          )
        : value,
    z.array(CloudSyncBatchOperationResultSchema)
  ),
});

const UserPreferencesModelIdSchema = z
  .string()
  .min(1)
  .max(USER_PREFERENCES_MODEL_ID_MAX_LENGTH)
  .refine((modelId) => modelId.trim().length > 0, {
    message: 'Model id must contain a non-whitespace character',
  });
const UserPreferencesCompactionTokenLimitSchema = z
  .number()
  .int()
  .positive()
  .max(USER_PREFERENCES_COMPACTION_TOKEN_LIMIT_MAX);
const UserPreferencesTimeoutMsSchema = z
  .number()
  .int()
  .min(1_000)
  .max(USER_PREFERENCES_TIMEOUT_MS_MAX);

/**
 * Version 1 owns its finite values so independently deployed Prem and clients
 * keep the same wire contract when runtime enums gain new members.
 */
const UserPreferencesReasoningEffortSchema = z.enum([
  'none',
  'dynamic',
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);
const UserPreferencesInteractionModeSchema = z.enum([
  'auto',
  'spec',
  'agi',
  'mission',
]);
const UserPreferencesAutonomyLevelSchema = z.enum([
  'off',
  'low',
  'medium',
  'high',
]);
const UserPreferencesSubagentAutonomyLevelSchema = z.enum([
  'off',
  'low',
  'medium',
  'high',
  'inherit',
]);

const UserPreferencesSessionDefaultsSchema = z
  .object({
    model: UserPreferencesModelIdSchema.optional(),
    reasoningEffort: UserPreferencesReasoningEffortSchema.optional(),
    interactionMode: UserPreferencesInteractionModeSchema.optional(),
    autonomyLevel: UserPreferencesAutonomyLevelSchema.optional(),
    specModeModel: UserPreferencesModelIdSchema.optional(),
    specModeReasoningEffort: UserPreferencesReasoningEffortSchema.optional(),
  })
  .strict();

const UserPreferencesMissionModelSettingsSchema = z
  .object({
    workerModel: UserPreferencesModelIdSchema.optional(),
    workerReasoningEffort: UserPreferencesReasoningEffortSchema.optional(),
    validationWorkerModel: UserPreferencesModelIdSchema.optional(),
    validationWorkerReasoningEffort:
      UserPreferencesReasoningEffortSchema.optional(),
  })
  .strict();

const UserPreferencesSubagentModelSettingsSchema = z
  .object({
    lightModel: UserPreferencesModelIdSchema.optional(),
    lightReasoningEffort: UserPreferencesReasoningEffortSchema.optional(),
    mediumModel: UserPreferencesModelIdSchema.optional(),
    mediumReasoningEffort: UserPreferencesReasoningEffortSchema.optional(),
    heavyModel: UserPreferencesModelIdSchema.optional(),
    heavyReasoningEffort: UserPreferencesReasoningEffortSchema.optional(),
  })
  .strict();

/**
 * Complete allowlist of user-level settings that Prem may synchronize.
 *
 * This strict schema is the security boundary for the JSON stored in
 * `user_preferences`; local-only, executable, sensitive, and managed settings
 * must not be added without an explicit contract change.
 */
export const UserPreferencesSchema = z
  .object({
    sessionDefaultSettings: UserPreferencesSessionDefaultsSchema.optional(),
    missionOrchestratorModel: UserPreferencesModelIdSchema.optional(),
    missionOrchestratorReasoningEffort:
      UserPreferencesReasoningEffortSchema.optional(),
    missionModelSettings: UserPreferencesMissionModelSettingsSchema.optional(),
    subagentAutonomyLevel:
      UserPreferencesSubagentAutonomyLevelSchema.optional(),
    subagentModelSettings:
      UserPreferencesSubagentModelSettingsSchema.optional(),
    compactionTokenLimit: UserPreferencesCompactionTokenLimitSchema.optional(),
    compactionTokenLimitPerModel: z
      .record(
        UserPreferencesModelIdSchema,
        UserPreferencesCompactionTokenLimitSchema
      )
      .refine(
        (limits) =>
          Object.keys(limits).length <= USER_PREFERENCES_MODEL_MAP_MAX_ENTRIES,
        `Per-model compaction limits must not exceed ${USER_PREFERENCES_MODEL_MAP_MAX_ENTRIES} entries`
      )
      .optional(),
    compactionModel: UserPreferencesModelIdSchema.optional(),
    compactionThresholdCheckEnabled: z.boolean().optional(),
    llmRequestTimeout: UserPreferencesTimeoutMsSchema.optional(),
    subagentInactivityTimeout: UserPreferencesTimeoutMsSchema.optional(),
    modelFallbacks: z
      .record(UserPreferencesModelIdSchema, UserPreferencesModelIdSchema)
      .refine(
        (fallbacks) =>
          Object.keys(fallbacks).length <=
          USER_PREFERENCES_MODEL_MAP_MAX_ENTRIES,
        `Model fallbacks must not exceed ${USER_PREFERENCES_MODEL_MAP_MAX_ENTRIES} entries`
      )
      .optional(),
  })
  .strict();

/** Supported JSON-format version for Prem user preferences. */
export const UserPreferencesSchemaVersionSchema = z.literal(
  USER_PREFERENCES_SCHEMA_VERSION
);
const UserPreferencesUpdatedAtSchema = z.string().datetime({ precision: 3 });

const StoredUserPreferencesResponseSchema = z
  .object({
    schemaVersion: UserPreferencesSchemaVersionSchema,
    settings: UserPreferencesSchema,
    updatedAt: UserPreferencesUpdatedAtSchema,
  })
  .strict();

/**
 * Read response for Prem user preferences. All-null fields mean the user has
 * not applied a snapshot yet.
 */
export const GetUserPreferencesResponseSchema = z.union([
  StoredUserPreferencesResponseSchema,
  z
    .object({
      schemaVersion: z.null(),
      settings: z.null(),
      updatedAt: z.null(),
    })
    .strict(),
]);

/** Complete replacement submitted by the explicit Apply action. */
export const UpdateUserPreferencesRequestSchema = z
  .object({
    schemaVersion: UserPreferencesSchemaVersionSchema,
    settings: UserPreferencesSchema,
    expectedUpdatedAt: UserPreferencesUpdatedAtSchema.nullable(),
  })
  .strict()
  .refine(
    (request) =>
      new TextEncoder().encode(JSON.stringify(request)).byteLength <=
      USER_PREFERENCES_REQUEST_MAX_BYTES,
    `Serialized user preferences request must not exceed ${USER_PREFERENCES_REQUEST_MAX_BYTES} bytes`
  );

/** Stored snapshot returned after a successful user-preferences upsert. */
export { StoredUserPreferencesResponseSchema as UpdateUserPreferencesResponseSchema };

/** Local quota facts, without a hosted subscription or member directory. */
export const PremUsageSummaryResponseSchema = z.object({
  usage: z.object({
    startDate: z.number(),
    endDate: z.number(),
    userTokens: z.number(),
    userLimit: z.number().optional(),
  }),
  globalLimit: z.number().optional(),
});

/** Optional administration target; omission retains the authenticated active org. */
export const PremUserCapQuerySchema = z.object({
  targetOrganizationId: premIdSchema
    .trim()
    .min(1)
    .refine((value) => !value.includes('\u0000'))
    .optional(),
});

export const PremUserCapRequestSchema = z.object({
  limits: z
    .object({ standard: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) })
    .nullable(),
});
/** Configured monthly per-user cap, compatible with the existing cap editor. */
export const PremGlobalUserCapResponseSchema = z.object({
  limits: z.object({ standard: z.number().finite().optional() }).nullable(),
});
export const PremUserCapResponseSchema = z.object({ success: z.boolean() });

/** Outcome of one capacity queue sweep. */
export const CapacitySweepResultSchema = z
  .object({
    liveRun: z.boolean(),
    /** Pools with live items that the sweep found. */
    pools: z.number().int().min(0),
    swept: z.number().int().min(0),
    granted: z.number().int().min(0),
    failed: z.number().int().min(0),
  })
  .strict();

export const CapacitySweepResponseSchema = CapacitySweepResultSchema.extend({
  status: z.literal('success'),
}).strict();

/** Check one provider; omitting `liveRun` previews without writes. */
export const ProviderPriceCheckQuerySchema = z.object({
  provider: z.nativeEnum(ApiProvider),
  liveRun: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
});

/** Cron summary without raw pricing documents or served model identities. */
export const ProviderPriceCheckResponseSchema = z.object({
  success: z.boolean(),
  liveRun: z.boolean(),
  status: z.string(),
  runId: z.string().optional(),
  changes: z.number(),
  reviewCount: z.number(),
  alertCount: z.number().optional(),
  missingOfferings: z.number().optional(),
  missingFlaggedOfferings: z.number().optional(),
});

/**
 * Outcome of one prem-eu trigger of an EU backend cron. Strings rather than
 * enums: only the cron log reads this, and a value added later must not fail
 * an older reader's parse.
 */
export const EuBackendCronResponseSchema = z.object({
  /** `triggered` or `skipped`. */
  status: z.string(),
  job: z.string(),
  /** Why a run was skipped: `disabled` or `not_live`. */
  reason: z.string().optional(),
  timedOut: z.boolean().optional(),
  statusCode: z.number().int().optional(),
});

/** Outcome of one sweep of expired shared-folder uploads. */
export const ContextFileSweepResponseSchema = z.object({
  status: z.string(),
  liveRun: z.boolean(),
  /** Expired pending uploads retired by this run. */
  retired: z.number(),
});

/**
 * One page of the workstream folder backfill. `liveRun=true` writes; any
 * other value previews the page. `cursor` is the previous page's
 * `nextCursor`; `limit` caps the workstreams read.
 */
export const WorkstreamFolderGrantsBackfillQuerySchema = z.object({
  liveRun: z.string().optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

/** Outcome of one page of the workstream folder backfill. */
export const WorkstreamFolderGrantsBackfillResponseSchema = z.object({
  status: z.string(),
  liveRun: z.boolean(),
  /** Live shared workstreams in the page whose tag names a folder. */
  workstreams: z.number(),
  /** Folder memberships created or raised to editor, or that would be. */
  granted: z.number(),
  /** Pass as `cursor` for the next page; null after the last one. */
  nextCursor: z.string().nullable(),
});

/**
 * One page of the shared session owner backfill. `liveRun=true` writes; any
 * other value previews the page. `cursor` is the previous page's
 * `nextCursor`; `limit` caps the sessions read.
 */
export const SessionOwnerBackfillQuerySchema = z.object({
  liveRun: z.string().optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

/** Outcome of one page of the shared session owner backfill. */
export const SessionOwnerBackfillResponseSchema = z.object({
  status: z.string(),
  liveRun: z.boolean(),
  /** Shared sessions in the page that had collaborators and no owner. */
  sessions: z.number(),
  /** Collaborators made the owner of their session, or that would be. */
  promoted: z.number(),
  /** Pass as `cursor` for the next page; null after the last one. */
  nextCursor: z.string().nullable(),
});

/**
 * A watchdog sweep response that is not a summary: a sweep that did not run
 * says why in `reason`. Any status and reason are read, so an older reader
 * takes a newer kind of response here instead of failing on it.
 */
export const WatchdogSweepSkippedSchema = z.object({
  status: z.string(),
  reason: z.string().optional(),
});

/** `liveRun=true` writes; any other value scans and reports only. */
export const MissedRunWatchdogSweepQuerySchema = z.object({
  liveRun: z.string().optional(),
});

/** `backfill=true` lifts the age-out lower bound for a one-time drain. */
export const HungRunWatchdogSweepQuerySchema =
  MissedRunWatchdogSweepQuerySchema.extend({
    backfill: z.string().optional(),
  });

/** One pass of a missed-run sweep: rows visited, and whether it reached its end before the deadline. */
const MissedRunSweepPassSchema = z.object({
  visited: z.number(),
  complete: z.boolean(),
});

/**
 * One sweep of the automation missed-run watchdog, as its cron route and
 * CronJob report it: the fresh and ring passes, what each finished visit
 * decided (`done`), and why each unfinished one is left for a later sweep
 * (`held`).
 */
export const MissedRunWatchdogSweepSummarySchema = z.object({
  status: z.string(),
  liveRun: z.boolean(),
  fresh: MissedRunSweepPassSchema,
  ring: MissedRunSweepPassSchema,
  done: z.object({
    skip: z.number(),
    clear: z.number(),
    repair: z.number(),
    report: z.number(),
    pause: z.number(),
  }),
  held: z.object({
    unreachable: z.number(),
    unknown: z.number(),
    alert: z.number(),
    write: z.number(),
  }),
});

/** One sweep of the automation hung-run watchdog, as its cron route and CronJob report it. */
export const HungRunWatchdogSweepSummarySchema = z.object({
  status: z.string(),
  liveRun: z.boolean(),
  backfill: z.boolean(),
  scanned: z.number(),
  flipped: z.number(),
  alreadySettled: z.number(),
  flipFailed: z.number(),
  skippedForFlipCap: z.number(),
  skippedForDeadline: z.number(),
  scanTruncated: z.boolean(),
  pendingDeliveriesScanned: z.number(),
  pendingDeliveriesFailed: z.number(),
  pendingDeliveriesAlreadySettled: z.number(),
  pendingDeliveriesFlipFailed: z.number(),
  sideEffectsOwedScanned: z.number(),
  sideEffectsResumed: z.number(),
  sideEffectsResumeFailed: z.number(),
});

export const MissedRunWatchdogSweepResponseSchema = z.union([
  MissedRunWatchdogSweepSummarySchema,
  WatchdogSweepSkippedSchema,
]);

export const HungRunWatchdogSweepResponseSchema = z.union([
  HungRunWatchdogSweepSummarySchema,
  WatchdogSweepSkippedSchema,
]);
