/**
 * SDK-local schema symbols (CLI-832 C-final).
 *
 * This module is the single home for every public symbol that is NOT directly
 * re-exportable from the canonical protocol schemas under `../protocol/**`:
 *
 *   1. Genuinely SDK-local values/types that protocol does not model
 *      (JSON helpers, RPC alias schemas, positionally-recovered notification /
 *      confirmation schemas, handler convenience types, etc.).
 *   2. The `z.infer` type surface the SDK historically derived from
 *      canonical schemas, including the types behind the legacy schema names
 *      (e.g. StdioMcpConfig). Protocol exports the schemas (values) but not
 *      these curated types, so the SDK owns the derivations here.
 *      `src/index.ts` re-exports the canonical schemas/enums directly (the
 *      legacy schema names included) and surfaces everything below via
 *      `export * from './schemas/sdk-local/schema.js'`.
 *
 * Sections are grouped by origin: shared, client, server/cli, mcp, mission,
 * messages.
 */
import { z } from 'zod';

import {
  AskUserCollectedAnswerSchema,
  AskUserQuestionSchema,
  AskUserRequestParamsSchema,
  AskUserRequestSchema,
  AskUserResponseSchema,
  AskUserResultSchema,
  CliRequestOrNotificationSchema,
  HookCommandSchema,
  HookResultSchema,
  McpStatusChangedNotificationSchema,
  MissionFeaturesChangedNotificationSchema,
  MissionHeartbeatNotificationSchema,
  MissionProgressEntryNotificationSchema,
  MissionStateChangedNotificationSchema,
  MissionWorkerCompletedNotificationSchema,
  MissionWorkerStartedNotificationSchema,
  PickOptionsRequestParamsSchema,
  PickOptionsRequestSchema,
  PickOptionsResponseSchema,
  PickOptionsResultSchema,
  PickOptionsRowSchema,
  RequestPermissionRequestParamsSchema,
  RequestPermissionRequestSchema,
  RequestPermissionResponseSchema,
  RequestPermissionResultSchema,
  SessionNotificationSchema,
  SessionNotificationSchemaList,
  SessionTokenUsageChangedNotificationSchema,
  ToolConfirmationDetailsSchema,
  ToolConfirmationInfoSchema,
  ToolProgressUpdateSchema,
} from '@factory/droid-sdk-core/protocol/droid/schemas/cli';
import {
  AddMcpServerRequestParamsSchema,
  AddMcpServerRequestSchema,
  AddMcpServerResponseSchema,
  AddMcpServerResultSchema,
  AddUserMessageRequestParamsSchema,
  AddUserMessageRequestSchema,
  AddUserMessageResponseSchema,
  AddUserMessageResultSchema,
  AuthenticateMcpServerRequestParamsSchema,
  AuthenticateMcpServerRequestSchema,
  AuthenticateMcpServerResponseSchema,
  AuthenticateMcpServerResultSchema,
  CancelMcpAuthRequestParamsSchema,
  CancelMcpAuthRequestSchema,
  CancelMcpAuthResponseSchema,
  CancelMcpAuthResultSchema,
  ChangeWorkingDirectoryRequestParamsSchema,
  ChangeWorkingDirectoryRequestSchema,
  ChangeWorkingDirectoryResponseSchema,
  ChangeWorkingDirectoryResultSchema,
  ClearMcpAuthRequestParamsSchema,
  ClearMcpAuthRequestSchema,
  ClearMcpAuthResponseSchema,
  ClearMcpAuthResultSchema,
  ClientRequestSchema,
  CloseSessionRequestParamsSchema,
  CloseSessionRequestSchema,
  CloseSessionResponseSchema,
  CloseSessionResultSchema,
  CompactSessionRequestParamsSchema,
  CompactSessionRequestSchema,
  CompactSessionResponseSchema,
  CompactSessionResultSchema,
  ContextStatsSchema,
  ExecToolInfoSchema,
  ExecToolInfoWithSchemasSchema,
  ExecuteRewindRequestParamsSchema,
  ExecuteRewindRequestSchema,
  ExecuteRewindResponseSchema,
  ExecuteRewindResultSchema,
  ForkSessionRequestParamsSchema,
  ForkSessionRequestSchema,
  ForkSessionResponseSchema,
  ForkSessionResultSchema,
  GetContextBreakdownResultSchema,
  GetContextStatsRequestParamsSchema,
  GetContextStatsRequestSchema,
  GetContextStatsResponseSchema,
  GetContextStatsResultSchema,
  GetRewindInfoRequestParamsSchema,
  GetRewindInfoRequestSchema,
  GetRewindInfoResponseSchema,
  GetRewindInfoResultSchema,
  GitRepoInfoSchema,
  HttpHeaderSchema,
  HttpMcpSchema,
  InitializeSessionRequestParamsSchema as ProtocolInitializeSessionRequestParamsSchema,
  InitializeSessionRequestSchema as ProtocolInitializeSessionRequestSchema,
  InterruptSessionRequestParamsSchema,
  InterruptSessionRequestSchema,
  InterruptSessionResponseSchema,
  InterruptSessionResultSchema,
  KillWorkerSessionRequestParamsSchema,
  KillWorkerSessionRequestSchema,
  KillWorkerSessionResponseSchema,
  KillWorkerSessionResultSchema,
  ListMcpRegistryRequestParamsSchema,
  ListMcpRegistryRequestSchema,
  ListMcpRegistryResponseSchema,
  ListMcpRegistryResultSchema,
  ListMcpServersRequestParamsSchema,
  ListMcpServersRequestSchema,
  ListMcpServersResponseSchema,
  ListMcpServersResultSchema,
  ListMcpToolsRequestParamsSchema,
  ListMcpToolsRequestSchema,
  ListMcpToolsResponseSchema,
  ListMcpToolsResultSchema,
  ListSkillsRequestParamsSchema,
  ListSkillsRequestSchema,
  ListSkillsResponseSchema,
  ListSkillsResultSchema,
  SetSkillDisabledRequestParamsSchema,
  SetSkillDisabledRequestSchema,
  SetSkillDisabledResponseSchema,
  SetSkillDisabledResultSchema,
  ToolJsonSchemaSchema,
  ToolResultSchemaDescriptorSchema,
  ToolSchemasSchema,
  ToolSourceSchema,
  ListToolsRequestParamsSchema as ProtocolListToolsRequestParamsSchema,
  ListToolsRequestSchema as ProtocolListToolsRequestSchema,
  ListToolsResponseSchema,
  ListToolsResultSchema,
  ListToolsResultWithSchemasSchema,
  LoadSessionRequestParamsSchema as ProtocolLoadSessionRequestParamsSchema,
  LoadSessionRequestSchema as ProtocolLoadSessionRequestSchema,
  McpServerConfigSchema,
  MissionStateSchema,
  OutputFormatSchema,
  RemoveMcpServerRequestParamsSchema,
  RemoveMcpServerRequestSchema,
  RemoveMcpServerResponseSchema,
  RemoveMcpServerResultSchema,
  RenameSessionRequestParamsSchema,
  RenameSessionRequestSchema,
  RenameSessionResponseSchema,
  RenameSessionResultSchema,
  RewindEvictedFileSchema,
  RewindFileCreationSchema,
  RewindFileSnapshotSchema,
  SkillInfoSchema,
  SkillResourceSchema,
  SseMcpSchema,
  StdioMcpSchema,
  SubmitBugReportRequestParamsSchema,
  SubmitBugReportRequestSchema,
  SubmitBugReportResponseSchema,
  SubmitBugReportResultSchema,
  SubmitMcpAuthCodeRequestParamsSchema,
  SubmitMcpAuthCodeRequestSchema,
  SubmitMcpAuthCodeResponseSchema,
  SubmitMcpAuthCodeResultSchema,
  ToggleMcpServerRequestParamsSchema,
  ToggleMcpServerRequestSchema,
  ToggleMcpServerResponseSchema,
  ToggleMcpServerResultSchema,
  ToggleMcpToolRequestParamsSchema,
  ToggleMcpToolRequestSchema,
  ToggleMcpToolResponseSchema,
  ToggleMcpToolResultSchema,
  UpdateMissionMachinesSettingsSchema,
  UpdateSessionSettingsFieldsSchema,
  UpdateSessionSettingsRequestSchema as ProtocolUpdateSessionSettingsRequestSchema,
  UpdateSessionSettingsResponseSchema,
  UpdateSessionSettingsResultSchema,
  WorkerStateInfoSchema,
} from '@factory/droid-sdk-core/protocol/droid/schemas/client';
import {
  McpHttpServerConfigFieldsSchema,
  McpRegistryServerSchema,
  McpServerStatusInfoSchema,
  McpStatusSummarySchema,
  McpStdioServerConfigFieldsSchema,
  McpToolInfoSchema,
} from '@factory/droid-sdk-core/protocol/droid/schemas/mcp';
import {
  DiscoveredIssueSchema,
  DismissalRecordSchema,
  HandoffItemsDismissedEntrySchema,
  HandoffSchema,
  InteractiveCheckSchema,
  MilestoneValidationTriggeredEntrySchema,
  MissionAcceptedEntrySchema,
  MissionFeatureSchema,
  MissionPausedEntrySchema,
  MissionResumedEntrySchema,
  MissionRunStartedEntrySchema,
  ProgressLogEntrySchema,
  SkillDeviationSchema,
  SkillFeedbackSchema,
  TestCaseSchema,
  TestFileSchema,
  TestsSchema,
  VerificationCommandSchema,
  VerificationSchema,
  WorkerCompletedEntrySchema,
  WorkerFailedEntrySchema,
  WorkerPausedEntrySchema,
  WorkerSelectedFeatureEntrySchema,
  WorkerStartedEntrySchema,
} from '@factory/droid-sdk-core/protocol/droid/schemas/mission-decomposition';
import { AvailableModelConfigSchema } from '@factory/droid-sdk-core/protocol/droid/schemas/schema';
import { ToolConfirmationListItemSchema } from '@factory/droid-sdk-core/protocol/droid/schemas/selectable-list-item';
import { SessionArtifactSchema } from '@factory/droid-sdk-core/protocol/session/artifacts/schema';
import { TokenUsageSchema } from '@factory/droid-sdk-core/protocol/session/settings/schema';
import { SessionSourceSchema } from '@factory/droid-sdk-core/protocol/session/sources/schema';
import { SessionTagSchema } from '@factory/droid-sdk-core/protocol/session/tags/schema';
import { ToolUseSchema as CanonicalToolUseSchema } from '@factory/droid-sdk-core/protocol/sessionV2/messages/schemas';
import {
  BaseNotificationSchema,
  BaseRequestSchema,
  BaseResponseFailureSchema,
  BaseResponseSuccessSchema,
  JsonRpcBaseNotificationSchema,
  JsonRpcBaseRequestSchema,
  JsonRpcBaseResponseFailureSchema,
  JsonRpcBaseResponseSchema,
  JsonRpcBaseResponseSuccessSchema,
  JsonRpcEnvelopeSchema,
  JsonRpcErrorSchema,
  JsonRpcMessageSchema,
  TraceContextMetaSchema,
} from '@factory/droid-sdk-core/protocol/shared/schemas';

