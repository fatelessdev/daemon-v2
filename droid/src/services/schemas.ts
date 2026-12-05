import { z } from 'zod';

import { CompactionStateEventSchema } from '@factory/common/session';
import { SessionSettingsSchema } from '@factory/common/session/settings';
import { DroidHookOutputSchema } from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageReactionAction,
  MessageReactionSchema,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { ToolExecutionModeSchema } from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { isRecord } from '@factory/utils/json';

import { CompactionSummaryKind } from '@/hooks/compaction/enums';
import type { RetainedImage, RetainedSpec } from '@/hooks/compaction/types';
import type { SystemInfo } from '@/utils/types';

function ignoreMalformedForkAffinityField(
  key: 'apiProviderLock' | 'promptCacheKey'
) {
  return ({ error }: { error: z.ZodError }): undefined => {
    logWarn('[Session] Ignoring malformed fork affinity field', {
      key,
      reason: error.issues[0].code,
    });
    return undefined;
  };
}

export const ForkSourceSessionSettingsSchema = SessionSettingsSchema.pick({
  apiProviderLock: true,
  promptCacheKey: true,
  thinkingDisplay: true,
})
  .extend({
    apiProviderLock: SessionSettingsSchema.shape.apiProviderLock.catch(
      ignoreMalformedForkAffinityField('apiProviderLock')
    ),
    promptCacheKey: SessionSettingsSchema.shape.promptCacheKey
      .removeCatch()
      .catch(ignoreMalformedForkAffinityField('promptCacheKey')),
  })
  .passthrough();

const CommandBlockSchema = z.object({
  cmd: z.string(),
  out: z.string(),
});

/** Current CLI environment snapshot stored alongside compaction summaries. */
export const SystemInfoSchema = z
  .object({
    osName: z.string(),
    directoryInfo: z.array(CommandBlockSchema).optional(),
    gitInfo: z.array(CommandBlockSchema).optional(),
    guidelinesInfo: z.array(CommandBlockSchema).optional(),
    designGuidelinesInfo: z.array(CommandBlockSchema).optional(),
  })
  .transform((systemInfo): SystemInfo => ({
    ...systemInfo,
    // SystemInfo requires these keys even when their values are undefined.
    directoryInfo: systemInfo.directoryInfo,
    gitInfo: systemInfo.gitInfo,
    guidelinesInfo: systemInfo.guidelinesInfo,
    designGuidelinesInfo: systemInfo.designGuidelinesInfo,
  }));

const RetainedImageSchema = z.object({
  path: z.string(),
  excerpt: z.string(),
  imageIndex: z.number().int().positive().optional(),
  imageCount: z.number().int().positive().optional(),
}) satisfies z.ZodType<RetainedImage>;

const RetainedSpecSchema = z.object({
  path: z.string().optional(),
  plan: z.string().optional(),
  title: z.string().optional(),
  comment: z.string().optional(),
}) satisfies z.ZodType<RetainedSpec>;

/**
 * Persisted compaction boundary with CLI-owned extension fields still untrusted.
 * A malformed retained list degrades to absent instead of discarding the
 * summary it rides on.
 */
export const PersistedCliCompactionStateEventSchema =
  CompactionStateEventSchema.extend({
    summaryKind: z.nativeEnum(CompactionSummaryKind).optional(),
    systemInfo: z.unknown().optional(),
    systemInfoText: z.string().optional(),
    skillsListingText: z.string().optional(),
    messageReactionsToldThrough: z.string().optional().catch(undefined),
    retainedSkills: z.array(z.string()).optional().catch(undefined),
    retainedImages: z.array(RetainedImageSchema).optional().catch(undefined),
    retainedSpec: RetainedSpecSchema.nullable().optional().catch(undefined),
  });

export type PersistedCliCompactionStateEvent = z.infer<
  typeof PersistedCliCompactionStateEventSchema
>;

