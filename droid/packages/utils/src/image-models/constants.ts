import {
  ImageModelId,
  ImageModelProvider,
} from '@factory/common/api/image-models';
import { InferenceRegion } from '@factory/common/shared';
import {
  ApiProvider,
  BillingPool,
  LLMModelTier,
  ModelProvider,
} from '@factory/droid-sdk-core/protocol/llm';

import type {
  GenerateImageReferenceConstraints,
  ImageModelConfig,
} from './types';

/**
 * Baseline `generate_image` reference-image constraints, applied to any image
 * model without an entry in
 * {@link GENERATE_IMAGE_REFERENCE_CONSTRAINTS_BY_MODEL}. The media types are
 * gated on what the CLI's re-encoding pipeline can decode (PNG and JPEG), not
 * only on what a provider accepts; the byte cap bounds what the CLI is willing
 * to read and re-encode, since uploads are compressed far below it either way.
 */
export const DEFAULT_GENERATE_IMAGE_REFERENCE_CONSTRAINTS: GenerateImageReferenceConstraints =
  {
    mediaTypes: ['image/png', 'image/jpeg'],
    maxImageBytes: 5 * 1024 * 1024,
  };

/**
 * Per-model `generate_image` reference-image constraints. Every current model
 * sits at the baseline because the CLI re-encodes every reference image to
 * PNG or JPEG, which the OpenAI Images edits API and Gemini both accept; a
 * model that diverges (formats or size) gets its own entry here.
 */
export const GENERATE_IMAGE_REFERENCE_CONSTRAINTS_BY_MODEL: Partial<
  Record<ImageModelId, GenerateImageReferenceConstraints>
> = {
  [ImageModelId.GptImage2]: DEFAULT_GENERATE_IMAGE_REFERENCE_CONSTRAINTS,
  [ImageModelId.GptImage25Sunburst]:
    DEFAULT_GENERATE_IMAGE_REFERENCE_CONSTRAINTS,
  [ImageModelId.GptImage25Flare]: DEFAULT_GENERATE_IMAGE_REFERENCE_CONSTRAINTS,
  [ImageModelId.GptImage26Sunburst]:
    DEFAULT_GENERATE_IMAGE_REFERENCE_CONSTRAINTS,
  [ImageModelId.GptImage26Flare]: DEFAULT_GENERATE_IMAGE_REFERENCE_CONSTRAINTS,
  [ImageModelId.Gemini3ProImage]: DEFAULT_GENERATE_IMAGE_REFERENCE_CONSTRAINTS,
};

/**
 * Image models in tool preference order: the `generate_image` tool drives the
 * first entry and falls back to later entries when a provider refuses the
 * prompt or fails. Flare sits right after Sunburst, so an OpenAI-side failure
 * (outage, rate limit, model not enabled on the account) is retried on another
 * OpenAI model before the prompt crosses to Google. Calls that use a 2.6-only
 * control (complexity, SVG, GIF) narrow this chain to the models that support it.
 *
 * Only these models are selectable in the pickers and the org allowlist.
 * Registry models outside the chain (GPT Image 2 and 2.5) remain supported for
 * older clients, but new clients no longer offer or fall back to them.
 */
export const IMAGE_GENERATION_MODEL_PREFERENCE: readonly ImageModelId[] = [
  ImageModelId.GptImage26Sunburst,
  ImageModelId.GptImage26Flare,
  ImageModelId.Gemini3ProImage,
];

export const IMAGE_MODEL_TRANSPORT_PROVIDERS: Record<
  ImageModelProvider,
  ModelProvider
> = {
  [ImageModelProvider.OpenAI]: ModelProvider.OPENAI,
  [ImageModelProvider.Google]: ModelProvider.GOOGLE,
};

const OPENAI_IMAGE_REGIONS: readonly InferenceRegion[] = [
  InferenceRegion.Global,
  InferenceRegion.Eu,
  InferenceRegion.Us,
];

// Text input $5/M (2.0 at the $2.5/M baseline). Image output is $30/M = 6x
// input. Reference images sent by `generate_image` bill as image input
// tokens, which this multiplier charges at the text-input rate. OpenAI lists
// the same rates for every GPT Image 2.5 and 2.6 variant.
const OPENAI_IMAGE_COST: ImageModelConfig['cost'] = {
  tokenMultiplier: 2.0,
  outputTokenMultiplier: 6,
};

// Image generations bill like a Standard chat model, and no image model is
// pinned to US-based inference.
const IMAGE_MODEL_BILLING: Pick<
  ImageModelConfig,
  'tier' | 'billingPool' | 'usesUSBasedInference'
> = {
  tier: LLMModelTier.Standard,
  billingPool: BillingPool.Standard,
  usesUSBasedInference: false,
};

