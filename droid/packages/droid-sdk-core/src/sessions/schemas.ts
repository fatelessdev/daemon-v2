import { z } from 'zod';

import { ToolConfirmationOutcome } from '../protocol/droid/enums';
import {
  AskUserCollectedAnswerSchema,
  AskUserRequestParamsSchema,
  RequestPermissionRequestParamsSchema,
} from '../protocol/droid/schemas/cli';
import {
  InitializeSessionResultSchema as ProtocolInitializeSessionResultSchema,
  LoadSessionResultSchema as ProtocolLoadSessionResultSchema,
  SessionSettingsSchema as ProtocolSessionSettingsSchema,
} from '../protocol/droid/schemas/client';
import {
  JsonRpcBaseResponseFailureSchema,
  JsonRpcBaseResponseSuccessSchema,
  tolerantPinnedOptional,
} from '../protocol/shared/schemas';

// Elicitations carry the same params the SDK's permissionHandler and
// askUserHandler receive, so an SDK handler can answer them unchanged. A
// relay's `workerSessionId` is left out: it tells a client which of the
// requests it holds are one prompt, and this list is one session's.
const PermissionSessionElicitationSchema =
  RequestPermissionRequestParamsSchema.omit({ workerSessionId: true }).extend({
    type: z.literal('permission'),
    requestId: z.string().min(1).describe('ID to answer the prompt with'),
  });

// Same spelling as MissionAgentAttentionKind.AskUser in the children API.
const AskUserSessionElicitationSchema = AskUserRequestParamsSchema.extend({
  type: z.literal('ask-user'),
  requestId: z.string().min(1).describe('ID to answer the questions with'),
});

/** A permission prompt or AskUser question a session is waiting on. */
export const SessionElicitationSchema = z.discriminatedUnion('type', [
  PermissionSessionElicitationSchema,
  AskUserSessionElicitationSchema,
]);

export const ListSessionElicitationsResponseSchema = z.object({
  elicitations: z
    .array(SessionElicitationSchema)
    .describe(
      'Permission prompts and AskUser questions the session is waiting on. Queued AskUser questions, which the agent does not wait on, are not listed.'
    ),
});

/**
 * The same results the SDK's handlers return. Each arm requires a key the
 * other arms reject, so a body that fits none of them fails to parse instead
 * of passing as an empty questionnaire answer.
 */
export const AnswerSessionElicitationRequestSchema = z.union([
  z.object({
    cancelled: z
      .literal(true)
      .describe('Dismiss an AskUser elicitation without answering'),
    // An askUserHandler cancels with `{ cancelled: true, answers: [] }`.
    answers: z.array(AskUserCollectedAnswerSchema).max(0).optional(),
    selectedOption: z.never().optional(),
  }),
  z.object({
    answers: z
      .array(AskUserCollectedAnswerSchema)
      .min(1)
      .describe(
        'Answers to an AskUser elicitation: exactly one per question, matched by index'
      ),
    cancelled: z.literal(false).optional(),
    selectedOption: z.never().optional(),
  }),
  z.object({
    selectedOption: z
      .nativeEnum(ToolConfirmationOutcome)
      .describe("One of the permission elicitation's options[].value"),
    comment: z
      .string()
      .optional()
      .describe(
        'Note passed to the agent when approving a spec. Rejections and other prompts drop it; after cancel, send feedback as a message'
      ),
    answers: z.never().optional(),
    cancelled: z.never().optional(),
  }),
]);

export const AnswerSessionElicitationResponseSchema = z.object({
  requestId: z.string().min(1).describe('The answered elicitation ID'),
  selectedOption: tolerantPinnedOptional(
    z
      .nativeEnum(ToolConfirmationOutcome)
      .optional()
      .describe(
        'For a permission prompt, the option the session settled it with: the one this answer sent'
      )
  ),
});

export const SessionSettingsSchema = ProtocolSessionSettingsSchema.omit({
  autonomyMode: true,
});

export const InitializeSessionResultSchema =
  ProtocolInitializeSessionResultSchema.extend({
    settings: SessionSettingsSchema,
  });
export const InitializeSessionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: InitializeSessionResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const LoadSessionResultSchema = ProtocolLoadSessionResultSchema.extend({
  settings: SessionSettingsSchema,
});
export const LoadSessionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: LoadSessionResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);