/**
 * A persisted record that is a turn's receipt, whatever else it holds. Its
 * outcome is still untrusted: the receipt merge validates it.
 */
export const PersistedAgentTurnOutcomeSchema = z
  .object({ type: z.literal('agent_turn_outcome'), turnId: z.string() })
  .passthrough();

/** A persisted reaction change: one person adding or taking back an emoji. */
export const PersistedMessageReactionEventSchema = MessageReactionSchema.extend(
  {
    type: z.literal('message_reaction'),
    id: z.string(),
    timestamp: z.string(),
    action: z.nativeEnum(MessageReactionAction),
  }
);

/** Transcript block fields a fork reads to describe main's in-flight turn. */
export const InFlightTailBlockSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal(MessageContentBlockType.Text), text: z.string() }),
  z.object({
    type: z.literal(MessageContentBlockType.ToolUse),
    id: z.string(),
    name: z.string(),
    input: z.unknown(),
  }),
  z.object({
    type: z.literal(MessageContentBlockType.ToolResult),
    tool_use_id: z.string(),
    is_error: z.boolean().optional(),
    content: z.union([z.string(), z.array(z.unknown())]).optional(),
  }),
]);
export type InFlightTailBlock = z.infer<typeof InFlightTailBlockSchema>;

/**
 * The fields of a pinned ResolvedTurnTools (owned by droid-core) that request
 * building reads. Only checked, never used to rebuild the value: a rebuilt
 * object would reorder keys and change the request bytes the pin preserves.
 */
const PinnedToolSchema = z.object({
  name: z.string(),
  input_schema: z.record(z.unknown()),
});
export const PinnedTurnToolsSchema = z.object({
  tools: z.array(PinnedToolSchema),
  midConversationToolChanges: z
    .object({
      tools: z.array(PinnedToolSchema),
      deferredToolNames: z.array(z.string()),
      loadedToolNames: z.array(z.string()),
    })
    .optional(),
});

/**
 * The `SideChatPrefixSnapshot` fields, read back from a snapshot the
 * LocalSignals store or the idle hold returns as its base type.
 */
export const SideChatPrefixFieldsSchema = z.object({
  hasOutputFormat: z.boolean().optional(),
  toolExecutionMode: ToolExecutionModeSchema,
  reattachedReminders: z.array(z.string()).optional(),
});

function withoutNullFields(value: unknown): unknown {
  return isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).filter(([, field]) => field !== null)
      )
    : value;
}

const HOOK_OUTPUT_FIELDS: ReadonlySet<string> = new Set(
  Object.keys(DroidHookOutputSchema.shape)
);

/**
 * A printed JSON object sets no hook-output field. Checked before
 * {@link HookJsonOutputSchema}, which reads those fields. Validate it without
 * rebuilding it: the parser distinguishes an empty object from printed text
 * using the original own keys.
 */
export const HookPrintedJsonSchema = z.custom<Record<string, unknown>>(
  (value) =>
    isRecord(value) &&
    Object.keys(value).every((key) => !HOOK_OUTPUT_FIELDS.has(key))
);

/**
 * A hook command's JSON output as the CLI applies it. An output field set to
 * `null` is absent: hooks written in Python or jq often emit `"reason": null`
 * for an unset value, and rejecting that would make a deny fail open.
 * `updatedInput` keeps its nulls; they are tool input.
 */
export const HookJsonOutputSchema = z.preprocess((value) => {
  const output = withoutNullFields(value);
  return isRecord(output) && isRecord(output.hookSpecificOutput)
    ? {
        ...output,
        hookSpecificOutput: withoutNullFields(output.hookSpecificOutput),
      }
    : output;
}, DroidHookOutputSchema);

/** The response field `surfaceSyncOn`; a backend that predates it never sets it. */
export const SurfaceSyncAckSchema = z.object({
  surfaceSyncOn: z.boolean().optional(),
});
