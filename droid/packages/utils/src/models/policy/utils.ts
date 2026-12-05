import { LLMOperation } from '@factory/common/llm';
import { ModelExplicitOptInRequirementKind } from '@factory/common/policy';
import { ModelID } from '@factory/droid-sdk-core/protocol/llm';
import { logWarnOnce } from '@factory/logging';

import { isShieldModelId } from '../../droid-shield';
import {
  getAvailableImageGenerationModelIds,
  isImageModelId,
} from '../../image-models';
import {
  FACTORY_ROUTER_CANDIDATE_MODEL_IDS,
  FACTORY_ROUTER_CLASSIFIER_MODEL_PREFERENCE,
  getBaseVariant,
  getFactoryRouterCandidateSlot,
  getFactoryRouterCandidateSlotHead,
  getFastModelIds,
  getLLMConfig,
  getPilotDisabledModelIds,
  isCustomModelID,
  isLatestModelAlias,
  isRouterModel,
  loggableModelRef,
  parseBuiltInModelID,
  resolveFactoryRouterCandidateSlot,
  resolveLatestModelAlias,
  resolveModelId,
} from '../../llm';
import {
  canonicalizeModelIds,
  parseModelPolicy,
  serializeModelPolicy,
} from '../../policy';
import {
  getIndependentCustomCandidates,
  resolveAutoModelCandidates,
} from '../../settings/factoryRouterRules';
import {
  AIRGAP_MODEL_BLOCKED_ERROR,
  CUSTOM_MODEL_BASE_URL_BLOCKED_MESSAGE,
  CUSTOM_MODELS_BLOCKED_MESSAGE,
  MODEL_DISABLED_BY_ADMIN_REASON,
  MODEL_REQUIRES_EXPLICIT_OPT_IN_REASON,
} from '../constants';
import {
  findCustomModel as findConfiguredCustomModel,
  getCustomModelPolicyBaseUrl,
  getCustomModelRequestId,
  isCustomModelBaseUrlAllowed,
} from '../customModels';
import { FactoryRouterInferenceCoverage } from './enums';

import type {
  ModelAccessDecision,
  ModelAccessOptions,
  ModelAccessSubject,
} from '../types';
import type { ImageModelId } from '@factory/common/api/image-models';
import type { LLMMessageCallType } from '@factory/common/llm';
import type {
  ModelPolicy,
  ModelExplicitOptInRequirement,
  ResolvedModelPolicy,
  UserModelPolicy,
} from '@factory/common/policy';
import type {
  CustomModel,
  ExplicitModelOptInApprovalCheck,
  ExplicitModelOptInApprovalChecks,
  FactoryRouterCandidates,
  GroupOverrides,
} from '@factory/common/settings';
import type {
  BuiltInModelID,
  ConcreteModelID,
  CustomModelID,
} from '@factory/droid-sdk-core/protocol/llm';

function getExplicitOptInRequirement(
  modelId: string | undefined
): ModelExplicitOptInRequirement | undefined {
  const resolvedModelId = modelId ? resolveModelId(modelId) : undefined;
  return resolvedModelId
    ? getLLMConfig({ modelId: resolvedModelId }).explicitOptInRequirement
    : undefined;
}

/**
 * Whether a model carries an explicit org opt-in requirement (e.g. provider
 * data retention). Accepts a raw model string and resolves aliases before
 * checking registry metadata. Use this only to detect that a requirement
 * exists — not to decide access, which must go through model-policy
 * enforcement.
 */
export function modelRequiresExplicitOptIn(
  modelId: string | undefined
): boolean {
  return getExplicitOptInRequirement(modelId) !== undefined;
}

/**
 * Model ids blocked by server-derived gates (fast-model toggle off, unpaid
 * pilot plan) rather than by an admin-authored block. Inject sites (effective
 * policy resolution) and strip sites (persisting admin saves) MUST consume
 * this same helper so a derived block can never be persisted as a sticky
 * admin block.
 */
export function getDerivedBlockedModelIds({
  isFastModelsAllowed,
  isUnpaidEnterprise,
}: {
  isFastModelsAllowed: boolean | undefined;
  isUnpaidEnterprise: boolean;
}): ModelID[] {
  return [
    ...(isFastModelsAllowed ? [] : getFastModelIds()),
    ...(isUnpaidEnterprise ? getPilotDisabledModelIds() : []),
  ];
}

/**
 * Whether a model's explicit opt-in requirement is specifically provider data
 * retention. Use this (not {@link modelRequiresExplicitOptIn}) to decide
 * Anthropic data-retention key routing, so a future non-data-retention opt-in
 * kind does not silently route requests to the retention-enabled key.
 */
export function modelRequiresDataRetention(
  modelId: string | undefined
): boolean {
  return (
    getExplicitOptInRequirement(modelId)?.kind ===
    ModelExplicitOptInRequirementKind.DataRetention
  );
}

function approvalMatchesRequirement(
  approval: ExplicitModelOptInApprovalCheck<string, string> | undefined,
  requirement: ModelExplicitOptInRequirement
): boolean {
  return (
    approval?.kind === requirement.kind &&
    approval.tosVersion === requirement.tosVersion
  );
}

export function getExplicitModelOptInApproval<
  TApproval extends ExplicitModelOptInApprovalCheck<string, string>,