export const IMAGE_MODEL_REGISTRY: Record<ImageModelId, ImageModelConfig> = {
  // Superseded by GPT Image 2.5 and 2.6 and kept so historical usage still attributes
  // cost and BYOK strings still resolve.
  [ImageModelId.GptImage2]: {
    ...IMAGE_MODEL_BILLING,
    id: ImageModelId.GptImage2,
    name: 'GPT Image 2',
    shortName: 'GPT Image 2',
    provider: ImageModelProvider.OpenAI,
    apiProviders: [ApiProvider.OPENAI],
    regions: OPENAI_IMAGE_REGIONS,
    cost: OPENAI_IMAGE_COST,
    // The bare pattern is the catch-all for "gpt image" names that carry no
    // version; the 2.5 and 2.6 entries below match more specifically.
    matchPatterns: [/gpt[^a-z0-9]*image(?![^a-z0-9]*2[^a-z0-9]*[56])/i],
  },
  [ImageModelId.GptImage25Sunburst]: {
    ...IMAGE_MODEL_BILLING,
    id: ImageModelId.GptImage25Sunburst,
    name: 'GPT Image 2.5 Sunburst',
    shortName: 'GPT Image 2.5',
    provider: ImageModelProvider.OpenAI,
    apiProviders: [ApiProvider.OPENAI],
    regions: OPENAI_IMAGE_REGIONS,
    cost: OPENAI_IMAGE_COST,
    // A bare "2.5" resolves here (the base model); the negative lookahead
    // hands "flare" off to the small variant below.
    matchPatterns: [
      /gpt[^a-z0-9]*image[^a-z0-9]*2[^a-z0-9]*5(?![^a-z0-9]*flare)/i,
    ],
  },
  // OpenAI lists Flare at the same per-token rates as Sunburst.
  [ImageModelId.GptImage25Flare]: {
    ...IMAGE_MODEL_BILLING,
    id: ImageModelId.GptImage25Flare,
    name: 'GPT Image 2.5 Flare',
    shortName: 'GPT Image 2.5 Flare',
    provider: ImageModelProvider.OpenAI,
    apiProviders: [ApiProvider.OPENAI],
    regions: OPENAI_IMAGE_REGIONS,
    cost: OPENAI_IMAGE_COST,
    matchPatterns: [/gpt[^a-z0-9]*image[^a-z0-9]*2[^a-z0-9]*5[^a-z0-9]*flare/i],
  },
  [ImageModelId.GptImage26Sunburst]: {
    ...IMAGE_MODEL_BILLING,
    id: ImageModelId.GptImage26Sunburst,
    name: 'GPT Image 2.6 Sunburst',
    shortName: 'GPT Image 2.6',
    provider: ImageModelProvider.OpenAI,
    apiProviders: [ApiProvider.OPENAI],
    regions: OPENAI_IMAGE_REGIONS,
    cost: OPENAI_IMAGE_COST,
    matchPatterns: [
      /gpt[^a-z0-9]*image[^a-z0-9]*2[^a-z0-9]*6(?![^a-z0-9]*flare)/i,
    ],
    controls: ['complexity', 'animation', 'svg'],
  },
  [ImageModelId.GptImage26Flare]: {
    ...IMAGE_MODEL_BILLING,
    id: ImageModelId.GptImage26Flare,
    name: 'GPT Image 2.6 Flare',
    shortName: 'GPT Image 2.6 Flare',
    provider: ImageModelProvider.OpenAI,
    apiProviders: [ApiProvider.OPENAI],
    regions: OPENAI_IMAGE_REGIONS,
    cost: OPENAI_IMAGE_COST,
    matchPatterns: [/gpt[^a-z0-9]*image[^a-z0-9]*2[^a-z0-9]*6[^a-z0-9]*flare/i],
    controls: ['complexity', 'animation', 'svg'],
  },
  [ImageModelId.Gemini3ProImage]: {
    ...IMAGE_MODEL_BILLING,
    id: ImageModelId.Gemini3ProImage,
    name: 'Gemini 3 Pro Image',
    shortName: 'Gemini 3 Pro Image',
    provider: ImageModelProvider.Google,
    apiProviders: [ApiProvider.GOOGLE],
    // Google documents no US multi-region serving for this model, and Gemini
    // in the EU is unverified.
    regions: [InferenceRegion.Global],
    // Input $2/M matches Gemini 3.1 Pro (0.8). Output is billed at the image
    // rate ($120/M = 60x input): completion tokens are predominantly image
    // tokens (~1120 per 1K/2K image), so the blended text-output ratio (6)
    // would undercharge generations ~10x.
    cost: { tokenMultiplier: 0.8, outputTokenMultiplier: 60 },
    matchPatterns: [/gemini[^a-z0-9]*3[^a-z0-9]*pro[^a-z0-9]*image/i],
  },
};