import type { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2/messages/enums';
import type {
  Base64ImageSource as ProtocolBase64ImageSource,
  Base64PDFSource as ProtocolBase64PDFSource,
  DocumentBlock as ProtocolDocumentBlock,
  FactoryDroidMessage as ProtocolFactoryDroidMessage,
  ImageBlock as ProtocolImageBlock,
  PlainTextSource as ProtocolPlainTextSource,
  RedactedThinkingBlock as ProtocolRedactedThinkingBlock,
  TextBlock as ProtocolTextBlock,
  ThinkingBlock as ProtocolThinkingBlock,
  ToolResultBlock as ProtocolToolResultBlock,
  ToolUseBlock as ProtocolToolUseBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2/messages/types';

/* ========================================================================== */
/* Shared (origin: schemas/shared.ts)                                         */
/* ========================================================================== */

/** JSON-compatible primitive values. */
export type JsonPrimitive = string | number | boolean | null;

/** JSON-compatible object values. */
export interface JsonObject {
  [key: string]: JsonValue;
}

/** JSON-compatible array values. */
export type JsonArray = JsonValue[];

/** Recursive JSON-compatible value. */
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(JsonValueSchema),
  ])
);

export const JsonObjectSchema: z.ZodType<JsonObject> =
  z.record(JsonValueSchema);

export const JsonArraySchema: z.ZodType<JsonArray> = z.array(JsonValueSchema);

export type TraceContextMeta = z.infer<typeof TraceContextMetaSchema>;

