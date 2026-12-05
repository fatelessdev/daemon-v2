import z from 'zod';

import { ComputerProviderType } from '../../../computers/enums';
import { ComputerIdentitySchema } from '../../../computers/schemas';
import {
  AddUserMessageRequestParamsSchema,
  AddUserMessageResultSchema,
  AdmitSessionEventRequestSchema,
  AgentTurnOutcomeSchema,
  AskUserRequestParamsSchema,
  PickOptionsRequestParamsSchema,
  PickOptionsResultSchema,
  AskUserResultSchema,
  ExecToolInfoSchema,
  GetContextBreakdownResultSchema,
  GetContextStatsResultSchema,
  InitializeSessionRequestParamsSchema,
  KillBackgroundProcessResultSchema,
  ClearAttentionRequestResultSchema,
  ClientMessageReactionParamsSchema,
  MessageReactionResultSchema,
  InitializeSessionResultSchema,
  InterruptSessionResultSchema,
  KillWorkerSessionRequestParamsSchema,
  KillWorkerSessionResultSchema,
  ListToolsRequestParamsSchema,
  ListToolsResultSchema,
  LoadSessionRequestParamsSchema,
  LoadSessionResultSchema,
  OutputFormatSchema,
  RefreshConnectorToolCatalogRequestParamsSchema,
  RequestPermissionRequestParamsSchema,
  RequestPermissionResultSchema,
  ClientResolveQueuedUserMessageParamsSchema,
  ResolveQueuedUserMessageResultSchema,
  SessionNotificationSchemaList,
  SessionPageSchema,
  UpdateMissionMachinesSettingsSchema,
  UpdateSessionSettingsFieldsSchema,
  UpdateSessionSettingsResultSchema,
  ValidateWorkingDirectoryResultSchema,
  DroidWorkingState,
  MissionState,
  WorkingStateActivitySchema,
  WorktreeLifecycle,
} from '../../droid';
import { HostIdSchema } from '../../host';
import { ListModelsOptionsSchema, ListModelsResultSchema } from '../../models';
import {
  PullRequestLayerManifestOperation,
  SessionArtifactsSchema,
  SessionTagSchema,
  SessionWorktreeMetadataSchema,
} from '../../session';
import {
  ContentBlockSchema,
  MessageRoleNoSystem,
  FactoryDroidMessageSchema,
} from '../../sessionV2';
import {
  CommandAckSchema,
  JsonRpcBaseNotificationSchema,
  JsonRpcBaseRequestSchema,
  JsonRpcBaseResponseSuccessSchema,
  JsonRpcBaseResponseFailureSchema,
  wireRole,
} from '../../shared';
import {
  filterInvalidArrayEntries,
  normalizeStartupLoadOptions,
  readableListSchema,
} from '../../shared/schemas';
import {
  DAEMON_CHECKOUT_METADATA_DIRECTORIES_MAX,
  DAEMON_CHECKOUT_METADATA_PATH_MAX_LENGTH,
  DAEMON_PULL_REQUEST_LOOKUPS_MAX,
  DAEMON_SESSION_MESSAGES_MAX_PAGE_SIZE,
} from '../constants';
import {
  DaemonListAutomationsRequestSchema,
  DaemonRunAutomationRequestSchema,
  DaemonDispatchAutomationRunRequestSchema,
  DaemonPauseAutomationRequestSchema,
  DaemonResumeAutomationRequestSchema,
  DaemonGetAutomationHistoryRequestSchema,
  DaemonGetAutomationVisualRequestSchema,
  DaemonCreateAutomationRequestSchema,
  DaemonUpdateAutomationModelRequestSchema,
  DaemonUpdateAutomationPrivacyRequestSchema,
  DaemonUpdateAutomationPromptRequestSchema,
  DaemonUpdateAutomationScheduleRequestSchema,
  DaemonRenameAutomationRequestSchema,
  DaemonDeleteAutomationRequestSchema,
  DaemonForkAutomationRequestSchema,
  DaemonApplyAutomationConfigRequestSchema,
  DaemonUpdateAutomationRequestSchema,
  DaemonAutomationMemoryListRequestSchema,
  DaemonAutomationMemoryReadRequestSchema,
  DaemonAutomationMemoryEditRequestSchema,
  DaemonAutomationRunOutcomeSetRequestSchema,
  DaemonAutomationSkillsListRequestSchema,
  DaemonAutomationFileReadRequestSchema,
  DaemonAutomationFileEditRequestSchema,
} from './automations';
import { DaemonSubmitBugReportRequestSchema } from './bug-report';
import { DaemonListCommandsRequestSchema } from './commands';
import {
  DaemonConfigItemsRequestSchema,
  DaemonWaitForConfigPullRequestSchema,
} from './config-sync';
import {
  DaemonListCronsRequestSchema,
  DaemonCreateCronRequestSchema,
  DaemonUpdateCronRequestSchema,
  DaemonDeleteCronRequestSchema,
  DaemonHoldSessionCronsRequestSchema,
  DaemonResumeSessionCronsRequestSchema,
} from './crons';
import {
  DaemonAnswerElicitationOutcome,
  DaemonPullRequestLookupReason,
  DaemonPullRequestState,
  DaemonPullRequestSubjectKind,
  DaemonPullRequestUnavailableReason,
  DaemonDroidEvent,
  DaemonDroidMethod,
  DaemonGetGitDiffUnavailableReason,
  DaemonGetSessionTurnOutcomeUnavailableReason,
  DaemonSessionCodeBlockedReason,
  DaemonSessionEventAdmission,
  DaemonSessionCodeStatus,
  DaemonSendSessionBlockedReason,
  DaemonSessionEvent,
  DaemonSessionTransferEvent,
  DaemonSessionTransferFailureReason,
  DaemonSessionTransferHistory,
  DaemonSessionTransferRefusalReason,
  DaemonSessionTransferStatus,
  DaemonClientNotificationMethod,
  DaemonSessionPresenceEvent,
  SessionPresenceActivity,
  DaemonGitDiffFileContentsUnavailableReason,
  DaemonGitDiffSource,
  DaemonFileLinkKind,
  DaemonSpecificNotificationType,
  DaemonWorktreeEvent,
  GitProvider,
  SessionSearchDocKind,
} from './enums';
import {
  DaemonInstallSshKeyRequestSchema,
  DaemonTriggerUpdateRequestSchema,
  DaemonDiskPressureRequestSchema,
  DaemonReclaimDiskRequestSchema,
  DaemonReverifySharedSessionRequestSchema,
  DaemonListListeningPortsRequestSchema,
} from './management';
import {
  DaemonGetMcpConfigRequestSchema,
  DaemonUpdateMcpConfigRequestSchema,
  DaemonToggleMcpServerRequestSchema,
  DaemonAuthenticateMcpServerRequestSchema,
  DaemonCancelMcpAuthRequestSchema,
  DaemonClearMcpAuthRequestSchema,
  DaemonAddMcpServerRequestSchema,
  DaemonRemoveMcpServerRequestSchema,
  DaemonListMcpRegistryRequestSchema,
  DaemonListMcpToolsRequestSchema,
  DaemonListMcpServersRequestSchema,
  DaemonToggleMcpToolRequestSchema,
  DaemonSubmitMcpAuthCodeRequestSchema,
  DaemonSubmitMcpAuthErrorRequestSchema,
} from './mcp';
import {
  DaemonListModelProvidersRequestSchema,
  DaemonPreviewModelProviderRequestSchema,
  DaemonUpsertModelProviderRequestSchema,
  DaemonDeleteModelProviderRequestSchema,
  DaemonDeleteModelProviderEntryRequestSchema,
} from './model-providers';
import {
  DaemonListAvailablePluginsRequestSchema,
  DaemonListInstalledPluginsRequestSchema,
  DaemonInstallPluginRequestSchema,
  DaemonUninstallPluginRequestSchema,
  DaemonSetPluginEnabledRequestSchema,
  DaemonUpdatePluginRequestSchema,
  DaemonListMarketplacesRequestSchema,
  DaemonAddMarketplaceRequestSchema,
  DaemonRemoveMarketplaceRequestSchema,
  DaemonUpdateMarketplaceRequestSchema,
} from './plugins';
import {
  DaemonCancelSessionGoalRequestSchema,
  DaemonCreateSessionGoalRequestSchema,
} from './session-goals';
import {
  DaemonApplyUserPreferencesRequestSchema,
  DaemonGetUserPreferencesStateRequestSchema,
  DaemonResolveUserPreferencesRequestSchema,
  DaemonDeleteCustomModelRequestSchema,
  DaemonGetDefaultSettingsRequestSchema,
  DaemonListCustomModelsRequestSchema,
  DaemonSyncConnectedModelProvidersRequestSchema,
  DaemonTestCustomModelRequestSchema,
  DaemonUpdateSessionDefaultsRequestSchema,
  DaemonUpdateSessionDefaultsRequestParamsSchema,
  DaemonUpsertCustomModelRequestSchema,
} from './settings';
import {
  DaemonListSkillsRequestSchema,
  DaemonSetSkillDisabledRequestSchema,
} from './skills';
import {
  TerminalDataNotificationSchema,
  TerminalExitNotificationSchema,
} from './terminal';
import {
  DaemonDeleteWorktreeSetupProfileRequestSchema,
  DaemonListWorktreeSetupProfilesRequestSchema,
  DaemonSaveWorktreeSetupProfileRequestSchema,
} from './worktree-profiles';
import {
  DaemonCleanupWorktreeRequestSchema,
  DaemonInspectWorktreeDeletionRequestSchema,
  DaemonListManagedWorktreesRequestSchema,
} from './worktrees';

// Daemon request params schemas - extend client schemas with sessionId and token where needed

// eslint-disable-next-line factory/constants-file-organization -- PLT-76: migrated from file-level disable
export const DaemonCommandAckResultSchema = CommandAckSchema;

export const DaemonRefreshConnectorToolCatalogRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.REFRESH_CONNECTOR_TOOL_CATALOG),
    params: RefreshConnectorToolCatalogRequestParamsSchema,
  });

const createResponseSchema = <T extends z.ZodTypeAny>(resultSchema: T) =>
  z.union([
    JsonRpcBaseResponseSuccessSchema.extend({
      result: resultSchema,
    }),
    JsonRpcBaseResponseFailureSchema,
  ]);

const createAckCompatibleResponseSchema = <T extends z.ZodTypeAny>(
  resultSchema: T
) =>
  z.union([
    JsonRpcBaseResponseSuccessSchema.extend({
      result: z.union([DaemonCommandAckResultSchema, resultSchema]),
    }),
    JsonRpcBaseResponseFailureSchema,
  ]);

/**
 * Launch the session's worker so that none of the session's work starts
 * (MCP servers, hooks, sync, model warmup, turns) until the worker's own
 * settings confirm and apply the organization's policy for its credential.
 * When they cannot within the settings loader's own bounds, the open fails
 * with `data.reason` `org_policy_unconfirmed`, under `INTERNAL_ERROR`, or
 * under `AUTHENTICATION_ERROR` when the policy request rejected the
 * credential. No worker session work has started, and the same request
 * launches a new worker, with one exception. Daemon worktree setup may
 * already have run, and its rollback keeps a branch the initialize created
 * from `worktreeNewBranch`: the same request then fails because the branch
 * exists, so retry it with another branch name.
 *
 * It holds only the worker this open launches. An open that finds the
 * session already served is answered by that worker, which may not have
 * waited, and a later open without it launches a worker that does not wait.
 * `false` is the same as omitting it.
 *
 * Requires daemon protocol 1.401.0 or newer. An older daemon ignores the
 * field, so a successful open there does not mean the worker waited.
 */
const RequireOrgPolicySchema = z.boolean().optional();

// Normalize the deprecated startup-load wire option at the daemon boundary.
export const DaemonInitializeSessionRequestParamsSchema =
  InitializeSessionRequestParamsSchema.innerType()
    .omit({ importedHistory: true, heldBySender: true })
    .extend({
      token: z.string(),
      inactivityTimeoutMs: z.number().int().positive().optional(),
      disableInactivityTimeout: z.boolean().optional(),
      runtimeSettingsPath: z.string().optional(),
      /**
       * The launch's "pull from origin" choice, mirrored from the first user
       * message so worktree creation can honour it: a worktree that cuts a new
       * branch from its base starts from the base's freshly fetched remote ref
       * instead of the possibly stale local one. The pull that mutates an
       * existing checkout still rides on the first message, not on init. This
       * controls an update from origin; origin-only checkout creation uses
       * `createFromOrigin` on the checkout request instead.
       */
      pullFromOrigin: z.boolean().optional(),
      requireOrgPolicy: RequireOrgPolicySchema,
    })
    .transform(normalizeStartupLoadOptions);

/** Session spawn options captured for loadSession replay. */
export const DaemonLoadSessionSpawnOptionsSchema = z.object({
  disableInactivityTimeout: z.boolean().optional(),
  disableBuiltinSkills: z.boolean().optional(),
  skipPermissionsUnsafe: z.boolean().optional(),
  runtimeSettingsPath: z.string().optional(),
  structuredOutputFormat: OutputFormatSchema.nullable().optional(),
});

export const DaemonLoadSessionRequestParamsSchema =
  LoadSessionRequestParamsSchema.omit({ heldBySender: true })
    .merge(DaemonLoadSessionSpawnOptionsSchema)
    .extend({
      requireOrgPolicy: RequireOrgPolicySchema,
      token: z.string(),
    });

export const DaemonAddUserMessageRequestParamsSchema =
  AddUserMessageRequestParamsSchema.extend({
    sessionId: z.string(),
    /**
     * Pull the session cwd's checked-out branch from origin before handing
     * this message to the agent. Set by session-launch callers on the first
     * message only; a failed pull is not fatal, it arrives as its own
     * LLM-only message ahead of this one so the agent resolves it without the
     * user's own text being touched. This updates the checked-out branch; it
     * does not create an origin-only branch locally.
     */
    pullFromOrigin: z.boolean().optional(),
  });

export const DaemonResolveQueuedUserMessageRequestParamsSchema =
  ClientResolveQueuedUserMessageParamsSchema.and(
    z.object({
      sessionId: z.string(),
    })
  );

/**
 * Answers a pending permission or ask-user request and learns whether the
 * answer settled it. For a caller that does not listen to the session, such
 * as the backend's Sessions API; a listener answers over the JSON-RPC
 * response channel and hears the outcome through the session's own
 * notifications. `method` names the kind of request being answered, so an
 * answer shaped for one kind can never settle the other.
 */
export const DaemonAnswerElicitationRequestParamsSchema = z.discriminatedUnion(
  'method',
  [
    z.object({
      sessionId: z.string().min(1),
      requestId: z.string().min(1),
      method: z.literal(DaemonDroidEvent.REQUEST_PERMISSION),
      result: RequestPermissionResultSchema,
    }),
    z.object({
      sessionId: z.string().min(1),
      requestId: z.string().min(1),
      method: z.literal(DaemonDroidEvent.ASK_USER),
      result: AskUserResultSchema,
    }),
  ]
);

/**
 * A client interrupt is always a user stop. Only the daemon knows when it is
 * shutting down, so the worker request's `reason` is not part of this one.
 */
export const DaemonInterruptSessionRequestParamsSchema = z.object({
  sessionId: z.string(),
});

