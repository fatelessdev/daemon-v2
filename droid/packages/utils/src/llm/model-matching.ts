/**
 * Model matching utilities for fuzzy matching custom model IDs to built-in models.
 */

import { ImageModelId } from '@factory/common/api/image-models';
import { TranscriptionModelId } from '@factory/common/api/transcription-models';
import { FileEditToolProfile } from '@factory/common/settings';
import {
  ModelID,
  ModelProvider,
  ROUTER_MODEL_IDS,
  SHIELD_MODEL_ID_VALUES,
} from '@factory/droid-sdk-core/protocol/llm';

import { SHIELD_MODEL_REGISTRY } from '../droid-shield/constants';
import {
  getImageModel,
  getImageModelTransportProvider,
  isImageModelId,
} from '../image-models';
import {
  getTranscriptionModelTransportProvider,
  isTranscriptionModelId,
} from '../transcription-models';
import {
  getModelRegistryEntry,
  getModelRegistryEntries,
  resolveModelIdFromRegistry,
} from './model-registry-accessor';
import { kimiReasoningReplayConfig } from './providers/completions';

import type { ByokModelProfile } from './types';
import type { CustomModel } from '@factory/common/settings';
import type { ShieldModelId } from '@factory/droid-sdk-core/protocol/llm';

type RegistryModelId =
  | ModelID
  | ShieldModelId
  | ImageModelId
  | TranscriptionModelId;

const compiledModelIds = new Set<string>(Object.values(ModelID));

function isPublicCapabilityProfile(modelId: string): boolean {
  const model = getModelRegistryEntry(modelId);
  return (
    model !== undefined &&
    (!model.managedInferenceOnly || model.publicModelProfile === true)
  );
}

function isShieldModelString(modelId: string): modelId is ShieldModelId {
  return SHIELD_MODEL_ID_VALUES.some((shieldId) => shieldId === modelId);
}

/**
 * Find the closest matching chat, Droid Shield, image, or transcription model
 * for a custom model string.
 *
 * Strategies in order of priority:
 * 1. Exact match (via resolveModelId)
 * 2. Longest model id substring match (prioritizes specificity)
 * 3. Registry matchPatterns, which can correct an unconfirmed substring match
 *
 * Models outside the chat registry compete in the same match so their model
 * strings never fall through to a chat model whose id they happen to contain.
 * Matches can include public runtime IDs, so check compiled membership when
 * required; opt-outs affect fuzzy matching only, never private exclusion.
 */