/** Public SDK tool controls. */
export const ToolSelectionOverridesSchema = z.object({
  disabledToolIds: z.array(z.string()).optional(),
  /**
   * Allow-only list, described on `CreateSessionOptions`. It needs at least
   * one id, because an empty list means "unrestricted" to Droid.
   */
  restrictToolIds: ProtocolInitializeSessionRequestParamsSchema.innerType()
    .shape.restrictToolIds.unwrap()
    .min(1)
    .optional(),
});

export type ToolSelectionOverrides = z.infer<
  typeof ToolSelectionOverridesSchema
>;

const privateInputFields = {
  autonomyMode: true,
  additionalToolIds: true,
  enabledToolIds: true,
} as const;

const privateSessionInputFields = {
  ...privateInputFields,
  fusion: true,
} as const;

// A create takes its `restrictToolIds` from the public tool controls, which
// refuse an empty list. A settings update and a tool listing keep the
// protocol's field, where an empty list means no restriction.
export const InitializeSessionRequestParamsSchema =
  ProtocolInitializeSessionRequestParamsSchema.innerType()
    .omit(privateSessionInputFields)
    .extend({
      restrictToolIds: ToolSelectionOverridesSchema.shape.restrictToolIds,
    });
export const InitializeSessionRequestSchema =
  ProtocolInitializeSessionRequestSchema.extend({
    params: InitializeSessionRequestParamsSchema,
  });

export const LoadSessionRequestParamsSchema =
  ProtocolLoadSessionRequestParamsSchema.omit({
    additionalToolIds: true,
    enabledToolIds: true,
  });
export const LoadSessionRequestSchema = ProtocolLoadSessionRequestSchema.extend(
  {
    params: LoadSessionRequestParamsSchema,
  }
);

// Only the daemon sends `tagPatch`, typed with the protocol params, with the
// tags each patch was built from: a runner that predates `tagPatch` drops it
// without an error, so it gets the patch applied to those tags as its whole
// list, and this path carries no such base.
export const UpdateSessionSettingsRequestParamsSchema = z.union([
  UpdateSessionSettingsFieldsSchema.omit({
    ...privateSessionInputFields,
    tagPatch: true,
  }),
  UpdateMissionMachinesSettingsSchema,
]);
export const UpdateSessionSettingsRequestSchema =
  ProtocolUpdateSessionSettingsRequestSchema.extend({
    params: UpdateSessionSettingsRequestParamsSchema,
  });

export const ListToolsRequestParamsSchema =
  ProtocolListToolsRequestParamsSchema.omit(privateInputFields);
export const ListToolsRequestSchema = ProtocolListToolsRequestSchema.extend({
  params: ListToolsRequestParamsSchema,
});

/** Shared empty object result reused by RPC result schemas. */
export const EmptyResultSchema = z.object({}).passthrough();

export type EmptyResult = z.infer<typeof EmptyResultSchema>;

/** Shared success result reused by RPC result schemas. */
export const SuccessResultSchema = z
  .object({ success: z.boolean() })
  .passthrough();

export type SuccessResult = z.infer<typeof SuccessResultSchema>;

export type JsonRpcEnvelope = z.infer<typeof JsonRpcEnvelopeSchema>;
export type JsonRpcError = z.infer<typeof JsonRpcErrorSchema>;
export type BaseRequest = z.infer<typeof BaseRequestSchema>;
export type BaseResponseSuccess = z.infer<typeof BaseResponseSuccessSchema>;
export type BaseResponseFailure = z.infer<typeof BaseResponseFailureSchema>;
export type BaseNotification = z.infer<typeof BaseNotificationSchema>;

export const JsonRpcRequestSchema = JsonRpcBaseRequestSchema;
export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

export const JsonRpcResponseSuccessSchema = JsonRpcBaseResponseSuccessSchema;
export type JsonRpcResponseSuccess = z.infer<
  typeof JsonRpcResponseSuccessSchema
>;

export const JsonRpcResponseFailureSchema = JsonRpcBaseResponseFailureSchema;
export type JsonRpcResponseFailure = z.infer<
  typeof JsonRpcResponseFailureSchema
>;

export const JsonRpcNotificationSchema = JsonRpcBaseNotificationSchema;
export type JsonRpcNotification = z.infer<typeof JsonRpcNotificationSchema>;

export const JsonRpcResponseSchema = JsonRpcBaseResponseSchema;
export type JsonRpcResponse = z.infer<typeof JsonRpcResponseSchema>;

export type JsonRpcMessage = z.infer<typeof JsonRpcMessageSchema>;

/** Creates a JSON-RPC response schema (success | failure) for a given result schema. */
export function createResponseSchema<T extends z.ZodTypeAny>(resultSchema: T) {
  return z.union([
    JsonRpcResponseSuccessSchema.extend({ result: resultSchema }),
    JsonRpcResponseFailureSchema,
  ]);
}

export const ListToolsResponseWithSchemasSchema = createResponseSchema(
  ListToolsResultWithSchemasSchema
);

/* ========================================================================== */
/* Client (origin: schemas/client.ts)                                         */
/* ========================================================================== */

// Cross-barrel derived types.
export type SessionArtifact = z.infer<typeof SessionArtifactSchema>;
export type SessionSource = z.infer<typeof SessionSourceSchema>;
export type SessionTag = z.infer<typeof SessionTagSchema>;
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

// Types for the legacy SDK schema names, which src/index.ts re-exports from
// the canonical schemas.
export type StdioMcpConfig = z.infer<typeof StdioMcpSchema>;
export type HttpMcpConfig = z.infer<typeof HttpMcpSchema>;
export type SseMcpConfig = z.infer<typeof SseMcpSchema>;
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;
export type MissionSnapshot = z.infer<typeof MissionStateSchema>;
export type ContextBreakdownResult = z.infer<
  typeof GetContextBreakdownResultSchema
>;

// Building-block / value derived types.
export type AvailableModelConfig = z.infer<typeof AvailableModelConfigSchema>;
export type ContextStats = z.infer<typeof ContextStatsSchema>;
export type ExecToolInfo = z.infer<typeof ExecToolInfoSchema>;
export type ExecToolInfoWithSchemas = z.infer<
  typeof ExecToolInfoWithSchemasSchema
>;
export type ToolJsonSchema = z.infer<typeof ToolJsonSchemaSchema>;
export type ToolSource = z.infer<typeof ToolSourceSchema>;
export type ToolResultSchemaDescriptor = z.infer<
  typeof ToolResultSchemaDescriptorSchema