export const DaemonCloseSessionRequestParamsSchema = z.object({
  sessionId: z.string(),
  /**
   * Keep the session's on-disk files even when it is still an empty draft.
   * Set by close-for-respawn flows (e.g. the TUI's cwd-change reload) that
   * immediately re-load the same session: reaping the draft there would make
   * the follow-up load fail with SessionNotFoundError and strand the client.
   */
  preserveEmptyDraft: z.boolean().optional(),
  /**
   * Delete the session's transcript, settings and settings backup after the
   * worker closes, but only when the daemon finds them in the side-chat fork
   * directory and the session's own settings carry the btw-fork tag, so a
   * promoted side chat is never deleted. Daemons before this field strip it
   * and keep the files.
   */
  deleteBtwForkFiles: z.boolean().optional(),
});

export const DaemonSessionListFilterSchema = z.object({
  missionSessions: z.boolean().optional(),
  includeBtwForks: z.boolean().optional(),
});

export const DaemonListOpenedSessionsRequestParamsSchema = z.object({
  filter: DaemonSessionListFilterSchema.optional(),
  // Also list archived sessions that still have a worker, such as one
  // archived with `force` while it ran. Left out by default.
  includeArchived: z.boolean().optional(),
});

export const DaemonListAvailableSessionsFilterSchema =
  DaemonSessionListFilterSchema.extend({
    // Narrows `missionSessions` to one Missions generation: with `true` only
    // that generation is listed; with `false` only that generation is hidden.
    missionVersion: z.enum(['v1', 'v2']).optional(),
    missionStates: z.array(z.nativeEnum(MissionState)).optional(),
    /**
     * Lists only sessions whose working directory is the directory it names.
     * The daemon resolves it as it resolves an initialize `cwd`, so one path
     * names one directory in both. Daemons before protocol 1.387.0 strip it
     * and list every directory's sessions.
     */
    cwd: z.string().optional(),
  });

export const DaemonListAvailableSessionsRequestParamsSchema = z.object({
  limit: z.number().default(50), // Default 50
  /**
   * Fractional epoch seconds; the page lists sessions below it, and on a strict
   * page those at it after `strictPage.afterSessionId`. Pass a page's
   * `nextCursor` back unchanged.
   */
  endBefore: z.number().optional(),
  /**
   * Caps the page at `limit`, so it may end inside an instant; resume with
   * `nextCursor` as `endBefore` and `nextCursorSessionId` as `afterSessionId`.
   * Without it a page also holds every session sharing its last instant,
   * since `endBefore` alone resumes below that instant.
   */
  strictPage: z
    .object({
      afterSessionId: z.string().optional(),
    })
    .optional(),
  includeArchived: z.boolean().optional(),
  includeMissionMetadata: z.boolean().optional(),
  filter: DaemonListAvailableSessionsFilterSchema.optional(),
});

export const DaemonGetSessionMessagesRequestParamsSchema = z.object({
  sessionId: z.string(),
  limit: z
    .number()
    .min(1)
    .max(DAEMON_SESSION_MESSAGES_MAX_PAGE_SIZE)
    .default(20),
  cursor: z.string().optional(),
  role: z.nativeEnum(MessageRoleNoSystem).optional(),
  /** Return display-projected messages with large payloads elided. */
  display: z.boolean().optional(),
  /** Serialized message-window byte budget; always includes at least one message. */
  maxBytes: z.number().int().positive().optional(),
});

export const DaemonGetMessageBlocksRequestParamsSchema = z.object({
  sessionId: z.string(),
  refs: z
    .array(
      z.object({
        messageId: z.string(),
        blockIndex: z.number().int().nonnegative(),
      })
    )
    .min(1)
    .max(64),
});

export const DaemonUpdateSessionSettingsRequestParamsSchema = z.union([
  UpdateSessionSettingsFieldsSchema.extend({ sessionId: z.string() }).refine(
    ({ tags, tagPatch }) => !(tags && tagPatch),
    { message: 'Send either tags or tagPatch, not both' }
  ),
  UpdateMissionMachinesSettingsSchema.extend({ sessionId: z.string() }),
]);

export const DaemonChangeWorkingDirectoryRequestParamsSchema = z.object({
  sessionId: z.string(),
  workingDirectory: z.string(),
});

export const DaemonChangeWorkingDirectoryResultSchema = z.object({
  resolvedPath: z.string(),
});

export const DaemonGetUserInfoRequestParamsSchema = z.object({});

export const DaemonValidateWorkingDirectoryRequestParamsSchema = z.object({
  workingDirectory: z.string(),
});

export const DaemonInitializeSessionRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.INITIALIZE_SESSION),
    params: DaemonInitializeSessionRequestParamsSchema,
  });

export const DaemonLoadSessionRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.LOAD_SESSION),
  params: DaemonLoadSessionRequestParamsSchema,
});

export const DaemonLoadSessionPageRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.LOAD_SESSION_PAGE),
    params: DaemonLoadSessionRequestParamsSchema,
  });

export const DaemonAddUserMessageRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.ADD_USER_MESSAGE),
    params: DaemonAddUserMessageRequestParamsSchema,
  });

export const DaemonResolveQueuedUserMessageRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.RESOLVE_QUEUED_USER_MESSAGE),
    params: DaemonResolveQueuedUserMessageRequestParamsSchema,
  });

export const DaemonAnswerElicitationRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.ANSWER_ELICITATION),
    params: DaemonAnswerElicitationRequestParamsSchema,
  });

export const DaemonInterruptSessionRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.INTERRUPT_SESSION),
    params: DaemonInterruptSessionRequestParamsSchema,
  });

export const DaemonCloseSessionRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.CLOSE_SESSION),
  params: DaemonCloseSessionRequestParamsSchema,
});

export const DaemonCloseSessionResultSchema = z.object({});

export const DaemonKillWorkerSessionRequestParamsSchema = z
  .object({
    /** The orchestrator session ID (where the mission is running) */
    sessionId: z.string(),
  })
  .extend(KillWorkerSessionRequestParamsSchema.shape);

export const DaemonKillWorkerSessionRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.KILL_WORKER_SESSION),
    params: DaemonKillWorkerSessionRequestParamsSchema,
  });

// eslint-disable-next-line factory/constants-file-organization -- PLT-76: migrated from file-level disable
export const DaemonKillWorkerSessionResultSchema =
  KillWorkerSessionResultSchema;

export const DaemonListOpenedSessionsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.LIST_OPENED_SESSIONS),
    params: DaemonListOpenedSessionsRequestParamsSchema,
  });

export const DaemonListAvailableSessionsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.LIST_AVAILABLE_SESSIONS),
    params: DaemonListAvailableSessionsRequestParamsSchema,
  });

export const DaemonListModelsRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.LIST_MODELS),
  params: ListModelsOptionsSchema,
});

export const DaemonGetSessionMessagesRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.GET_SESSION_MESSAGES),
    params: DaemonGetSessionMessagesRequestParamsSchema,
  });

export const DaemonGetMessageBlocksRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.GET_MESSAGE_BLOCKS),
    params: DaemonGetMessageBlocksRequestParamsSchema,
  });

/**
 * Read one exact prompt turn's durable outcome from a session's transcript.
 *
 * The session is named by id, never by path: the daemon resolves it through
 * the same ownership and session-directory rules as every other session
 * request, so a caller cannot point this at an arbitrary file. `timeoutMs` is
 * the remaining wire budget the daemon may spend, not a retry policy.
 */
export const DaemonGetSessionTurnOutcomeRequestParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    turnId: z.string().min(1),
    timeoutMs: z.number().finite().positive(),
  })
  .strict();

export const DaemonGetSessionTurnOutcomeRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.GET_SESSION_TURN_OUTCOME),
    params: DaemonGetSessionTurnOutcomeRequestParamsSchema,
  });

/**
 * An `available` result carries the same validated agent-turn outcome the
 * session model already defines, plus the turn's final text. An empty
 * `finalOutput` is a genuine empty answer; absence of evidence is the
 * `unavailable` branch instead, so the two can never be confused.
 */
export const DaemonGetSessionTurnOutcomeResultSchema = z.discriminatedUnion(
  'status',
  [
    z.object({
      status: z.literal('available'),
      sessionId: z.string().min(1),
      turnId: z.string().min(1),
      outcome: AgentTurnOutcomeSchema,
      finalOutput: z.string(),
    }),
    z.object({
      status: z.literal('unavailable'),
      sessionId: z.string().min(1),
      turnId: z.string().min(1),
      reason: z.nativeEnum(DaemonGetSessionTurnOutcomeUnavailableReason),
    }),
  ]
);

/**
 * Reads what a session this daemon hosts holds under an event id from a
 * producer outside it, an id the producer keeps across every resend, and,
 * with `handOver`, hands the event to the session's worker when its
 * transcript holds nothing under the id. The daemon answers from the
 * transcript on disk and from the worker's acknowledgement, and waits for
 * no turn. The event is admitted as an automation's, with the session's
 * own settings and permissions.
 *
 * A producer hands an event over until a call answers `taken`, and only
 * reads after that: a Stop drops an event the worker holds without spending
 * its id, and a second hand-over would bring it back.
 */
export const DaemonAdmitSessionEventRequestParamsSchema =
  AdmitSessionEventRequestSchema.shape.params.extend({
    handOver: z.boolean(),
  });

export const DaemonAdmitSessionEventRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.ADMIT_SESSION_EVENT),
    params: DaemonAdmitSessionEventRequestParamsSchema,
  });

export const DaemonAdmitSessionEventResultSchema = z.object({
  // An admission value a newer daemon sends that this reader does not
  // recognize is treated as unrecorded, so the producer keeps holding the
  // delivery and retries rather than falsely concluding it was recorded.
  admission: z
    .nativeEnum(DaemonSessionEventAdmission)
    .catch(DaemonSessionEventAdmission.Unrecorded),
});

export const DaemonUpdateSessionSettingsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.UPDATE_SESSION_SETTINGS),
    params: DaemonUpdateSessionSettingsRequestParamsSchema,
  });

export const DaemonChangeWorkingDirectoryRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.CHANGE_WORKING_DIRECTORY),
    params: DaemonChangeWorkingDirectoryRequestParamsSchema,
  });

export const DaemonValidateWorkingDirectoryRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.VALIDATE_WORKING_DIRECTORY),
    params: DaemonValidateWorkingDirectoryRequestParamsSchema,
  });

// eslint-disable-next-line factory/constants-file-organization -- PLT-76: migrated from file-level disable
export const DaemonInitializeSessionResultSchema =
  InitializeSessionResultSchema;

/**
 * `error.data` on the `CONFLICT` that refuses an initialize joining a running
 * session whose tools go beyond a list it named: which list (`option`), the
 * ids the initialize named (for `enabledToolIds`, with its
 * `additionalToolIds`), and the ids the session runs with, left out when the
 * daemon could not read them. The ids are compared literally, so two
 * spellings of one tool count as different ids. A list this reader does not
 * know reads as none.
 */
export const DaemonInitializeSessionToolListConflictDataSchema = wireRole(
  z.object({
    option: z
      .enum(['restrictToolIds', 'enabledToolIds'])
      .optional()
      .catch(undefined),
    requestedToolIds: z.array(z.string()),
    appliedToolIds: z.array(z.string()).optional(),
  }),
  'read'
);

// eslint-disable-next-line factory/constants-file-organization -- PLT-76: migrated from file-level disable
export const DaemonLoadSessionResultSchema = LoadSessionResultSchema;

// eslint-disable-next-line factory/constants-file-organization -- PLT-76: migrated from file-level disable
export const DaemonAddUserMessageResultSchema = AddUserMessageResultSchema;

// eslint-disable-next-line factory/constants-file-organization -- PLT-76: migrated from file-level disable
export const DaemonResolveQueuedUserMessageResultSchema =
  ResolveQueuedUserMessageResultSchema;

export const DaemonAnswerElicitationResultSchema = z.object({
  outcome: z
    .nativeEnum(DaemonAnswerElicitationOutcome)
    .catch(DaemonAnswerElicitationOutcome.Unknown),
});

// eslint-disable-next-line factory/constants-file-organization -- PLT-76: migrated from file-level disable
export const DaemonInterruptSessionResultSchema = InterruptSessionResultSchema;

export const DaemonOpenedSessionInfoSchema = z.object({
  sessionId: z.string(),
  hostId: HostIdSchema.optional(),
  updatedAt: z.number(), // Unix epoch seconds (in-memory updatedAt timestamp)
  workingState: z.nativeEnum(DroidWorkingState),
  // Absent from a daemon that predates it.
  activity: WorkingStateActivitySchema,
  // A pending question and a pending permission both leave the worker in
  // WaitingForToolConfirmation; these counts are how a lister tells them
  // apart. A current daemon reports both, zero included; only a daemon that
  // predates the counts omits them.
  pendingPermissionRequestCount: z.number().int().nonnegative().optional(),
  pendingAskUserRequestCount: z.number().int().nonnegative().optional(),
  // Background work the session's worker last reported waiting on (see the
  // working-state notification's `backgroundWork`). Absent until its worker
  // reports it, and always from a worker that predates it.
  backgroundWorkCount: z.number().int().nonnegative().optional(),
  cwd: z.string().optional(), // Working directory for the session (may be missing for older sessions)
  repoRoot: z.string().optional(), // Root of the checkout `cwd` sits in, which for a cwd inside a linked worktree is that worktree rather than the main repo. Opaque grouping key: clients group sessions by it in the sidebar and should not treat it as the main repository path.
  messagesCount: z.number().optional(), // Number of messages in session
  callingSessionId: z.string().optional(), // Parent session ID for child/worker sessions
  callingToolUseId: z.string().optional(), // Parent tool use ID that spawned this child session
  tags: z.array(SessionTagSchema).optional(), // Session tags for categorization
  // Drop only the worktree metadata (not the whole session, and not the whole
  // list) when a persisted session settings file predates the required
  // `lifecycle`/`repoRoot` fields or was hand-edited into an invalid shape.
  worktree: SessionWorktreeMetadataSchema.optional().catch(undefined),
});

const OptionalMissionStringSchema = z.preprocess(
  (value) => (value === null ? undefined : value),
  z.string().optional()
);
const OptionalMissionNumberSchema = z.preprocess(
  (value) => (value === null ? undefined : value),
  z.number().optional()
);

export const DaemonAvailableSessionInfoSchema = z.object({
  sessionId: z.string(),
  hostId: HostIdSchema.optional(),
  createdAt: z.number().optional(), // Unix epoch seconds (file birth time)
  updatedAt: z.number(), // Unix epoch seconds to the millisecond (file mtime), the unit of `endBefore`
  title: z.string().optional(), // May be missing on parse errors
  // Prompts the daemon holds for the session, whether or not it is opened:
  // after a restart, a restored prompt waits on the user before any worker
  // is attached. Always present on a current daemon, zero included; absent
  // only on a daemon that predates them. See DaemonOpenedSessionInfoSchema.
  pendingPermissionRequestCount: z.number().int().nonnegative().optional(),
  pendingAskUserRequestCount: z.number().int().nonnegative().optional(),
  cwd: z.string().optional(), // Working directory for the session (may be missing for older sessions)
  repoRoot: z.string().optional(), // See DaemonOpenedSessionInfoSchema.repoRoot.
  messagesCount: z.number().optional(), // Number of messages in session
  archivedAt: z.string().optional(), // ISO timestamp when archived - presence indicates archived status
  callingSessionId: z.string().optional(), // Parent session ID for child/worker sessions (from JSONL summary `callingSessionId` field)
  callingToolUseId: z.string().optional(), // Parent tool use ID that spawned this child session (from JSONL summary)
  organizationId: z.string().optional(),
  tags: z.array(SessionTagSchema).optional(), // Session tags for categorization
  // Drop only the worktree metadata (not the whole session, and not the whole
  // list) when a persisted session settings file predates the required
  // `lifecycle`/`repoRoot` fields or was hand-edited into an invalid shape.
  worktree: SessionWorktreeMetadataSchema.optional().catch(undefined),
  artifacts: SessionArtifactsSchema.optional().catch(undefined), // Artifacts (PRs, issues, pages) the session created
  mission: z
    .object({
      state: z.nativeEnum(MissionState),
      title: OptionalMissionStringSchema,
      workingDirectory: OptionalMissionStringSchema,
      createdAt: OptionalMissionStringSchema,
      updatedAt: OptionalMissionStringSchema,
      elapsedMs: OptionalMissionNumberSchema,
      completedFeatures: OptionalMissionNumberSchema,
      totalFeatures: OptionalMissionNumberSchema,
    })
    .optional()
    .catch(undefined),
});