export function findClosestProxyModelId(
  modelString: string,
  options?: { includeCapabilityOptOuts?: boolean }
): RegistryModelId | undefined {
  // Preserve the exact identity of hard-deprecated built-ins. Their routing
  // aliases must not make a custom upstream model inherit successor behavior.
  const compiledIds = Object.values(ModelID);
  const exactHardDeprecatedModelId = compiledIds.find(
    (modelId) =>
      modelId === modelString &&
      getModelRegistryEntry(modelId)?.deprecation?.hard !== undefined
  );
  if (exactHardDeprecatedModelId) return exactHardDeprecatedModelId;

  // 1. Exact match via existing resolveModelId
  const exact = resolveModelIdFromRegistry(modelString);
  // Legacy resolution also accepts enum keys. They are not model profiles
  // and must keep their legacy result rather than become a fuzzy profile.
  if (exact && !getModelRegistryEntry(exact)) return exact;
  if (exact && isPublicCapabilityProfile(exact)) return exact;
  if (
    isShieldModelString(modelString) ||
    isImageModelId(modelString) ||
    isTranscriptionModelId(modelString)
  ) {
    return modelString;
  }

  const normalized = modelString.toLowerCase();
  const allModelIds: RegistryModelId[] = [
    ...getModelRegistryEntries()
      .filter(
        (model) =>
          isPublicCapabilityProfile(model.id) &&
          !ROUTER_MODEL_IDS.some((routerId) => routerId === model.id) &&
          // Preserve explicit identities above, but respect provider-specific
          // capability opt-outs for arbitrary BYOK names.
          (options?.includeCapabilityOptOuts ||
            model.inferCustomModelCapabilities !== false) &&
          (compiledModelIds.has(model.id) ||
            model.matchPatterns?.some((pattern) => pattern.test(normalized)))
      )
      .map((model) => model.id),
    ...SHIELD_MODEL_ID_VALUES,
    ...Object.values(ImageModelId),
    ...Object.values(TranscriptionModelId),
  ];
  const getMatchPatterns = (
    modelId: RegistryModelId
  ): readonly RegExp[] | undefined => {
    if (isImageModelId(modelId)) return getImageModel(modelId).matchPatterns;
    return isShieldModelString(modelId) || isTranscriptionModelId(modelId)
      ? undefined
      : getModelRegistryEntry(modelId)?.matchPatterns;
  };

  // Runtime patterns confirm their own substring, never compete as aliases.
  const patternMatches = allModelIds.filter(
    (modelId) =>
      (compiledModelIds.has(modelId) || isImageModelId(modelId)) &&
      getMatchPatterns(modelId)?.some((pattern) => pattern.test(normalized))
  );

  // 2. Longest substring match
  // Sort by length descending to prefer longer/more specific matches
  // e.g., "gpt-5.1-codex-super-high" should match "gpt-5.1-codex" not "gpt-5.1"
  const sortedIds = [...allModelIds].sort((a, b) => b.length - a.length);
  const substringMatch = sortedIds.find(
    (modelId) =>
      normalized.includes(modelId.toLowerCase()) &&
      (getModelRegistryEntry(modelId)?.publicModelProfile !== true ||
        compiledIds.some((id) => id === modelId) ||
        !patternMatches.some((id) =>
          getMatchPatterns(id)?.some(
            (pattern) =>
              (normalized.match(pattern)?.[0].length ?? 0) > modelId.length
          )
        ))
  );

  // 3. Registry matchPatterns
  // A pattern match overrides a substring only when that substring model's
  // own patterns do not confirm the match. This lets a provider alias such as
  // "glm-5p3-flash" beat generic "glm-5" without replacing a valid direct ID.
  if (patternMatches.length > 0) {
    // Sort by length descending and then alphabetically for stable ordering
    patternMatches.sort((a, b) => b.length - a.length || a.localeCompare(b));
    if (
      !substringMatch ||
      !getMatchPatterns(substringMatch)?.some((pattern) =>
        pattern.test(normalized)
      )
    ) {
      return patternMatches[0];
    }
  }

  return substringMatch;
}

function getRegistryModelProvider(
  modelId: RegistryModelId
): ModelProvider | undefined {
  if (isImageModelId(modelId)) return getImageModelTransportProvider(modelId);
  if (isTranscriptionModelId(modelId)) {
    return getTranscriptionModelTransportProvider(modelId);
  }
  return isShieldModelString(modelId)
    ? SHIELD_MODEL_REGISTRY[modelId].provider
    : getModelRegistryEntry(modelId)?.provider;
}

/**
 * Find the closest matching ModelID for a custom model string. A string that
 * names a model outside the chat registry matches no chat model.
 *
 * @param modelString - The custom model ID string to match
 * @returns The matching ModelID or undefined if no match found
 */
export function findClosestModelId(
  modelString: string,
  options?: { includeCapabilityOptOuts?: boolean }
): ModelID | undefined {
  const modelId = findClosestProxyModelId(modelString, options);
  return modelId === undefined ||
    isShieldModelString(modelId) ||
    isImageModelId(modelId) ||
    isTranscriptionModelId(modelId)
    ? undefined
    : modelId;
}

/**
 * Resolves the built-in model whose capabilities a custom transport should
 * inherit. An explicit baseModelId is authoritative; fuzzy matching remains
 * the backwards-compatible fallback for older custom-model settings.
 */