>;
export type ToolSchemas = z.infer<typeof ToolSchemasSchema>;
export type GitRepoInfo = z.infer<typeof GitRepoInfoSchema>;
export type HttpHeader = z.infer<typeof HttpHeaderSchema>;
export type OutputFormat = z.infer<typeof OutputFormatSchema>;
export type RewindEvictedFile = z.infer<typeof RewindEvictedFileSchema>;
export type RewindFileCreation = z.infer<typeof RewindFileCreationSchema>;
export type RewindFileSnapshot = z.infer<typeof RewindFileSnapshotSchema>;
export type SkillInfo = z.infer<typeof SkillInfoSchema>;
export type SkillResource = z.infer<typeof SkillResourceSchema>;
export type WorkerStateInfo = z.infer<typeof WorkerStateInfoSchema>;

// SDK-local: no protocol counterpart.
export const OutputFormatType = {
  JsonSchema: 'json_schema',
} as const;
export type OutputFormatType =
  (typeof OutputFormatType)[keyof typeof OutputFormatType];

export type AddMcpServerRequest = z.infer<typeof AddMcpServerRequestSchema>;
export type AddMcpServerRequestParams = z.infer<
  typeof AddMcpServerRequestParamsSchema
>;
export type AddMcpServerResponse = z.infer<typeof AddMcpServerResponseSchema>;
export type AddMcpServerResult = z.infer<typeof AddMcpServerResultSchema>;
export type AddUserMessageRequest = z.infer<typeof AddUserMessageRequestSchema>;
export type AddUserMessageRequestParams = z.infer<
  typeof AddUserMessageRequestParamsSchema
>;
export type AddUserMessageResponse = z.infer<
  typeof AddUserMessageResponseSchema
>;
export type AddUserMessageResult = z.infer<typeof AddUserMessageResultSchema>;
export type AuthenticateMcpServerRequest = z.infer<
  typeof AuthenticateMcpServerRequestSchema
>;
export type AuthenticateMcpServerRequestParams = z.infer<
  typeof AuthenticateMcpServerRequestParamsSchema
>;
export type AuthenticateMcpServerResponse = z.infer<
  typeof AuthenticateMcpServerResponseSchema
>;
export type AuthenticateMcpServerResult = z.infer<
  typeof AuthenticateMcpServerResultSchema
>;
export type CancelMcpAuthRequest = z.infer<typeof CancelMcpAuthRequestSchema>;
export type CancelMcpAuthRequestParams = z.infer<
  typeof CancelMcpAuthRequestParamsSchema
>;
export type CancelMcpAuthResponse = z.infer<typeof CancelMcpAuthResponseSchema>;
export type CancelMcpAuthResult = z.infer<typeof CancelMcpAuthResultSchema>;
export type ChangeWorkingDirectoryRequest = z.infer<
  typeof ChangeWorkingDirectoryRequestSchema
>;
export type ChangeWorkingDirectoryRequestParams = z.infer<
  typeof ChangeWorkingDirectoryRequestParamsSchema
>;
export type ChangeWorkingDirectoryResponse = z.infer<
  typeof ChangeWorkingDirectoryResponseSchema
>;
export type ChangeWorkingDirectoryResult = z.infer<
  typeof ChangeWorkingDirectoryResultSchema
>;
export type ClearMcpAuthRequest = z.infer<typeof ClearMcpAuthRequestSchema>;
export type ClearMcpAuthRequestParams = z.infer<
  typeof ClearMcpAuthRequestParamsSchema
>;
export type ClearMcpAuthResponse = z.infer<typeof ClearMcpAuthResponseSchema>;
export type ClearMcpAuthResult = z.infer<typeof ClearMcpAuthResultSchema>;
export type ClientRequest = z.infer<typeof ClientRequestSchema>;
export type CloseSessionRequest = z.infer<typeof CloseSessionRequestSchema>;
export type CloseSessionRequestParams = z.infer<
  typeof CloseSessionRequestParamsSchema
>;
export type CloseSessionResponse = z.infer<typeof CloseSessionResponseSchema>;
export type CloseSessionResult = z.infer<typeof CloseSessionResultSchema>;
export type CompactSessionRequest = z.infer<typeof CompactSessionRequestSchema>;
export type CompactSessionRequestParams = z.infer<
  typeof CompactSessionRequestParamsSchema
>;
export type CompactSessionResponse = z.infer<
  typeof CompactSessionResponseSchema
>;
export type CompactSessionResult = z.infer<typeof CompactSessionResultSchema>;
export type ExecuteRewindRequest = z.infer<typeof ExecuteRewindRequestSchema>;
export type ExecuteRewindRequestParams = Omit<
  z.infer<typeof ExecuteRewindRequestParamsSchema>,
  'sessionId'
>;
export type ExecuteRewindResponse = z.infer<typeof ExecuteRewindResponseSchema>;
export type ExecuteRewindResult = z.infer<typeof ExecuteRewindResultSchema>;
export type ForkSessionRequest = z.infer<typeof ForkSessionRequestSchema>;
export type ForkSessionRequestParams = z.infer<
  typeof ForkSessionRequestParamsSchema
>;
export type ForkSessionResponse = z.infer<typeof ForkSessionResponseSchema>;
export type ForkSessionResult = z.infer<typeof ForkSessionResultSchema>;
export type GetContextStatsRequest = z.infer<
  typeof GetContextStatsRequestSchema
>;
export type GetContextStatsRequestParams = z.infer<
  typeof GetContextStatsRequestParamsSchema
>;
export type GetContextStatsResponse = z.infer<
  typeof GetContextStatsResponseSchema
>;
export type GetContextStatsResult = z.infer<typeof GetContextStatsResultSchema>;
export type GetRewindInfoRequest = z.infer<typeof GetRewindInfoRequestSchema>;
export type GetRewindInfoRequestParams = Omit<
  z.infer<typeof GetRewindInfoRequestParamsSchema>,
  'sessionId'
>;
export type GetRewindInfoResponse = z.infer<typeof GetRewindInfoResponseSchema>;
export type GetRewindInfoResult = z.infer<typeof GetRewindInfoResultSchema>;
export type InitializeSessionRequest = z.infer<
  typeof InitializeSessionRequestSchema
>;
export type InitializeSessionRequestParams = Omit<
  z.infer<typeof InitializeSessionRequestParamsSchema>,
  'blockOnMcpLoad'
