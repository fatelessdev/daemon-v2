import { z } from 'zod';

import { ComputerReadSchema as SharedComputerSchema } from '@factory/droid-sdk-core/computers';
import {
  ListSandboxEnvironmentsResponseSchema,
  SandboxEnvironmentSchema,
} from '@factory/droid-sdk-core/environments';

import type { AskUserResult } from './schemas/sdk-local/schema.js';
import type { SandboxEnvironment } from '@factory/droid-sdk-core/environments';
import type {
  CreateContextFileRequest,
  UpdateContextDocumentRequest,
} from '@factory/droid-sdk-core/protocol/context';
import type { RequestPermissionHandlerResult } from '@factory/droid-sdk-core/protocol/droid/types';
import type { AnswerSessionElicitationRequest } from '@factory/droid-sdk-core/sessions';

const EnvironmentVariableSchema = z.object({
  key: z.string(),
  value: z.string(),
});

/**
 * A response enum the API documents as open: known values keep their literal
 * types, and a value a newer server adds parses as that string instead of
 * failing the whole response.
 */
function openEnum<const Values extends readonly [string, ...string[]]>(
  values: Values
) {
  return z.union([
    z.enum(values),
    z.string().transform((value): string & {} => value),
  ]);
}

export const MachineTemplateBuildStatusSchema = z.object({
  status: openEnum(['building', 'success', 'failed']),
  failureReason: openEnum(['setup_script_error', 'system_error']).optional(),
  buildStartedAt: z.number().int().optional(),
  builtAt: z.number().int().optional(),
  logs: z.string().optional(),
});

export type MachineTemplateBuildStatus = z.infer<
  typeof MachineTemplateBuildStatusSchema
>;

export const MachineTemplateSchema = z.object({
  templateId: z.string(),
  repoUrl: z.string(),
  templateName: z.string(),
  defaultBranch: z.string(),
  createdBy: z.string(),
  createdAt: z.number().int().optional(),
  buildStatus: MachineTemplateBuildStatusSchema.optional(),
  lastUpdatedAt: z.number().int().nullable().optional(),
  environmentVariables: z.array(EnvironmentVariableSchema).optional(),
  userEnvironmentVariablesByUser: z.array(EnvironmentVariableSchema).optional(),
  setupScript: z.string().optional(),
});

export type MachineTemplate = z.infer<typeof MachineTemplateSchema>;

export const MachineTemplateListResponseSchema = z.object({
  templates: z.array(MachineTemplateSchema),
  pagination: z.object({
    hasMore: z.boolean(),
    nextCursor: z.string().nullable(),
  }),
});

export type MachineTemplateListResponse = z.infer<
  typeof MachineTemplateListResponseSchema
>;

export interface FactoryApiOptions {
  apiKey: string;
  baseUrl?: string;
}

export interface ComputerApiOptions extends FactoryApiOptions {
  computerId: string;
}

export interface ListMachineTemplatesOptions extends FactoryApiOptions {}

export interface GetMachineTemplateOptions extends FactoryApiOptions {
  templateId: string;
}

// Keep the named public fields explicit and legacy extra fields opaque.
export const ComputerSchema = SharedComputerSchema.pick({
  id: true,
  name: true,
  createdAt: true,
  remoteUser: true,
})
  .extend({
    providerType: z.string(),
    // Preserve public wire-string assignments while retaining shared validation.
    status: SharedComputerSchema.shape.status.transform(
      (status): `${NonNullable<typeof status>}` | undefined => status
    ),
    hostname: z.string().optional(),
    relayClientUrl: z.string().optional(),
  })
  .passthrough();

export const EnvironmentSchema = SandboxEnvironmentSchema.describe(
  'A Factory Environment.'
);
export type Environment = SandboxEnvironment;
export const EnvironmentListResponseSchema =
  ListSandboxEnvironmentsResponseSchema.extend({
    // Preserve the SDK's public element-schema description.
    environments: z.array(EnvironmentSchema),
  });
