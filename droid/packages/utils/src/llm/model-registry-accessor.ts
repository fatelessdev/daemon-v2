import type { LLMModelConfig } from './types';
import type { ModelID } from '@factory/droid-sdk-core/protocol/llm';

let getModelRegistryEntryImpl: (
  modelId: ModelID | string
) => LLMModelConfig | undefined = () => undefined;

let findClosestModelIdImpl: (modelId: string) => ModelID | undefined = () =>
  undefined;

let resolveModelIdImpl: (modelId: string) => ModelID | undefined = () =>
  undefined;

let getModelRegistryEntriesImpl: () => readonly LLMModelConfig[] = () => [];

export function configureModelRegistryAccessors(accessors: {
  getModelRegistryEntry: (
    modelId: ModelID | string
  ) => LLMModelConfig | undefined;
  findClosestModelId: (modelId: string) => ModelID | undefined;
  resolveModelId: (modelId: string) => ModelID | undefined;
  getModelRegistryEntries: () => readonly LLMModelConfig[];
}): void {
  getModelRegistryEntryImpl = accessors.getModelRegistryEntry;
  findClosestModelIdImpl = accessors.findClosestModelId;
  resolveModelIdImpl = accessors.resolveModelId;
  getModelRegistryEntriesImpl = accessors.getModelRegistryEntries;
}

export function getModelRegistryEntries(): readonly LLMModelConfig[] {
  return getModelRegistryEntriesImpl();
}

export function getModelRegistryEntry(
  modelId: ModelID | string
): LLMModelConfig | undefined {
  return getModelRegistryEntryImpl(modelId);
}

export function findClosestModelIdFromRegistry(
  modelId: string
): ModelID | undefined {
  return findClosestModelIdImpl(modelId);
}

export function resolveModelIdFromRegistry(
  modelId: string
): ModelID | undefined {
  return resolveModelIdImpl(modelId);
}
