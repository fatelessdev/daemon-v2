import { z } from 'zod';

import { PullRequestDiffQuerySchema } from '@factory/common/api/pull-requests';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

import { COMMIT_ID_PATTERN } from '@/entrypoints/pull-request/constants';

/** Options of `droid pull-request manifest-read`. */
export const ManifestReadOptionsSchema = PullRequestDiffQuerySchema.pick({
  url: true,
}).extend({
  /** The number the review page shows beside the layer. */
  layer: z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .optional(),
});

/**
 * Options of `droid pull-request manifest-generate`. Beginning the
 * generation checks them as `manifest-begin` does.
 */
export const ManifestGenerateOptionsSchema = z.object({
  url: z.string(),
  sessionId: z.string(),
  baseSha: z.string().optional(),
  headSha: z.string().optional(),
});

/**
 * Options of `droid pull-request walkthrough`. Beginning the generation
 * checks the URL as `manifest-begin` does.
 */
export const WalkthroughOptionsSchema = z.object({
  url: z.string(),
  // Blank means not given, as `droid exec` reads it.
  model: z
    .string()
    .trim()
    .optional()
    .transform((model) => model || undefined),
  reasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
});

/** Options of `droid pull-request manifest-generate --dry-run`. */
export const ManifestGenerateDryRunOptionsSchema = z.object({
  url: PullRequestDiffQuerySchema.shape.url,
  baseSha: z.string().regex(COMMIT_ID_PATTERN),
  headSha: z.string().regex(COMMIT_ID_PATTERN),
  /** A file holding the previous manifest JSON to update. */
  previousManifest: z.string().optional(),
  /** A file to write the generated manifest to. */
  output: z.string().optional(),
});