>(
  modelId: ModelID,
  explicitModelOptIns: Partial<Record<string, TApproval>> | undefined
): TApproval | undefined {
  const requirement = getExplicitOptInRequirement(modelId);
  if (!requirement) return undefined;

  const directApproval = explicitModelOptIns?.[modelId];
  if (approvalMatchesRequirement(directApproval, requirement)) {
    return directApproval;
  }

  for (const [candidateModelId, approval] of Object.entries(
    explicitModelOptIns ?? {}
  )) {
    if (
      getExplicitOptInRequirement(candidateModelId)?.modelFamily ===
        requirement.modelFamily &&
      approvalMatchesRequirement(approval, requirement)
    ) {
      return approval;
    }
  }
  return undefined;
}

export function explicitModelOptInIsApproved(
  modelId: ModelID,
  explicitModelOptIns:
    | ExplicitModelOptInApprovalChecks<string, string>
    | undefined
): boolean {
  if (!getExplicitOptInRequirement(modelId)) return true;
  return (
    getExplicitModelOptInApproval(modelId, explicitModelOptIns) !== undefined
  );
}

/**
 * Intended-use notes keyed by model family. A note submitted for any model in a
 * family applies to every model in it, matching how approvals are shared.
 */
export function getExplicitOptInIntendedUseByModelFamily(
  modelIds: readonly ModelID[],
  intendedUseByModelId: Partial<Record<ModelID, string>> | undefined
): Map<string, string> {
  const intendedUseByModelFamily = new Map<string, string>();
  for (const modelId of modelIds) {
    const requirement = getExplicitOptInRequirement(modelId);
    const intendedUse = intendedUseByModelId?.[modelId]?.trim();
    if (requirement && intendedUse) {
      intendedUseByModelFamily.set(requirement.modelFamily, intendedUse);
    }
  }
  return intendedUseByModelFamily;
}

function getApprovedExplicitOptInModelFamilies(
  explicitModelOptIns:
    | ExplicitModelOptInApprovalChecks<string, string>
    | undefined
): Set<string> {
  const approvedModelFamilies = new Set<string>();
  for (const [modelId, approval] of Object.entries(explicitModelOptIns ?? {})) {
    const requirement = getExplicitOptInRequirement(modelId);
    if (requirement && approvalMatchesRequirement(approval, requirement)) {
      approvedModelFamilies.add(requirement.modelFamily);
    }
  }
  return approvedModelFamilies;
}

/**
 * Build a synthetic approval map (requirement kind + TOS version, no
 * persisted metadata) that satisfies the explicit opt-in requirement for
 * every candidate model that carries one. For validation-only flows
 * (pre-save policy checks) and for orgs exempt from recording approvals
 * (self-serve default-allow); it must never be persisted as a real approval.
 */
export function buildExplicitOptInApprovalChecks(
  candidateModelIds: readonly ModelID[]
): ExplicitModelOptInApprovalChecks {
  const approvals: ExplicitModelOptInApprovalChecks = {};
  for (const modelId of candidateModelIds) {
    const requirement = getExplicitOptInRequirement(modelId);
    if (!requirement) continue;
    approvals[modelId] = {
      kind: requirement.kind,
      tosVersion: requirement.tosVersion,
    };
  }
  return approvals;
}

/**
 * The subset of `candidateModelIds` whose explicit opt-in requirement is
 * currently satisfied by `explicitModelOptIns` (matching requirement kind and
 * TOS version). This is the authoritative "approved" set; callers must NOT
 * infer approval from the absence of a derived `requireExplicitOptInModelIds`
 * block, which only lists models the policy would otherwise allow.
 */
export function getApprovedExplicitOptInModelIds(
  explicitModelOptIns:
    | ExplicitModelOptInApprovalChecks<string, string>
    | undefined,
  candidateModelIds: readonly ModelID[]
): ModelID[] {
  const approvedModelFamilies =
    getApprovedExplicitOptInModelFamilies(explicitModelOptIns);
  return candidateModelIds.filter((modelId) => {
    const requirement = getExplicitOptInRequirement(modelId);
    return (
      requirement !== undefined &&
      approvedModelFamilies.has(requirement.modelFamily)
    );
  });
}

function resolvedPolicyAllowsModel(
  modelId: ModelID,
  resolved: ResolvedModelPolicy
): boolean {
  const explicitlyBlocked =
    resolved.blockedModelIds?.includes(modelId) &&
    !resolved.requireExplicitOptInModelIds?.includes(modelId);
  if (explicitlyBlocked) return false;
  if (resolved.kind === 'allow-all') return true;
  if (resolved.kind === 'allowlist') {
    return resolved.allowedModelIds.includes(modelId);
  }
  return true;
}

/**
 * Inject "blocked pending opt-in" entries for candidate models that the
 * resolved policy would otherwise allow but whose explicit opt-in requirement
 * is unapproved. Apply this to the ORG policy BEFORE per-user overrides: a
 * per-user allow override may clear a pending data-retention marker (see
 * `mergeUserPolicy`), letting specific users try those models ahead of the
 * org-wide opt-in. High-cost markers cannot be cleared per-user.
 * `candidateModelIds` scopes the check to models known to carry a requirement
 * (see `getExplicitOptInRequiredModelIds`).
 * Approved candidates are dropped from both `blockedModelIds` and
 * `requireExplicitOptInModelIds`.
 */
