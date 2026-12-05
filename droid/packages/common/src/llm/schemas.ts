import { z } from 'zod';

import {
  ModelID,
  ReasoningEffort,
  SHIELD_MODEL_IDS,
} from '@factory/droid-sdk-core/protocol/llm';

import { ImageModelId } from '../api/image-models/enums';
import { TranscriptionModelId } from '../api/transcription-models/enums';
import { LLMMessageCallType } from './enums';

/**
 * Model ids the shared LLM proxy routes send to an `ApiProvider` and bill:
 * chat registry models, the Droid Shield classifiers, and image and
 * transcription models, which sit outside the `ModelID` enum. The id spaces
 * never overlap. Decision models have their own provider and endpoint, so they
 * are not proxy models.
 */
export const ProxyModelIdSchema = z.union([
  z.nativeEnum(ModelID),
  z.nativeEnum(SHIELD_MODEL_IDS),
  z.nativeEnum(ImageModelId),
  z.nativeEnum(TranscriptionModelId),
]);

/** Persisted `{ id, reasoningEffort }` model selection on agent and session configs. */
export const SelectedModelSchema = z.object({
  id: z.nativeEnum(ModelID),
  reasoningEffort: z.nativeEnum(ReasoningEffort),
});

/**
 * Message call type sent by a peer that may run a newer version: a call type
 * this build does not know yet falls back to `UserCreated` instead of failing
 * the whole parse.
 */
export const MessageCallTypeSchema = z
  .nativeEnum(LLMMessageCallType)
  .catch(LLMMessageCallType.UserCreated);

/**
 * Canonical token-usage shape for one LLM call.
 *
 * Lives here rather than in `@factory/droid-core` so every surface that has to
 * agree on token accounting — the streaming finish part, the billing recorder,
 * and the on-prem HTTP contracts — derives from one definition instead of
 * re-declaring the field names and optionality.
 *
 * Deliberately permissive: the streaming path parses whatever a provider
 * reports, so tightening bounds here would reject live provider payloads.
 * Boundaries that accept these numbers from an untrusted caller layer their own
 * constraints on top (see `LLMProxyTokenUsageSchema` in `api/prem/schemas.ts`).
 */
export const MessageTokenUsageSchema = z.object({
  promptTokens: z.number(), // total prompt tokens, including cache read and write
  completionTokens: z.number().optional(),

  // allow undefined because some models may not support cache reads & writes
  cacheReadPromptTokens: z.number().optional(),
  cacheWritePromptTokens: z.number().optional(),
  cacheWrite5mPromptTokens: z.number().optional(),
  cacheWrite1hPromptTokens: z.number().optional(),
});
