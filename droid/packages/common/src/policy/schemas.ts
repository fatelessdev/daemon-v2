import { z } from 'zod';

import {
  ModelID,
  SHIELD_MODEL_ID_VALUES,
} from '@factory/droid-sdk-core/protocol/llm';

import { ImageModelId } from '../api/image-models/enums';
import { TranscriptionModelId } from '../api/transcription-models/enums';

import type { PolicyModelId } from './types';

/**
 * A lenient model ID array for model policy allow and block lists that
 * silently drops unrecognized values instead of failing validation. This
 * ensures backward compatibility when ModelID enum values are removed (e.g.
 * after EAP model cleanup) — any Firestore documents still referencing old IDs
 * will have them filtered out rather than causing the entire security policy
 * to fail parsing. Image and transcription model ids are kept: the same lists
 * govern them.
 * Droid Shield ids are kept too: dropping them could empty a stored allowlist,
 * which reads as allow-all.
 */
const policyModelIdValues: ReadonlySet<string> = new Set([
  ...Object.values(ModelID),
  ...Object.values(ImageModelId),
  ...Object.values(TranscriptionModelId),
  ...SHIELD_MODEL_ID_VALUES,
]);
export const TolerantPolicyModelIdArraySchema = z
  .array(z.string())
  .transform((ids) =>
    ids.filter((id): id is PolicyModelId => policyModelIdValues.has(id))
  );

export const UserModelPolicySchema = z.object({
  allowedModelIds: TolerantPolicyModelIdArraySchema,
  blockedModelIds: TolerantPolicyModelIdArraySchema,
});
