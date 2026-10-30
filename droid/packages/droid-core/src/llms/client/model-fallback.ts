import { logWarn } from '@factory/logging';
import {
  getModel,
  isCustomModelID,
  isRouterModel,
  resolveDefaultFactoryModel,
} from '@factory/utils/llm';
import { formatMissingModelLabel } from '@factory/utils/models';
import { sanitizeTerminalText } from '@factory/utils/text';

import type {
  AppliedModelFallback,
  ApplyModelFallbackOptions,
  ModelFallback,
  SessionLike,
} from './types';

type Translate = (key: string, options?: Record<string, string>) => string;

function pickCustomModelFallback(
  candidateModelIds: readonly string[] | ReadonlySet<string>
): string | undefined {
  const candidates = new Set(candidateModelIds);
  const factoryDefault = resolveDefaultFactoryModel(candidates);
  if (candidates.has(factoryDefault)) return factoryDefault;
  for (const id of candidates) {
    if (!isCustomModelID(id) && !isRouterModel(id)) return id;
  }
  return undefined;
}

function formatSafeMissingModelLabel(modelId: string): string {
  return sanitizeTerminalText(formatMissingModelLabel(modelId), {
    stripSgr: true,
  })
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Resolve a dangling custom-model selection against policy-filtered candidates.
 * Prefers the available Factory default, then another built-in model, and
 * sanitizes the user-authored model label used in the localized notice.
 */
export function resolveUnavailableCustomModelFallback(
  modelId: string,
  options: {
    translate: Translate;
    candidateModelIds: readonly string[] | ReadonlySet<string>;
  }
): ModelFallback {
  const fallbackModelId = pickCustomModelFallback(options.candidateModelIds);
  const model = formatSafeMissingModelLabel(modelId);
  if (!fallbackModelId) {
    return {
      previousModelId: modelId,
      message: options.translate(
        'common:appMessages.customModelUnavailableNoFallback',
        { model }
      ),
    };
  }
  return {
    previousModelId: modelId,
    fallbackModelId,
    message: options.translate(
      'common:appMessages.customModelUnavailableFallback',
      { model, fallbackModel: getModel(fallbackModelId).name }
    ),
  };
}

/**
 * Replace the active primary or spec-mode model when it still matches the
 * fallback's previous model. Stale fallbacks are ignored; successful swaps can
 * append a user-only notice for interactive sessions.
 */
export function applyModelFallback(
  session: SessionLike,
  fallback: AppliedModelFallback,
  options: ApplyModelFallbackOptions
): void {
  const useSpecModeSlot = options.isSpecMode && session.hasSpecModeModel();
  if (useSpecModeSlot) {
    if (session.getSpecModeModel() !== fallback.previousModelId) {
      return;
    }
    session.setSpecModeModel(fallback.fallbackModelId);
  } else {
    if (session.getModel() !== fallback.previousModelId) {
      return;
    }
    session.setModel(fallback.fallbackModelId);
  }

  if (options.persistNotice && session.appendUserOnlySystemMessage) {
    void Promise.resolve(
      session.appendUserOnlySystemMessage(fallback.message)
    ).catch((error) => {
      logWarn('[LLM] Failed to append model fallback notice', {
        error,
      });
    });
  }
}
