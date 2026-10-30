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

import {
  getModelRegistryEntry,
  resolveModelIdFromRegistry,
} from './model-registry-accessor';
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

import type { CustomModel } from '@factory/common/settings';
import type { ShieldModelId } from '@factory/droid-sdk-core/protocol/llm';

type RegistryModelId =
  | ModelID
  | ShieldModelId
  | ImageModelId
  | TranscriptionModelId;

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
 */
export function findClosestProxyModelId(
  modelString: string
): RegistryModelId | undefined {
  // Preserve the exact identity of hard-deprecated built-ins. Their routing
  // aliases must not make a custom upstream model inherit successor behavior.
  const exactHardDeprecatedModelId = Object.values(ModelID).find(
    (modelId) =>
      modelId === modelString &&
      getModelRegistryEntry(modelId)?.deprecation?.hard !== undefined
  );
  if (exactHardDeprecatedModelId) return exactHardDeprecatedModelId;

  // 1. Exact match via existing resolveModelId
  const exact = resolveModelIdFromRegistry(modelString);
  if (exact) return exact;
  if (
    isShieldModelString(modelString) ||
    isImageModelId(modelString) ||
    isTranscriptionModelId(modelString)
  ) {
    return modelString;
  }

  const normalized = modelString.toLowerCase();
  const allModelIds: RegistryModelId[] = [
    ...Object.values(ModelID).filter(
      (modelId) =>
        !ROUTER_MODEL_IDS.some((routerId) => routerId === modelId) &&
        // Preserve explicit identities above, but respect provider-specific
        // capability opt-outs for arbitrary BYOK names.
        getModelRegistryEntry(modelId)?.inferCustomModelCapabilities !== false
    ),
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

  // 2. Longest substring match
  // Sort by length descending to prefer longer/more specific matches
  // e.g., "gpt-5.1-codex-super-high" should match "gpt-5.1-codex" not "gpt-5.1"
  const sortedIds = [...allModelIds].sort((a, b) => b.length - a.length);
  const substringMatch = sortedIds.find((modelId) =>
    normalized.includes(modelId.toLowerCase())
  );

  // 3. Registry matchPatterns
  // A pattern match overrides a substring only when that substring model's
  // own patterns do not confirm the match. This lets a provider alias such as
  // "glm-5p3-flash" beat generic "glm-5" without replacing a valid direct ID.
  const patternMatches = allModelIds.filter((modelId) =>
    getMatchPatterns(modelId)?.some((pattern) => pattern.test(normalized))
  );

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
export function findClosestModelId(modelString: string): ModelID | undefined {
  const modelId = findClosestProxyModelId(modelString);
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
export function resolveCustomModelCapabilityId(
  customModel: Pick<CustomModel, 'model' | 'baseModelId'>
): ModelID | undefined {
  return customModel.baseModelId ?? findClosestModelId(customModel.model);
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
  return getModelRegistryEntry(
    customModel.baseModelId ??
      customModel.model.replace(/-\d{4}-\d{2}-\d{2}$/, '')
  )?.id;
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
