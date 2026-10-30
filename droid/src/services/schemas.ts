import { z } from 'zod';

import { CompactionStateEventSchema } from '@factory/common/session';
import { SessionSettingsSchema } from '@factory/common/session/settings';
import { logWarn } from '@factory/logging';

import { CompactionSummaryKind } from '@/hooks/compaction/enums';
import type { RetainedImage } from '@/hooks/compaction/types';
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
    retainedSkills: z.array(z.string()).optional().catch(undefined),
    retainedImages: z.array(RetainedImageSchema).optional().catch(undefined),
  });

export type PersistedCliCompactionStateEvent = z.infer<
  typeof PersistedCliCompactionStateEventSchema
>;