export const DaemonListOpenedSessionsResultSchema = z.object({
  sessions: filterInvalidArrayEntries(DaemonOpenedSessionInfoSchema),
});

export const DaemonListAvailableSessionsResultSchema = z.object({
  sessions: filterInvalidArrayEntries(DaemonAvailableSessionInfoSchema),
  hasMore: z.boolean(),
  /**
   * Fractional epoch seconds, present exactly when `hasMore` is true. Pass it back
   * unchanged as `endBefore`; on a strict page, with `nextCursorSessionId` as
   * `strictPage.afterSessionId`.
   */
  nextCursor: z.number().optional(),
  /** On a strict page, the id of the session `nextCursor` stops at; present exactly when `nextCursor` is. */
  nextCursorSessionId: z.string().optional(),
});

export const DaemonGetSessionMessagesResultSchema = z.object({
  messages: filterInvalidArrayEntries(FactoryDroidMessageSchema),
  hasMore: z.boolean(),
  nextCursor: z.string().optional(),
  /**
   * The transcript holds no row for the request's `cursor`, so the rows
   * before it are unknown, not absent. `messages` is empty and `hasMore`
   * false, which a reader from before this field takes as the start of
   * history.
   */
  cursorUnplaced: z.literal(true).optional().catch(undefined),
});

export const DaemonGetMessageBlocksResultSchema = z.object({
  blocks: filterInvalidArrayEntries(
    z.object({
      messageId: z.string(),
      blockIndex: z.number().int().nonnegative(),
      block: ContentBlockSchema,
    })
  ),
});

// eslint-disable-next-line factory/constants-file-organization -- PLT-76: migrated from file-level disable
export const DaemonUpdateSessionSettingsResultSchema =
  UpdateSessionSettingsResultSchema;

export const DaemonGetUserInfoResultSchema = z.object({
  userId: z.string(),
  orgId: z.string(),
});

// eslint-disable-next-line factory/constants-file-organization -- PLT-76: migrated from file-level disable
export const DaemonValidateWorkingDirectoryResultSchema =
  ValidateWorkingDirectoryResultSchema;

// Permission request schemas - extend client schemas with sessionId
export const DaemonRequestPermissionParamsSchema =
  RequestPermissionRequestParamsSchema.extend({
    sessionId: z.string(),
  });

export const DaemonRequestPermissionResultSchema =
  RequestPermissionResultSchema.and(z.object({ sessionId: z.string() }));

// AskUser request schemas - extend droid schemas with sessionId
export const DaemonAskUserParamsSchema = AskUserRequestParamsSchema.extend({
  sessionId: z.string(),
});

export const DaemonAskUserResultSchema = AskUserResultSchema.extend({
  sessionId: z.string(),
});

// Picker request schemas - extend droid schemas with sessionId
export const DaemonPickOptionsParamsSchema =
  PickOptionsRequestParamsSchema.extend({
    sessionId: z.string(),
  });

export const DaemonPickOptionsResultSchema = PickOptionsResultSchema.extend({
  sessionId: z.string(),
});

// ============================================================
// List Files
// ============================================================

export const DaemonListFilesRequestParamsSchema = z.object({
  sessionId: z.string(),
  /** Request-local directory; omission uses the session cwd without changing it. */
  cwd: z.string().optional(),
  showHidden: z.boolean().optional().default(false),
  /**
   * Workspace-relative directory to scope the listing to. Scoped results are
   * still workspace-relative (prefixed with this path). Lets clients load a
   * truncated workspace progressively, one subtree at a time. Older daemons
   * ignore this param and return the workspace-root listing instead, so
   * callers must tolerate unscoped responses.
   */
  path: z.string().optional(),
});

export const DaemonListFilesResultSchema = z.object({
  files: z.array(z.string()),
  /** Total discovered paths when ripgrep completed without an output cap. */
  totalFiles: z.number().int().nonnegative().optional(),
  /** Whether the daemon omitted paths due to a count, byte, or scan limit. */
  truncated: z.boolean().optional(),
  /**
   * Directories guaranteed present after a breadth-first fallback walk
   * (workspace-relative, no trailing slash). Lets clients render folders whose
   * files all live deeper than the listed levels.
   */
  directories: z.array(z.string()).optional(),
  /**
   * Depth (path segments, relative to the listing root) up to which BOTH
   * files and directories are fully enumerated. Only set when a partial scan
   * used the breadth-first fallback.
   */
  completeDepth: z.number().int().nonnegative().optional(),
});

export const DaemonListFilesRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.LIST_FILES),
  params: DaemonListFilesRequestParamsSchema,
});

export const DaemonListFilesResponseSchema =
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonListFilesResultSchema,
  });

// ============================================================
// Search Files (Fuzzy Search)
// ============================================================

export const DaemonSearchFilesRequestParamsSchema = z.object({
  sessionId: z.string(),
  /** Request-local directory; omission uses the session cwd without changing it. */
  cwd: z.string().optional(),
  query: z.string(),
  maxResults: z.number().optional().default(60),
  showHidden: z.boolean().optional().default(false),
});

export const DaemonSearchFilesResultSchema = z.object({
  files: z.array(z.string()),
  totalFiles: z.number(),
});

export const DaemonSearchFilesRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.SEARCH_FILES),
  params: DaemonSearchFilesRequestParamsSchema,
});

export const DaemonSearchFilesResponseSchema =
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonSearchFilesResultSchema,
  });

// ============================================================
// Resolve File Links (which entry a chat file link opens)
// ============================================================

export const DaemonResolveFileLinksRequestParamsSchema = z.object({
  sessionId: z.string(),
  /**
   * The message whose text holds the links. Only the tool calls in it and in
   * earlier records count as files the session touched, so later work cannot
   * change what an earlier link meant.
   */
  messageId: z.string(),
  /**
   * Paths as the message wrote them, without a `:line[:column]` suffix, each
   * decided independently. The count bounds the work one request can ask for.
   */
  tokens: z.array(z.string()).min(1).max(50),
});

export const DaemonFileLinkSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal(DaemonFileLinkKind.File),
      /**
       * Relative to the working directory when inside it, absolute outside
       * it. POSIX separators except on a Windows daemon's absolute paths.
       */
      path: z.string(),
    }),
    z.object({
      kind: z.literal(DaemonFileLinkKind.Folder),
      /**
       * Ends with `/`. A folder strictly inside the working directory is its
       * real path relative to it, with POSIX separators; a folder outside it
       * (a directory symlink leaving it included) is its absolute real path.
       * A filesystem root keeps the daemon's own separator (`/`, or `C:\` on
       * a Windows daemon).
       */
      path: z.string(),
    }),
    z.object({
      kind: z.literal(DaemonFileLinkKind.Ambiguous),
      count: z.number().int().min(2),
    }),
    /** Also the working directory itself, which is never a link. */
    z.object({ kind: z.literal(DaemonFileLinkKind.Missing) }),
    /**
     * Also any file or folder outside the working directory when the caller
     * is a shared-session member, who may only open entries inside it.
     */
    z.object({ kind: z.literal(DaemonFileLinkKind.Unknown) }),
  ])
  // A decision this client does not know opens nothing.
  .catch({ kind: DaemonFileLinkKind.Unknown });

export const DaemonResolveFileLinksResultSchema = z.object({
  /** One decision per requested token, in request order. */
  links: z.array(DaemonFileLinkSchema),
});

export const DaemonResolveFileLinksRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.RESOLVE_FILE_LINKS),
    params: DaemonResolveFileLinksRequestParamsSchema,
  });

export const DaemonResolveFileLinksResponseSchema =
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonResolveFileLinksResultSchema,
  });

// ============================================================
// Search Sessions (Full-text search across session history)
// ============================================================

const SessionSearchDocKindSchema = z.nativeEnum(SessionSearchDocKind);

export const DaemonSearchSessionsRequestParamsSchema = z.object({
  query: z.string(),
  kind: z.union([SessionSearchDocKindSchema, z.literal('all')]).optional(),
  limitSessions: z.number().optional(),
  limitHitsPerSession: z.number().optional(),
  contextChars: z.number().optional(),
  /** Epoch milliseconds; only sessions updated at or after this are scanned. */
  updatedAfterMs: z.number().optional(),
  /** Epoch milliseconds; only sessions updated strictly before this are scanned. */
  updatedBeforeMs: z.number().optional(),
});

const SESSION_SEARCH_MESSAGE_ROLES = ['user', 'assistant'] as const;
const SessionSearchMessageRoleSchema = z.enum(SESSION_SEARCH_MESSAGE_ROLES);
const SessionSearchMessageRoles: ReadonlySet<string> = new Set(
  SESSION_SEARCH_MESSAGE_ROLES
);

const DaemonSearchSessionsHitBaseSchema = z.object({
  docId: z.string(),
  kind: SessionSearchDocKindSchema,
  score: z.number().optional(),
  toolName: z.string().optional(),
  messageRole: SessionSearchMessageRoleSchema.optional(),
  snippets: z.array(z.string()),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const DaemonSearchSessionsHitSchema = z.preprocess((value) => {
  if (!isRecord(value)) {
    return value;
  }

  if (
    value.messageRole === undefined ||
    (typeof value.messageRole === 'string' &&
      SessionSearchMessageRoles.has(value.messageRole))
  ) {
    return value;
  }

  return { ...value, messageRole: undefined };
}, DaemonSearchSessionsHitBaseSchema);

export const DaemonSearchSessionsSessionResultSchema = z.object({
  sessionId: z.string(),
  title: z.string().optional(),
  updatedAt: z.number().optional(), // Unix timestamp in milliseconds for sorting
  hits: filterInvalidArrayEntries(DaemonSearchSessionsHitSchema),
  totals: z
    .object({
      byKind: z.record(z.number()).optional(),
      toolUse: z.record(z.number()).optional(),
      toolResult: z.record(z.number()).optional(),
    })
    .optional(),
});

export const DaemonSearchSessionsResultSchema = z.object({
  query: z.string(),
  sessions: filterInvalidArrayEntries(DaemonSearchSessionsSessionResultSchema),
  /**
   * `false` when the session index stopped before deciding the requested
   * page (its deadline, or a read or matcher failure), so the sessions may be
   * partial; absent otherwise and from the legacy engine.
   */
  complete: z.boolean().optional(),
});

export const DaemonSearchSessionsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.SEARCH_SESSIONS),
    params: DaemonSearchSessionsRequestParamsSchema,
  });

export const DaemonSearchSessionsResponseSchema =
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonSearchSessionsResultSchema,
  });

/**
 * Stops a `SEARCH_SESSIONS` request this connection sent and the daemon is
 * still running; that request then answers with `REQUEST_CANCELLED`. A daemon
 * without this method answers `METHOD_NOT_FOUND` and finishes the search.
 */
export const DaemonCancelSearchSessionsRequestParamsSchema = z.object({
  /** The JSON-RPC id of the search request. */
  requestId: z.string(),
});

export const DaemonCancelSearchSessionsResultSchema = z.object({
  /** False when no such search was running on this connection. */
  cancelled: z.boolean(),
});

export const DaemonCancelSearchSessionsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.CANCEL_SEARCH_SESSIONS),
    params: DaemonCancelSearchSessionsRequestParamsSchema,
  });

// ============================================================
// Archive Session
// ============================================================

export const DaemonArchiveSessionRequestParamsSchema = z.object({
  sessionId: z.string(),
  /**
   * Archive the session even though its agent is mid-turn or it still has
   * background work. Without it the daemon refuses with a `CONFLICT` error a
   * session that is not idle, and an idle one whose worker counts background
   * work it still owes (`data.reason` is then
   * `DaemonArchiveRefusalReason.BackgroundWork`): archiving stops neither, so
   * an unforced archive would hide a session that keeps working and keeps
   * spending. A client that has confirmed the archive with the user sends
   * this.
   */
  force: z.boolean().optional(),
});

export const DaemonArchiveSessionResultSchema = z.object({
  success: z.boolean(),
  archivedAt: z.string(), // ISO timestamp
});

export const DaemonArchiveSessionRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.ARCHIVE_SESSION),
    params: DaemonArchiveSessionRequestParamsSchema,
  });

export const DaemonArchiveSessionResponseSchema = createResponseSchema(
  DaemonArchiveSessionResultSchema
);

// ============================================================
// Unarchive Session
// ============================================================

export const DaemonUnarchiveSessionRequestParamsSchema = z.object({
  sessionId: z.string(),
});

export const DaemonUnarchiveSessionResultSchema = z.object({
  success: z.boolean(),
});

export const DaemonUnarchiveSessionRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.UNARCHIVE_SESSION),
    params: DaemonUnarchiveSessionRequestParamsSchema,
  });

export const DaemonUnarchiveSessionResponseSchema = createResponseSchema(
  DaemonUnarchiveSessionResultSchema
);

// ============================================================
// Session archive state changed (daemon-wide broadcast)
// ============================================================

/** Broadcast a daemon-side archive or unarchive to connected clients. */
export const DaemonSessionArchiveStateChangedNotificationParamsSchema =
  z.object({
    sessionId: z.string(),
    archivedAt: z.string().optional(),
    title: z.string().optional(),
    cwd: z.string().optional(),
    repoRoot: z.string().optional(),
    worktreeRemoved: z.boolean().optional(),
  });

export const DaemonSessionArchiveStateChangedNotificationSchema =
  JsonRpcBaseNotificationSchema.extend({
    method: z.literal(DaemonSessionEvent.ARCHIVE_STATE_CHANGED),
    params: DaemonSessionArchiveStateChangedNotificationParamsSchema,
  });

// Retained for protocol compatibility with older daemons and clients.
const DaemonSetupStepKindSchema = z.enum([
  'worktree-creation',
  'worktree-setup-script',
  'origin-pull',
]);

export const DaemonSetupStepProgressNotificationParamsSchema = z.object({
  sessionId: z.string(),
  kind: DaemonSetupStepKindSchema,
  text: z.string(),
});

export const DaemonSetupStepProgressNotificationSchema =
  JsonRpcBaseNotificationSchema.extend({
    method: z.literal(DaemonSessionEvent.SETUP_STEP_PROGRESS),
    params: DaemonSetupStepProgressNotificationParamsSchema,
  });

// ============================================================
// Optimistic session message (daemon-wide broadcast)
// ============================================================

/**
 * Stages standard messages before their authoritative transcript records
 * exist. Daemon-wide delivery supports work performed before a session has
 * listeners; clients without local state for the session ignore it.
 */
export const DaemonOptimisticMessageNotificationParamsSchema = z.object({
  sessionId: z.string(),
  requestId: z.string(),
  messages: filterInvalidArrayEntries(FactoryDroidMessageSchema, 1),
  leadingOrder: z.number().int().nonnegative().optional(),
});