export function resolveCustomModelCapabilityId(customModel: {
  model: string;
  baseModelId?: string;
}): ModelID | undefined {
  const modelId =
    customModel.baseModelId ?? findClosestModelId(customModel.model);
  return modelId !== undefined &&
    (isPublicCapabilityProfile(modelId) ||
      (customModel.baseModelId === undefined &&
        !getModelRegistryEntry(modelId) &&
        resolveModelIdFromRegistry(customModel.model) === modelId))
    ? (getModelRegistryEntry(modelId)?.id ??
        resolveModelIdFromRegistry(customModel.model))
    : undefined;
}

/**
 * Confirm a registry identity for capabilities that cannot use fuzzy matches.
 * An explicit baseModelId is authoritative; otherwise only exact IDs and
 * dated snapshots qualify. Keep picker and request validation on this rule.
 */
export function resolveConfirmedCustomModelCapabilityId(customModel: {
  model: string;
  baseModelId?: string;
}): ModelID | undefined {
  if (customModel.baseModelId !== undefined) {
    return isPublicCapabilityProfile(customModel.baseModelId)
      ? getModelRegistryEntry(customModel.baseModelId)?.id
      : undefined;
  }
  // A public launch ID can itself end in a date. Prefer its exact identity
  // before treating a trailing date as a provider snapshot suffix.
  for (const id of [
    customModel.model,
    customModel.model.replace(/-\d{4}-\d{2}-\d{2}$/, ''),
  ]) {
    if (isPublicCapabilityProfile(id)) return getModelRegistryEntry(id)?.id;
  }
  return undefined;
}

// Request-format knowledge for open-weight families served from customer
// endpoints. Profiles have no ModelID, providers or cost, so managed catalog
// readers cannot mistake them for an inference offering.
const BYOK_MODEL_PROFILES: readonly ByokModelProfile[] = [
  {
    matchPatterns: [/^gemma-2(?:[-:]|$)/],
    chatCompletionRequest: {
      consecutiveUserTurns: 'merge',
      toolReplayFormat: 'text',
      systemAsUser: true,
    },
  },
  {
    matchPatterns: [/^gemma-3(?:[-:]|$)/],
    chatCompletionRequest: {
      consecutiveUserTurns: 'merge',
      toolReplayFormat: 'text',
    },
  },
  {
    matchPatterns: [/^gemma-4(?:[-:]|$)/],
    chatCompletionRequest: { consecutiveUserTurns: 'merge' },
  },
  // Reasoning profiles set no reasoningFieldName: the wire field is the
  // endpoint's dialect (Ollama reads only `reasoning`), so replay keeps the
  // field the endpoint streamed. Fireworks spells minor versions with p.
  {
    // Skips non-thinking checkpoints and deployments, whose templates drop
    // replayed reasoning: Qwen3-Coder and the Instruct releases support only
    // non-thinking mode (https://huggingface.co/Qwen/Qwen3-Coder-480B-A35B-Instruct),
    // and `-nothink` / `:no-think` deployments turn thinking off.
    matchPatterns: [
      /^(?!.*[-:](?:coder|instruct|no-?think)(?:[-:]|$))qwen-3(?:p-\d+)?(?:[-:]|$)/,
    ],
    // Template quirks such as Qwen3.8 Max's leading-only system role are not
    // family-wide, so they stay on the registry entries that need them.
    chatCompletionRequest: { acceptsReasoning: true },
  },
  {
    // R1 and the hybrid-thinking V3.1 / V3.2 releases; V3 and V3-0324 are
    // non-thinking checkpoints whose template reads no reasoning field.
    matchPatterns: [/^deepseek-(?:r-1|v-3(?:p-|-)[12])(?:[-:]|$)/],
    // DeepSeek thinking mode 400s on tool-call turns without reasoning.
    chatCompletionRequest: {
      acceptsReasoning: true,
      reasoningRequiredOnReplay: true,
    },
  },
  {
    // Kimi K models keep their tool-schema and reasoning replay rules on every
    // host, so deployment names the registry does not list still need them.
    // Moonshot's rolling aliases name no generation.
    matchPatterns: [/^kimi-(?:k-\d|latest$|for-coding$)/],
    chatCompletionRequest: kimiReasoningReplayConfig(),
  },
];