> & {
  /** @deprecated Use blockOnStartupLoad; retained for existing public SDK callers. */
  blockOnMcpLoad?: boolean;
};
export type InterruptSessionRequest = z.infer<
  typeof InterruptSessionRequestSchema
>;
export type InterruptSessionRequestParams = z.infer<
  typeof InterruptSessionRequestParamsSchema
>;
export type InterruptSessionResponse = z.infer<
  typeof InterruptSessionResponseSchema
>;
export type InterruptSessionResult = z.infer<
  typeof InterruptSessionResultSchema
>;
export type KillWorkerSessionRequest = z.infer<
  typeof KillWorkerSessionRequestSchema
>;
export type KillWorkerSessionRequestParams = z.infer<
  typeof KillWorkerSessionRequestParamsSchema
>;
export type KillWorkerSessionResponse = z.infer<
  typeof KillWorkerSessionResponseSchema
>;
export type KillWorkerSessionResult = z.infer<
  typeof KillWorkerSessionResultSchema
>;
export type ListMcpRegistryRequest = z.infer<
  typeof ListMcpRegistryRequestSchema
>;
export type ListMcpRegistryRequestParams = z.infer<
  typeof ListMcpRegistryRequestParamsSchema
>;
export type ListMcpRegistryResponse = z.infer<
  typeof ListMcpRegistryResponseSchema
>;
export type ListMcpRegistryResult = z.infer<typeof ListMcpRegistryResultSchema>;
export type ListMcpServersRequest = z.infer<typeof ListMcpServersRequestSchema>;
export type ListMcpServersRequestParams = z.infer<
  typeof ListMcpServersRequestParamsSchema
>;
export type ListMcpServersResponse = z.infer<
  typeof ListMcpServersResponseSchema
>;
export type ListMcpServersResult = z.infer<typeof ListMcpServersResultSchema>;
export type ListMcpToolsRequest = z.infer<typeof ListMcpToolsRequestSchema>;
export type ListMcpToolsRequestParams = z.infer<
  typeof ListMcpToolsRequestParamsSchema
>;
export type ListMcpToolsResponse = z.infer<typeof ListMcpToolsResponseSchema>;
export type ListMcpToolsResult = z.infer<typeof ListMcpToolsResultSchema>;
export type ListToolsRequest = z.infer<typeof ListToolsRequestSchema>;
export type ListToolsRequestParams = z.infer<
  typeof ListToolsRequestParamsSchema
>;
export type ListToolsResponse = z.infer<typeof ListToolsResponseSchema>;
export type ListToolsResult = z.infer<typeof ListToolsResultSchema>;
export type ListToolsResponseWithSchemas = z.infer<
  typeof ListToolsResponseWithSchemasSchema
>;
export type ListToolsResultWithSchemas = z.infer<
  typeof ListToolsResultWithSchemasSchema
>;
export type ListSkillsRequest = z.infer<typeof ListSkillsRequestSchema>;
export type ListSkillsRequestParams = z.infer<
  typeof ListSkillsRequestParamsSchema
>;
export type ListSkillsResponse = z.infer<typeof ListSkillsResponseSchema>;
export type ListSkillsResult = z.infer<typeof ListSkillsResultSchema>;
export type SetSkillDisabledRequest = z.infer<
  typeof SetSkillDisabledRequestSchema
>;
export type SetSkillDisabledRequestParams = z.infer<
  typeof SetSkillDisabledRequestParamsSchema
>;
export type SetSkillDisabledResponse = z.infer<
  typeof SetSkillDisabledResponseSchema
>;
export type SetSkillDisabledResult = z.infer<
  typeof SetSkillDisabledResultSchema
>;
export type LoadSessionRequest = z.infer<typeof LoadSessionRequestSchema>;
export type LoadSessionRequestParams = z.infer<
  typeof LoadSessionRequestParamsSchema
>;
export type RemoveMcpServerRequest = z.infer<
  typeof RemoveMcpServerRequestSchema
>;
export type RemoveMcpServerRequestParams = z.infer<
  typeof RemoveMcpServerRequestParamsSchema
>;
export type RemoveMcpServerResponse = z.infer<
  typeof RemoveMcpServerResponseSchema
>;
export type RemoveMcpServerResult = z.infer<typeof RemoveMcpServerResultSchema>;
export type RenameSessionRequest = z.infer<typeof RenameSessionRequestSchema>;
export type RenameSessionRequestParams = z.infer<
  typeof RenameSessionRequestParamsSchema
>;
export type RenameSessionResponse = z.infer<typeof RenameSessionResponseSchema>;
export type RenameSessionResult = z.infer<typeof RenameSessionResultSchema>;
export type SubmitBugReportRequest = z.infer<
  typeof SubmitBugReportRequestSchema
>;
export type SubmitBugReportRequestParams = z.infer<
  typeof SubmitBugReportRequestParamsSchema
>;
export type SubmitBugReportResponse = z.infer<
  typeof SubmitBugReportResponseSchema
>;
export type SubmitBugReportResult = z.infer<typeof SubmitBugReportResultSchema>;
export type SubmitMcpAuthCodeRequest = z.infer<
  typeof SubmitMcpAuthCodeRequestSchema
>;
export type SubmitMcpAuthCodeRequestParams = z.infer<
  typeof SubmitMcpAuthCodeRequestParamsSchema
>;
export type SubmitMcpAuthCodeResponse = z.infer<
  typeof SubmitMcpAuthCodeResponseSchema
>;
export type SubmitMcpAuthCodeResult = z.infer<
  typeof SubmitMcpAuthCodeResultSchema
>;
export type ToggleMcpServerRequest = z.infer<
  typeof ToggleMcpServerRequestSchema
>;
export type ToggleMcpServerRequestParams = z.infer<
  typeof ToggleMcpServerRequestParamsSchema
>;
export type ToggleMcpServerResponse = z.infer<
  typeof ToggleMcpServerResponseSchema
>;
export type ToggleMcpServerResult = z.infer<typeof ToggleMcpServerResultSchema>;
export type ToggleMcpToolRequest = z.infer<typeof ToggleMcpToolRequestSchema>;
export type ToggleMcpToolRequestParams = z.infer<
  typeof ToggleMcpToolRequestParamsSchema
>;
export type ToggleMcpToolResponse = z.infer<typeof ToggleMcpToolResponseSchema>;
export type ToggleMcpToolResult = z.infer<typeof ToggleMcpToolResultSchema>;
export type UpdateSessionSettingsRequest = z.infer<
  typeof UpdateSessionSettingsRequestSchema
