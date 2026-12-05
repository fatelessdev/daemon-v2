import { z } from 'zod';

import {
  CONNECTOR_LINK_MESSAGE_TYPE,
  CONNECTOR_LINK_STATUS,
  CONNECTOR_OAUTH_CLIENT_ID_MAX_LENGTH,
  CONNECTOR_OAUTH_CLIENT_SECRET_MAX_LENGTH,
  CONNECTOR_TOOL_NAME_MAX_LENGTH,
  CONNECTORS_PROMPT_AUDIENCE,
  CONNECTORS_PROMPT_EVENT,
  CONNECTORS_PROMPT_REASON,
  MAX_ORG_CONNECTOR_BATCH_SIZE,
  MAX_TOOL_CALL_ATTRIBUTION,
  MAX_ORG_CONNECTOR_TOOL_CHANGES,
  SUGGEST_CONNECTOR_NAME_MAX_LENGTH,
  SUGGEST_CONNECTOR_URL_MAX_LENGTH,
  SUGGEST_CONNECTOR_USE_CASE_MAX_LENGTH,
  TOOL_CALL_ATTRIBUTION_ROLE,
  TOOL_CALL_ID_MAX_LENGTH,
  TOOL_CALL_RECEIPT_MAX_LENGTH,
} from './constants';

import type {
  CallConnectorToolResponse,
  ConnectorLinkResultMessage,
  ConnectorLinkStatus,
  ConnectorTool,
  GetConnectorToolsRevisionResponse,
  ListConnectorsResponse,
  ListConnectorToolsResponse,
  ToolCallAttributedPerson,
} from './types';

/** Validates connector-provider callback outcomes across backend and clients. */
export const ConnectorLinkStatusSchema: z.ZodType<ConnectorLinkStatus> =
  z.nativeEnum(CONNECTOR_LINK_STATUS);

/** Validates the cross-tab connector callback message boundary. */
export const ConnectorLinkResultMessageSchema: z.ZodType<ConnectorLinkResultMessage> =
  z.object({
    type: z.literal(CONNECTOR_LINK_MESSAGE_TYPE.Result),
    status: ConnectorLinkStatusSchema,
    attemptId: z.string().min(1).optional(),
  });

export const CreateConnectorLinkRequestSchema = z.object({
  connector: z.string().min(1),
  callbackUrl: z.string().url().optional(),
});

export const DisconnectConnectorRequestSchema = z.object({
  connector: z.string().min(1),
});

/**
 * A show rate of the invitation to connect tools: the chance, from 0 to
 * 100, that a new session shows it. The one range for the rate the backend
 * answers an organization with and the rate a report says it was drawn at.
 */
export const ConnectorsPromptShowPercentSchema = z.number().min(0).max(100);

export const ConnectorsPromptViewerSchema = z.discriminatedUnion('audience', [
  z.object({
    audience: z.literal(CONNECTORS_PROMPT_AUDIENCE.Always),
    reason: z.nativeEnum(CONNECTORS_PROMPT_REASON),
  }),
  z.object({
    audience: z.literal(CONNECTORS_PROMPT_AUDIENCE.Occasional),
    /** The organization's show rate that the new session drew below. */
    showPercent: ConnectorsPromptShowPercentSchema,
  }),
]);

export const RecordConnectorsPromptEventRequestSchema = z
  .object({ event: z.nativeEnum(CONNECTORS_PROMPT_EVENT) })
  .and(ConnectorsPromptViewerSchema);

export const SaveConnectorOAuthConfigurationRequestSchema = z.object({
  clientId: z.string().trim().min(1).max(CONNECTOR_OAUTH_CLIENT_ID_MAX_LENGTH),
  // Trimmed because a pasted trailing newline would otherwise be stored and
  // only surface later as a failed token exchange.
  clientSecret: z
    .string()
    .trim()
    .min(1)
    .max(CONNECTOR_OAUTH_CLIENT_SECRET_MAX_LENGTH)
    .optional(),
  expectedRevision: z.number().int().nonnegative(),
});

export const ListConnectorToolsRequestSchema = z.object({
  authenticatedOnly: z.boolean().optional(),
  connector: z.string().min(1).optional(),
  discoveryOnly: z.boolean().optional(),
  sessionId: z.string().min(1).optional(),
});

const ToolCallAttributedPersonSchema: z.ZodType<ToolCallAttributedPerson> =
  z.object({
    userId: z.string().min(1).max(TOOL_CALL_ID_MAX_LENGTH),
    role: z.nativeEnum(TOOL_CALL_ATTRIBUTION_ROLE),
    receipt: z.string().min(1).max(TOOL_CALL_RECEIPT_MAX_LENGTH).optional(),
  });

/**
 * A tool call's attribution as the backend reads it. Attribution never fails
 * the call it labels: a malformed or oversized entry is dropped on its own,
 * a malformed list reads as empty, and only the first
 * {@link MAX_TOOL_CALL_ATTRIBUTION} usable entries are kept.
 */
