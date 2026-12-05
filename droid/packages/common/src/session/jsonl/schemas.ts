import { z } from 'zod';

import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import {
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2/messages/enums';
import {
  MessageAuthorSchema,
  ScriptStepSchema,
  ToolUseSchema,
} from '@factory/droid-sdk-core/protocol/sessionV2/messages/schemas';
import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

import { CompactionSummaryKind } from './enums';

import type {
  CompactionStateEvent,
  DeferredToolsLoadedEvent,
  LocallyPersistedContentBlock,
  LocallyPersistedDocumentBlock,
  LocallyPersistedImageBlock,
  LocallyPersistedRedactedThinkingBlock,
  LocallyPersistedScriptCall,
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
  progressUpdate: z.boolean().optional(),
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
      seen: z.number().optional(),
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
 * A message's map keyed by tool use id. An entry that fails the `value`
 * schema is dropped, and a malformed map reads as empty. Entries are read
 * off the raw object because the copy `z.record` parses assigns its keys,
 * which loses a tool use id named `__proto__`.
 */
const toolUseMapSchema = <T>(value: z.ZodType<T, z.ZodTypeDef, unknown>) =>
  z.unknown().transform(
    (map): Map<string, T> =>
      new Map(
        typeof map === 'object' && map !== null && !Array.isArray(map)
          ? Object.entries(map).flatMap(([toolUseId, entry]) => {
              const parsed = value.safeParse(entry);
              return parsed.success ? [[toolUseId, parsed.data] as const] : [];
            })
          : []
      )
  );

/**
 * A message's `scriptCalls` map. A site and a step are read as the tool use
 * reads `scriptExecution.site` and `.step`, so a reload restores every site
 * the message held, except that a number in either must be finite: a line's
 * `1e999` reads as Infinity, which is sent as null, and the tool use reads
 * no null. An entry without a site is dropped whole. A step that is not one
 * is dropped alone, and the entry is built key by key, since zod keeps a key
 * its input held even when the value it parsed to is undefined.
 */
export const ScriptCallsSchema = toolUseMapSchema(
  z
    .object({
      site: ToolUseSchema.shape.scriptExecution
        .unwrap()
        .shape.site.unwrap()
        .finite(),
      step: ScriptStepSchema.extend({
        offset: ScriptStepSchema.shape.offset.finite(),
      })
        .optional()
        .catch(undefined),
    })
    .transform(({ site, step }): LocallyPersistedScriptCall =>
      step === undefined ? { site } : { site, step }
    )
);

/**
 * A message's `modelOnlyToolResults`. Tolerant: an entry that is not a tool
 * use id is dropped, and a value that is not a list reads as none.
 */
export const ModelOnlyToolResultsSchema = z
  .unknown()
  .transform(
    (ids): ReadonlySet<string> =>
      new Set(
        Array.isArray(ids)
          ? ids.filter((id): id is string => typeof id === 'string')
          : []
      )
  );

/**
 * A message's `responded_by` map. It sits beside the tool_result blocks
 * rather than inside them because released readers parse those blocks
 * strictly and would drop the message.
 */
export const LocallyPersistedRespondedBySchema =
  toolUseMapSchema(MessageAuthorSchema);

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
    uiRenderCutoffMessageId: z.string().optional(),
  }) satisfies z.ZodType<CompactionStateEvent>
).passthrough();

/** A persisted record of deferred tools the host loaded. */
export const DeferredToolsLoadedEventSchema: z.ZodType<DeferredToolsLoadedEvent> =
  z.object({
    type: z.literal('deferred_tools_loaded'),
    tools: z.array(z.string()),
  });

/**
 * The persisted message fields needed to project a session-listing row.
 *
 * Narrower than the full JSONL event on purpose: historical transcripts contain
 * several envelope shapes, while listing needs only message visibility, user
 * text, and an optional timestamp. Unknown message and envelope fields pass
 * through so a new persisted field cannot invalidate otherwise-readable history.
 */
const SessionListingEventTimestampSchema = z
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
        systemNotice: z.literal(true).optional().catch(undefined),
        content: z.union([z.string(), z.array(z.unknown())]),
        visibility: z.nativeEnum(MessageVisibility).optional(),
        isUserVisible: z.boolean().optional(),
        hiddenFromUserViews: z.boolean().optional(),
        hookEventName: z.string().optional(),
      })
      .passthrough(),
  });

/**
 * A message row the new session's CLI can write, load, and append after:
 * every block parses as a persisted block, and a `seq` the next append
 * counts up from stays a safe integer. A writer checks its rows with it
 * before it writes them, so it keeps closed enums and the bound.
 */
export const ImportableMessageEventSchema = wireRole(
  SessionListingMessageEventSchema.extend({
    id: z.string(),
    seq: z.number().int().nonnegative().safe().optional(),
    message: SessionListingMessageEventSchema.shape.message.extend({
      content: z.union([
        z.string(),
        z.array(LocallyPersistedContentBlockSchema),
      ]),
    }),
  }),
  'write'
);

/**
 * A persisted message row read only for its message object, whatever that
 * holds. Every other field passes through, so rows that older or newer
 * clients wrote stay readable.
 */
export const PersistedMessageRowSchema = z
  .object({
    type: z.literal('message'),
    message: z.object({}).passthrough(),
  })
  .passthrough();

/**
 * A persisted message row read only for its block list. Every other field
 * passes through, so a row can be rewritten without losing what it carries.
 */
export const PersistedMessageBlocksRowSchema = PersistedMessageRowSchema.extend(
  {
    message: z.object({ content: z.array(z.unknown()) }).passthrough(),
  }
);

/**
 * A persisted document block that names a file on the machine that wrote the
 * transcript. Only the path is required, so no other field's shape can hide
 * one.
 */
export const PersistedDocumentPathBlockSchema = z
  .object({
    type: z.literal('document'),
    source: z.object({ path: z.string() }).passthrough(),
  })
  .passthrough();

/** Text block projection for legacy arrays that may also hold unknown blocks. */
export const SessionListingTextBlockSchema = z
  .object({
    type: z.literal('text'),
    text: z.string(),
  })
  .passthrough();
