import { CUSTOM_MODEL_ID_PREFIX } from './constants';

import type { CustomModelID } from './types';

export {
  CUSTOM_MODEL_ID_PREFIX,
  FACTORY_ROUTER_MODEL_ID,
  FACTORY_ROUTER_FAST_MODEL_ID,
  ROUTER_MODEL_IDS,
  SHIELD_MODEL_IDS,
  SHIELD_MODEL_ID_VALUES,
} from './constants';

/**
 * Narrow a string to `CustomModelID` by prefix alone. This classifies the
 * id's kind; it does not check that a slug follows the prefix (the bare
 * `custom:` token passes), that a model with this id is configured, or that
 * policy allows it. Validate those separately where they matter: persisted
 * picks reject the bare prefix, routing looks the model up in settings, and
 * `validateModelAccess` decides Model Access.
 */
export function isCustomModelID(id: string): id is CustomModelID {
  return id.startsWith(CUSTOM_MODEL_ID_PREFIX);
}

export {
  ModelID,
  OpenAIPhase,
  ModelKind,
  ChatCompletionReasoningField,
  ReasoningEffort,
  ModelProvider,
  ApiProvider,
  LLMModelTier,
  BillingPool,
  ThinkingDisplay,
} from './enums';

export type {
  FirestoreLLMModel,
  RouterID,
  CustomModelID,
  BuiltInModelID,
  ConcreteModelID,
  ShieldModelId,
} from './types';
