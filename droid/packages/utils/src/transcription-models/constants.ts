import {
  TranscriptionModelId,
  TranscriptionModelProvider,
} from '@factory/common/api/transcription-models';
import {
  ApiProvider,
  BillingPool,
  LLMModelTier,
  ModelProvider,
} from '@factory/droid-sdk-core/protocol/llm';

import { PROVIDER_REGIONS } from '../llm/constants';

import type { TranscriptionModelConfig } from './types';
import type { InferenceRegion } from '@factory/common/shared';

/** Transcription model used for voice dictation. */
export const DEFAULT_TRANSCRIPTION_MODEL_ID: TranscriptionModelId =
  TranscriptionModelId.GptTranscribe;

export const SUPPORTED_AUDIO_MIME_TYPES: ReadonlySet<string> = new Set([
  'audio/flac',
  'audio/mp3',
  'audio/mp4',
  'audio/mpeg',
  'audio/mpga',
  'audio/m4a',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'video/mp4',
  'video/webm',
]);

export const SUPPORTED_AUDIO_EXTENSIONS: readonly string[] = [
  '.flac',
  '.mp3',
  '.mp4',
  '.mpeg',
  '.mpga',
  '.m4a',
  '.ogg',
  '.wav',
  '.webm',
];

/**
 * Inference regions each provider may serve. OpenAI transcription goes through
 * the same regional OpenAI hosts as chat, so it follows the chat OpenAI regions.
 */
export const TRANSCRIPTION_MODEL_PROVIDER_REGIONS: Record<
  TranscriptionModelProvider,
  readonly InferenceRegion[]
> = {
  [TranscriptionModelProvider.OpenAI]: PROVIDER_REGIONS[ApiProvider.OPENAI],
};

/** Chat provider family each transcription provider is attributed to. */
export const TRANSCRIPTION_MODEL_TRANSPORT_PROVIDERS: Record<
  TranscriptionModelProvider,
  ModelProvider
> = {
  [TranscriptionModelProvider.OpenAI]: ModelProvider.OPENAI,
};

// Transcriptions bill like a Standard chat model, and the regional OpenAI
// hosts serve them, so no model is pinned to US-based inference.
const OPENAI_TRANSCRIPTION_MODEL_CONFIG: Pick<
  TranscriptionModelConfig,
  'provider' | 'apiProviders' | 'tier' | 'billingPool' | 'usesUSBasedInference'
> = {
  provider: TranscriptionModelProvider.OpenAI,
  apiProviders: [ApiProvider.OPENAI],
  tier: LLMModelTier.Standard,
  billingPool: BillingPool.Standard,
  usesUSBasedInference: false,
};

// Prices are OpenAI's per-minute list prices; usage bills at cost.
export const TRANSCRIPTION_MODEL_REGISTRY: Record<
  TranscriptionModelId,
  TranscriptionModelConfig
> = {
  [TranscriptionModelId.GptTranscribe]: {
    ...OPENAI_TRANSCRIPTION_MODEL_CONFIG,
    id: TranscriptionModelId.GptTranscribe,
    name: 'GPT Transcribe',
    // OpenAI's provider-level output rate.
    cost: {
      tokenMultiplier: 1,
      outputTokenMultiplier: 8,
      usdPerMinute: 0.0045,
    },
  },
  [TranscriptionModelId.Gpt4oMiniTranscribe]: {
    ...OPENAI_TRANSCRIPTION_MODEL_CONFIG,
    id: TranscriptionModelId.Gpt4oMiniTranscribe,
    name: 'GPT-4o mini Transcribe',
    cost: {
      tokenMultiplier: 0.5,
      outputTokenMultiplier: 4,
      usdPerMinute: 0.003,
    },
  },
};
