import { ModelID } from '@factory/droid-sdk-core/protocol/llm';
import { logWarn } from '@factory/logging';
import { withTimeout } from '@factory/utils/function';
import {
  isCustomModelID,
  isLatestModelAlias,
  isRouterModel,
  resolveModelId as resolveModelAlias,
} from '@factory/utils/llm';
import {
  AIRGAP_MODEL_BLOCKED_ERROR,
  findCustomModel,
  getCustomModelRequestId,
} from '@factory/utils/models';

import { getI18n } from '@/i18n';
import { getAvailableModelsForExec } from '@/models/availability';
import { isFactoryRouterSelectable } from '@/models/factoryRouterAvailability';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import type {
  ExplicitModelSlotRequest,
  ExplicitModelSlotsResult,
  ModelResolutionSettingsView,
  ResolveModelResult,
} from '@/utils/modelResolution/types';

import type { CustomModel } from '@factory/common/settings';
import type { AppliedModelFallback } from '@factory/droid-core/llms/client/types';

// A switch request must not hang on a slow or black-holed managed-settings
// endpoint before it can reject the model.
const UNKNOWN_CUSTOM_MODEL_ORG_REFRESH_WAIT_MS = 2_000;

/**
 * Resolves a model identifier to its canonical form.
 * Handles both built-in and custom models, normalizing the custom: prefix.
 *
 * @param input - Model identifier (may or may not have custom: prefix)
 * @returns Resolution result with canonical modelId
 */
export async function resolveModelId(
  input: string,
  settingsView?: ModelResolutionSettingsView
): Promise<ResolveModelResult> {
  // Handle empty input
  if (!input || !input.trim()) {
    return { modelId: input, customModel: null, exists: false };
  }

  const trimmedInput = input.trim();

  // Pseudo-models gated on `isFactoryRouterSelectable`; without this gate a
  // user could backdoor routing via `--model auto` / `--model auto-fast`.
  if (isRouterModel(trimmedInput)) {
    return {
      modelId: trimmedInput,
      customModel: null,
      exists: isFactoryRouterSelectable(trimmedInput),
    };
  }

  // 1. Check built-in models first (exact match)
  const builtInModels = await getAvailableModelsForExec();
  if (builtInModels.includes(trimmedInput as ModelID)) {
    return { modelId: trimmedInput, customModel: null, exists: true };
  }

  // 1b. Check model aliases (e.g. deprecated model IDs redirected to
  // successors). A latest-model alias pins to the model it names that this
  // caller may run now; when it names none, its lead candidate is kept so the
  // caller reports the policy block rather than an unknown model.
  const settings = settingsView ?? getSettingsService();
  const aliasResolved =
    settings.pinLatestModelAlias(trimmedInput, builtInModels) ??
    resolveModelAlias(trimmedInput);
  const models = settings.getCustomModels();
  const customModels = Array.isArray(models) ? models : [];
  let aliasCustomMatch: CustomModel | null = null;
  if (aliasResolved && aliasResolved !== trimmedInput) {
    if (isRouterModel(aliasResolved)) {
      return {
        modelId: aliasResolved,
        customModel: null,
        exists: isFactoryRouterSelectable(aliasResolved),
      };
    }

    if (builtInModels.includes(aliasResolved as ModelID)) {
      return {
        modelId: aliasResolved as string,
        customModel: null,
        exists: true,
      };
    }
    aliasCustomMatch = findCustomModel(aliasResolved, customModels);
  }

  // 2. Check custom models (alias target, then index-based, id-based, and
  // legacy model name matching)
  const customMatch =
    aliasCustomMatch ??
    findCustomModel(trimmedInput, customModels) ??
    (!trimmedInput.startsWith('custom:')
      ? findCustomModel(`custom:${trimmedInput}`, customModels)
      : null);
  if (customMatch) {
    return {
      // A legacy row can keep an unprefixed id; emit the canonical custom:
      // upstream-name id so downstream custom-model detection and BYOK-only
      // policy validation treat it as a custom model.
      modelId: getCustomModelRequestId(customMatch),
      customModel: customMatch,
      exists: true,
    };
  }

  // 3. Model not found
  return {
    modelId: trimmedInput,
    customModel: null,
    exists: false,
  };
}