export const ToolCallAttributionSchema = z
  .array(z.unknown())
  .optional()
  .catch(undefined)
  .transform((entries) =>
    (entries ?? [])
      .flatMap((entry) => {
        const person = ToolCallAttributedPersonSchema.safeParse(entry);
        return person.success ? [person.data] : [];
      })
      .slice(0, MAX_TOOL_CALL_ATTRIBUTION)
  );

/**
 * The message a tool call names as opening its turn. A label like the
 * attribution, so a malformed or oversized one reads as absent.
 */
export const ToolCallMessageIdSchema = z
  .string()
  .min(1)
  .max(TOOL_CALL_ID_MAX_LENGTH)
  .optional()
  .catch(undefined);

export const CallConnectorToolRequestSchema = z.object({
  toolName: z.string().min(1).max(CONNECTOR_TOOL_NAME_MAX_LENGTH),
  arguments: z.record(z.unknown()).optional(),
  sessionId: z.string().min(1).max(TOOL_CALL_ID_MAX_LENGTH).optional(),
  messageId: ToolCallMessageIdSchema,
  attribution: ToolCallAttributionSchema,
});

export const SetOrgConnectorRequestSchema = z.object({
  connector: z.string().min(1),
  enabled: z.boolean(),
});

export const SetOrgConnectorsBatchRequestSchema = z.object({
  connectors: z
    .array(SetOrgConnectorRequestSchema)
    .min(1)
    .max(MAX_ORG_CONNECTOR_BATCH_SIZE),
});

export const SetOrgConnectorToolsRequestSchema = z.object({
  tools: z
    .array(
      z.object({
        name: z.string().min(1),
        enabled: z.boolean(),
      })
    )
    .min(1)
    .max(MAX_ORG_CONNECTOR_TOOL_CHANGES),
});

// Constrains the website link a user types into the suggestion form.
// `z.string().url()` accepts any parseable URL, so without this a submitted
// value could carry a non-browsable scheme such as `javascript:` or a
// `data:` payload. That link is echoed into the daily Slack digest for
// someone on the pod to click, so restrict it to schemes that resolve to a
// web page.
const BROWSABLE_URL_PROTOCOLS = new Set(['http:', 'https:']);

export const SuggestConnectorRequestSchema = z.object({
  connectorName: z
    .string()
    .trim()
    .min(1)
    .max(SUGGEST_CONNECTOR_NAME_MAX_LENGTH),
  websiteUrl: z
    .string()
    .trim()
    .url()
    .max(SUGGEST_CONNECTOR_URL_MAX_LENGTH)
    .refine(
      (value) => {
        // Zod still runs refinements after `.url()` fails, so unparseable
        // input reaches this check. `URL.canParse` keeps that case from
        // throwing without a try/catch, which the catch-handling lint rule
        // would otherwise force to log or rethrow a plain validation miss.
        if (!URL.canParse(value)) return false;
        return BROWSABLE_URL_PROTOCOLS.has(new URL(value).protocol);
      },
      { message: 'Must be an http or https URL' }
    ),
  useCase: z
    .string()
    .trim()
    .max(SUGGEST_CONNECTOR_USE_CASE_MAX_LENGTH)
    .optional(),
});

// Response schemas are annotated with the contract types from `types.ts` so
// the compiler flags any drift between the two.
export const ConnectorToolSchema: z.ZodType<ConnectorTool> = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  inputSchema: z.record(z.unknown()).optional(),
  readOnly: z.boolean().optional(),
});

export const ListConnectorToolsResponseSchema: z.ZodType<ListConnectorToolsResponse> =
  z.object({
    tools: z.array(ConnectorToolSchema),
    revision: z.string().min(1).optional(),
    cacheable: z.boolean().optional(),
  });

export const GetConnectorToolsRevisionResponseSchema: z.ZodType<GetConnectorToolsRevisionResponse> =
  z.object({
    revision: z.string().min(1),
    cacheable: z.boolean(),
  });

// Unannotated so the public v0 schema can `.extend` it with field
// descriptions; ListConnectorsResponseSchema's annotation still checks it
// against ConnectorListItem.
export const ConnectorListItemSchema = z.object({
  slug: z.string(),
  name: z.string(),
  imageUrl: z.string().optional(),
  description: z.string().optional(),
  isConnected: z.boolean(),
  requiresAdminConfiguration: z.boolean().optional(),
  hasRevocableSharedAppConnection: z.boolean().optional(),
  needsReconnection: z.boolean().optional(),
});

export const ListConnectorsResponseSchema: z.ZodType<ListConnectorsResponse> =
  z.object({
    connectors: z.array(ConnectorListItemSchema),
  });

export const CallConnectorToolResponseSchema: z.ZodType<CallConnectorToolResponse> =
  z.discriminatedUnion('status', [
    z.object({
      status: z.literal('success'),
      content: z.string(),
      isError: z.boolean().optional(),
    }),
    z.object({
      status: z.literal('authentication_required'),
      connector: z.string(),
      magicLinkUrl: z.string(),
      message: z.string(),
    }),
  ]);
