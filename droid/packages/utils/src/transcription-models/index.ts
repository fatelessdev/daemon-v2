import { TranscriptionModelId } from '@factory/common/api/transcription-models';

import {
  TRANSCRIPTION_MODEL_PROVIDER_REGIONS,
  TRANSCRIPTION_MODEL_REGISTRY,
  TRANSCRIPTION_MODEL_TRANSPORT_PROVIDERS,
} from './constants';

import type { TranscriptionModelConfig } from './types';
import type { InferenceRegion } from '@factory/common/shared';
import type { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';

export {
  DEFAULT_TRANSCRIPTION_MODEL_ID,
  SUPPORTED_AUDIO_MIME_TYPES,
  SUPPORTED_AUDIO_EXTENSIONS,
} from './constants';

const TRANSCRIPTION_MODEL_IDS: ReadonlySet<string> = new Set(
  Object.values(TranscriptionModelId)
);

/**
 * Whether `modelId` names a transcription model. Transcription ids are absent
 * from the chat registry, so check this before a chat lookup on any id that
 * may name either kind.
 */
export function isTranscriptionModelId(
  modelId: string
): modelId is TranscriptionModelId {
  return TRANSCRIPTION_MODEL_IDS.has(modelId);
}

export function getTranscriptionModel(
  modelId: TranscriptionModelId
): TranscriptionModelConfig {
  return TRANSCRIPTION_MODEL_REGISTRY[modelId];
}

/** Whether the model's provider may serve an org inferring in `inferenceRegion`. */
export function isTranscriptionModelAvailableInRegion(
  modelId: TranscriptionModelId,
  inferenceRegion: InferenceRegion
): boolean {
  return TRANSCRIPTION_MODEL_PROVIDER_REGIONS[
    getTranscriptionModel(modelId).provider
  ].includes(inferenceRegion);
}

/** Chat provider family the model is attributed to in usage and analytics. */
export function getTranscriptionModelTransportProvider(
  modelId: TranscriptionModelId
): ModelProvider {
  return TRANSCRIPTION_MODEL_TRANSPORT_PROVIDERS[
    getTranscriptionModel(modelId).provider
  ];
}