>;
export type UpdateSessionSettingsRequestParams = z.infer<
  typeof UpdateSessionSettingsRequestParamsSchema
>;
export type UpdateSessionSettingsResponse = z.infer<
  typeof UpdateSessionSettingsResponseSchema
>;
export type UpdateSessionSettingsResult = z.infer<
  typeof UpdateSessionSettingsResultSchema
>;

/* ========================================================================== */
/* Server / CLI (origin: schemas/server.ts)                                   */
/* ========================================================================== */

// Per-notification schemas recovered positionally from the canonical tuple.
// schemas.test.ts pins each exported alias's discriminator so a protocol
// reorder is caught. The skipped slots below are intentional: each is either
// internal-only to protocol or re-exported by name from src/index.ts, so the
// gaps must stay annotated for the next canonical insertion to land safely.
const N = SessionNotificationSchemaList;
export const ToolResultNotificationSchema = N[0];
export const ToolProgressUpdateNotificationSchema = N[1];
export const CreateMessageNotificationSchema = N[2];
export const ErrorNotificationSchema = N[3];
export const DroidWorkingStateChangedNotificationSchema = N[4];
// N[5] session_compacted, N[6] loop_state_changed not in the SDK surface.
export const PermissionResolvedNotificationSchema = N[7];
export const SettingsUpdatedNotificationSchema = N[8];
export const SessionTitleUpdatedNotificationSchema = N[9];
// N[10] child_session_available reaches the SDK as a stream message only, with
// no schema alias; N[11] mcp_status_changed is re-exported by name from
// src/index.ts.
export const AssistantTextDeltaNotificationSchema = N[12];
export const AssistantTextCompleteNotificationSchema = N[13];
export const StructuredOutputNotificationSchema = N[14];
export const ThinkingTextDeltaNotificationSchema = N[15];
export const ThinkingTextCompleteNotificationSchema = N[16];
// N[17] session_token_usage_changed and N[19..24] mission notifications are
// re-exported by name from src/index.ts; N[18] agent_turn_completed not in the
// SDK surface.
export const McpAuthRequiredNotificationSchema = N[25];
export const McpAuthCompletedNotificationSchema = N[26];
export const HookExecutionStartedNotificationSchema = N[27];
export const HookExecutionCompletedNotificationSchema = N[28];
export const ToolCallNotificationSchema = N[29];
// N[30] queued_messages_discarded, N[31] tool_execution_heartbeat and
// N[32] session_working_directory_changed are not in the SDK surface.
export const LlmRetryNotificationSchema = N[33];
// N[34] tool_execution_phase_changed is not in the SDK surface.
export const AssistantMessageRetractedNotificationSchema = N[35];

// Tool confirmation detail schemas recovered positionally from the canonical
// discriminated union (protocol keeps them private).
const D = ToolConfirmationDetailsSchema.options;
export const EditToolConfirmationDetailsSchema = D[0];
export const ExecuteToolConfirmationDetailsSchema = D[1];
export const CreateToolConfirmationDetailsSchema = D[2];
export const AskUserConfirmationDetailsSchema = D[3];
export const ExitSpecModeConfirmationDetailsSchema = D[4];
export const ProposeMissionConfirmationDetailsSchema = D[5];
export const StartMissionRunConfirmationDetailsSchema = D[6];
export const ApplyPatchToolConfirmationDetailsSchema = D[7];
export const McpToolConfirmationDetailsSchema = D[8];
// D[9] sandbox_violation not in the SDK surface.

// SDK-local: protocol inlines the error detail object inside ErrorNotification.
export const ErrorDetailSchema = z.object({
  name: z.string(),
  message: z.string(),
});

// SDK-local: protocol inlines this union inside SessionNotificationParams.
export const SessionNotificationPayloadSchema = z.discriminatedUnion(
  'type',
  SessionNotificationSchemaList
);

// SDK-local re-exposure of canonical params/settings building blocks that
// protocol keeps private inside their parent schemas.
export const SessionNotificationParamsSchema =
  SessionNotificationSchema.shape.params;
export const SettingsUpdatedPayloadSchema =
  SettingsUpdatedNotificationSchema.shape.settings;

// SDK-local: protocol dropped structuredOutputError from the notification, but
// the SDK keeps the schema exported for surface stability.
export const StructuredOutputErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
});

/** @deprecated Use ToolUseBlockSchema/ToolUseBlock for the message block shape. */
export const ToolUseSchema = CanonicalToolUseSchema;

export type ToolResultNotification = z.infer<
  typeof ToolResultNotificationSchema
>;
export type ToolProgressUpdateNotification = z.infer<
  typeof ToolProgressUpdateNotificationSchema
>;
export type CreateMessageNotification = z.infer<
  typeof CreateMessageNotificationSchema
>;
export type ErrorNotification = z.infer<typeof ErrorNotificationSchema>;
export type DroidWorkingStateChangedNotification = z.infer<
  typeof DroidWorkingStateChangedNotificationSchema
>;
export type PermissionResolvedNotification = z.infer<
  typeof PermissionResolvedNotificationSchema
>;
export type SettingsUpdatedNotification = z.infer<
  typeof SettingsUpdatedNotificationSchema
>;
export type SessionTitleUpdatedNotification = z.infer<
  typeof SessionTitleUpdatedNotificationSchema
>;
export type McpStatusChangedNotification = z.infer<
  typeof McpStatusChangedNotificationSchema
>;
export type AssistantTextDeltaNotification = z.infer<
  typeof AssistantTextDeltaNotificationSchema
>;
export type AssistantTextCompleteNotification = z.infer<
  typeof AssistantTextCompleteNotificationSchema
>;
export type AssistantMessageRetractedNotification = z.infer<
  typeof AssistantMessageRetractedNotificationSchema
>;
export type StructuredOutputNotification = z.infer<
  typeof StructuredOutputNotificationSchema
>;
export type ThinkingTextDeltaNotification = z.infer<
  typeof ThinkingTextDeltaNotificationSchema
>;
export type ThinkingTextCompleteNotification = z.infer<
  typeof ThinkingTextCompleteNotificationSchema
>;
export type McpAuthRequiredNotification = z.infer<
  typeof McpAuthRequiredNotificationSchema
>;
export type McpAuthCompletedNotification = z.infer<
  typeof McpAuthCompletedNotificationSchema
>;
export type HookExecutionStartedNotification = z.infer<
  typeof HookExecutionStartedNotificationSchema