export const DaemonOptimisticMessageNotificationSchema =
  JsonRpcBaseNotificationSchema.extend({
    method: z.literal(DaemonSessionEvent.OPTIMISTIC_MESSAGE),
    params: DaemonOptimisticMessageNotificationParamsSchema,
  });

// ============================================================
// Worktree branch changed (daemon-wide broadcast)
// ============================================================

/**
 * The branch a worktree checkout has now, whenever it stops being the one the
 * daemon last reported: the checkout switched branches, or the daemon renamed
 * the branch it derived for a worktree session once that session had a real
 * title. Both leave a client naming a branch the checkout is no longer on, and
 * neither is something the client asking necessarily started.
 *
 * Keyed by checkout rather than by session because a branch belongs to the
 * checkout: every session in it shares the branch, and the checkout outlives
 * them.
 *
 * `branch` is absent for a detached HEAD, or a checkout whose HEAD cannot be
 * read; a client shows no branch rather than the last one it knew. A move
 * between detached commits is reported too, so a client showing the commit
 * reads the checkout again.
 */
export const DaemonWorktreeBranchChangedNotificationParamsSchema = z.object({
  checkoutPath: z.string(),
  branch: z.string().optional(),
});

export const DaemonWorktreeBranchChangedNotificationSchema =
  JsonRpcBaseNotificationSchema.extend({
    method: z.literal(DaemonWorktreeEvent.BRANCH_CHANGED),
    params: DaemonWorktreeBranchChangedNotificationParamsSchema,
  });

/** A checkout was removed, so clients must discard it as parent provenance. */
export const DaemonWorktreeRemovedNotificationParamsSchema = z.object({
  checkoutPath: z.string(),
});

export const DaemonWorktreeRemovedNotificationSchema =
  JsonRpcBaseNotificationSchema.extend({
    method: z.literal(DaemonWorktreeEvent.REMOVED),
    params: DaemonWorktreeRemovedNotificationParamsSchema,
  });

// ============================================================
// Session presence (typing, viewing)
// ============================================================

/**
 * A client reporting what its user is doing in a session. It names no person:
 * the daemon attributes the report to the connection's authenticated identity.
 */
export const DaemonReportSessionPresenceNotificationParamsSchema = z.object({
  sessionId: z.string(),
  /** Undefined when a newer peer sends an activity this reader does not know; readers drop those. */
  activity: z.nativeEnum(SessionPresenceActivity).optional().catch(undefined),
});

export const DaemonReportSessionPresenceNotificationSchema =
  JsonRpcBaseNotificationSchema.extend({
    method: z.literal(DaemonClientNotificationMethod.REPORT_SESSION_PRESENCE),
    params: DaemonReportSessionPresenceNotificationParamsSchema,
  });

/** The person a presence report came from, as the daemon authenticated them. */
export const DaemonSessionPresenceUserSchema = z.object({
  userId: z.string(),
  name: z.string().optional(),
});

/** Someone else in the session is typing or viewing it. */
export const DaemonSessionPresenceNotificationParamsSchema =
  DaemonReportSessionPresenceNotificationParamsSchema.extend({
    user: DaemonSessionPresenceUserSchema,
  });

export const DaemonSessionPresenceNotificationSchema =
  JsonRpcBaseNotificationSchema.extend({
    method: z.literal(DaemonSessionPresenceEvent.PRESENCE),
    params: DaemonSessionPresenceNotificationParamsSchema,
  });

// ============================================================
// Rename Session
// ============================================================

export const DaemonRenameSessionRequestParamsSchema = z.object({
  sessionId: z.string(),
  title: z.string(),
  /**
   * Add a rename message to the transcript. The daemon cannot tell a shared
   * session from a private one, so the owner's app sets this for a shared
   * session; a member's rename adds the message without it.
   */
  announce: z.boolean().optional(),
});

export const DaemonRenameSessionResultSchema = z.object({
  success: z.boolean(),
});

export const DaemonRenameSessionRequestSchema = JsonRpcBaseRequestSchema.extend(
  {
    method: z.literal(DaemonDroidMethod.RENAME_SESSION),
    params: DaemonRenameSessionRequestParamsSchema,
  }
);

export const DaemonRenameSessionResponseSchema =
  createAckCompatibleResponseSchema(DaemonRenameSessionResultSchema);

// ============================================================
// Git Branches
// ============================================================

export const DaemonListGitBranchesRequestParamsSchema = z.object({
  cwd: z.string(),
  /**
   * Whether to discover branches that exist only on origin. Optional so newer
   * clients can continue listing local branches through older request shapes.
   */
  includeOriginBranches: z.boolean().optional(),
});

export const DaemonCheckoutGitBranchConflictDataSchema = z.object({
  reason: z.literal('branch_occupied_by_managed_worktree'),
  worktree: z.discriminatedUnion('lifecycle', [
    SessionWorktreeMetadataSchema.pick({
      path: true,
      repoRoot: true,
    })
      .required()
      .extend({
        lifecycle: z.literal(WorktreeLifecycle.Ephemeral),
        sessionId: z.string(),
      }),
    SessionWorktreeMetadataSchema.pick({
      path: true,
      repoRoot: true,
    })
      .required()
      .extend({
        lifecycle: z.literal(WorktreeLifecycle.Persistent),
      }),
  ]),
});

export const DaemonListGitBranchesResultSchema = z.object({
  isGitRepository: z.boolean(),
  branches: z.array(z.string()),
  /**
   * Branches found on origin that do not yet exist locally. Optional for
   * compatibility with daemons predating remote branch discovery.
   */
  originBranches: z.array(z.string()).optional(),
  /** Whether origin branch discovery is still refreshing in the background. */
  originBranchesPending: z.boolean().optional(),
  currentBranch: z.string().nullable(),
  /**
   * The abbreviated commit HEAD points at when no branch is checked out, so a
   * client can name a detached HEAD while `currentBranch` is null. Optional for
   * compatibility with daemons predating it.
   */
  detachedHeadCommit: z.string().optional(),
  /** The repository's default branch, when it has one. */
  defaultBranch: z.string().optional(),
  /**
   * Local branches currently held by a checkout in this repository. Optional
   * for compatibility with daemons predating branch-mode selection.
   */
  checkedOutBranches: filterInvalidArrayEntries(
    z.object({
      branch: z.string(),
      path: z.string(),
      /** Branch-switch conflict details for a Factory-managed worktree. */
      conflict: DaemonCheckoutGitBranchConflictDataSchema.optional(),
    })
  ).optional(),
});

export const DaemonListGitBranchesRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.LIST_GIT_BRANCHES),
    params: DaemonListGitBranchesRequestParamsSchema,
  });

export const DaemonListGitBranchesResponseSchema = createResponseSchema(
  DaemonListGitBranchesResultSchema
);

export const DaemonCheckoutGitBranchRequestParamsSchema = z.object({
  cwd: z.string(),
  branch: z.string(),
  create: z.boolean().optional(),
  /**
   * Create a local tracking branch from the same-named origin branch. The
   * daemon fetches that branch first, so the new branch starts at origin's tip.
   */
  createFromOrigin: z.boolean().optional(),
  /**
   * @deprecated Accepted only for wire compatibility, ignored by the daemon.
   * Older clients send it with `createFromOrigin`, which already starts the
   * branch at origin's tip. Protocol fields cannot be removed from shipped
   * schemas.
   */
  pullFromOrigin: z.boolean().optional(),
  resolution: z.enum(['stash', 'commit']).optional(),
});

export const DaemonCheckoutGitBranchResultSchema = z.discriminatedUnion(
  'status',
  [
    z.object({
      status: z.literal('checked_out'),
      currentBranch: z.string(),
      /**
       * @deprecated Never set, since checkout does not pull. Protocol fields
       * cannot be removed from shipped schemas.
       */
      pullFailure: z.string().optional(),
    }),
    z.object({
      status: z.literal('needs_resolution'),
      message: z.string(),
      changedFiles: z.number(),
      additions: z.number(),
      deletions: z.number(),
      untrackedFiles: z.number().default(0),
    }),
  ]
);

export const DaemonCheckoutGitBranchRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.CHECKOUT_GIT_BRANCH),
    params: DaemonCheckoutGitBranchRequestParamsSchema,
  });

export const DaemonCheckoutGitBranchResponseSchema = createResponseSchema(
  DaemonCheckoutGitBranchResultSchema
);

export const DaemonGetGitBranchDivergenceRequestParamsSchema = z.object({
  cwd: z.string(),
  branch: z.string(),
});

/**
 * `ahead`/`behind` are counted against the freshly fetched upstream ref.
 * `no_remote` means there is nothing to compare to (no remote configured, or
 * the remote has no such branch); `unavailable` means the comparison could not
 * be made right now (remote unreachable, unreadable git output), which is a
 * transient condition the caller should not report as "no remote".
 */
export const DaemonGetGitBranchDivergenceResultSchema = z.discriminatedUnion(
  'status',
  [
    z.object({
      status: z.literal('tracked'),
      ahead: z.number().int().nonnegative(),
      behind: z.number().int().nonnegative(),
    }),
    z.object({
      status: z.literal('no_remote'),
    }),
    z.object({
      status: z.literal('unavailable'),
    }),
  ]
);

export const DaemonGetGitBranchDivergenceRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.GET_GIT_BRANCH_DIVERGENCE),
    params: DaemonGetGitBranchDivergenceRequestParamsSchema,
  });

export const DaemonGetGitBranchDivergenceResponseSchema = createResponseSchema(
  DaemonGetGitBranchDivergenceResultSchema
);

// ============================================================
// Folder Starter Signals
// ============================================================

export const DaemonGetFolderStarterSignalsRequestParamsSchema = z.object({
  cwd: z.string(),
});

/**
 * What a local folder looks like, read from git and the filesystem without
 * any network access, so empty-session starter ideas can name real work.
 * Commands are derived from manifests (package.json scripts, Cargo.toml,
 * go.mod, pyproject, ...) and are suggestions, never run by the daemon.
 */
export const DaemonGetFolderStarterSignalsResultSchema = z.object({
  isGitRepository: z.boolean(),
  /** Absent when HEAD is detached. */
  currentBranch: z.string().optional(),
  defaultBranch: z.string().optional(),
  /** Entries in `git status --porcelain`, untracked directories counted once. */
  changedFileCount: z.number().optional(),
  /** Commits on HEAD not on the default branch; absent on the default branch. */
  commitsAheadOfDefault: z.number().optional(),
  /** Most common tracked source language, by file count. */
  primaryLanguage: z.string().optional(),
  /** Absent when the tracked-file listing was cut short or unreadable. */
  hasTests: z.boolean().optional(),
  testCommand: z.string().optional(),
  lintCommand: z.string().optional(),
});

export const DaemonGetFolderStarterSignalsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.GET_FOLDER_STARTER_SIGNALS),
    params: DaemonGetFolderStarterSignalsRequestParamsSchema,
  });

export const DaemonGetFolderStarterSignalsResponseSchema = createResponseSchema(
  DaemonGetFolderStarterSignalsResultSchema
);

// ============================================================
// Mission Agent Roster
// ============================================================

export const DaemonGetMissionAgentRosterRequestParamsSchema = z.object({
  /** The mission's id, which is its orchestrator's session id. */
  sessionId: z.string(),
});

/**
 * The agents a mission's orchestrator recorded on this machine, each by its
 * nonblank session title here, else the title the orchestrator recorded,
 * even when the organization stores no session titles on the server. Empty
 * when the orchestrator runs elsewhere. Archive state stays the server's.
 */
export const DaemonGetMissionAgentRosterResultSchema = z.object({
  agents: readableListSchema(
    z.object({
      sessionId: z.string(),
      title: z.string(),
    })
  ),
});

export const DaemonGetMissionAgentRosterRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.GET_MISSION_AGENT_ROSTER),
    params: DaemonGetMissionAgentRosterRequestParamsSchema,
  });

export const DaemonGetMissionAgentRosterResponseSchema = createResponseSchema(
  DaemonGetMissionAgentRosterResultSchema
);

// ============================================================
// Subagent sessions
// ============================================================

export const DaemonListSubagentSessionIdsRequestParamsSchema = z.object({
  sessionId: z.string(),
});

/**
 * The sessions `sessionId` started with the Task tool, running or finished,
 * in the order its Task ledger recorded them. A subagent that a later Task
 * resumed belongs to that Task's session instead. Only sessions that exist
 * on this machine and that the caller's organization can read.
 */
export const DaemonListSubagentSessionIdsResultSchema = z.object({
  sessionIds: z.array(z.string()),
});

export const DaemonListSubagentSessionIdsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.LIST_SUBAGENT_SESSION_IDS),
    params: DaemonListSubagentSessionIdsRequestParamsSchema,
  });

export const DaemonListSubagentSessionIdsResponseSchema = createResponseSchema(
  DaemonListSubagentSessionIdsResultSchema
);

export const DaemonObserveSessionRequestParamsSchema = z.object({
  sessionId: z.string(),
  /**
   * `true` asks for copies of the session's broadcast notifications, marked
   * `observed`, from the worker hosting it now. `false` stops them.
   */
  observe: z.boolean(),
});

/**
 * Whether this connection now observes the session. `false` answers every
 * `observe: false`, and an `observe: true` for a session no live worker
 * hosts. An observation ends with one marked `session_unsubscribed` when its
 * worker ends.
 */
export const DaemonObserveSessionResultSchema = z.object({
  observing: z.boolean(),
});

export const DaemonObserveSessionRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.OBSERVE_SESSION),
    params: DaemonObserveSessionRequestParamsSchema,
  });

export const DaemonObserveSessionResponseSchema = createResponseSchema(
  DaemonObserveSessionResultSchema
);

export const DaemonRecordMissionAgentTitleRequestParamsSchema = z.object({
  /** The mission's id, which is its orchestrator's session id. */
  sessionId: z.string(),
  agentSessionId: z.string(),
  /** The title a person gave the agent on its own machine. */
  title: z.string(),
});

/**
 * `recorded` is whether this machine's orchestrator records the agent, and
 * now has the title.
 */
export const DaemonRecordMissionAgentTitleResultSchema = z.object({
  recorded: z.boolean(),
});

export const DaemonRecordMissionAgentTitleRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.RECORD_MISSION_AGENT_TITLE),
    params: DaemonRecordMissionAgentTitleRequestParamsSchema,
  });

export const DaemonRecordMissionAgentTitleResponseSchema = createResponseSchema(
  DaemonRecordMissionAgentTitleResultSchema
);

// ============================================================
// Pull Request Statuses
// ============================================================

/** Lightweight sidebar data, collected without loading sessions or computing diffs. */
export const DaemonCheckoutPullRequestSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.enum(['open', 'draft', 'merged', 'closed']),
    url: z.string(),
  }),
  z.object({ state: z.literal('none') }),
  z.object({ state: z.literal('unavailable') }),
]);

export const DaemonCheckoutMetadataSchema = z.object({
  cwd: z.string(),
  checkoutPath: z.string().optional(),
  /** True only after a successful HEAD read; no branch then means detached. */
  branchKnown: z.boolean(),
  branch: z.string().optional(),
  /** The commit a detached HEAD points at. Absent on older daemons. */
  detachedSha: z.string().optional(),
  observedAt: z.number(),
  /** Opaque identity, never the potentially credential-bearing remote URL. */
  remoteIdentity: z.string().optional(),
  pullRequest: DaemonCheckoutPullRequestSchema.optional().catch(undefined),
  pullRequestPending: z.boolean().optional(),
});