export function applyExplicitModelOptInRequirements({
  resolved,
  explicitModelOptIns,
  candidateModelIds,
  exemptModelIds = [],
}: {
  resolved: ResolvedModelPolicy;
  explicitModelOptIns?: ExplicitModelOptInApprovalChecks<string, string>;
  candidateModelIds: readonly ModelID[];
  exemptModelIds?: readonly ModelID[];
}): ResolvedModelPolicy {
  const exemptModelIdSet = new Set(exemptModelIds);
  const approvedModelFamilies =
    getApprovedExplicitOptInModelFamilies(explicitModelOptIns);
  const requireExplicitOptInModelIds = candidateModelIds.filter((modelId) => {
    const requirement = getExplicitOptInRequirement(modelId);
    return (
      requirement !== undefined &&
      !exemptModelIdSet.has(modelId) &&
      (requirement.kind === ModelExplicitOptInRequirementKind.HighCost ||
        resolvedPolicyAllowsModel(modelId, resolved)) &&
      !approvedModelFamilies.has(requirement.modelFamily)
    );
  });

  if (requireExplicitOptInModelIds.length === 0) {
    const blockedModelIds = (resolved.blockedModelIds ?? []).filter(
      (modelId) =>
        !resolved.requireExplicitOptInModelIds?.some((id) => id === modelId)
    );
    if (blockedModelIds.length === 0) {
      if (resolved.kind === 'allowlist') {
        const {
          blockedModelIds: _blockedModelIds,
          requireExplicitOptInModelIds: _requireExplicitOptInModelIds,
          ...base
        } = resolved;
        return base;
      }

      const {
        kind: _kind,
        blockedModelIds: _blockedModelIds,
        requireExplicitOptInModelIds: _requireExplicitOptInModelIds,
        ...base
      } = resolved;
      return { kind: 'allow-all', ...base };
    }

    return {
      ...resolved,
      blockedModelIds,
      requireExplicitOptInModelIds: undefined,
    };
  }

  const previousRequireExplicitOptInModelIds = new Set<string>(
    resolved.requireExplicitOptInModelIds ?? []
  );
  const blockedModelIds = [
    ...new Set([
      ...(resolved.blockedModelIds ?? []).filter(
        (modelId) => !previousRequireExplicitOptInModelIds.has(modelId)
      ),
      ...requireExplicitOptInModelIds,
    ]),
  ];

  if (resolved.kind === 'allow-all') {
    return {
      ...resolved,
      kind: 'denylist',
      blockedModelIds,
      requireExplicitOptInModelIds,
    };
  }

  return {
    ...resolved,
    blockedModelIds,
    requireExplicitOptInModelIds,
  };
}

function isCustomAccessSubject(model: ModelAccessSubject): boolean {
  return (
    model.isCustom ??
    (model.customModel !== undefined || isCustomModelID(model.id))
  );
}

/**
 * Deployment admission is independent of organization policy. Router ids are
 * local selectors; candidate and classifier admission enforce BYOK-only
 * serving under airgap before any concrete inference request.
 */
export function isModelAllowedInDeployment(
  model: ModelAccessSubject,
  airgapEnabled: boolean
): boolean {
  return (
    !airgapEnabled || isCustomAccessSubject(model) || isRouterModel(model.id)
  );
}

/**
 * Return the canonical organization-policy decision for one model.
 *
 * Interpret model provenance here, not in selection or admission consumers.
 * Explicit classifications remain supported for registry-only policy checks.
 */
export function validateModelAccess({
  model,
  policy,
  environment = {},
  airgapEnabled = false,
  managedModelBlockedReason,
  deferUnresolvedEndpoint = false,
}: ModelAccessOptions): ModelAccessDecision {
  const resolved = parseModelPolicy(policy);
  const custom = isCustomAccessSubject(model);

  if (!isModelAllowedInDeployment(model, airgapEnabled)) {
    return { allowed: false, reason: AIRGAP_MODEL_BLOCKED_ERROR };
  }
  if (custom) {
    if (!resolved.allowCustomModels) {
      return { allowed: false, reason: CUSTOM_MODELS_BLOCKED_MESSAGE };
    }

    if (resolved.allowedBaseUrls && resolved.allowedBaseUrls.length > 0) {
      const baseUrl = getCustomModelPolicyBaseUrl(
        model.customModel,
        environment
      );
      if (baseUrl === undefined && deferUnresolvedEndpoint) {
        return { allowed: true };
      }
      if (
        typeof baseUrl !== 'string' ||
        !isCustomModelBaseUrlAllowed(baseUrl, resolved.allowedBaseUrls)
      ) {
        return {
          allowed: false,
          reason: CUSTOM_MODEL_BASE_URL_BLOCKED_MESSAGE,
        };
      }
    }

    return { allowed: true };
  }

  // Shield classifiers are hidden from admin model lists, so a policy can never
  // name them; the proxy's DroidShield20 flag and org opt-in govern them instead.
  if (isShieldModelId(model.id)) {
    return { allowed: true };
  }

  const resolvedModelId = resolveModelId(model.id);
  const config = resolvedModelId
    ? getLLMConfig({ modelId: resolvedModelId })
    : undefined;
  if (config?.alwaysAllowed) {
    return { allowed: true };
  }

  // parseModelPolicy canonicalized the policy lists, so the candidate must be
  // compared under the same identity. A hidden variant is judged as the base
  // model it inherits policy from, since admins can only name the base.
  const candidateModelId: string =
    config?.inheritsPolicyFrom ?? resolvedModelId ?? model.id;
  const isCandidate = (modelId: string): boolean =>
    modelId === candidateModelId;

  if (
    resolved.requireExplicitOptInModelIds?.some(isCandidate) ||
    (!policy && modelRequiresExplicitOptIn(candidateModelId))
  ) {
    return {
      allowed: false,
      reason:
        managedModelBlockedReason ?? MODEL_REQUIRES_EXPLICIT_OPT_IN_REASON,
    };
  }

  if (
    resolved.blockedModelIds?.some(isCandidate) ||
    (resolved.kind === 'allowlist' &&
      !resolved.allowedModelIds.some(isCandidate))
  ) {
    return {
      allowed: false,
      reason: managedModelBlockedReason ?? MODEL_DISABLED_BY_ADMIN_REASON,
    };
  }

  return { allowed: true };
}