// The re-pull keeps running past the wait, so a later request sees its result.
async function refreshOrgSettingsForUnknownCustomModel(
  settingsView: ModelResolutionSettingsView = getSettingsService()
): Promise<boolean> {
  try {
    return await withTimeout(
      settingsView.refreshOrgSettings(),
      UNKNOWN_CUSTOM_MODEL_ORG_REFRESH_WAIT_MS
    );
  } catch (error) {
    logWarn(
      '[ModelResolution] Org settings re-pull for an unknown custom model did not finish',
      { cause: error, timeout: UNKNOWN_CUSTOM_MODEL_ORG_REFRESH_WAIT_MS }
    );
    return false;
  }
}

/**
 * Resolves a model a client asked a session to switch to. A tier alias
 * (`openai-latest-balanced`) or version wildcard (`claude-opus-*`) is pinned
 * to the concrete model it resolves to now, so a session stores and validates
 * a real model id. Other known ids pass through unchanged. Undefined when an
 * alias resolves to no model this caller can see, or when the id names no
 * built-in, compatibility-alias, or custom model at all.
 *
 * Org-managed custom models are cached for the process lifetime, so a
 * `custom:` id an admin added after this droid started is unknown here while
 * clients that fetch org settings themselves already offer it. Such a miss
 * re-pulls org settings once (rate-limited, single-flight, bounded wait)
 * before rejecting.
 */
export async function resolveRequestedModelId(
  input: string
): Promise<string | undefined> {
  const trimmedInput = input.trim();
  // Router pseudo-models keep their downstream fallback when not selectable.
  if (isRouterModel(trimmedInput)) return input;
  if (isLatestModelAlias(trimmedInput)) {
    const resolved = await resolveModelId(input);
    return resolved.exists ? resolved.modelId : undefined;
  }
  // Registry models hidden from the CLI list or behind a flag are still real
  // models; org policy and availability checks downstream decide whether
  // they run.
  if (resolveModelAlias(trimmedInput) !== undefined) return input;
  if ((await resolveModelId(input)).exists) return input;
  if (
    !isCustomModelID(trimmedInput) ||
    !(await refreshOrgSettingsForUnknownCustomModel())
  ) {
    return undefined;
  }
  return (await resolveModelId(input)).exists ? input : undefined;
}

export function getModelPolicyRejectionMessage(
  slot: 'model' | 'specModeModel'
): string {
  return slot === 'specModeModel'
    ? 'Spec mode model not allowed by organization policy'
    : 'Model not allowed by organization policy';
}

/**
 * Resolves all explicitly requested model slots for `droid exec` model flags
 * and strict SDK session starts against one settled org settings/policy
 * snapshot: classifies every slot read-only, refreshes org settings at most
 * once when a stale-explainable refusal occurs, re-resolves every raw request
 * against the settled snapshot, and resolves gated `custom:` fallbacks once.
 * `orgPolicyLoaded`: the caller's own org-policy ask just ran the load that
 * refresh would run, so a refusal does not refresh: it reads that load's
 * outcome when the ask finished, or the policy held when the ask ran out its
 * wait with the load still in flight.
 * `refuseBlockedCustomModels`: a configured `custom:` model the policy
 * denies is refused; only a custom model this machine does not configure
 * takes the gated fallback.
 */