export const DaemonGetCheckoutMetadataRequestParamsSchema = z.object({
  /** Unique per mounted sidebar; an empty list releases its observation lease. */
  subscriptionId: z.string().min(1).max(128),
  directories: z
    .array(z.string().min(1).max(DAEMON_CHECKOUT_METADATA_PATH_MAX_LENGTH))
    .max(DAEMON_CHECKOUT_METADATA_DIRECTORIES_MAX),
  includePullRequest: z.boolean().optional(),
});

export const DaemonGetCheckoutMetadataResultSchema = z.object({
  checkouts: z.array(DaemonCheckoutMetadataSchema),
});

export const DaemonGetCheckoutMetadataRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.GET_CHECKOUT_METADATA),
    params: DaemonGetCheckoutMetadataRequestParamsSchema,
  });

export const DaemonGetCheckoutMetadataResponseSchema = createResponseSchema(
  DaemonGetCheckoutMetadataResultSchema
);

/**
 * What the provider CLI reported. `unavailable` keeps a failed check distinct
 * from `none`, which is what gates opening a new request.
 */
export const DaemonPullRequestStatusSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('open'),
    url: z.string(),
    /** Omitted when the provider CLI reported no usable title. */
    title: z.string().optional(),
  }),
  z.object({ state: z.literal('none') }),
  z.object({
    state: z.literal('unavailable'),
    reason: z
      .nativeEnum(DaemonPullRequestUnavailableReason)
      .catch(DaemonPullRequestUnavailableReason.Unknown),
  }),
]);

/**
 * What a status is about. A daemon that predates `url` subjects rejects a
 * request holding one, so a client sends them only to a daemon that reports
 * `supportsPullRequestRecords`.
 */
export const DaemonPullRequestSubjectSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal(DaemonPullRequestSubjectKind.Branch),
    /** The daemon resolves the directory and the branch from this session. */
    sessionId: z.string(),
    /** Request-local panel directory; omission uses the session cwd. */
    cwd: z.string().optional(),
  }),
  z.object({
    kind: z.literal(DaemonPullRequestSubjectKind.Url),
    /** The session whose checkout the provider CLI runs in. */
    sessionId: z.string(),
    cwd: z.string().optional(),
    url: z.string(),
  }),
]);

/**
 * Where a pull request stands, in the vocabulary every surface shares. Unlike
 * `status`, it reports drafts and merged and closed requests.
 */
export const DaemonPullRequestRecordSchema = z.object({
  state: z
    .nativeEnum(DaemonPullRequestState)
    .catch(DaemonPullRequestState.Unavailable),
  url: z.string().optional(),
  title: z.string().optional(),
  number: z.number().optional(),
  baseBranch: z.string().optional(),
  provider: z.nativeEnum(GitProvider).optional().catch(undefined),
  reason: z
    .nativeEnum(DaemonPullRequestUnavailableReason)
    .optional()
    .catch(undefined),
});

export const DaemonPullRequestLookupSchema = z.object({
  subject: DaemonPullRequestSubjectSchema,
  /** Discards any cached answer for this subject before resolving. */
  invalidate: z.boolean().optional(),
  reason: z
    .nativeEnum(DaemonPullRequestLookupReason)
    .optional()
    .catch(undefined),
});

export const DaemonPullRequestStatusResultSchema = z.object({
  /** Echoed so a client can match an answer to the subject it asked about. */
  subject: DaemonPullRequestSubjectSchema,
  /** The branch the answer belongs to, so a stale reply can be discarded. */
  branch: z.string().nullable(),
  status: DaemonPullRequestStatusSchema.nullable(),
  /** When the lookup behind `status` ran, so clients can order writes. */
  resolvedAt: z.number(),
  /**
   * How long this answer stands before the daemon would look it up again, so
   * clients need no lifetime policy of their own. Zero when nothing was
   * resolved.
   */
  staleAfterMs: z.number(),
  /**
   * Who serves the remote this lookup ran against, established as part of the
   * lookup itself. Reported here as well as on the diff so a client learns an
   * enterprise host's provider without waiting for the next diff.
   */
  provider: z.nativeEnum(GitProvider).optional().catch(undefined),
  /**
   * The remote the answer describes. A repointed origin leaves the branch name
   * standing, so `branch` alone cannot tell an answer about the old remote from
   * one about the new. Omitted by a daemon that predates this field, whose
   * answers a client therefore has to take as given.
   */
  remoteUrl: z.string().nullable().optional(),
  /**
   * The full answer `status` projects for older clients. Omitted by a daemon
   * that predates it, and when nothing was resolved.
   */
  record: DaemonPullRequestRecordSchema.optional().catch(undefined),
  /**
   * The checkout is on its repository's default branch, which is never
   * associated with a pull request, so the daemon does not look one up.
   */
  isDefaultBranch: z.boolean().optional(),
});

export const DaemonResolvePullRequestStatusesRequestParamsSchema = z.object({
  /**
   * Bounded because every lookup can cost a provider CLI run; a client that
   * wants more asks again rather than fanning out without limit.
   */
  lookups: z
    .array(DaemonPullRequestLookupSchema)
    .max(DAEMON_PULL_REQUEST_LOOKUPS_MAX),
});

export const DaemonResolvePullRequestStatusesResultSchema = z.object({
  /** One entry per requested lookup, in the order they were asked for. */
  statuses: filterInvalidArrayEntries(DaemonPullRequestStatusResultSchema),
});

export const DaemonResolvePullRequestStatusesRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.RESOLVE_PULL_REQUEST_STATUSES),
    params: DaemonResolvePullRequestStatusesRequestParamsSchema,
  });

export const DaemonResolvePullRequestStatusesResponseSchema =
  createResponseSchema(DaemonResolvePullRequestStatusesResultSchema);

// ============================================================
// Get Git Diff
// ============================================================

export const DaemonGetGitDiffRequestParamsSchema = z.object({
  sessionId: z.string(),
  /** Request-local directory; omission uses the session cwd without changing it. */
  cwd: z.string().optional(),
  baseBranch: z.string().optional(),
  statsOnly: z.boolean().optional(),
});

export const DaemonGetGitDiffFileSchema = z.object({
  path: z.string(),
  additions: z.number(),
  deletions: z.number(),
  status: z.string(),
});

export const DaemonGetGitDiffCommitSchema = z.object({
  hash: z.string(),
  message: z.string(),
});

const DaemonGetGitDiffUnavailableReasonSchema = z
  .nativeEnum(DaemonGetGitDiffUnavailableReason)
  .catch(DaemonGetGitDiffUnavailableReason.Unknown);

export const DaemonGetGitDiffDataSchema = z.object({
  diff: z.string(),
  branch: z.string(),
  baseBranch: z.string(),
  files: z.array(DaemonGetGitDiffFileSchema),
  totalAdditions: z.number(),
  totalDeletions: z.number(),
  remoteUrl: z.string().nullable(),
  commits: z.array(DaemonGetGitDiffCommitSchema),
  committedDiff: z.string().default(''),
  committedFiles: z.array(DaemonGetGitDiffFileSchema).default([]),
  committedTotalAdditions: z.number().default(0),
  committedTotalDeletions: z.number().default(0),
  localDiff: z.string().default(''),
  localFiles: z.array(DaemonGetGitDiffFileSchema).default([]),
  localTotalAdditions: z.number().default(0),
  localTotalDeletions: z.number().default(0),
  unstagedDiff: z.string().default(''),
  unstagedFiles: z.array(DaemonGetGitDiffFileSchema).default([]),
  unstagedTotalAdditions: z.number().default(0),
  unstagedTotalDeletions: z.number().default(0),
  pushableCommitCount: z.number().optional(),
  /** Whether `branch` carries a commit rather than a checked-out branch name. */
  isDetachedHead: z.boolean().optional(),
  /** What `origin/HEAD` points at, when the remote publishes a default branch. */
  defaultBranch: z.string().optional(),
  /** Whether `baseBranch` names a ref the remote has, so a request can target it. */
  baseBranchExistsOnRemote: z.boolean().optional(),
  /**
   * The last status the daemon resolved for `branch`. Diff requests never run a
   * lookup, so an omitted status means "not resolved yet", never "no request".
   */
  pullRequestStatus: DaemonPullRequestStatusSchema.optional().catch(undefined),
  /**
   * Who serves `remoteUrl`, for a host the client cannot identify on its own.
   * Omitted until the daemon has established it, so a client still falls back
   * to reading the provider off a well-known host.
   */
  pullRequestProvider: z.nativeEnum(GitProvider).optional().catch(undefined),
  /**
   * When the daemon captured these diffs, on the daemon's clock. Echoed back by
   * `get_git_diff_file_contents` so the daemon can refuse to expand a file the
   * agent rewrote after the patch was taken; a client's own clock cannot be
   * compared against a file mtime the daemon reads.
   */
  capturedAtMs: z.number().optional(),
  /**
   * What HEAD pointed at when these diffs were captured. Echoed back by
   * `get_git_diff_file_contents`, which resolves its refs fresh and so would
   * otherwise serve blobs from a commit the patch never described.
   */
  headCommitSha: z.string().optional(),
  /** Resolved old-side revisions used to capture the branch and local patches. */
  branchBaseCommitSha: z.string().optional(),
  localBaseCommitSha: z.string().optional(),
});

export const DaemonGetGitDiffSuccessResultSchema = z.object({
  success: z.literal(true),
  data: DaemonGetGitDiffDataSchema,
});

export const DaemonGetGitDiffUnavailableResultSchema = z.object({
  success: z.literal(false),
  unavailableReason: DaemonGetGitDiffUnavailableReasonSchema,
  unavailableMessage: z.string(),
});

export const DaemonGetGitDiffResultSchema = z.preprocess(
  (value) => {
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !('success' in value)
    ) {
      const legacyResult = DaemonGetGitDiffDataSchema.safeParse(value);
      if (legacyResult.success) {
        return { success: true, data: legacyResult.data };
      }
    }

    return value;
  },
  z.discriminatedUnion('success', [
    DaemonGetGitDiffSuccessResultSchema,
    DaemonGetGitDiffUnavailableResultSchema,
  ])
);

export const DaemonGetGitDiffRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.GET_GIT_DIFF),
  params: DaemonGetGitDiffRequestParamsSchema,
});

export const DaemonGetGitDiffResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonGetGitDiffResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// ============================================================
// Inspect Mission Readiness
// ============================================================

export const DaemonInspectMissionReadinessRequestParamsSchema = z.object({
  cwd: z.string(),
});

export const DaemonInspectMissionReadinessResultSchema = z.object({
  isGitRepo: z.boolean(),
  hasRemote: z.boolean(),
  remoteUrl: z.string().nullable(),
  isEmpty: z.boolean(),
  warning: z
    .object({
      // Inlined from @factory/common MissionReadinessGateState (sdk-ext cannot
      // depend on @factory/common); values mirror that enum exactly.
      state: z.enum(['ok', 'no_git', 'no_remote', 'no_report', 'low_score']),
      // Inlined from @factory/common ReadinessLevel (numeric enum 1-5).
      level: z
        .union([
          z.literal(1),
          z.literal(2),
          z.literal(3),
          z.literal(4),
          z.literal(5),
        ])
        .optional(),
      repoUrl: z.string().optional(),
    })
    .optional()
    .catch(undefined),
});

export const DaemonInspectMissionReadinessRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.INSPECT_MISSION_READINESS),
    params: DaemonInspectMissionReadinessRequestParamsSchema,
  });

export const DaemonInspectMissionReadinessResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonInspectMissionReadinessResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// ============================================================
// Acknowledge Mission Readiness Warning
// ============================================================

export const DaemonAcknowledgeMissionReadinessWarningRequestParamsSchema =
  z.object({
    cwd: z.string(),
  });

export const DaemonAcknowledgeMissionReadinessWarningResultSchema = z.object(
  {}
);

export const DaemonAcknowledgeMissionReadinessWarningRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.ACKNOWLEDGE_MISSION_READINESS_WARNING),
    params: DaemonAcknowledgeMissionReadinessWarningRequestParamsSchema,
  });

export const DaemonAcknowledgeMissionReadinessWarningResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonAcknowledgeMissionReadinessWarningResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// ============================================================
// Folder Trust (SEC-702)
// ============================================================

export const DaemonCheckFolderTrustRequestParamsSchema = z.object({
  path: z.string(),
});

export const DaemonCheckFolderTrustResultSchema = z.object({
  isTrusted: z.boolean(),
  /** Canonical trust root (git root, or the folder itself) a decision applies to. */
  trustRootPath: z.string(),
  /**
   * Whether the client must obtain a trust confirmation before starting a
   * session in this folder. False when the folder is already trusted or the
   * folder-trust feature is disabled.
   */
  promptRequired: z.boolean(),
});

export const DaemonTrustFolderRequestParamsSchema = z.object({
  path: z.string(),
});

export const DaemonTrustFolderResultSchema = z.object({
  trustRootPath: z.string(),
});

export const DaemonCheckFolderTrustRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.CHECK_FOLDER_TRUST),
    params: DaemonCheckFolderTrustRequestParamsSchema,
  });

export const DaemonTrustFolderRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.TRUST_FOLDER),
  params: DaemonTrustFolderRequestParamsSchema,
});

export const DaemonCheckFolderTrustResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonCheckFolderTrustResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const DaemonTrustFolderResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonTrustFolderResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// ============================================================
// Git Push
// ============================================================

export const DaemonGitPushRequestParamsSchema = z.object({
  sessionId: z.string(),
});

export const DaemonGitPushResultSchema = z.object({
  success: z.boolean(),
});

export const DaemonGitPushRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.GIT_PUSH),
  params: DaemonGitPushRequestParamsSchema,
});

export const DaemonGitPushResponseSchema = createResponseSchema(
  DaemonGitPushResultSchema
);

// ============================================================
// Git Commit
// ============================================================

export const DaemonGitCommitRequestParamsSchema = z.object({
  sessionId: z.string(),
  message: z.string(),
});

export const DaemonGitCommitResultSchema = z.object({
  success: z.boolean(),
});

export const DaemonGitCommitRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.GIT_COMMIT),
  params: DaemonGitCommitRequestParamsSchema,
});

export const DaemonGitCommitResponseSchema = createResponseSchema(
  DaemonGitCommitResultSchema
);

// ============================================================
// Create PR
// ============================================================

export const DaemonCreatePRRequestParamsSchema = z.object({
  sessionId: z.string(),
  title: z.string(),
  body: z.string().optional(),
  baseBranch: z.string(),
  draft: z.boolean().optional(),
  // Retired attribution inputs: accepted only for wire compatibility, ignored
  // by the daemon. Protocol fields cannot be removed from shipped schemas.
  linkedTicketIds: z.array(z.string()).optional(),
  linkedTicketUrls: z.array(z.string()).optional(),
  jiraIssueKeys: z.array(z.string()).optional(),
  linearIssueIds: z.array(z.string()).optional(),
});

export const DaemonCreatePRResultSchema = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  state: z.string(),
  draft: z.boolean(),
});

export const DaemonCreatePRRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.CREATE_PR),
  params: DaemonCreatePRRequestParamsSchema,
});

export const DaemonCreatePRResponseSchema = createResponseSchema(
  DaemonCreatePRResultSchema
);

// ============================================================
// Semantic Diff Cache
// ============================================================

export const DaemonGetSemanticDiffCacheRequestParamsSchema = z.object({
  currentBranch: z.string(),
  baseBranch: z.string(),
});