/**
 * Whether organization policy lets a customer's own provider (an API key or a
 * connected plan) offer one built-in model. The Factory-managed allowlist does
 * not apply to a provider the customer pays for; the blocklist and opt-in
 * rules do.
 */
export function isProviderBaseModelAllowed(
  baseModelId: string,
  policy: Readonly<NonNullable<ModelAccessOptions['policy']>> | undefined
): boolean {
  return validateModelAccess({
    model: { id: baseModelId, isCustom: false },
    policy: { ...policy, allowAllFactoryModels: true, allowedModelIds: [] },
  }).allowed;
}

/** Shared prerequisites for admin drafts and authoritative settings writes. */
export function getFactoryRouterPolicyIssues(
  policy: ModelAccessOptions['policy']
) {
  const resolved = parseModelPolicy(policy);
  const errors: (
    | 'requireByokNeedsAllowByok'
    | 'requireByokNeedsCustomModels'
  )[] = [];
  if (resolved.factoryRouterByokOnly === true) {
    if (resolved.allowFactoryRouterByok !== true) {
      errors.push('requireByokNeedsAllowByok');
    }
    if (!resolved.allowCustomModels) {
      errors.push('requireByokNeedsCustomModels');
    }
  }
  return errors;
}

/**
 * The one definition of BYOK-only enforcement: the org policy serves no
 * Factory-managed model. An allow list that names routers only counts when
 * `factoryRouterByokOnly` is on: with it off, Auto still runs on a managed
 * classifier, so those calls are legitimate managed inference. An empty allow
 * list names no model at all.
 */
export function isByokOnlyPolicy(
  policy: Parameters<typeof parseModelPolicy>[0]
): boolean {
  const resolved = parseModelPolicy(policy);
  return (
    resolved.kind === 'allowlist' &&
    resolved.allowedModelIds.every(isRouterModel) &&
    (resolved.allowedModelIds.length === 0 ||
      resolved.factoryRouterByokOnly === true)
  );
}

interface ByokCandidateOptions {
  customModels: CustomModel[];
  policy: ModelPolicy;
  environment?: Record<string, string | undefined>;
}

function findEligibleCustomModelId(
  modelId: string,
  { customModels, policy, environment }: ByokCandidateOptions
): string | undefined {
  const customModel = findConfiguredCustomModel(modelId, customModels);
  return customModel &&
    validateModelAccess({
      model: { id: customModel.id, isCustom: true, customModel },
      policy,
      environment,
    }).allowed
    ? modelId
    : undefined;
}

/**
 * Rollout warning for a path that sends content to Factory-managed inference
 * without going through the sender check, so BYOK-only enforcement does not
 * cover it. Logs once per `scope` (organization or session), `operation` and
 * optional route and model.
 */
export function warnByokOnlyUnenforced({
  policy,
  scope,
  ...warning
}: {
  policy: Parameters<typeof parseModelPolicy>[0];
  operation: LLMOperation;
  scope: string;
  modelId?: string;
  orgId?: string;
  path?: string;
  subtype?: LLMMessageCallType;
}): void {
  if (!isByokOnlyPolicy(policy)) return;
  logWarnOnce(
    `byok-only-unenforced:${scope}:${warning.operation}:${warning.path ?? ''}:${warning.modelId ?? ''}`,
    '[LLM] BYOK-only policy would refuse a request',
    {
      ...warning,
      outcome: 'unenforced',
      reason: 'managed model',
      modelId:
        warning.modelId &&
        (isShieldModelId(warning.modelId) || isImageModelId(warning.modelId))
          ? warning.modelId
          : loggableModelRef(warning.modelId),
    }
  );
}

/** Why BYOK-only enforcement cannot use `modelId`, for rollout diagnostics. */
export function getByokOnlyRefusalReason(
  modelId: string,
  customModels: CustomModel[]
): 'managed model' | 'removed custom pin' | 'no eligible custom model' {
  if (!isCustomModelID(modelId)) return 'managed model';
  return findConfiguredCustomModel(modelId, customModels)
    ? 'no eligible custom model'
    : 'removed custom pin';
}

/**
 * Destination for a request that must stay on BYOK: the requested custom model
 * when it is eligible, otherwise nothing. A managed chat model, Shield
 * classification and image generation are refused, never substituted.
 */
export function resolveByokInferenceModel({
  requestedModelId,
  ...options
}: ByokCandidateOptions & {
  requestedModelId: string;
}): string | undefined {
  return findEligibleCustomModelId(requestedModelId, options);
}

/**
 * Model for a session slot under BYOK-only enforcement, or undefined when
 * nothing is eligible. An eligible custom pin is kept; any other pin moves to
 * the first eligible custom model.
 */
export function resolveByokSessionModel({
  pin,
  ...options
}: ByokCandidateOptions & { pin: string }): string | undefined {
  if (findEligibleCustomModelId(pin, options)) return pin;
  return options.customModels
    .map((model) =>
      findEligibleCustomModelId(getCustomModelRequestId(model), options)
    )
    .find((id) => id !== undefined);
}

/**
 * Check whether a model is allowed by the policy.
 * Single source of truth for model filtering.
 */
export function isModelAllowedByPolicy(
  modelId: string,
  modelPolicy: ModelPolicy
): boolean {
  return validateModelAccess({
    model: { id: modelId, isCustom: false },
    policy: modelPolicy,
  }).allowed;
}