export type EnvironmentListResponse = z.infer<
  typeof EnvironmentListResponseSchema
>;
export interface ListEnvironmentsOptions extends FactoryApiOptions {
  signal?: AbortSignal;
}

export type Computer = z.infer<typeof ComputerSchema>;

export const ComputerListResponseSchema = z.object({
  computers: z.array(ComputerSchema),
});

export type ComputerListResponse = z.infer<typeof ComputerListResponseSchema>;

export interface ListComputersOptions extends FactoryApiOptions {}

export interface GetComputerOptions extends ComputerApiOptions {
  signal?: AbortSignal;
  includeProvisioningSteps?: boolean;
}

export interface CreateComputerOptions extends FactoryApiOptions {
  name: string;
  remoteUser: string;
  provider?: 'byom' | 'e2b';
  hostId?: string;
  repos?: string[];
  autoInstallDeps?: boolean;
  serviceAccountId?: string;
}

export interface GetComputerByNameOptions extends FactoryApiOptions {
  name: string;
  signal?: AbortSignal;
}

export interface UpdateComputerOptions extends ComputerApiOptions {
  name?: string;
  remoteUser?: string;
  hostId?: string;
}

export interface DeleteComputerOptions extends ComputerApiOptions {}

export interface RestartComputerOptions extends ComputerApiOptions {}

export interface RefreshComputerOptions extends ComputerApiOptions {}

export const RefreshComputerResponseSchema = z.object({
  configured: z.number().int(),
});

export type RefreshComputerResponse = z.infer<
  typeof RefreshComputerResponseSchema
>;

export const ComputerMetricSchema = z.object({
  timestamp: z.string(),
  cpuUsedPct: z.number(),
  cpuCount: z.number(),
  memUsed: z.number(),
  memTotal: z.number(),
  diskUsed: z.number(),
  diskTotal: z.number(),
});

export type ComputerMetric = z.infer<typeof ComputerMetricSchema>;

export const ComputerMetricsResponseSchema = z.array(ComputerMetricSchema);

export type ComputerMetricsResponse = z.infer<
  typeof ComputerMetricsResponseSchema
>;

export interface GetComputerMetricsOptions extends ComputerApiOptions {
  start?: string;
}

export interface RetryInstallDepsOptions extends ComputerApiOptions {}