>;
export type HookExecutionCompletedNotification = z.infer<
  typeof HookExecutionCompletedNotificationSchema
>;
export type ToolCallNotification = z.infer<typeof ToolCallNotificationSchema>;
export type LlmRetryNotification = z.infer<typeof LlmRetryNotificationSchema>;
export type SessionTokenUsageChangedNotification = z.infer<
  typeof SessionTokenUsageChangedNotificationSchema
>;
export type MissionStateChangedNotification = z.infer<
  typeof MissionStateChangedNotificationSchema
>;
export type MissionFeaturesChangedNotification = z.infer<
  typeof MissionFeaturesChangedNotificationSchema
>;
export type MissionProgressEntryNotification = z.infer<
  typeof MissionProgressEntryNotificationSchema
>;
export type MissionHeartbeatNotification = z.infer<
  typeof MissionHeartbeatNotificationSchema
>;
export type MissionWorkerStartedNotification = z.infer<
  typeof MissionWorkerStartedNotificationSchema
>;
export type MissionWorkerCompletedNotification = z.infer<
  typeof MissionWorkerCompletedNotificationSchema
>;

export type EditToolConfirmationDetails = z.infer<
  typeof EditToolConfirmationDetailsSchema
>;
export type ExecuteToolConfirmationDetails = z.infer<
  typeof ExecuteToolConfirmationDetailsSchema
>;
export type CreateToolConfirmationDetails = z.infer<
  typeof CreateToolConfirmationDetailsSchema
>;
export type AskUserConfirmationDetails = z.infer<
  typeof AskUserConfirmationDetailsSchema
>;
export type ExitSpecModeConfirmationDetails = z.infer<
  typeof ExitSpecModeConfirmationDetailsSchema
>;
export type ProposeMissionConfirmationDetails = z.infer<
  typeof ProposeMissionConfirmationDetailsSchema
>;
export type StartMissionRunConfirmationDetails = z.infer<
  typeof StartMissionRunConfirmationDetailsSchema
>;
export type ApplyPatchToolConfirmationDetails = z.infer<
  typeof ApplyPatchToolConfirmationDetailsSchema
>;
export type McpToolConfirmationDetails = z.infer<
  typeof McpToolConfirmationDetailsSchema
>;
export type ToolConfirmationDetails = z.infer<
  typeof ToolConfirmationDetailsSchema
>;
export type ToolConfirmationInfo = z.infer<typeof ToolConfirmationInfoSchema>;

export type ToolProgressUpdate = z.infer<typeof ToolProgressUpdateSchema>;
export type ErrorDetail = z.infer<typeof ErrorDetailSchema>;
export type SettingsUpdatedPayload = z.infer<
  typeof SettingsUpdatedPayloadSchema
>;
export type StructuredOutputError = z.infer<typeof StructuredOutputErrorSchema>;
export type ToolUse = z.infer<typeof ToolUseSchema>;

export type SessionNotificationPayload = z.infer<
  typeof SessionNotificationPayloadSchema
>;
export type SessionNotificationParams = z.infer<
  typeof SessionNotificationParamsSchema
>;
export type SessionNotification = z.infer<typeof SessionNotificationSchema>;
export type CliRequestOrNotification = z.infer<
  typeof CliRequestOrNotificationSchema
>;

export type AskUserQuestion = z.infer<typeof AskUserQuestionSchema>;
export type AskUserRequest = z.infer<typeof AskUserRequestSchema>;
export type AskUserRequestParams = z.infer<typeof AskUserRequestParamsSchema>;
export type AskUserCollectedAnswer = z.infer<
  typeof AskUserCollectedAnswerSchema
>;
export type AskUserResult = z.infer<typeof AskUserResultSchema>;
export type AskUserResponse = z.infer<typeof AskUserResponseSchema>;
export type PickOptionsRow = z.infer<typeof PickOptionsRowSchema>;
export type PickOptionsRequest = z.infer<typeof PickOptionsRequestSchema>;
export type PickOptionsRequestParams = z.infer<
  typeof PickOptionsRequestParamsSchema
>;
export type PickOptionsResult = z.infer<typeof PickOptionsResultSchema>;
export type PickOptionsResponse = z.infer<typeof PickOptionsResponseSchema>;
export type HookCommand = z.infer<typeof HookCommandSchema>;
export type HookResult = z.infer<typeof HookResultSchema>;
export type RequestPermissionRequest = z.infer<
  typeof RequestPermissionRequestSchema
>;
export type RequestPermissionRequestParams = z.infer<
  typeof RequestPermissionRequestParamsSchema
>;
export type RequestPermissionResult = z.infer<
  typeof RequestPermissionResultSchema
>;
export type RequestPermissionResponse = z.infer<
  typeof RequestPermissionResponseSchema
>;

/* ========================================================================== */
/* MCP (origin: schemas/mcp.ts)                                               */
/* ========================================================================== */

export type McpHttpServerConfigFields = z.infer<
  typeof McpHttpServerConfigFieldsSchema
>;
export type McpStdioServerConfigFields = z.infer<
  typeof McpStdioServerConfigFieldsSchema
>;
export type McpServerStatusInfo = z.infer<typeof McpServerStatusInfoSchema>;
export type McpStatusSummary = z.infer<typeof McpStatusSummarySchema>;
export type McpRegistryServer = z.infer<typeof McpRegistryServerSchema>;
export type McpToolInfo = z.infer<typeof McpToolInfoSchema>;
export type ToolConfirmationListItem = z.infer<
  typeof ToolConfirmationListItemSchema
>;

// SDK-local: protocol does not model an SSE-specific config-fields schema.
export const McpSseServerConfigFieldsSchema = z.object({
  url: z.string(),
  headers: z.record(z.string()).optional(),
});

export type McpSseServerConfigFields = z.infer<
  typeof McpSseServerConfigFieldsSchema
>;

// SDK-local: protocol inlines this shape inside McpToolInfoSchema.inputSchema
// rather than exporting a standalone schema.
export const McpToolInputSchemaSchema = z
  .object({
    type: z.string().optional(),
    properties: z.record(z.unknown()).optional(),
    required: z.array(z.string()).optional(),
  })
  .passthrough();

export type McpToolInputSchema = z.infer<typeof McpToolInputSchemaSchema>;

/* ========================================================================== */
/* Mission (origin: schemas/mission.ts)                                       */
/* ========================================================================== */