/**
 * The image models `generate_image` may drive, in tool preference order: the
 * selectable image models the Factory-managed model policy admits, further
 * narrowed by the legacy `imageGenerationAllowedModelIds` allowlist while
 * orgs still carry it. `modelPolicy` must already be the caller's effective
 * policy (org lists merged with any per-user override). An absent policy
 * admits every model, matching the proxy.
 */
export function getPolicyAllowedImageGenerationModelIds({
  modelPolicy,
  legacyAllowedModelIds,
}: {
  modelPolicy: ModelAccessOptions['policy'];
  legacyAllowedModelIds: readonly string[] | undefined;
}): ImageModelId[] {
  return getAvailableImageGenerationModelIds(legacyAllowedModelIds).filter(
    (modelId) =>
      validateModelAccess({
        model: { id: modelId, isCustom: false },
        policy: modelPolicy,
      }).allowed
  );
}

/**
 * Check a persisted model selection against an effective organization policy.
 * Custom selections use the custom-model toggle; built-in aliases are
 * canonicalized before evaluation; a latest-model alias passes while the policy
 * allows any model it can resolve to, since sessions resolve it against the
 * same policy; internal Shield classifiers are rejected. Unknown legacy strings
 * remain valid so an unrelated settings update does not become a breaking
 * migration.
 */
export function isModelSelectionAllowedByPolicy(
  modelId: string | undefined,
  modelPolicy: ModelPolicy
): boolean {
  if (!modelId) return true;
  if (isCustomModelID(modelId)) {
    return modelPolicy.allowCustomModels !== false;
  }

  if (isShieldModelId(modelId)) return false;
  if (isLatestModelAlias(modelId)) {
    return (
      resolveLatestModelAlias(modelId, (candidate) =>
        isModelAllowedByPolicy(candidate, modelPolicy)
      ) !== undefined
    );
  }
  const resolvedModelId = resolveModelId(modelId);
  if (resolvedModelId === undefined) return true;
  return isModelAllowedByPolicy(resolvedModelId, modelPolicy);
}

function mergeUserPolicy(
  resolved: ResolvedModelPolicy,
  userPolicy: UserModelPolicy
): ResolvedModelPolicy {
  // `resolved` came through parseModelPolicy and is already canonical; the
  // per-user lists are raw stored ids and must meet it under the same identity.
  const userAllowed = new Set(canonicalizeModelIds(userPolicy.allowedModelIds));
  const userBlocked = new Set(canonicalizeModelIds(userPolicy.blockedModelIds));

  // A per-user allow is a pilot grant: it clears the model's pending
  // data-retention opt-in marker so specific users can use that model before
  // the org-wide opt-in is recorded. High-cost opt-ins remain org-admin-only.
  // Requires the opt-in derivation to run on the ORG policy before this merge.
  const orgAdminOnlyOptInModelIds = new Set<string>(
    resolved.requireExplicitOptInModelIds?.filter(
      (id) =>
        getExplicitOptInRequirement(id)?.kind ===
        ModelExplicitOptInRequirementKind.HighCost
    )
  );
  const grantableUserAllowed = new Set(
    [...userAllowed].filter((id) => !orgAdminOnlyOptInModelIds.has(id))
  );
  const filteredRequireOptIn = resolved.requireExplicitOptInModelIds?.filter(
    (id) => !grantableUserAllowed.has(id)
  );
  const requireExplicitOptInModelIds = filteredRequireOptIn?.length
    ? filteredRequireOptIn
    : undefined;

  if (resolved.kind === 'allowlist') {
    // Org allowlist → revoke user blocks → grant user allows.
    // Preserves "blocked by default, per-user allow re-grants" invariant.
    const effectiveAllowed = new Set(resolved.allowedModelIds);
    const effectiveBlocked = new Set(resolved.blockedModelIds ?? []);
    for (const id of userBlocked) effectiveAllowed.delete(id);
    for (const id of grantableUserAllowed) {
      effectiveAllowed.add(id);
      effectiveBlocked.delete(id);
    }
    return {
      ...resolved,
      allowedModelIds: [...effectiveAllowed],
      blockedModelIds: [...effectiveBlocked],
      requireExplicitOptInModelIds,
    };
  }

  if (resolved.kind === 'denylist') {
    // Inverse: start from the org blocklist, grant what the user allows,
    // extend with what the user blocks.
    const effectiveBlocked = new Set(resolved.blockedModelIds);
    for (const id of grantableUserAllowed) effectiveBlocked.delete(id);
    for (const id of userBlocked) effectiveBlocked.add(id);
    return {
      ...resolved,
      blockedModelIds: [...effectiveBlocked],
      requireExplicitOptInModelIds,
    };
  }

  // allow-all: user blocks convert the effective policy into a denylist;
  // user allows are already covered by allow-all so contribute nothing.
  if (userBlocked.size === 0) {
    return { ...resolved, requireExplicitOptInModelIds };
  }
  return {
    kind: 'denylist',
    blockedModelIds: [...userBlocked],
    allowCustomModels: resolved.allowCustomModels,
    allowedBaseUrls: resolved.allowedBaseUrls,
    isFastModelsAllowed: resolved.isFastModelsAllowed,
    requireExplicitOptInModelIds,
    allowFactoryRouterByok: resolved.allowFactoryRouterByok,
    disabledReasoningEfforts: resolved.disabledReasoningEfforts,
  };
}