export const DaemonGetSemanticDiffCacheResultSchema = z.object({
  content: z.string().nullable(),
  commitHash: z.string().nullable(),
  truncated: z.boolean(),
});

export const DaemonGetSemanticDiffCacheRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.GET_SEMANTIC_DIFF_CACHE),
    params: DaemonGetSemanticDiffCacheRequestParamsSchema,
  });

export const DaemonGetSemanticDiffCacheResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonGetSemanticDiffCacheResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const DaemonSaveSemanticDiffCacheRequestParamsSchema = z.object({
  currentBranch: z.string(),
  baseBranch: z.string(),
  commitHash: z.string(),
  content: z.string(),
  truncated: z.boolean(),
});

export const DaemonSaveSemanticDiffCacheResultSchema = z.object({
  success: z.boolean(),
});

export const DaemonSaveSemanticDiffCacheRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.SAVE_SEMANTIC_DIFF_CACHE),
    params: DaemonSaveSemanticDiffCacheRequestParamsSchema,
  });

export const DaemonSaveSemanticDiffCacheResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonSaveSemanticDiffCacheResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// ============================================================
// Generate Semantic Diff (Agent Flow)
// ============================================================

export const DaemonGenerateSemanticDiffRequestParamsSchema = z.object({
  sessionId: z.string(),
  diff: z.string(),
  baseBranch: z.string(),
  currentBranch: z.string(),
  commitHash: z.string().optional(),
  modelId: z.string().optional(),
  unstagedDiff: z.string().optional(),
});

export const DaemonGenerateSemanticDiffResultSchema = z.object({
  content: z.string(),
  truncated: z.boolean(),
  sessionId: z.string(),
});

export const DaemonGenerateSemanticDiffRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.GENERATE_SEMANTIC_DIFF),
    params: DaemonGenerateSemanticDiffRequestParamsSchema,
  });

export const DaemonGenerateSemanticDiffResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonGenerateSemanticDiffResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// ============================================================
// Generate Pull Request Layer Manifest (Agent Flow)
// ============================================================

/**
 * @deprecated The PR review page no longer starts walkthrough runs; CI
 * generates walkthroughs with the `pull-request-layer-manifest` skill. Kept
 * for older clients until telemetry shows no remaining callers.
 */
export const DaemonStartPullRequestLayerManifestGenerationRequestParamsSchema =
  z
    .object({
      sessionId: z.string().uuid(),
      prUrl: z.string().url().max(2048),
      /**
       * An existing clone of the pull request's repository. The daemon checks
       * `headSha` out into a disposable detached worktree so the clone's own
       * working tree is never touched.
       */
      repoDir: z.string().min(1).max(4096),
      baseSha: z.string().regex(/^[\da-f]{40}$/i),
      headSha: z.string().regex(/^[\da-f]{40}$/i),
      operation: z.nativeEnum(PullRequestLayerManifestOperation),
      modelId: z.string().optional(),
      reasoningEffort:
        DaemonUpdateSessionDefaultsRequestParamsSchema.shape.reasoningEffort,
    })
    .strict();

/** @deprecated See `DaemonStartPullRequestLayerManifestGenerationRequestParamsSchema`. */
export const DaemonStartPullRequestLayerManifestGenerationResultSchema =
  z.object({
    sessionId: z.string(),
  });

/** @deprecated See `DaemonStartPullRequestLayerManifestGenerationRequestParamsSchema`. */
export const DaemonStartPullRequestLayerManifestGenerationRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(
      DaemonDroidMethod.START_PULL_REQUEST_LAYER_MANIFEST_GENERATION
    ),
    params: DaemonStartPullRequestLayerManifestGenerationRequestParamsSchema,
  });

/** @deprecated See `DaemonStartPullRequestLayerManifestGenerationRequestParamsSchema`. */
export const DaemonStartPullRequestLayerManifestGenerationResponseSchema =
  z.union([
    JsonRpcBaseResponseSuccessSchema.extend({
      result: DaemonStartPullRequestLayerManifestGenerationResultSchema,
    }),
    JsonRpcBaseResponseFailureSchema,
  ]);

// Get Proxy Token
// ============================================================

export const DaemonGetProxyTokenResultSchema = z.object({
  token: z.string(),
});

export const DaemonGetProxyTokenRequestSchema = JsonRpcBaseRequestSchema.extend(
  {
    method: z.literal(DaemonDroidMethod.GET_PROXY_TOKEN),
  }
);

export const DaemonGetProxyTokenResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonGetProxyTokenResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// Get Workspace File Content
// ============================================================

const DaemonGetWorkspaceFileContentRequestParamsSchema = z.object({
  sessionId: z.string(),
  /** Request-local directory; omission uses the session cwd without changing it. */
  cwd: z.string().optional(),
  filePath: z.string(),
  /**
   * Return file metadata without reading file content. `content` is empty.
   */
  metadataOnly: z.boolean().optional(),
  /**
   * With `metadataOnly`, answer a directory target with `isDirectory`
   * instead of failing. Daemons without this field still reject directories.
   */
  allowDirectory: z.boolean().optional(),
  /**
   * How the file bytes should be encoded in the response. `utf8` (default)
   * returns decoded text for source/markdown previews; `base64` returns the
   * raw bytes for binary previews (PDF, images) that the client turns into a
   * blob URL.
   */
  encoding: z.enum(['utf8', 'base64']).optional(),
});

export const DaemonGetWorkspaceFileContentResultSchema = z.object({
  content: z.string(),
  byteLength: z.number(),
  /**
   * Encoding of `content`: decoded text (`utf8`) or raw bytes (`base64`).
   * Optional for protocol back-compat; absent responses are treated as
   * `utf8` by the client.
   */
  encoding: z.enum(['utf8', 'base64']).optional().catch(undefined),
  /** Best-effort MIME type derived from the file extension, when known. */
  mimeType: z.string().optional(),
  /**
   * Set when a `utf8` request targeted a file whose bytes are not valid text
   * (e.g. a binary file opened by the generic code renderer). The client
   * shows a "binary file" guard instead of rendering garbage.
   */
  isBinary: z.boolean().optional(),
  /**
   * SHA-256 hex digest of the returned bytes. Present on full text reads so
   * an editor can hand it back as `baseFingerprint` when writing the file.
   */
  fingerprint: z.string().optional(),
  /** Set when an `allowDirectory` metadata request targeted a directory. */
  isDirectory: z.boolean().optional(),
  /**
   * The file's modification time in whole milliseconds, taken before its
   * bytes are read. Inside a workstream's local shared folder this is the
   * version `list_shared_folder` reports and `write_shared_folder_file`
   * takes as `baseModifiedAtMs`. Absent for directories.
   */
  modifiedAtMs: z.number().int().nonnegative().optional(),
});

export const DaemonGetWorkspaceFileContentRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.GET_WORKSPACE_FILE_CONTENT),
    params: DaemonGetWorkspaceFileContentRequestParamsSchema,
  });

export const DaemonGetWorkspaceFileContentResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonGetWorkspaceFileContentResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// Get Transcript Media
// ============================================================

// Refused with a `DaemonTranscriptMediaRefusalReason` as `data.reason`.
const DaemonGetTranscriptMediaRequestParamsSchema = z.object({
  sessionId: z.string(),
  /** An absolute path an agent message in the session embeds. */
  filePath: z.string(),
});

export const DaemonGetTranscriptMediaResultSchema = z.object({
  /** The file's bytes, base64-encoded. */
  content: z.string(),
  mimeType: z.string(),
});

export const DaemonGetTranscriptMediaRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.GET_TRANSCRIPT_MEDIA),
    params: DaemonGetTranscriptMediaRequestParamsSchema,
  });

export const DaemonGetTranscriptMediaResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonGetTranscriptMediaResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// Write Workspace File Content
// ============================================================

const DaemonWriteWorkspaceFileContentRequestParamsSchema = z.object({
  sessionId: z.string(),
  /** Request-local directory; omission uses the session cwd without changing it. */
  cwd: z.string().optional(),
  filePath: z.string(),
  /** New full file contents as UTF-8 text. */
  content: z.string(),
  /**
   * SHA-256 hex digest of the UTF-8 bytes the edit started from. When
   * provided, the daemon refuses the write with a CONFLICT error if the file
   * on disk no longer matches, so a save cannot clobber a change made
   * underneath the editor (e.g. by the agent mid-session).
   */
  baseFingerprint: z.string().optional(),
});

export const DaemonWriteWorkspaceFileContentResultSchema = z.object({
  byteLength: z.number().int().nonnegative(),
  /** SHA-256 hex digest of the bytes written. */
  fingerprint: z.string(),
});

export const DaemonWriteWorkspaceFileContentRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.WRITE_WORKSPACE_FILE_CONTENT),
    params: DaemonWriteWorkspaceFileContentRequestParamsSchema,
  });

export const DaemonWriteWorkspaceFileContentResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonWriteWorkspaceFileContentResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// Workstream Shared Folder
// ============================================================
// A workstream whose organization keeps shared folders off Factory's servers
// keeps its folder as a directory on the orchestrator's machine; the
// orchestrator session's settings name it as `sharedFolderPath`. File reads
// use `get_workspace_file_content` with that path as `cwd`. These methods
// take the orchestrator's session id and resolve the folder themselves, so no
// request can reach outside it. Refusals carry a
// `DaemonSharedFolderRefusalReason` as `data.reason`.

/**
 * The folder's files, hidden ones included, each with its size and version
 * (its modification time). Symlinks are left out, and so are the comment
 * events under `.comments/` unless `pathPrefix` is there.
 */
export const DaemonListSharedFolderRequestParamsSchema = z.object({
  /** The workstream's orchestrator session. */
  sessionId: z.string(),
  /** Most files to return; the daemon also caps it at 25,000. */
  limit: z.number().int().positive().optional(),
  /**
   * `/`-separated folder inside the shared folder to list instead of the whole
   * folder; entry paths stay relative to the shared folder. A missing folder
   * lists as empty. Comment events are listed only for a folder under
   * `.comments/` (`.comments` itself included), such as `.comments/<docId>`.
   */
  pathPrefix: z.string().optional(),
});

export const DaemonListSharedFolderResultSchema = z.object({
  entries: z.array(
    z.object({
      /** `/`-separated path inside the shared folder. */
      path: z.string(),
      sizeBytes: z.number().int().nonnegative(),
      /** Modification time in whole milliseconds; changes with every write. */
      modifiedAtMs: z.number().int().nonnegative(),
    })
  ),
  /** Whether files were left out to stay within the limit. */
  truncated: z.boolean(),
});

export const DaemonListSharedFolderRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.LIST_SHARED_FOLDER),
    params: DaemonListSharedFolderRequestParamsSchema,
  });

export const DaemonListSharedFolderResponseSchema = createResponseSchema(
  DaemonListSharedFolderResultSchema
);

export const DaemonWriteSharedFolderFileRequestParamsSchema = z.object({
  /** The workstream's orchestrator session. */
  sessionId: z.string(),
  /** `/`-separated path inside the shared folder. */
  path: z.string(),
  content: z.string(),
  /** How `content` is encoded: text (`utf8`, the default) or raw bytes (`base64`). */
  encoding: z.enum(['utf8', 'base64']).optional(),
  /**
   * SHA-256 hex digest of the bytes the change started from, as
   * `get_workspace_file_content` returns it. Refused with CONFLICT
   * (`changed`) when the file no longer matches or no longer exists.
   */
  baseFingerprint: z.string().optional(),
  /**
   * The `modifiedAtMs` the change started from, as `list_shared_folder`
   * returns it. Refused with CONFLICT (`changed`) when the file's differs or
   * it no longer exists.
   */
  baseModifiedAtMs: z.number().int().nonnegative().optional(),
  /** Refuse with CONFLICT (`exists`) when the file already exists. */
  createOnly: z.boolean().optional(),
});

export const DaemonWriteSharedFolderFileResultSchema = z.object({
  byteLength: z.number().int().nonnegative(),
  /** SHA-256 hex digest of the bytes written. */
  fingerprint: z.string(),
  /** The file's `modifiedAtMs` after the write. */
  modifiedAtMs: z.number().int().nonnegative(),
});

export const DaemonWriteSharedFolderFileRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.WRITE_SHARED_FOLDER_FILE),
    params: DaemonWriteSharedFolderFileRequestParamsSchema,
  });

export const DaemonWriteSharedFolderFileResponseSchema = createResponseSchema(
  DaemonWriteSharedFolderFileResultSchema
);

/** Deletes one regular file or one empty folder inside the shared folder. */
export const DaemonDeleteSharedFolderEntryRequestParamsSchema = z.object({
  /** The workstream's orchestrator session. */
  sessionId: z.string(),
  /** `/`-separated path inside the shared folder. */
  path: z.string(),
});

export const DaemonDeleteSharedFolderEntryResultSchema = z.object({});

export const DaemonDeleteSharedFolderEntryRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.DELETE_SHARED_FOLDER_ENTRY),
    params: DaemonDeleteSharedFolderEntryRequestParamsSchema,
  });

export const DaemonDeleteSharedFolderEntryResponseSchema = createResponseSchema(
  DaemonDeleteSharedFolderEntryResultSchema
);

// Get Git Diff File Contents
// ============================================================

const DaemonGetGitDiffFileContentsRequestParamsSchema = z.object({
  sessionId: z.string(),
  /**
   * Which of the session's diffs the file belongs to. The daemon resolves the
   * old and new revisions from this, so a request never carries a ref: a
   * merge-base range would not survive ref validation, and naming refs would
   * hand a client an argument-injection surface for no gain.
   */
  source: z.nativeEnum(DaemonGitDiffSource),
  /** Repository-relative path of the file's new side. */
  filePath: z.string(),
  /** Repository-relative path of the old side, for a renamed file. */
  prevFilePath: z.string().optional(),
  /** Base branch the diff was taken against, when the client pinned one. */
  baseBranch: z.string().optional(),
  /** `capturedAtMs` from the diff these hunks came from, for staleness. */
  diffCapturedAtMs: z.number().optional(),
  /** `headCommitSha` from the diff these hunks came from, for staleness. */
  diffHeadCommitSha: z.string().optional(),
  /** Old-side revision for this source. Compared only, never used as a git argument. */
  diffBaseCommitSha: z.string().optional(),
  /** Request-local directory used to capture the diff, if different from the session. */
  cwd: z.string().optional(),
});

const DaemonGitDiffFileContentsUnavailableReasonSchema = z.nativeEnum(
  DaemonGitDiffFileContentsUnavailableReason
);

export const DaemonGetGitDiffFileContentsResultSchema = z.object({
  /**
   * Byte-exact contents of the file's old side, or null for a pure rename
   * whose content never changed. Absent when `unavailableReason` is set.
   */
  oldContents: z.string().nullish(),
  /** Byte-exact contents of the file's new side. */
  newContents: z.string().nullish(),
  /** Set instead of contents when the daemon refuses to serve the file. */
  unavailableReason:
    DaemonGitDiffFileContentsUnavailableReasonSchema.optional().catch(
      undefined
    ),
});

export const DaemonGetGitDiffFileContentsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.GET_GIT_DIFF_FILE_CONTENTS),
    params: DaemonGetGitDiffFileContentsRequestParamsSchema,
  });

export const DaemonGetGitDiffFileContentsResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonGetGitDiffFileContentsResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// Cwd File Transfer
// ============================================================

export const DaemonPushCwdFileToUrlRequestParamsSchema = z.object({
  sessionId: z.string(),
  /** Request-local directory; omission uses the session cwd without changing it. */
  cwd: z.string().optional(),
  filePath: z.string(),
  presignedPutUrl: z.string(),
  contentType: z.string().optional(),
});