export type MissionFeature = z.infer<typeof MissionFeatureSchema>;
export type DiscoveredIssue = z.infer<typeof DiscoveredIssueSchema>;
export type VerificationCommand = z.infer<typeof VerificationCommandSchema>;
export type InteractiveCheck = z.infer<typeof InteractiveCheckSchema>;
export type Verification = z.infer<typeof VerificationSchema>;
export type TestCase = z.infer<typeof TestCaseSchema>;
export type TestFile = z.infer<typeof TestFileSchema>;
export type Tests = z.infer<typeof TestsSchema>;
export type SkillDeviation = z.infer<typeof SkillDeviationSchema>;
export type SkillFeedback = z.infer<typeof SkillFeedbackSchema>;
export type Handoff = z.infer<typeof HandoffSchema>;
export type DismissalRecord = z.infer<typeof DismissalRecordSchema>;
export type MissionAcceptedEntry = z.infer<typeof MissionAcceptedEntrySchema>;
export type MissionPausedEntry = z.infer<typeof MissionPausedEntrySchema>;
export type MissionResumedEntry = z.infer<typeof MissionResumedEntrySchema>;
export type MissionRunStartedEntry = z.infer<
  typeof MissionRunStartedEntrySchema
>;
export type WorkerStartedEntry = z.infer<typeof WorkerStartedEntrySchema>;
export type WorkerSelectedFeatureEntry = z.infer<
  typeof WorkerSelectedFeatureEntrySchema
>;
export type WorkerCompletedEntry = z.infer<typeof WorkerCompletedEntrySchema>;
export type WorkerFailedEntry = z.infer<typeof WorkerFailedEntrySchema>;
export type WorkerPausedEntry = z.infer<typeof WorkerPausedEntrySchema>;
export type HandoffItemsDismissedEntry = z.infer<
  typeof HandoffItemsDismissedEntrySchema
>;
export type MilestoneValidationTriggeredEntry = z.infer<
  typeof MilestoneValidationTriggeredEntrySchema
>;
export type ProgressLogEntry = z.infer<typeof ProgressLogEntrySchema>;

/* ========================================================================== */
/* Messages (origin: schemas/messages.ts)                                     */
/* ========================================================================== */

// SDK-local: no protocol counterpart. The constant and its same-named type
// must be declared in one module to publish as one name, and constants.ts
// cannot declare types.
export const DroidMessageType = {
  Assistant: 'assistant',
  User: 'user',
  ToolCall: 'tool_call',
  AssistantTextDelta: 'assistant_text_delta',
  AssistantTextComplete: 'assistant_text_complete',
  AssistantMessageRetracted: 'assistant_message_retracted',
  ThinkingTextDelta: 'thinking_text_delta',
  ThinkingTextComplete: 'thinking_text_complete',
  ToolCallDelta: 'tool_call_delta',
  ToolResult: 'tool_result',
  ToolProgress: 'tool_progress',
  ChildSessionAvailable: 'child_session_available',
  ChildSessionSettled: 'child_session_settled',
  WorkingStateChanged: 'working_state_changed',
  TokenUsageUpdate: 'token_usage_update',
  PermissionResolved: 'permission_resolved',
  SettingsUpdated: 'settings_updated',
  SessionTitleUpdated: 'session_title_updated',
  SessionWorkingDirectoryChanged: 'session_working_directory_changed',
  McpStatusChanged: 'mcp_status_changed',
  MissionStateChanged: 'mission_state_changed',
  MissionFeaturesChanged: 'mission_features_changed',
  MissionProgressEntry: 'mission_progress_entry',
  MissionHeartbeat: 'mission_heartbeat',
  MissionWorkerStarted: 'mission_worker_started',
  MissionWorkerCompleted: 'mission_worker_completed',
  McpAuthRequired: 'mcp_auth_required',
  McpAuthCompleted: 'mcp_auth_completed',
  Hook: 'hook',
  Error: 'error',
  LlmRetry: 'llm_retry',
  Result: 'result',
} as const;

export type DroidMessageType =
  (typeof DroidMessageType)[keyof typeof DroidMessageType];

// Legacy SDK exposed message roles as a const map/string union. Keep that
// public TypeScript surface while the runtime schema aliases protocol.
export const FactoryDroidMessageRole = Object.freeze({
  User: 'user',
  Assistant: 'assistant',
  Tool: 'tool',
  System: 'system',
} as const);

export type FactoryDroidMessageRole =
  (typeof FactoryDroidMessageRole)[keyof typeof FactoryDroidMessageRole];

export type TextBlock = Omit<ProtocolTextBlock, 'type'> & { type: 'text' };
export type Base64ImageSource = ProtocolBase64ImageSource;
export type ImageBlock = Omit<ProtocolImageBlock, 'type' | 'source'> & {
  type: 'image';
  source: Base64ImageSource;
};
export type ThinkingBlock = Omit<ProtocolThinkingBlock, 'type'> & {
  type: 'thinking';
};
export type RedactedThinkingBlock = Omit<
  ProtocolRedactedThinkingBlock,
  'type'
> & {
  type: 'redacted_thinking';
};
export type ToolUseBlock = Omit<ProtocolToolUseBlock, 'type'> & {
  type: 'tool_use';
};
type Base64PDFSource = Omit<ProtocolBase64PDFSource, 'type'> & {
  type: 'base64' | ProtocolBase64PDFSource['type'];
};
type PlainTextSource = Omit<ProtocolPlainTextSource, 'type'> & {
  type: 'text' | ProtocolPlainTextSource['type'];
};
export type DocumentSource = Base64PDFSource | PlainTextSource;
export type DocumentBlock = Omit<ProtocolDocumentBlock, 'type' | 'source'> & {
  type: 'document';
  source: DocumentSource;
};
export type ToolResultBlock = Omit<
  ProtocolToolResultBlock,
  'type' | 'content'
> & {
  type: 'tool_result';
  content?: string | Array<TextBlock | ImageBlock | DocumentBlock>;
};
export type ContentBlock =
  | TextBlock
  | ImageBlock
  | ThinkingBlock
  | RedactedThinkingBlock
  | ToolUseBlock
  | ToolResultBlock
  | DocumentBlock;

export type FactoryDroidMessage = Omit<
  ProtocolFactoryDroidMessage,
  'role' | 'content' | 'visibility'
> & {
  role: FactoryDroidMessageRole;
  content: ContentBlock[];
  visibility?: MessageVisibility;
};