export async function resolveExplicitModelSlots<Slot extends string>(
  requests: ReadonlyArray<ExplicitModelSlotRequest<Slot>>,
  options?: {
    settingsView?: ModelResolutionSettingsView;
    deferAppliedFallbackLog?: boolean;
    orgPolicyLoaded?: boolean;
    refuseBlockedCustomModels?: boolean;
  }
): Promise<ExplicitModelSlotsResult<Slot>> {
  if (requests.length === 0) {
    return { kind: 'allowed', models: {} };
  }
  const sessionService = getSessionService();
  const settingsView = options?.settingsView ?? getSettingsService();
  await sessionService.ensureFeatureFlagsSettled();

  type SlotAssessment =
    | { kind: 'allowed'; modelId: string }
    | { kind: 'unknown'; trimmed: string }
    | { kind: 'policy_blocked'; modelId: string; airgap: boolean };

  const assessAll = async (): Promise<SlotAssessment[]> =>
    Promise.all(
      requests.map(async ({ requested }): Promise<SlotAssessment> => {
        const trimmed = requested.trim();
        const resolved = await resolveModelId(requested, settingsView);
        if (!resolved.exists) {
          return { kind: 'unknown', trimmed };
        }
        const validation = settingsView.validateModelAccess(resolved.modelId);
        if (!validation.allowed) {
          return {
            kind: 'policy_blocked',
            modelId: resolved.modelId,
            airgap: validation.reason === AIRGAP_MODEL_BLOCKED_ERROR,
          };
        }
        return { kind: 'allowed', modelId: resolved.modelId };
      })
    );

  let assessments = await assessAll();
  const needsPolicyRefresh = assessments.some(
    (assessment) => assessment.kind === 'policy_blocked' && !assessment.airgap
  );
  const needsUnknownCustomRefresh = assessments.some(
    (assessment) =>
      assessment.kind === 'unknown' && isCustomModelID(assessment.trimmed)
  );
  if (
    !options?.orgPolicyLoaded &&
    (needsPolicyRefresh || needsUnknownCustomRefresh)
  ) {
    const refreshed = needsPolicyRefresh
      ? await settingsView.refreshOrgSettings()
      : await refreshOrgSettingsForUnknownCustomModel(settingsView);
    if (refreshed) {
      assessments = await assessAll();
    }
  }

  const models: Partial<Record<Slot, string>> = {};
  const fallbacks: Partial<Record<Slot, AppliedModelFallback>> = {};
  const pendingAppliedLogs: Array<() => void> = [];
  let hasFallback = false;
  for (let i = 0; i < requests.length; i += 1) {
    const request = requests[i]!;
    const assessment = assessments[i]!;
    if (assessment.kind === 'allowed') {
      models[request.slot] = assessment.modelId;
      continue;
    }
    const candidateId =
      assessment.kind === 'unknown' ? assessment.trimmed : assessment.modelId;
    const fallback =
      isCustomModelID(candidateId) &&
      (assessment.kind === 'unknown' || !options?.refuseBlockedCustomModels)
        ? sessionService.resolveGatedCustomModelFallback(
            candidateId,
            request.slot,
            {
              surface: request.surface,
              deferAppliedLog: options?.deferAppliedFallbackLog,
              onAppliedLog: (logApplied) => {
                pendingAppliedLogs.push(logApplied);
              },
              settingsView: options?.settingsView,
            }
          )
        : undefined;
    if (!fallback) {
      return {
        kind: assessment.kind,
        slot: request.slot,
        requested: request.requested,
      };
    }
    fallbacks[request.slot] = fallback;
    hasFallback = true;
    models[request.slot] = options?.deferAppliedFallbackLog
      ? candidateId
      : fallback.fallbackModelId;
  }

  for (const logApplied of pendingAppliedLogs) {
    logApplied();
  }

  return hasFallback
    ? { kind: 'allowed', models, fallbacks }
    : { kind: 'allowed', models };
}

/**
 * Generate a consistent, helpful error message for invalid models.
 *
 * @param input - The invalid model identifier
 * @returns Formatted error message with available options
 */
export async function getInvalidModelErrorMessage(
  input: string
): Promise<string> {
  const builtInModels = await getAvailableModelsForExec();
  const models = getSettingsService().getCustomModels();
  const customModels = Array.isArray(models) ? models : [];

  const t = getI18n().t;
  const noneLabel = t('errors:agent.modelsNone');
  const availableBuiltIn =
    builtInModels.length > 0 ? builtInModels.join(', ') : noneLabel;
  const availableCustom =
    customModels.length > 0
      ? customModels
          .map((m) => {
            const id = isCustomModelID(m.id) ? m.id : `custom:${m.model}`;
            return `${id} (${m.displayName ?? m.model ?? '(custom)'})`;
          })
          .join(', ')
      : noneLabel;

  if (customModels.length > 0) {
    return t('errors:agent.invalidModel', {
      input,
      builtIn: availableBuiltIn,
      custom: availableCustom,
    });
  }
  return t('errors:agent.invalidModelNoCustom', {
    input,
    builtIn: availableBuiltIn,
  });
}

/**
 * Single source of truth for "what model is the user actively using right now?"
 *
 * Honors spec mode: if the session is in spec mode AND a spec-mode model is
 * explicitly set, returns it; otherwise falls back to the regular session
 * model. This is the shape that the compaction `Summarizer` and
 * `SessionTitleGenerator` need to decide whether to honor BYOK or fall back to
 * a default model.
 *
 * Reads through {@link getSessionService}, which itself falls back to
 * {@link getSettingsService} when session settings haven't been populated
 * yet — so this works during session creation (title generation) and
 * mid-turn (compaction) alike.
 */
export function resolveActiveSessionModel(): ResolveModelResult {
  const session = getSessionService();
  const isSpecMode = session.isSpecMode();
  const regularModel = session.getModel();
  const specModel = session.hasSpecModeModel()
    ? session.getSpecModeModel()
    : regularModel;
  const modelId = isSpecMode ? specModel : regularModel;
  const customModels = getSettingsService().getCustomModels();
  const customModel = findCustomModel(modelId, customModels);
  return { modelId, customModel, exists: true };
}