export const DaemonPushCwdFileToUrlResultSchema = z.object({
  byteLength: z.number().int().nonnegative(),
});

export const DaemonPushCwdFileToUrlRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.PUSH_CWD_FILE_TO_URL),
    params: DaemonPushCwdFileToUrlRequestParamsSchema,
  });

export const DaemonPushCwdFileToUrlResponseSchema = createResponseSchema(
  DaemonPushCwdFileToUrlResultSchema
);

export const DaemonPullUrlToCwdFileRequestParamsSchema = z.object({
  sessionId: z.string(),
  presignedGetUrl: z.string(),
  destPath: z.string(),
  expectedContentLength: z.number().int().nonnegative().optional(),
});

export const DaemonPullUrlToCwdFileResultSchema = z.object({
  byteLength: z.number().int().nonnegative(),
  writtenPath: z.string(),
});

export const DaemonPullUrlToCwdFileRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.PULL_URL_TO_CWD_FILE),
    params: DaemonPullUrlToCwdFileRequestParamsSchema,
  });

export const DaemonPullUrlToCwdFileResponseSchema = createResponseSchema(
  DaemonPullUrlToCwdFileResultSchema
);

// Rewind schemas

const DaemonGetRewindInfoRequestParamsSchema = z.object({
  sessionId: z.string(),
  messageId: z.string(),
});

const DaemonRewindFileSnapshotSchema = z.object({
  filePath: z.string(),
  contentHash: z.string(),
  size: z.number(),
});

const DaemonRewindFileCreationSchema = z.object({
  filePath: z.string(),
});

const DaemonRewindEvictedFileSchema = z.object({
  filePath: z.string(),
  reason: z.string(),
});

export const DaemonGetRewindInfoResultSchema = z.object({
  availableFiles: z.array(DaemonRewindFileSnapshotSchema),
  createdFiles: z.array(DaemonRewindFileCreationSchema),
  evictedFiles: z.array(DaemonRewindEvictedFileSchema),
});

export const DaemonGetRewindInfoRequestSchema = JsonRpcBaseRequestSchema.extend(
  {
    method: z.literal(DaemonDroidMethod.GET_REWIND_INFO),
    params: DaemonGetRewindInfoRequestParamsSchema,
  }
);

export const DaemonGetRewindInfoResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonGetRewindInfoResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

const DaemonExecuteRewindRequestParamsSchema = z.object({
  sessionId: z.string(),
  messageId: z.string(),
  filesToRestore: z.array(DaemonRewindFileSnapshotSchema),
  filesToDelete: z.array(DaemonRewindFileCreationSchema),
  forkTitle: z.string(),
});

export const DaemonExecuteRewindResultSchema = z.object({
  newSessionId: z.string(),
  restoredCount: z.number(),
  deletedCount: z.number(),
  failedRestoreCount: z.number(),
  failedDeleteCount: z.number(),
});

export const DaemonExecuteRewindRequestSchema = JsonRpcBaseRequestSchema.extend(
  {
    method: z.literal(DaemonDroidMethod.EXECUTE_REWIND),
    params: DaemonExecuteRewindRequestParamsSchema,
  }
);

export const DaemonExecuteRewindResponseSchema = createResponseSchema(
  DaemonExecuteRewindResultSchema
);

// ============================================================
// Compact Session
// ============================================================

export const DaemonCompactSessionRequestParamsSchema = z.object({
  sessionId: z.string(),
  customInstructions: z.string().optional(),
  mode: z.literal('handoff').optional(),
});

export const DaemonCompactSessionResultSchema = z.object({
  newSessionId: z.string(),
  removedCount: z.number(),
});

export const DaemonCompactSessionRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.COMPACT_SESSION),
    params: DaemonCompactSessionRequestParamsSchema,
  });

export const DaemonCompactSessionResponseSchema = createResponseSchema(
  DaemonCompactSessionResultSchema
);

// Fork Session
// ============================================================

export const DaemonForkSessionRequestParamsSchema = z.object({
  sessionId: z.string(),
  title: z.string().optional(),
  tags: z
    .array(
      z.object({ name: z.string(), metadata: z.record(z.string()).optional() })
    )
    .optional(),
});

export const DaemonForkSessionResultSchema = z.object({
  newSessionId: z.string(),
});

export const DaemonForkSessionRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.FORK_SESSION),
  params: DaemonForkSessionRequestParamsSchema,
});

export const DaemonForkSessionResponseSchema = createResponseSchema(
  DaemonForkSessionResultSchema
);

// Session Transfer
// ============================================================

/**
 * A session's code state as another machine needs it: one git pack holds the
 * commits not on `origin` and `workingTreeSha`, a commit on `headSha` of
 * the working tree; everything else is fetched from `origin`.
 */
export const DaemonSessionCodeReadyManifestSchema = z.object({
  status: z.literal(DaemonSessionCodeStatus.Ready),
  /**
   * `origin`'s repository as provisioning names clones, without credentials,
   * such as `https://github.com/acme/app`.
   */
  repository: z.string().min(1),
  /** Null for a detached HEAD. */
  branch: z.string().min(1).nullable(),
  headSha: z.string().min(1),
  /** The working tree, untracked files included, committed on `headSha`. */
  workingTreeSha: z.string().min(1),
  /** The index, as a tree in the pack, so staged changes stay staged. */
  indexTreeSha: z.string().min(1),
  /** Commits on `origin` the pack builds on. */
  prerequisiteShas: z.array(z.string().min(1)),
  /** The session's working directory relative to the repository root. */
  relativeCwd: z.string(),
  changedFileCount: z.number().int().nonnegative(),
  /** Commits on `headSha` that `origin` lacks. */
  unpushedCommitCount: z.number().int().nonnegative(),
  /**
   * Submodules checked out in the session's repository, relative to its
   * root. A copy carries no submodule content, so these arrive empty.
   */
  emptySubmodules: z.array(z.string().min(1)),
});

/** Code a client cannot read is code it cannot copy. */
export const DaemonSessionCodeManifestSchema = z
  .discriminatedUnion('status', [
    DaemonSessionCodeReadyManifestSchema,
    z.object({ status: z.literal(DaemonSessionCodeStatus.None) }),
    z.object({
      status: z.literal(DaemonSessionCodeStatus.Blocked),
      reason: z
        .nativeEnum(DaemonSessionCodeBlockedReason)
        .catch(DaemonSessionCodeBlockedReason.Unknown),
    }),
  ])
  .catch({
    status: DaemonSessionCodeStatus.Blocked,
    reason: DaemonSessionCodeBlockedReason.Unknown,
  });

/**
 * Checks whether `send_session` would copy a session, without reserving
 * anything or packing its code: the same checks a send runs first, on the
 * transcript, and on the code with `includeCode`.
 */
export const DaemonCheckSessionCopyRequestParamsSchema = z.object({
  sessionId: z.string(),
  includeCode: z.boolean(),
});

const DaemonSendSessionBlockedReasonSchema = z
  .nativeEnum(DaemonSendSessionBlockedReason)
  .catch(DaemonSendSessionBlockedReason.Unknown);

export const DaemonCheckSessionCopyResultSchema = z.object({
  /** The session's code; absent without `includeCode`. */
  code: DaemonSessionCodeManifestSchema.optional(),
  /** Why a send would not copy the session; absent when it would. */
  blockedReason: DaemonSendSessionBlockedReasonSchema.optional(),
});

export const DaemonCheckSessionCopyRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.CHECK_SESSION_COPY),
    params: DaemonCheckSessionCopyRequestParamsSchema,
  });

export const DaemonCheckSessionCopyResponseSchema = createResponseSchema(
  DaemonCheckSessionCopyResultSchema
);

/**
 * Copies a session into a new shared session on an agent profile's Computer,
 * daemon to daemon. The daemon checks the session and packages its
 * transcript, and its code with `includeCode`, before it reserves anything; a
 * session it would not copy answers with `blockedReason`. Otherwise the
 * answer echoes the caller's `copySessionId`, the session the copy will be,
 * and the copy goes on in the background: progress arrives as
 * `daemon.session_transfer.progress`, from before the checks, so a caller
 * that loses the answer can still follow it.
 */
export const DaemonSendSessionRequestParamsSchema = z.object({
  sessionId: z.string(),
  includeCode: z.boolean(),
  /** The agent profile whose Computer runs the copy. */
  agentProfileId: z.string().trim().min(1),
  title: z.string(),
  /**
   * A copy of the caller's that never started and that this one replaces;
   * its reservation is released first.
   */
  supersedesSessionId: z.string().uuid().optional(),
  /**
   * The id the copy is given, chosen by the caller so it can follow the
   * copy's progress even when the answer is lost.
   */
  copySessionId: z.string().uuid(),
  /** `full` without it. */
  history: z.nativeEnum(DaemonSessionTransferHistory).optional(),
});

/**
 * A copy that started, or one the daemon would not start. A blocked answer
 * must name a reason, though one this reader does not know reads as
 * unknown, so the two never overlap.
 */
export const DaemonSendSessionResultSchema = z.union([
  z.object({
    copySessionId: z.string().uuid(),
    blockedReason: z.never().optional(),
    /** The session's code; absent without `includeCode`. */
    code: DaemonSessionCodeManifestSchema.optional(),
  }),
  z.object({
    blockedReason: z.string().pipe(DaemonSendSessionBlockedReasonSchema),
    /** The session's code, when it is why the session was not copied. */
    code: DaemonSessionCodeManifestSchema.optional(),
  }),
]);

export const DaemonSendSessionRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.SEND_SESSION),
  params: DaemonSendSessionRequestParamsSchema,
});

export const DaemonSendSessionResponseSchema = createResponseSchema(
  DaemonSendSessionResultSchema
);

/** How the pieces of one `import_session` divide between code and transcript. */
export const DaemonImportSessionHeaderSchema = z.object({
  historyPieceCount: z.number().int().positive(),
  /** The code comes first, in `pieceCount` pieces of one git pack. */
  code: z
    .object({
      manifest: DaemonSessionCodeReadyManifestSchema,
      pieceCount: z.number().int().positive(),
    })
    .optional(),
});

/**
 * One piece of another session, sent by its daemon for the session
 * `sessionId` will be. Pieces arrive in order; piece 0 carries the header and
 * restarts staging. The last piece starts the session with the staged
 * transcript, in a new worktree holding any code, and answers once it has
 * started. Refused once `sessionId` exists.
 */
export const DaemonImportSessionRequestParamsSchema = z.object({
  sessionId: z.string(),
  sourceSessionId: z.string(),
  pieceIndex: z.number().int().nonnegative(),
  pieceCount: z.number().int().positive(),
  /** Required on piece 0, which is refused without it; later pieces omit it. */
  header: DaemonImportSessionHeaderSchema.optional(),
  /** A code piece is base64 of the pack; a transcript piece is JSONL text. */
  data: z.string(),
  /** Read on the last piece. */
  title: z.string().optional(),
});

/**
 * A refused piece is an error, and the last piece is answered once the
 * session has started, so an answer is enough.
 */
export const DaemonImportSessionResultSchema = z.object({});

export const DaemonImportSessionRequestSchema = JsonRpcBaseRequestSchema.extend(
  {
    method: z.literal(DaemonDroidMethod.IMPORT_SESSION),
    params: DaemonImportSessionRequestParamsSchema,
  }
);

export const DaemonImportSessionResponseSchema = createResponseSchema(
  DaemonImportSessionResultSchema
);

/**
 * A copy `send_session` started, at its latest step. A connection that
 * authenticates is sent the latest of each copy still running or ended in
 * the last few minutes.
 */
export const DaemonSessionTransferProgressNotificationParamsSchema = z.object({
  copySessionId: z.string(),
  /** The session being copied; deliberately not named `sessionId`. */
  sourceSessionId: z.string(),
  /**
   * An unknown status reads as `sending`, so a new status must never be
   * final: every copy ends as `done` or `failed`, and new outcomes become
   * new `failure.reason` values.
   */
  status: z
    .nativeEnum(DaemonSessionTransferStatus)
    .catch(DaemonSessionTransferStatus.Sending),
  /** Always set when `status` is `failed`. */
  failure: z
    .object({
      reason: z
        .nativeEnum(DaemonSessionTransferFailureReason)
        .catch(DaemonSessionTransferFailureReason.Unknown),
      refusalReason: z
        .nativeEnum(DaemonSessionTransferRefusalReason)
        .optional()
        .catch(undefined),
    })
    .optional(),
  /**
   * Always set when `status` is `done`: the Computer the copy runs on, as
   * its reservation named it, so a client can open the copy before the
   * backend records it.
   */
  target: z
    .object({
      computerId: z.string().min(1),
      relayClientUrl: z.string().min(1),
      /**
       * A provider this reader does not know reads as absent rather than as
       * a guess at which provider to dial, as in the copy grant.
       */
      providerType: z
        .nativeEnum(ComputerProviderType)
        .optional()
        .catch(undefined),
      computerIdentity: ComputerIdentitySchema.optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});

export const DaemonSessionTransferProgressNotificationSchema =
  JsonRpcBaseNotificationSchema.extend({
    method: z.literal(DaemonSessionTransferEvent.PROGRESS),
    params: DaemonSessionTransferProgressNotificationParamsSchema,
  });

// Warmup Cache
// ============================================================

export const DaemonWarmupCacheRequestParamsSchema = z.object({
  sessionId: z.string(),
});

export const DaemonWarmupCacheRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.WARMUP_CACHE),
  params: DaemonWarmupCacheRequestParamsSchema,
});

const DaemonWarmupCacheResultSchema = z.object({});

export const DaemonWarmupCacheResponseSchema = createResponseSchema(
  DaemonWarmupCacheResultSchema
);

// ============================================================
// Get Context Breakdown
// ============================================================

// The daemon RPC is a passthrough — reuse the droid SDK result shape directly.
// eslint-disable-next-line factory/constants-file-organization -- PLT-76: migrated from file-level disable
export const DaemonGetContextBreakdownResultSchema =
  GetContextBreakdownResultSchema;

const DaemonGetContextBreakdownRequestParamsSchema = z.object({
  sessionId: z.string(),
});

export const DaemonGetContextBreakdownRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.GET_CONTEXT_BREAKDOWN),
    params: DaemonGetContextBreakdownRequestParamsSchema,
  });

export const DaemonGetContextBreakdownResponseSchema = createResponseSchema(
  DaemonGetContextBreakdownResultSchema
);

// ============================================================
// Get Context Stats
// ============================================================

const DaemonGetContextStatsRequestParamsSchema = z.object({
  sessionId: z.string(),
});

export const DaemonGetContextStatsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.GET_CONTEXT_STATS),
    params: DaemonGetContextStatsRequestParamsSchema,
  });

export const DaemonGetContextStatsResponseSchema = createResponseSchema(
  GetContextStatsResultSchema
);

// ============================================================
// List Tools
// ============================================================

const DaemonListToolsRequestParamsSchema = ListToolsRequestParamsSchema.extend({
  sessionId: z.string(),
});

export const DaemonListToolsRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.LIST_TOOLS),
  params: DaemonListToolsRequestParamsSchema,
});

/**
 * Read tool by tool: an entry this reader cannot read is skipped, so it does
 * not fail the catalog.
 */
export const DaemonListToolsResultSchema = ListToolsResultSchema.extend({
  tools: readableListSchema(ExecToolInfoSchema),
});

export const DaemonListToolsResponseSchema = createResponseSchema(
  DaemonListToolsResultSchema
);