/**
 * Folds the model overrides of the directory groups a user belongs to into
 * the single layer that sits between the org policy and the user's own
 * override. Access is the OR of those groups: a model any group allows is
 * allowed, and a model stays blocked only when every group with a model
 * override blocks it. Groups without a model override do not take part.
 * Returns undefined when none of the user's groups has a model override.
 */
export function resolveGroupModelPolicy(
  groupOverrides: GroupOverrides | undefined,
  directoryGroups: readonly string[] | undefined
): UserModelPolicy | undefined {
  if (!groupOverrides || !directoryGroups?.length) return undefined;
  const groupPolicies = [...new Set(directoryGroups)].flatMap((groupId) => {
    const modelPolicy = Object.hasOwn(groupOverrides, groupId)
      ? groupOverrides[groupId]?.modelPolicy
      : undefined;
    return modelPolicy ? [modelPolicy] : [];
  });
  if (groupPolicies.length === 0) return undefined;
  const allowed = new Set(
    groupPolicies.flatMap(
      (policy) => canonicalizeModelIds(policy.allowedModelIds) ?? []
    )
  );
  const [firstBlocked, ...otherBlocked] = groupPolicies.map(
    (policy) => new Set(canonicalizeModelIds(policy.blockedModelIds))
  );
  return {
    allowedModelIds: [...allowed],
    blockedModelIds: [...(firstBlocked ?? [])].filter(
      (id) => !allowed.has(id) && otherBlocked.every((ids) => ids.has(id))
    ),
  };
}

/**
 * Resolve effective model policy by applying per-user overrides to org policy.
 * User policy can both grant (override org block) and revoke (override org
 * allow). A user grant can clear a pending data-retention opt-in marker, but
 * never a high-cost marker, so pass an org policy that already went through
 * `applyExplicitModelOptInRequirements` when opt-in models are in play.
 */
export function resolveEffectiveModelPolicy(
  orgPolicy: ModelPolicy,
  userPolicy: UserModelPolicy | undefined
): ModelPolicy {
  if (!userPolicy) return orgPolicy;
  return serializeModelPolicy(
    mergeUserPolicy(parseModelPolicy(orgPolicy), userPolicy)
  );
}

type RouterByokCustomModelFields = Pick<
  CustomModel,
  'baseUrl' | 'bedrock' | 'model'
> &
  Partial<Pick<CustomModel, 'id' | 'provider' | 'baseModelId' | 'useInRouter'>>;

// Lenient @factory/common/settings ModelPolicy shape, like parseModelPolicy:
// wire policies may omit allowCustomModels, so eligibility inputs must admit
// the tri-state and normalize explicitly rather than hide it behind the
// strict policy type.
type LenientModelPolicy = Omit<ModelPolicy, 'allowCustomModels'> & {
  allowCustomModels?: boolean;
};

/**
 * Single source of truth for "this custom model is an eligible Factory
 * Router BYOK mapping for `baseModelId`": opted in via `useInRouter`,
 * policy-admitted (custom models on, BYOK routing on, base URL allowlist),
 * scanning in the caller's stable order past ineligible entries.
 * `environment` only affects Bedrock entries, whose policy URL is derived
 * from config/env region; callers without process env (frontend) omit it,
 * so those entries fail an allowlist check closed there.
 */
export function findEligibleRouterByokModel<
  T extends RouterByokCustomModelFields,
>({
  baseModelId,
  modelPolicy,
  customModels,
  environment,
}: {
  baseModelId: ModelID;
  modelPolicy: Pick<
    LenientModelPolicy,
    'allowCustomModels' | 'allowFactoryRouterByok' | 'allowedBaseUrls'
  >;
  customModels: readonly T[];
  environment?: Record<string, string | undefined>;
}): T | undefined {
  const allowCustomModels = modelPolicy.allowCustomModels ?? true;
  if (!allowCustomModels) return undefined;
  if (modelPolicy.allowFactoryRouterByok !== true) return undefined;
  const allowedBaseUrls = modelPolicy.allowedBaseUrls;
  for (const model of customModels) {
    if (model.useInRouter !== true || model.baseModelId !== baseModelId) {
      continue;
    }
    if (allowedBaseUrls && allowedBaseUrls.length > 0) {
      const baseUrl = getCustomModelPolicyBaseUrl(model, environment);
      if (
        typeof baseUrl !== 'string' ||
        !isCustomModelBaseUrlAllowed(baseUrl, allowedBaseUrls)
      ) {
        continue;
      }
    }
    return model;
  }
  return undefined;
}

/**
 * Configured-pool view of {@link FACTORY_ROUTER_CANDIDATE_MODEL_IDS}: unknown
 * ids drop, fast ids normalize to their base model, fallback ids canonicalize
 * to their owning slot, and an empty or fully invalid pool falls back to the
 * compiled default. Mirrors how CLI
 * dispatch resolves the deprecated `factory_router_candidates` dynamic config
 * (`resolveRouterCandidates` + `resolveRouterCandidateSlots`), so the
 * enterprise coverage surface reports the pool the router actually serves.
 */
function resolveFactoryRouterConfiguredCandidateIds(
  candidateModelIds: readonly string[] | undefined
): readonly BuiltInModelID[] {
  if (!candidateModelIds || candidateModelIds.length === 0) {
    return FACTORY_ROUTER_CANDIDATE_MODEL_IDS;
  }
  const seenSlots = new Set<BuiltInModelID>();
  const slotHeads: BuiltInModelID[] = [];
  for (const modelId of candidateModelIds) {
    const resolvedModelId = parseBuiltInModelID(resolveModelId(modelId));
    if (resolvedModelId === undefined) continue;
    const baseModelId =
      parseBuiltInModelID(getBaseVariant(resolvedModelId)) ?? resolvedModelId;
    const slotHead = getFactoryRouterCandidateSlotHead(baseModelId);
    if (!seenSlots.has(slotHead)) {
      seenSlots.add(slotHead);
      slotHeads.push(slotHead);
    }
  }
  return slotHeads.length > 0 ? slotHeads : FACTORY_ROUTER_CANDIDATE_MODEL_IDS;
}

