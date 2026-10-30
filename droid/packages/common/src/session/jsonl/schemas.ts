import { z } from 'zod';

import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import {
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2/messages/enums';
import { MessageAuthorSchema } from '@factory/droid-sdk-core/protocol/sessionV2/messages/schemas';

import { CompactionSummaryKind } from './enums';

import type {
  CompactionStateEvent,
  LocallyPersistedContentBlock,
  LocallyPersistedDocumentBlock,
  LocallyPersistedImageBlock,
  LocallyPersistedRedactedThinkingBlock,
  LocallyPersistedTextBlock,
  LocallyPersistedThinkingBlock,
  LocallyPersistedToolResultBlock,
  LocallyPersistedToolUseBlock,
} from './types';

/**
 * Runtime schemas for the locally-persisted (snake_case) content block
 * format, kept next to the types in ./types.ts they mirror. Each schema is
 * compile-bound to its type via `satisfies z.ZodType<...>`, so a new required
 * field or block type in the persisted format is a type error here rather
 * than silent drift in consumers that validate untrusted JSONL (e.g. the perf
 * replay compiler). Unknown keys are stripped rather than rejected, so a
 * transcript written by a newer client that adds an optional field stays
 * readable (docs/api-compatibility.md).
 */

const CacheControlEphemeralSchema = z.object({ type: z.literal('ephemeral') });

const baseContentBlockFields = {
  id: z.string().optional(),
  cache_control: CacheControlEphemeralSchema.nullable().optional(),
};

const LocallyPersistedTextBlockSchema = z.object({
  ...baseContentBlockFields,
  type: z.literal('text'),
  text: z.string(),
}) satisfies z.ZodType<LocallyPersistedTextBlock>;

const Base64ImageSourceSchema = z.object({
  type: z.literal('base64'),
  data: z.string(),
  media_type: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp']),
});

const LocallyPersistedImageBlockSchema = z.object({
  ...baseContentBlockFields,
  type: z.literal('image'),
  source: Base64ImageSourceSchema,
}) satisfies z.ZodType<LocallyPersistedImageBlock>;

const LocallyPersistedThinkingBlockSchema = z.object({
  ...baseContentBlockFields,
  type: z.literal('thinking'),
  signature: z.string(),
  signatureProvider: z
    .union([z.nativeEnum(ModelProvider), z.literal('unknown')])
    .optional(),
  thinking: z.string(),
  durationMs: z.number().optional(),
}) satisfies z.ZodType<LocallyPersistedThinkingBlock>;

const LocallyPersistedRedactedThinkingBlockSchema = z.object({
  ...baseContentBlockFields,
  type: z.literal('redacted_thinking'),
  data: z.string(),
}) satisfies z.ZodType<LocallyPersistedRedactedThinkingBlock>;

const LocallyPersistedToolUseBlockSchema = z.object({
  cache_control: baseContentBlockFields.cache_control,
  type: z.literal('tool_use'),
  id: z.string(),
  input: z.record(z.unknown()),
  name: z.string(),
  thought_signature: z.string().optional(),
  namespace: z.string().optional(),
  script_execution: z
    .object({
      run_id: z.string(),
      outer_tool_use_id: z.string(),
    })
    .optional(),
}) satisfies z.ZodType<LocallyPersistedToolUseBlock>;

const LocallyPersistedToolResultBlockSchema = z.object({
  ...baseContentBlockFields,
  tool_use_id: z.string(),
  type: z.literal('tool_result'),
  content: z
    .union([
      z.string(),
      z.array(
        z.discriminatedUnion('type', [
          LocallyPersistedTextBlockSchema,
          LocallyPersistedImageBlockSchema,
        ])
      ),
    ])
    .optional(),
  is_error: z.boolean().optional(),
  model_content: z.string().optional(),
}) satisfies z.ZodType<LocallyPersistedToolResultBlock>;

const LocallyPersistedDocumentSourceSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('base64'),
    media_type: z.literal('application/pdf'),
    data: z.string(),
    parsed_data: z.string().optional(),
    name: z.string().optional(),
    path: z.string().optional(),
  }),
  z.object({
    type: z.literal('text'),
    media_type: z.literal('text/plain'),
    data: z.string(),
    name: z.string().optional(),
    mime: z.string().optional(),
  }),
]);