// ============================================================
// Kill Background Process
// ============================================================

const DaemonKillBackgroundProcessRequestParamsSchema = z.object({
  sessionId: z.string(),
  processId: z.string(),
});

export const DaemonKillBackgroundProcessRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.KILL_BACKGROUND_PROCESS),
    params: DaemonKillBackgroundProcessRequestParamsSchema,
  });

export const DaemonKillBackgroundProcessResponseSchema = createResponseSchema(
  KillBackgroundProcessResultSchema
);

// ============================================================
// Clear Attention Request
// ============================================================

const DaemonClearAttentionRequestRequestParamsSchema = z.object({
  sessionId: z.string(),
  requestId: z.string().min(1),
});

export const DaemonClearAttentionRequestRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.CLEAR_ATTENTION_REQUEST),
    params: DaemonClearAttentionRequestRequestParamsSchema,
  });

export const DaemonClearAttentionRequestResponseSchema = createResponseSchema(
  ClearAttentionRequestResultSchema
);

// ============================================================
// Message reactions
// ============================================================

/**
 * A person's emoji on a message of their shared session. The daemon names
 * the person from the connection's verified identity, never from the
 * request; a connection with no verified person is refused.
 */
const DaemonMessageReactionRequestParamsSchema =
  ClientMessageReactionParamsSchema.extend({ sessionId: z.string() });

export const DaemonAddMessageReactionRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.ADD_MESSAGE_REACTION),
    params: DaemonMessageReactionRequestParamsSchema,
  });

export const DaemonRemoveMessageReactionRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.REMOVE_MESSAGE_REACTION),
    params: DaemonMessageReactionRequestParamsSchema,
  });

export const DaemonMessageReactionResponseSchema = createResponseSchema(
  MessageReactionResultSchema
);

// Union of all daemon request types (discriminated by method)
export const DaemonRequestSchema = z.discriminatedUnion('method', [
  DaemonListModelProvidersRequestSchema,
  DaemonPreviewModelProviderRequestSchema,
  DaemonUpsertModelProviderRequestSchema,
  DaemonDeleteModelProviderRequestSchema,
  DaemonDeleteModelProviderEntryRequestSchema,
  DaemonInitializeSessionRequestSchema,
  DaemonLoadSessionRequestSchema,
  DaemonLoadSessionPageRequestSchema,
  DaemonAddUserMessageRequestSchema,
  DaemonResolveQueuedUserMessageRequestSchema,
  DaemonAnswerElicitationRequestSchema,
  DaemonInterruptSessionRequestSchema,
  DaemonCloseSessionRequestSchema,
  DaemonKillWorkerSessionRequestSchema,
  DaemonListOpenedSessionsRequestSchema,
  DaemonListAvailableSessionsRequestSchema,
  DaemonListModelsRequestSchema,
  DaemonGetSessionMessagesRequestSchema,
  DaemonGetMessageBlocksRequestSchema,
  DaemonGetSessionTurnOutcomeRequestSchema,
  DaemonAdmitSessionEventRequestSchema,
  DaemonUpdateSessionSettingsRequestSchema,
  DaemonChangeWorkingDirectoryRequestSchema,
  DaemonGetDefaultSettingsRequestSchema,
  DaemonConfigItemsRequestSchema,
  DaemonWaitForConfigPullRequestSchema,
  DaemonApplyUserPreferencesRequestSchema,
  DaemonGetUserPreferencesStateRequestSchema,
  DaemonResolveUserPreferencesRequestSchema,
  DaemonUpdateSessionDefaultsRequestSchema,
  DaemonListCustomModelsRequestSchema,
  DaemonSyncConnectedModelProvidersRequestSchema,
  DaemonUpsertCustomModelRequestSchema,
  DaemonDeleteCustomModelRequestSchema,
  DaemonTestCustomModelRequestSchema,
  DaemonValidateWorkingDirectoryRequestSchema,
  DaemonListFilesRequestSchema,
  DaemonSearchFilesRequestSchema,
  DaemonResolveFileLinksRequestSchema,
  DaemonGetMcpConfigRequestSchema,
  DaemonUpdateMcpConfigRequestSchema,
  DaemonToggleMcpServerRequestSchema,
  DaemonRefreshConnectorToolCatalogRequestSchema,
  DaemonAuthenticateMcpServerRequestSchema,
  DaemonCancelMcpAuthRequestSchema,
  DaemonClearMcpAuthRequestSchema,
  DaemonAddMcpServerRequestSchema,
  DaemonRemoveMcpServerRequestSchema,
  DaemonListMcpRegistryRequestSchema,
  DaemonListMcpToolsRequestSchema,
  DaemonListMcpServersRequestSchema,
  DaemonToggleMcpToolRequestSchema,
  DaemonSubmitMcpAuthCodeRequestSchema,
  DaemonSubmitMcpAuthErrorRequestSchema,
  DaemonSearchSessionsRequestSchema,
  DaemonCancelSearchSessionsRequestSchema,
  DaemonArchiveSessionRequestSchema,
  DaemonUnarchiveSessionRequestSchema,
  DaemonRenameSessionRequestSchema,
  DaemonListSkillsRequestSchema,
  DaemonSetSkillDisabledRequestSchema,
  DaemonListCommandsRequestSchema,
  DaemonListAvailablePluginsRequestSchema,
  DaemonListInstalledPluginsRequestSchema,
  DaemonInstallPluginRequestSchema,
  DaemonUninstallPluginRequestSchema,
  DaemonSetPluginEnabledRequestSchema,
  DaemonUpdatePluginRequestSchema,
  DaemonListMarketplacesRequestSchema,
  DaemonAddMarketplaceRequestSchema,
  DaemonRemoveMarketplaceRequestSchema,
  DaemonUpdateMarketplaceRequestSchema,
  DaemonSubmitBugReportRequestSchema,
  DaemonListAutomationsRequestSchema,
  DaemonRunAutomationRequestSchema,
  DaemonDispatchAutomationRunRequestSchema,
  DaemonPauseAutomationRequestSchema,
  DaemonResumeAutomationRequestSchema,
  DaemonGetAutomationHistoryRequestSchema,
  DaemonGetAutomationVisualRequestSchema,
  DaemonCreateAutomationRequestSchema,
  DaemonUpdateAutomationModelRequestSchema,
  DaemonUpdateAutomationPrivacyRequestSchema,
  DaemonUpdateAutomationPromptRequestSchema,
  DaemonUpdateAutomationScheduleRequestSchema,
  DaemonRenameAutomationRequestSchema,
  DaemonDeleteAutomationRequestSchema,
  DaemonForkAutomationRequestSchema,
  DaemonApplyAutomationConfigRequestSchema,
  DaemonUpdateAutomationRequestSchema,
  DaemonAutomationMemoryListRequestSchema,
  DaemonAutomationMemoryReadRequestSchema,
  DaemonAutomationMemoryEditRequestSchema,
  DaemonAutomationRunOutcomeSetRequestSchema,
  DaemonAutomationSkillsListRequestSchema,
  DaemonAutomationFileReadRequestSchema,
  DaemonAutomationFileEditRequestSchema,
  DaemonListCronsRequestSchema,
  DaemonCreateCronRequestSchema,
  DaemonUpdateCronRequestSchema,
  DaemonDeleteCronRequestSchema,
  DaemonHoldSessionCronsRequestSchema,
  DaemonResumeSessionCronsRequestSchema,
  DaemonListGitBranchesRequestSchema,
  DaemonGetCheckoutMetadataRequestSchema,
  DaemonCheckoutGitBranchRequestSchema,
  DaemonResolvePullRequestStatusesRequestSchema,
  DaemonGetGitBranchDivergenceRequestSchema,
  DaemonGetFolderStarterSignalsRequestSchema,
  DaemonGetMissionAgentRosterRequestSchema,
  DaemonRecordMissionAgentTitleRequestSchema,
  DaemonListSubagentSessionIdsRequestSchema,
  DaemonObserveSessionRequestSchema,
  DaemonGetGitDiffRequestSchema,
  DaemonInspectMissionReadinessRequestSchema,
  DaemonAcknowledgeMissionReadinessWarningRequestSchema,
  DaemonCheckFolderTrustRequestSchema,
  DaemonTrustFolderRequestSchema,
  DaemonGitPushRequestSchema,
  DaemonGitCommitRequestSchema,
  DaemonCreatePRRequestSchema,
  DaemonGetSemanticDiffCacheRequestSchema,
  DaemonSaveSemanticDiffCacheRequestSchema,
  DaemonGenerateSemanticDiffRequestSchema,
  DaemonStartPullRequestLayerManifestGenerationRequestSchema,
  DaemonGetProxyTokenRequestSchema,
  DaemonGetWorkspaceFileContentRequestSchema,
  DaemonGetTranscriptMediaRequestSchema,
  DaemonWriteWorkspaceFileContentRequestSchema,
  DaemonListSharedFolderRequestSchema,
  DaemonWriteSharedFolderFileRequestSchema,
  DaemonDeleteSharedFolderEntryRequestSchema,
  DaemonGetGitDiffFileContentsRequestSchema,
  DaemonPushCwdFileToUrlRequestSchema,
  DaemonPullUrlToCwdFileRequestSchema,
  DaemonTriggerUpdateRequestSchema,
  DaemonInstallSshKeyRequestSchema,
  DaemonDiskPressureRequestSchema,
  DaemonReclaimDiskRequestSchema,
  DaemonReverifySharedSessionRequestSchema,
  DaemonListListeningPortsRequestSchema,
  DaemonGetRewindInfoRequestSchema,
  DaemonExecuteRewindRequestSchema,
  DaemonCompactSessionRequestSchema,
  DaemonForkSessionRequestSchema,
  DaemonCheckSessionCopyRequestSchema,
  DaemonSendSessionRequestSchema,
  DaemonImportSessionRequestSchema,
  DaemonWarmupCacheRequestSchema,
  DaemonGetContextBreakdownRequestSchema,
  DaemonGetContextStatsRequestSchema,
  DaemonListToolsRequestSchema,
  DaemonKillBackgroundProcessRequestSchema,
  DaemonAddMessageReactionRequestSchema,
  DaemonRemoveMessageReactionRequestSchema,
  DaemonClearAttentionRequestRequestSchema,
  DaemonListWorktreeSetupProfilesRequestSchema,
  DaemonSaveWorktreeSetupProfileRequestSchema,
  DaemonDeleteWorktreeSetupProfileRequestSchema,
  DaemonListManagedWorktreesRequestSchema,
  DaemonCleanupWorktreeRequestSchema,
  DaemonInspectWorktreeDeletionRequestSchema,
  DaemonCreateSessionGoalRequestSchema,
  DaemonCancelSessionGoalRequestSchema,
]);

// Daemon response schemas
export const DaemonInitializeSessionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonInitializeSessionResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const DaemonLoadSessionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonLoadSessionResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

/** The page itself precedes this reply as a `daemon.session_page`. */
export const DaemonLoadSessionPageResponseSchema = createResponseSchema(
  DaemonCommandAckResultSchema
);

export const DaemonAddUserMessageResponseSchema =
  createAckCompatibleResponseSchema(DaemonAddUserMessageResultSchema);

export const DaemonResolveQueuedUserMessageResponseSchema =
  createAckCompatibleResponseSchema(DaemonResolveQueuedUserMessageResultSchema);

export const DaemonAnswerElicitationResponseSchema = createResponseSchema(
  DaemonAnswerElicitationResultSchema
);

export const DaemonInterruptSessionResponseSchema = createResponseSchema(
  DaemonInterruptSessionResultSchema
);

export const DaemonCloseSessionResponseSchema = createResponseSchema(
  DaemonCloseSessionResultSchema
);

export const DaemonListOpenedSessionsResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonListOpenedSessionsResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const DaemonListAvailableSessionsResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonListAvailableSessionsResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const DaemonListModelsResponseSchema = createResponseSchema(
  ListModelsResultSchema
);

export const DaemonGetSessionMessagesResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonGetSessionMessagesResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const DaemonGetMessageBlocksResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonGetMessageBlocksResultSchema,
    error: z.never().optional(),
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const DaemonGetSessionTurnOutcomeResponseSchema = createResponseSchema(
  DaemonGetSessionTurnOutcomeResultSchema
);

export const DaemonUpdateSessionSettingsResponseSchema =
  createAckCompatibleResponseSchema(DaemonUpdateSessionSettingsResultSchema);

export const DaemonChangeWorkingDirectoryResponseSchema = createResponseSchema(
  DaemonChangeWorkingDirectoryResultSchema
);

export const DaemonValidateWorkingDirectoryResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonValidateWorkingDirectoryResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// Session inactivity params - daemon-level lifecycle event
export const SessionInactivityNotificationSchema = z.object({
  type: z.literal(DaemonSpecificNotificationType.SESSION_INACTIVITY),
  message: z.string(),
  timestamp: z.number(),
  timeoutSeconds: z.number(),
});

// Session process exit params - daemon-level lifecycle event
const SessionProcessExitedNotificationSchema = z.object({
  type: z.literal(DaemonSpecificNotificationType.SESSION_PROCESS_EXITED),
  message: z.string(),
  timestamp: z.number(),
});

const SessionClosedNotificationSchema = z.object({
  type: z.literal(DaemonSpecificNotificationType.SESSION_CLOSED),
  timestamp: z.number(),
});

// The last notification an observer receives from a worker, sent when that
// worker stops hosting the session.
export const SessionUnsubscribedNotificationSchema = z.object({
  type: z.literal(DaemonSpecificNotificationType.SESSION_UNSUBSCRIBED),
  message: z.string(),
});

// Daemon session notification schema - extends SDK schema with sessionId
export const DaemonSessionNotificationParamsSchema = z.object({
  sessionId: z.string(),
  /**
   * Set only on the copy sent to a connection that observes the session
   * (`OBSERVE_SESSION`). Strict on purpose: a malformed marker must fail the
   * frame, never read as an unmarked frame the observer would act on.
   */
  observed: z.literal(true).optional(),
  notification: z.discriminatedUnion('type', [
    ...SessionNotificationSchemaList,
    SessionInactivityNotificationSchema,
    SessionProcessExitedNotificationSchema,
    SessionClosedNotificationSchema,
    SessionUnsubscribedNotificationSchema,
    TerminalDataNotificationSchema,
    TerminalExitNotificationSchema,
  ]),
});

export const DaemonSessionNotificationSchema =
  JsonRpcBaseNotificationSchema.extend({
    method: z.literal(DaemonDroidEvent.SESSION_NOTIFICATION),
    params: DaemonSessionNotificationParamsSchema,
  });

export const DaemonSessionPageNotificationSchema =
  JsonRpcBaseNotificationSchema.extend({
    method: z.literal(DaemonDroidEvent.SESSION_PAGE),
    params: z.object({
      /** The `daemon.load_session_page` request this page answers. */
      requestId: z.string(),
      page: SessionPageSchema,
    }),
  });

// Permission request schema - daemon-level request for tool permissions
export const DaemonRequestPermissionSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidEvent.REQUEST_PERMISSION),
  params: DaemonRequestPermissionParamsSchema,
});

// AskUser request schema - daemon-level request for user questionnaire answers
export const DaemonAskUserSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidEvent.ASK_USER),
  params: DaemonAskUserParamsSchema,
});

// Picker request schema - daemon-level request for a user selection from a
// server-supplied list
export const DaemonPickOptionsSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidEvent.PICK_OPTIONS),
  params: DaemonPickOptionsParamsSchema,
});
