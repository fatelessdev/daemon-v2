import { z } from 'zod';

import { MESSAGE_ID_MAX_LENGTH } from '../../session/constants';
import { EmbeddingModelId } from '../embedding-models';
import { FACTORY_WS_EXTENSION_KEY } from './constants';

/**
 * Zod schemas for the OpenAI Responses WebSocket proxy route.
 */

const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Hosted session embedding envelope. Model-specific limits and vector shape
 * are enforced by the embedding registry after server-side admission.
 */
export const HostedEmbeddingRequestSchema = z
  .object({
    model: z.nativeEnum(EmbeddingModelId),
    dimensions: z.number().int().positive(),
    input: z.array(z.string().min(1)).min(1),
    consent: z.literal(true),
  })
  .strict();

/** Media formats accepted by the OpenAI Images edits proxy. */
export const OpenAIImageEditMediaTypeSchema = z.enum([
  'image/png',
  'image/jpeg',
  'image/webp',
]);

/** One inline reference image on the Factory JSON edits contract. */
export const OpenAIImageEditInputImageSchema = z
  .object({
    media_type: OpenAIImageEditMediaTypeSchema,
    data: z.string().min(1).regex(BASE64_PATTERN),
  })
  .strict();

/**
 * Factory-proxy request for OpenAI Images edits. The backend converts
 * `input_images` to upstream multipart `image[]` parts.
 */
export const OpenAIImageEditProxyRequestSchema = z
  .object({
    model: z.string().min(1),
    prompt: z.string().min(1),
    n: z.number().int().positive(),
    instructions: z.string().min(1),
    input_images: z.array(OpenAIImageEditInputImageSchema).min(1).max(16),
  })
  .strict();

export const OpenAIResponsesWsFactoryExtensionSchema = z.object({
  assistantMessageId: z.string().max(MESSAGE_ID_MAX_LENGTH).optional(),
  traceContext: z
    .object({
      traceparent: z.string().max(256).optional(),
      tracestate: z.string().max(512).optional(),
    })
    .optional(),
});

/**
 * A client frame on the Responses WebSocket. Only `response.create` is valid
 * today (mirroring OpenAI's WebSocket mode). All OpenAI request params pass
 * through unvalidated here; the proxy's per-turn validation pipeline owns
 * model/policy/usage checks on the payload.
 */
export const OpenAIResponsesWsClientFrameSchema = z
  .object({
    type: z.literal('response.create'),
    [FACTORY_WS_EXTENSION_KEY]:
      OpenAIResponsesWsFactoryExtensionSchema.optional(),
  })
  .passthrough();

const OpenAIResponsesTerminalResponseSchema = z
  .object({
    id: z.string(),
    output: z.array(z.unknown()),
  })
  .passthrough();

const OpenAIResponsesFailedResponseSchema = z
  .object({
    error: z.unknown().optional(),
  })
  .passthrough();

const OpenAIResponsesErrorPayloadSchema = z
  .object({
    code: z.string().nullable().optional(),
    message: z.string(),
  })
  .passthrough();

const OpenAIResponsesOutputItemEventSchema = z.object({
  output_index: z.number().int().nonnegative(),
  item: z.object({ type: z.string() }).passthrough(),
});

const OpenAIResponsesIndexedDeltaEventSchema = z.object({
  output_index: z.number().int().nonnegative(),
  delta: z.string(),
});

const OpenAIResponsesKnownEventSchemas: Record<string, z.ZodTypeAny> = {
  'response.created': z.object({
    response: z.object({ output: z.array(z.unknown()) }).passthrough(),
  }),
  'response.output_item.added': OpenAIResponsesOutputItemEventSchema,
  'response.output_item.done': OpenAIResponsesOutputItemEventSchema,
  'response.output_text.delta': z.object({ delta: z.string() }),
  'response.reasoning_summary_text.delta':
    OpenAIResponsesIndexedDeltaEventSchema,
  'response.reasoning_text.delta': OpenAIResponsesIndexedDeltaEventSchema,
  'response.function_call_arguments.delta':
    OpenAIResponsesIndexedDeltaEventSchema,
  'response.function_call_arguments.done': z.object({
    output_index: z.number().int().nonnegative(),
    arguments: z.string(),
  }),
  'response.custom_tool_call_input.delta':
    OpenAIResponsesIndexedDeltaEventSchema,
  'response.custom_tool_call_input.done': z.object({
    output_index: z.number().int().nonnegative(),
    input: z.string(),
  }),
  // Providers emit both nested and flat top-level error frames.
  error: z.union([
    z.object({ error: OpenAIResponsesErrorPayloadSchema }),
    OpenAIResponsesErrorPayloadSchema,
  ]),
  'response.completed': z.object({
    response: OpenAIResponsesTerminalResponseSchema,
  }),
  'response.incomplete': z.object({
    response: OpenAIResponsesTerminalResponseSchema,
  }),
  'response.failed': z.object({
    response: OpenAIResponsesFailedResponseSchema,
  }),
};

/** Structural validation for every frame consumed by the proxy and client. */
export const OpenAIResponsesWsServerEventSchema = z
  .object({
    type: z.string(),
  })
  .passthrough()
  .superRefine((event, ctx) => {
    const knownEventSchema = OpenAIResponsesKnownEventSchemas[event.type];
    if (knownEventSchema && !knownEventSchema.safeParse(event).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Responses WebSocket ${event.type} frame has an invalid payload`,
      });
    }
  });