/** OpenRouter variant suffixes; each routes the same model differently. */
const OPENROUTER_VARIANT_SUFFIX =
  /:(?:free|beta|extended|thinking|online|nitro|floor|exacto)$/;

/** Match the selected custom upstream, not ID/alias. Normalize only for lookup.
 * No match returns undefined, preserving existing request config, and so does
 * an upstream that matches a registry model: that entry owns its request
 * format. An upstream name can be a gateway alias, so an explicit
 * `baseModelId` keeps reasoning replay with the base model and the profile
 * contributes formatting only. */
export function resolveByokModelProfile(
  upstreamModel: string,
  baseModelId?: string
): ByokModelProfile | undefined {
  if (findClosestModelId(upstreamModel) !== undefined) return undefined;
  const normalized = (upstreamModel.split('/').at(-1) ?? upstreamModel)
    .toLowerCase()
    .replace(OPENROUTER_VARIANT_SUFFIX, '')
    .replace(/([a-z])(\d)/g, '$1-$2')
    .replace(/[_.]/g, '-');
  const profile = BYOK_MODEL_PROFILES.find((candidate) =>
    candidate.matchPatterns.some((pattern) => pattern.test(normalized))
  );
  if (!profile || baseModelId === undefined) return profile;
  const {
    acceptsReasoning: _acceptsReasoning,
    reasoningFieldName: _reasoningFieldName,
    reasoningReplayFormat: _reasoningReplayFormat,
    reasoningRequiredOnReplay: _reasoningRequiredOnReplay,
    replaysReasoningDetails: _replaysReasoningDetails,
    ...formatting
  } = profile.chatCompletionRequest;
  return { ...profile, chatCompletionRequest: formatting };
}

/**
 * Identifies OpenAI model behavior from registry identity, then conservatively
 * falls back to GPT, Codex, and o-series naming for unregistered models.
 *
 * Use this for OpenAI-family validation or compatibility checks. Call
 * {@link resolveFileEditToolProfile} when selecting file-edit tools because it
 * also honors explicit BYOK and registry overrides.
 */
export function isOpenAIModelString(modelString: string): boolean {
  const registryModelId = findClosestProxyModelId(modelString);
  if (registryModelId) {
    return getRegistryModelProvider(registryModelId) === ModelProvider.OPENAI;
  }

  return (
    /\bgpt[-_.]?\d/i.test(modelString) ||
    /codex/i.test(modelString) ||
    /\bo[1-9](?:[-_.]|$)/i.test(modelString)
  );
}

/**
 * Resolves the native file-edit tool family for a built-in or BYOK model.
 *
 * Precedence is BYOK override, registry override, registry provider identity,
 * conservative GPT/Codex/o-series inference, then Create/Edit. Use this at
 * tool and prompt boundaries that need behavior identity rather than API
 * transport identity.
 */
export function resolveFileEditToolProfile({
  modelId,
  customModel,
}: {
  modelId: string;
  customModel?: Pick<
    CustomModel,
    'model' | 'baseModelId' | 'fileEditToolProfile'
  >;
}): FileEditToolProfile {
  if (customModel?.fileEditToolProfile) {
    return customModel.fileEditToolProfile;
  }

  const modelString = customModel?.model ?? modelId;
  const registryModelId = customModel
    ? resolveCustomModelCapabilityId(customModel)
    : findClosestModelId(modelString);
  const registryConfig = registryModelId
    ? getModelRegistryEntry(registryModelId)
    : undefined;

  if (registryConfig?.fileEditToolProfile) {
    return registryConfig.fileEditToolProfile;
  }

  return registryConfig?.provider === ModelProvider.OPENAI ||
    (!registryConfig && isOpenAIModelString(modelString))
    ? FileEditToolProfile.ApplyPatch
    : FileEditToolProfile.CreateEdit;
}