const LocallyPersistedDocumentBlockSchema = z.object({
  ...baseContentBlockFields,
  type: z.literal('document'),
  source: LocallyPersistedDocumentSourceSchema,
}) satisfies z.ZodType<LocallyPersistedDocumentBlock>;

// Annotated rather than `satisfies`-bound: the annotation carries the same
// compile-time bind to the TS union, and a call-expression initializer is
// what exempts an exported schema from constants-file organization.
export const LocallyPersistedContentBlockSchema: z.ZodType<LocallyPersistedContentBlock> =
  z.discriminatedUnion('type', [
    LocallyPersistedTextBlockSchema,
    LocallyPersistedImageBlockSchema,
    LocallyPersistedThinkingBlockSchema,
    LocallyPersistedRedactedThinkingBlockSchema,
    LocallyPersistedToolUseBlockSchema,
    LocallyPersistedToolResultBlockSchema,
    LocallyPersistedDocumentBlockSchema,
  ]);

/**
 * Message-level `responded_by`, keyed by tool use id. It sits beside the
 * tool_result blocks rather than inside them because released readers parse
 * those blocks strictly and would drop the message; a malformed entry or map
 * drops only attribution.
 * Parsed from entries into a Map because `z.record` silently drops a
 * `__proto__` key, and a Map lookup never reaches inherited properties.
 */
export const LocallyPersistedRespondedBySchema = z
  .preprocess(
    (value) =>
      typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.entries(value)
        : value,
    z.array(
      z.tuple([z.string(), MessageAuthorSchema.optional().catch(undefined)])
    )
  )
  .transform(
    (entries) =>
      new Map(
        entries.flatMap(([toolUseId, author]) =>
          author ? [[toolUseId, author] as const] : []
        )
      )
  )
  .optional()
  .catch(undefined);

/**
 * Complete common contract for a persisted compaction boundary.
 *
 * CLI-specific environment snapshots remain passthrough fields and are
 * validated by the CLI before it exposes a typed compaction event.
 */
export const CompactionStateEventSchema = (
  z.object({
    type: z.literal('compaction_state'),
    id: z.string(),
    timestamp: z.string(),
    summaryText: z.string(),
    summaryTokens: z.number(),
    summaryKind: z.nativeEnum(CompactionSummaryKind).optional(),
    anchorMessage: z
      .object({
        id: z.string().optional(),
        index: z.number().optional(),
      })
      .optional(),
    removedCount: z.number(),
    loadedDeferredToolNames: z.array(z.string()).optional(),
    uiRenderCutoffMessageId: z.string().optional(),
  }) satisfies z.ZodType<CompactionStateEvent>
).passthrough();

/**
 * The persisted message fields needed to project a session-listing row.
 *
 * Narrower than the full JSONL event on purpose: historical transcripts contain
 * several envelope shapes, while listing needs only message visibility, user
 * text, and an optional timestamp. Unknown message and envelope fields pass
 * through so a new persisted field cannot invalidate otherwise-readable history.
 */
export const SessionListingEventTimestampSchema = z
  .object({
    timestamp: z.union([z.string(), z.number()]).optional(),
  })
  .passthrough();

export const SessionListingMessageEventSchema =
  SessionListingEventTimestampSchema.extend({
    type: z.literal('message'),
    message: z
      .object({
        role: z.nativeEnum(MessageRole),
        content: z.union([z.string(), z.array(z.unknown())]),
        visibility: z.nativeEnum(MessageVisibility).optional(),
        isUserVisible: z.boolean().optional(),
        hiddenFromUserViews: z.boolean().optional(),
        hookEventName: z.string().optional(),
      })
      .passthrough(),
  });

/** Text block projection for legacy arrays that may also hold unknown blocks. */
export const SessionListingTextBlockSchema = z
  .object({
    type: z.literal('text'),
    text: z.string(),
  })
  .passthrough();