interface FactoryRouterSlotServing<T> {
  /** The slot member Auto Model dispatches for the candidate. */
  modelId: BuiltInModelID;
  /** The custom model that serves it, when that member is BYOK-mapped. */
  byokModel?: T;
}

interface FactoryRouterServingInput<T extends RouterByokCustomModelFields> {
  modelPolicy: LenientModelPolicy | undefined;
  customModels: readonly T[];
  /**
   * Feature-flag and region availability of a built-in model, independent of
   * org policy. A rollout-gated slot head must not count as Factory-managed
   * while the runtime cannot serve it.
   */
  isModelAvailable: (modelId: ModelID) => boolean;
  /** The organization custom model a `custom:...` candidate key names. */
  findCustomModel: (modelId: CustomModelID) => T | undefined;
  environment?: Record<string, string | undefined>;
  airgapEnabled?: boolean;
}

/**
 * Where Auto Model candidates run under a policy: mapping eligibility is
 * shared with the CLI via `findEligibleRouterByokModel`, and the built-in arm
 * mirrors the CLI's `isModelAllowed` (flag/region availability plus org
 * policy) and must stay in sync with it. `resolveSlot` mirrors CLI dispatch
 * (`resolveRouterCandidateSlots` + `isFactoryRouterCandidateAllowed`): a
 * BYOK-mapped member is routable even when its built-in is blocked, and
 * `undefined` means the candidate cannot run at all.
 * `isCustomCandidateAllowed` mirrors the CLI's custom arm of
 * `isFactoryRouterCandidateAllowed`: Auto Model may use the organization's
 * endpoints (`allowFactoryRouterByok`) and `validateModelAccess` admits the
 * custom model. `customModelAccessAllowed` is the Model Access half alone,
 * for editors that show the endpoints switch being off as its own state.
 */
export function createFactoryRouterServing<
  T extends RouterByokCustomModelFields,
>({
  modelPolicy,
  customModels,
  isModelAvailable,
  findCustomModel,
  environment,
  airgapEnabled = false,
}: FactoryRouterServingInput<T>) {
  const policy: ModelPolicy = {
    ...modelPolicy,
    allowCustomModels: modelPolicy?.allowCustomModels ?? true,
  };
  // Mirrors the CLI's enforced predicate deliberately WITHOUT requiring
  // `allowFactoryRouterByok`: the contradiction (toggle on, BYOK off) must
  // report Unavailable, matching runtime, and is flagged by validation.
  const byokOnlyEnforced =
    policy.factoryRouterByokOnly === true || airgapEnabled;

  const findByokModel = (baseModelId: ModelID): T | undefined =>
    findEligibleRouterByokModel({
      baseModelId,
      modelPolicy: policy,
      customModels,
      environment,
    });
  const hasEligibleByokMapping = (baseModelId: ModelID): boolean =>
    findByokModel(baseModelId) !== undefined;
  const builtInAllowed = (modelId: ModelID): boolean =>
    !byokOnlyEnforced &&
    isModelAvailable(modelId) &&
    isModelAllowedByPolicy(modelId, policy);
  const resolveSlot = (
    slotModelId: BuiltInModelID
  ): FactoryRouterSlotServing<T> | undefined => {
    const served = resolveFactoryRouterCandidateSlot(
      getFactoryRouterCandidateSlot(slotModelId),
      {
        hasByokMapping: hasEligibleByokMapping,
        isAllowed: (member) =>
          builtInAllowed(member) || hasEligibleByokMapping(member),
      }
    );
    if (served === undefined) return undefined;
    const byokModel = findByokModel(served);
    return byokModel === undefined
      ? { modelId: served }
      : { modelId: served, byokModel };
  };
  const customModelAccessAllowed = (modelId: CustomModelID): boolean => {
    const customModel = findCustomModel(modelId);
    return (
      customModel !== undefined &&
      validateModelAccess({
        model: { id: modelId, isCustom: true, customModel },
        policy,
        environment,
      }).allowed
    );
  };
  const isCustomCandidateAllowed = (modelId: CustomModelID): boolean =>
    policy.allowFactoryRouterByok === true && customModelAccessAllowed(modelId);
  const getMappedModelId = (
    modelId: BuiltInModelID
  ): CustomModelID | undefined => {
    const model = findEligibleRouterByokModel({
      baseModelId: modelId,
      modelPolicy: policy,
      customModels: customModels.filter(
        (entry) => entry.id !== undefined && isCustomModelID(entry.id)
      ),
      environment,
    });
    return model?.id && isCustomModelID(model.id) ? model.id : undefined;
  };
  const resolveGenerationModel = (modelId: ConcreteModelID): ConcreteModelID =>
    isCustomModelID(modelId) ? modelId : (getMappedModelId(modelId) ?? modelId);
  const getCandidateAccess = (modelId: string): ModelAccessDecision => {
    if (isCustomModelID(modelId)) {
      if (policy.allowFactoryRouterByok !== true) {
        return { allowed: false, reason: CUSTOM_MODELS_BLOCKED_MESSAGE };
      }
      const customModel = findCustomModel(modelId);
      if (customModel === undefined) {
        return { allowed: false, reason: MODEL_DISABLED_BY_ADMIN_REASON };
      }
      return validateModelAccess({
        model: { id: modelId, customModel },
        policy,
        environment,
      });
    }
    const candidate = parseBuiltInModelID(modelId);
    if (
      candidate !== undefined &&
      (getMappedModelId(candidate) !== undefined || builtInAllowed(candidate))
    ) {
      return { allowed: true };
    }
    return { allowed: false, reason: MODEL_DISABLED_BY_ADMIN_REASON };
  };
  const isPoolEntryAllowed = (modelId: ConcreteModelID): boolean =>
    !isCustomModelID(modelId) || getCandidateAccess(modelId).allowed;
  const resolveClassifierModel = () => {
    for (const modelId of FACTORY_ROUTER_CLASSIFIER_MODEL_PREFERENCE) {
      const mapped = getMappedModelId(modelId);
      if (mapped !== undefined) {
        return {
          modelId: mapped,
          telemetrySource: `${modelId}:byok` as const,
        };
      }
    }
    const modelId =
      FACTORY_ROUTER_CLASSIFIER_MODEL_PREFERENCE.find(builtInAllowed);
    return modelId === undefined
      ? undefined
      : { modelId, telemetrySource: modelId };
  };
  return {
    builtInAllowed,
    hasEligibleByokMapping,
    resolveSlot,
    customModelAccessAllowed,
    isCustomCandidateAllowed,
    getMappedModelId,
    getCandidateAccess,
    isPoolEntryAllowed,
    resolveGenerationModel,
    resolveClassifierModel,
  };
}