export const RemoteSessionSchema = z.object({
  sessionId: z.string(),
  parent_session_id: z
    .string()
    .optional()
    .describe('Immediate parent session ID for a Task subagent, if one exists'),
  title: z.string().optional(),
  status: openEnum(['idle', 'pending', 'running']),
  messageCount: z.number().int(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  completedAt: z.number().int().optional(),
  computerId: z.string().optional(),
});

export type RemoteSession = z.infer<typeof RemoteSessionSchema>;

export const RemoteSessionListResponseSchema = z.object({
  sessions: z.array(RemoteSessionSchema),
  pagination: z.object({
    hasMore: z.boolean(),
    nextCursor: z.string().nullable(),
  }),
});

export type RemoteSessionListResponse = z.infer<
  typeof RemoteSessionListResponseSchema
>;

export interface ListRemoteSessionsOptions extends FactoryApiOptions {
  computerId?: string;
  limit?: number;
  cursor?: string;
}

export interface ListRemoteSessionElicitationsOptions extends FactoryApiOptions {
  sessionId: string;
}

export interface AnswerRemoteSessionElicitationOptions extends FactoryApiOptions {
  sessionId: string;
  /** The elicitation's `requestId`. */
  requestId: string;
  /**
   * What a `permissionHandler` or `askUserHandler` would return for it, or
   * the request body itself, such as `{ cancelled: true }`.
   */
  answer:
    | RequestPermissionHandlerResult
    | AskUserResult
    | AnswerSessionElicitationRequest;
}

export interface ContextApiOptions extends FactoryApiOptions {
  /** Prem host that serves `/api/context`; the hosted Factory API does not. */
  baseUrl: string;
  /** Extra request headers, such as the active organization header. */
  headers?: Record<string, string>;
  /** Per-request timeout in milliseconds (default 30000). */
  timeoutMs?: number;
}

export interface ListContextSpacesOptions extends ContextApiOptions {
  limit?: number;
  cursor?: string;
}

export interface CreateContextSpaceOptions extends ContextApiOptions {
  name: string;
  accessScope: 'organization' | 'members';
}

export interface ContextSpaceApiOptions extends ContextApiOptions {
  spaceId: string;
}

export type GetContextSpaceOptions = ContextSpaceApiOptions;

export interface ListContextDocumentsOptions extends ContextSpaceApiOptions {
  limit?: number;
  /** Path of the last document on the previous page. */
  cursor?: string;
  /** Document kinds to list; the server lists only text documents by default. Prem without binary documents rejects this option. */
  kinds?: readonly ('text' | 'binary')[];
  /** Only documents under this folder, ending with "/". Comment event files are listed only under a `.comments/` prefix. */
  pathPrefix?: string;
  /** Also return each text document's body. */
  include?: 'body';
  /** Which documents to list by deletion: live ones by default, `deleted` or `all` to include deleted ones. */
  state?: 'active' | 'deleted' | 'all';
}

export type CreateContextDocumentOptions = ContextSpaceApiOptions & {
  path: string;
} & (
    | {
        /** Text contents. */
        body: string;
        fileId?: never;
      }
    | {
        body?: never;
        /** A pending file, uploaded with `createContextFile` and `uploadContextFilePart`, to commit as a binary document. */
        fileId: string;
      }
  );

export interface GetContextDocumentOptions extends ContextSpaceApiOptions {
  documentId: string;
}

export interface GetContextDocumentByPathOptions extends ContextSpaceApiOptions {
  path: string;
}

export type UpdateContextDocumentOptions = GetContextDocumentOptions & {
  /** Version whose body was edited. */
  expectedVersion: string;
  /** Merge stale edits automatically (default, requires updated Prem), or use strict replacement compatible with older Prem. */
  merge?: UpdateContextDocumentRequest['merge'];
} & (
    | {
        /** Text contents. */
        body: string;
        fileId?: never;
      }
    | {
        body?: never;
        /** A pending file to replace the document with. File replacements are always strict. */
        fileId: string;
      }
  );

export interface DeleteContextDocumentOptions extends GetContextDocumentOptions {
  expectedVersion: string;
}

export type CreateContextFileOptions = ContextSpaceApiOptions &
  CreateContextFileRequest;

export interface ContextFileApiOptions extends ContextSpaceApiOptions {
  fileId: string;
}

export interface ContextFilePartApiOptions extends ContextFileApiOptions {
  partIndex: number;
}

export interface UploadContextFilePartOptions extends ContextFilePartApiOptions {
  /** Exactly `partSizeBytes` bytes, except for the last part. */
  content: Uint8Array;
}

export interface ContextSessionApiOptions extends ContextSpaceApiOptions {
  sessionId: string;
}

export interface RegisterContextSessionOptions extends ContextSessionApiOptions {
  parentSessionId?: string;
}

export interface ListContextSessionsOptions extends ContextSpaceApiOptions {
  limit?: number;
  cursor?: string;
  /** A parent session ID, or `root` for sessions without a parent. */
  parentSessionId?: string;
}

export type GetContextSessionOptions = ContextSessionApiOptions;

export interface AppendContextSessionOptions extends ContextSessionApiOptions {
  /** Decimal sequence of the first record in `contentJsonl`. */
  startSequence: string;
  /** Complete JSON object records, each terminated by a newline. */
  contentJsonl: string;
}

export interface ReadContextSessionRecordsOptions extends ContextSessionApiOptions {
  /** Decimal sequence to read after; defaults to `0` on the server. */
  afterSequence?: string;
  limit?: number;
  maxBytes?: number;
}