/**
 * Aggregate execution-surface report for Auto Model; never names which
 * models are in the pool. Serving semantics come from
 * {@link createFactoryRouterServing}.
 */
export function computeFactoryRouterInferenceCoverage({
  modelPolicy,
  customModels,
  environment,
  airgapEnabled,
  candidateModelIds,
  organizationCandidates,
  isModelAvailable,
  findCustomModel,
}: FactoryRouterServingInput<RouterByokCustomModelFields> & {
  /**
   * Ordered `factory_router_candidates` dynamic-config pool, when the
   * deprecated config supplies one. See
   * {@link resolveFactoryRouterConfiguredCandidateIds} for resolution semantics.
   */
  candidateModelIds?: readonly string[];
  /**
   * The organization's Auto Model candidate overrides, when routing honors
   * them: models turned off leave the pool and added models join it, exactly
   * as `resolveAutoModelCandidates` decides for the CLI. An enabled custom
   * model candidate always runs on its own endpoint.
   */
  organizationCandidates?: FactoryRouterCandidates;
}): FactoryRouterInferenceCoverage {
  const {
    builtInAllowed,
    hasEligibleByokMapping,
    resolveSlot,
    isCustomCandidateAllowed,
  } = createFactoryRouterServing({
    modelPolicy,
    customModels,
    isModelAvailable,
    findCustomModel,
    environment,
    airgapEnabled,
  });

  const poolModelIds =
    resolveFactoryRouterConfiguredCandidateIds(candidateModelIds);
  const resolved =
    organizationCandidates === undefined
      ? undefined
      : resolveAutoModelCandidates({
          poolModelIds,
          organizationCandidates,
          findCustomModel,
          // Built-in policy is applied through `resolveSlot` below, per
          // served member; a custom candidate is judged by its own id here.
          isModelAllowed: (modelId) =>
            !isCustomModelID(modelId) || isCustomCandidateAllowed(modelId),
        });
  const candidateIds: readonly ConcreteModelID[] =
    resolved === undefined
      ? poolModelIds
      : resolved
          .filter((candidate) => candidate.enabled)
          .map((candidate) => candidate.modelId);
  const servedSlots = candidateIds.flatMap((modelId) => {
    if (isCustomModelID(modelId)) return [];
    const served = resolveSlot(modelId);
    return served === undefined ? [] : [served];
  });
  const servedCandidateIds = servedSlots.map((served) => served.modelId);
  const customCandidateCount =
    resolved === undefined
      ? 0
      : getIndependentCustomCandidates(
          resolved,
          servedSlots.map((served) => served.byokModel?.id)
        ).length;
  const eligibleCandidateCount =
    servedCandidateIds.length + customCandidateCount;
  if (eligibleCandidateCount === 0) {
    return FactoryRouterInferenceCoverage.Unavailable;
  }

  // Mapped candidates always swap to the BYOK equivalent at generation time.
  const factoryGenerationReachable = servedCandidateIds.some(
    (modelId) => builtInAllowed(modelId) && !hasEligibleByokMapping(modelId)
  );

  // Single-candidate pools skip classification, so classifier-only mappings
  // contribute nothing there.
  const classifierViaByok =
    eligibleCandidateCount > 1 &&
    FACTORY_ROUTER_CLASSIFIER_MODEL_PREFERENCE.some(hasEligibleByokMapping);
  const classifierViaFactory =
    eligibleCandidateCount > 1 &&
    !classifierViaByok &&
    FACTORY_ROUTER_CLASSIFIER_MODEL_PREFERENCE.some(builtInAllowed);

  const factoryReachable = factoryGenerationReachable || classifierViaFactory;
  const anyByokInUse =
    classifierViaByok ||
    customCandidateCount > 0 ||
    servedCandidateIds.some(hasEligibleByokMapping);

  if (!factoryReachable) return FactoryRouterInferenceCoverage.FullyByok;
  return anyByokInUse
    ? FactoryRouterInferenceCoverage.Mixed
    : FactoryRouterInferenceCoverage.FactoryManaged;
}
