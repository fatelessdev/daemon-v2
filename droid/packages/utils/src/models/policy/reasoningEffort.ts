import { PROXY_REASONING_EFFORT_POLICY_CODE } from '@factory/common/api/llm-proxy';
import {
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';

import { getFastModelIds, getModel, getStandardTierModelId } from '../../llm';
import { ModelApiEndpoint } from '../../llm/enums';
import { resolveCustomModelReasoningEffort } from '../../llm/providers/reasoning';
import { canonicalizeDisabledReasoningEfforts } from '../../policy';
import { RANKABLE_REASONING_EFFORTS } from '../constants';
import {
  getProxyReadReasoningEfforts,
  resolveRegistryModelId,
} from './proxyReasoningEffort';

import type {
  ModelReasoningEffortSupport,
  ReasoningEffortDelegationDefaults,
  ReasoningEffortPolicyIssue,
  ReasoningEffortRules,
  ReasoningEffortSessionDefaults,
} from '../types';
import type { ProxyReasoningEffortPolicyRejectionBody } from '@factory/common/api/llm-proxy';

// Keyed by the stored rules object, which callers replace rather than mutate.
const canonicalRulesByStoredRules = new WeakMap<
  NonNullable<ReasoningEffortRules['disabledReasoningEfforts']>,
  Record<string, ReasoningEffort[]> | undefined
>();

function getCanonicalRules(
  rules: ReasoningEffortRules['disabledReasoningEfforts'] | null | undefined
): Record<string, ReasoningEffort[]> | undefined {
  if (rules == null) return undefined;
  if (!canonicalRulesByStoredRules.has(rules)) {
    canonicalRulesByStoredRules.set(
      rules,
      canonicalizeDisabledReasoningEfforts(rules)
    );
  }
  return canonicalRulesByStoredRules.get(rules);
}

/**
 * Whether the organization's per-model reasoning level rules apply. A
 * customer-hosted deployment cannot reach the rollout flag, so the rules
 * always apply there; everywhere else the OrgReasoningEffortPolicy flag
 * decides.
 */
export function isReasoningEffortPolicyEnabled({
  flagEnabled,
  customerHosted,
}: {
  flagEnabled: boolean;
  customerHosted: boolean;
}): boolean {
  return flagEnabled || customerHosted;
}

export function isRankableReasoningEffort(effort: ReasoningEffort): boolean {
  return RANKABLE_REASONING_EFFORTS.includes(effort);
}

/** The rankable levels among `supported`, weakest first. */
export function getRankableReasoningEfforts(
  supported: readonly ReasoningEffort[]
): ReasoningEffort[] {
  return RANKABLE_REASONING_EFFORTS.filter((effort) =>
    supported.includes(effort)
  );
}

/**
 * The rule keys that apply to a model: its registry id and, for a Fast or
 * hidden variant, the model it inherits policy from, since admins set the
 * rule there. An id outside the registry applies only to itself.
 */
export function getReasoningEffortRuleModelIds(modelId: string): string[] {
  const resolvedModelId = resolveRegistryModelId(modelId);
  if (resolvedModelId === undefined) return [modelId];
  return [
    ...new Set([resolvedModelId, getStandardTierModelId(resolvedModelId)]),
  ];
}

/** Whether any model has at least one disabled level. */
export function hasReasoningEffortRules(
  policy: ReasoningEffortRules | null | undefined
): boolean {
  return getCanonicalRules(policy?.disabledReasoningEfforts) !== undefined;
}

/**
 * The levels the stored rules name for one model, weakest first, for editing
 * rules only (the admin rule toggles). Whether a level may run is decided by
 * `getEffectiveDisabledReasoningEfforts`. A fast or hidden variant also takes
 * the rule of the model it inherits policy from, since admins set the rule on
 * that model. Unrankable entries in a stored rule are ignored.
 */
export function getRuleDisabledReasoningEfforts(
  policy: ReasoningEffortRules | null | undefined,
  modelId: string
): ReasoningEffort[] {
  const rules = getCanonicalRules(policy?.disabledReasoningEfforts);
  if (!rules) return [];
  const disabled = new Set(
    getReasoningEffortRuleModelIds(modelId).flatMap((id) =>
      Object.hasOwn(rules, id) ? rules[id] : []
    )
  );
  return RANKABLE_REASONING_EFFORTS.filter((effort) => disabled.has(effort));
}

/**
 * The other supported levels of a model that the proxy reads as `effort` on
 * any of its providers (on Gemini 3.6 Flash, Medium is sent as HIGH). Empty
 * when every level is read as itself.
 */
export function getReasoningEffortsSentAs(
  modelId: string,
  effort: ReasoningEffort
): ReasoningEffort[] {
  const resolvedModelId = resolveRegistryModelId(modelId);
  if (resolvedModelId === undefined) return [];
  return getRankableReasoningEfforts(
    getModel(resolvedModelId).reasoningEffort.supported
  ).filter(
    (level) =>
      level !== effort &&
      getProxyReadReasoningEfforts(resolvedModelId, level).includes(effort)
  );
}

/**
 * The rankable levels the proxy reads a model's Off request as on some
 * provider (DeepSeek V4.1 Flash on Baseten sends Off as `low`). Off is never
 * disabled, so the proxies let these read levels through and the client
 * enforces them.
 */
export function getReasoningEffortsOffIsSentAs(
  modelId: string
): ReasoningEffort[] {
  const resolvedModelId = resolveRegistryModelId(modelId);
  if (resolvedModelId === undefined) return [];
  const { supported } = getModel(resolvedModelId).reasoningEffort;
  if (!supported.includes(ReasoningEffort.Off)) return [];
  return getProxyReadReasoningEfforts(
    resolvedModelId,
    ReasoningEffort.Off
  ).filter(isRankableReasoningEffort);
}

// The rule's levels plus every level sent on the wire as one of them, since
// the proxy refuses the level it reads back.
function getWidenedDisabledReasoningEfforts(
  policy: ReasoningEffortRules | null | undefined,
  modelId: string
): ReasoningEffort[] {
  const disabled = getRuleDisabledReasoningEfforts(policy, modelId);
  const widened = new Set([
    ...disabled,
    ...disabled.flatMap((effort) => getReasoningEffortsSentAs(modelId, effort)),
  ]);
  return RANKABLE_REASONING_EFFORTS.filter((effort) => widened.has(effort));
}

// Whether the rule, read for one model, leaves that model no rankable level.
function disablesEveryRankableLevel(
  policy: ReasoningEffortRules | null | undefined,
  modelId: string
): boolean {
  const widened = getWidenedDisabledReasoningEfforts(policy, modelId);
  const resolvedModelId = resolveRegistryModelId(modelId);
  if (widened.length === 0 || resolvedModelId === undefined) return false;
  return getRankableReasoningEfforts(
    getModel(resolvedModelId).reasoningEffort.supported
  ).every((effort) => widened.includes(effort));
}

/**
 * The rule that `getEffectiveDisabledReasoningEfforts` ignores for one model
 * because it disables every rankable level the model supports, or undefined
 * when the model's rule is honoured or absent.
 */
export function getIgnoredReasoningEffortRule(
  policy: ReasoningEffortRules | null | undefined,
  modelId: string
):
  | { disabledLevels: ReasoningEffort[]; supportedLevels: ReasoningEffort[] }
  | undefined {
  const resolvedModelId = resolveRegistryModelId(modelId);
  if (
    resolvedModelId === undefined ||
    !disablesEveryRankableLevel(policy, modelId)
  ) {
    return undefined;
  }
  return {
    disabledLevels: getWidenedDisabledReasoningEfforts(policy, modelId),
    supportedLevels: getRankableReasoningEfforts(
      getModel(resolvedModelId).reasoningEffort.supported
    ),
  };
}
/**
 * The levels that may not run on one model, weakest first: the rule's levels
 * plus, on Gemini, every level sent on the wire as a disabled one. Clients,
 * the proxies, the save-time default check and the admin default picker all
 * use this set.
 *
 * A policy that disables every rankable level the model supports cannot be
 * honoured, so the model is then treated as unrestricted. Off and None are
 * not counted: they are modes, not levels an admin chose to leave, so a model
 * that has one runs at its saved level rather than silently losing thinking.
 * This is the same test the save check applies (`allLevelsDisabled`); saving
 * rejects such a policy, but a registry change after the save or a base model
 * and Fast-variant rule pair can still produce one. A policy that combines
 * the org rule with other sources must come from
 * `combineReasoningEffortRules`, so the other sources cannot reach this state
 * and switch the org rule off.
 */
export function getEffectiveDisabledReasoningEfforts(
  policy: ReasoningEffortRules | null | undefined,
  modelId: string
): ReasoningEffort[] {
  return disablesEveryRankableLevel(policy, modelId)
    ? []
    : getWidenedDisabledReasoningEfforts(policy, modelId);
}

/**
 * Combines the org rule (`primary`) with rules from other sources (`extra`),
 * such as user or project settings layers, which may add disabled levels but
 * never switch the org rule off. Per model key: the union of both, unless it
 * disables every rankable level of that model; then the org rule alone when
 * it is a rule that can be honoured, so every extra level for that model is
 * dropped; otherwise the extra rule alone. Read the result with
 * `getEffectiveDisabledReasoningEfforts`.
 */
export function combineReasoningEffortRules(
  primary: ReasoningEffortRules | null | undefined,
  extra: ReasoningEffortRules | null | undefined
): Record<string, ReasoningEffort[]> | undefined {
  const primaryRules = getCanonicalRules(primary?.disabledReasoningEfforts);
  const extraRules = getCanonicalRules(extra?.disabledReasoningEfforts);
  const ruleFor = (
    rules: Record<string, ReasoningEffort[]> | undefined,
    modelId: string
  ): ReasoningEffort[] =>
    (rules && Object.hasOwn(rules, modelId) ? rules[modelId] : undefined) ?? [];
  const coversModel = (modelId: string, levels: ReasoningEffort[]) =>
    disablesEveryRankableLevel(
      { disabledReasoningEfforts: { [modelId]: levels } },
      modelId
    );
  const modelIds = new Set([
    ...Object.keys(primaryRules ?? {}),
    ...Object.keys(extraRules ?? {}),
  ]);
  return canonicalizeDisabledReasoningEfforts(
    Object.fromEntries(
      [...modelIds].map((modelId) => {
        const org = ruleFor(primaryRules, modelId);
        const local = ruleFor(extraRules, modelId);
        const union = [...new Set([...org, ...local])];
        if (!coversModel(modelId, union)) return [modelId, union];
        if (org.length > 0 && !coversModel(modelId, org)) return [modelId, org];
        return [modelId, local];
      })
    )
  );
}

/**
 * The reasoning level to use when `requested` may be disabled by the
 * organization.
 *
 * A supported level that is not disabled is used as is. A disabled level steps
 * down to the strongest allowed level below it, or, when nothing is allowed
 * below, up to the weakest allowed level above it. A level the model does not
 * support (and an absent request) becomes the model default, which goes
 * through the same rule so a disabled default is never returned.
 *
 * `getEffectiveDisabledReasoningEfforts` never returns a set that disables
 * every rankable level of its model. A caller that passes such a list
 * directly gets a supported unrankable mode if the model has one, and
 * otherwise the model default.
 */
export function resolveAllowedReasoningEffort(
  model: ModelReasoningEffortSupport,
  requested: ReasoningEffort | undefined,
  disabledLevels: readonly ReasoningEffort[] | undefined
): ReasoningEffort {
  const disabled = new Set(
    (disabledLevels ?? []).filter(isRankableReasoningEffort)
  );
  const allowedLevels = RANKABLE_REASONING_EFFORTS.filter(
    (effort) => model.supported.includes(effort) && !disabled.has(effort)
  );
  const rank = (effort: ReasoningEffort): number =>
    RANKABLE_REASONING_EFFORTS.indexOf(effort);
  const resolve = (effort: ReasoningEffort): ReasoningEffort | undefined => {
    if (!disabled.has(effort)) {
      return model.supported.includes(effort) ? effort : undefined;
    }
    return (
      allowedLevels.filter((level) => rank(level) < rank(effort)).at(-1) ??
      allowedLevels.find((level) => rank(level) > rank(effort))
    );
  };
  return (
    (requested === undefined ? undefined : resolve(requested)) ??
    resolve(model.default) ??
    model.supported.find((effort) => !isRankableReasoningEffort(effort)) ??
    model.default
  );
}

/**
 * The level after `current` in `cycle`, wrapping around and passing over
 * `disabled` levels. A `current` outside the cycle starts from its first
 * entry. Undefined when no level other than `current` can be chosen.
 */
export function nextEnabledInCycle(
  cycle: readonly ReasoningEffort[],
  current: ReasoningEffort,
  disabled: readonly ReasoningEffort[] = []
): ReasoningEffort | undefined {
  const start = cycle.indexOf(current);
  for (let step = 1; step <= cycle.length; step++) {
    const candidate = cycle[(start + step) % cycle.length];
    if (candidate === undefined || candidate === current) return undefined;
    if (!disabled.includes(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Mark on a model row the given disabled levels it supports. The row's
 * `defaultReasoningEffort` stays the model's own default: a rule is a
 * permission, so the allowed level is resolved where it is shown or sent
 * (`clampReasoningEffortForConfig`), never stored on the row. Returns the
 * same row when it supports none of the levels.
 */
export function applyDisabledReasoningEffortsToRow<
  Row extends {
    supportedReasoningEfforts: ReasoningEffort[];
    disabledReasoningEfforts?: ReasoningEffort[];
  },
>(row: Row, disabledEfforts: readonly ReasoningEffort[]): Row {
  const disabledReasoningEfforts = row.supportedReasoningEfforts.filter(
    (effort) => disabledEfforts.includes(effort)
  );
  if (disabledReasoningEfforts.length === 0) return row;
  return { ...row, disabledReasoningEfforts };
}

/**
 * The level to show or send for a model row: `effort` is the user's saved
 * level, or undefined when none is saved, which yields the allowed default.
 * Never save the result as the user's level; lifting the rule must restore
 * what was saved.
 *
 * Without `disabledReasoningEfforts` this is the capability clamp: a
 * supported level is kept and anything else becomes the model default. That
 * result may be saved (for example when the user switches to a model that
 * lacks their level), since it depends on the model alone, not on a rule.
 * On a custom model whose provider caps its levels, a level above the cap
 * steps down to the highest level the row offers, as its requests do.
 */
export function clampReasoningEffortForConfig(
  config: {
    supportedReasoningEfforts: readonly ReasoningEffort[];
    defaultReasoningEffort: ReasoningEffort;
    disabledReasoningEfforts?: readonly ReasoningEffort[];
    isCustom?: boolean;
    modelProvider?: ModelProvider;
  },
  effort: ReasoningEffort | undefined
): ReasoningEffort {
  const supported = config.supportedReasoningEfforts;
  return resolveAllowedReasoningEffort(
    { supported, default: config.defaultReasoningEffort },
    config.isCustom && effort !== undefined && !supported.includes(effort)
      ? resolveCustomModelReasoningEffort({
          provider: config.modelProvider,
          reasoningEffort: effort,
          supported,
          // The row lists only levels it is sent at, so its top is the cap.
          configured: getRankableReasoningEfforts(supported).at(-1),
        })
      : effort,
    config.disabledReasoningEfforts
  );
}

/**
 * What stops a reasoning level restriction from being saved: a rule for an
 * unknown model, a level its model does not offer (the unrankable modes
 * included), a model left with no level, or an org session default that
 * selects a level disabled for its own model. Empty when the policy is valid.
 *
 * With `delegationDefaults`, a mission worker or subagent tier default whose
 * level is disabled for the model it names adds a
 * `delegationDefaultLevelDisabled` warning. The server does not pass them:
 * those defaults are stepped down at run time, so they never block a save.
 * A default that names no model of its own is not checked.
 */
export function getReasoningEffortPolicyIssues(
  policy: ReasoningEffortRules | null | undefined,
  sessionDefaults?: ReasoningEffortSessionDefaults,
  delegationDefaults?: ReasoningEffortDelegationDefaults
): ReasoningEffortPolicyIssue[] {
  const issues: ReasoningEffortPolicyIssue[] = [];
  // An empty rule disables nothing, so it is never an issue.
  const rules = Object.entries(policy?.disabledReasoningEfforts ?? {}).filter(
    ([, efforts]) => efforts.length > 0
  );
  for (const [modelId, efforts] of rules) {
    const resolvedModelId = resolveRegistryModelId(modelId);
    if (resolvedModelId === undefined) {
      issues.push({ kind: 'unknownModel', modelId });
      continue;
    }
    const supportedLevels = getRankableReasoningEfforts(
      getModel(resolvedModelId).reasoningEffort.supported
    );
    const unsupported = efforts.filter(
      (effort) => !supportedLevels.includes(effort)
    );
    for (const effort of unsupported) {
      issues.push({
        kind: 'unsupportedLevel',
        modelId: resolvedModelId,
        effort,
      });
    }
  }
  // A fast variant takes its base model's rule as well as its own, so the
  // check runs on each model's combined set, not on one rule key's list.
  const keyedModelIds = new Set(
    rules.flatMap(([modelId]) => resolveRegistryModelId(modelId) ?? [])
  );
  const checkedModelIds = new Set([
    ...keyedModelIds,
    ...getFastModelIds().filter((modelId) =>
      keyedModelIds.has(getStandardTierModelId(modelId))
    ),
  ]);
  for (const modelId of checkedModelIds) {
    if (
      issues.some(
        (issue) =>
          issue.kind === 'unsupportedLevel' && issue.modelId === modelId
      )
    ) {
      continue;
    }
    const disabled = getWidenedDisabledReasoningEfforts(policy, modelId);
    const supportedLevels = getRankableReasoningEfforts(
      getModel(modelId).reasoningEffort.supported
    );
    if (
      supportedLevels.length > 0 &&
      supportedLevels.every((effort) => disabled.includes(effort))
    ) {
      issues.push({ kind: 'allLevelsDisabled', modelId });
    }
  }
  const defaults = [
    {
      setting: 'reasoningEffort' as const,
      model: sessionDefaults?.model,
      effort: sessionDefaults?.reasoningEffort,
    },
    {
      setting: 'specModeReasoningEffort' as const,
      // Spec mode runs on the primary model when it names none of its own.
      model: sessionDefaults?.specModeModel ?? sessionDefaults?.model,
      effort: sessionDefaults?.specModeReasoningEffort,
    },
  ];
  for (const { setting, model, effort } of defaults) {
    if (
      model !== undefined &&
      effort !== undefined &&
      getEffectiveDisabledReasoningEfforts(policy, model).includes(effort)
    ) {
      issues.push({ kind: 'defaultLevelDisabled', setting });
    }
  }
  const mission = delegationDefaults?.missionModelSettings;
  const subagent = delegationDefaults?.subagentModelSettings;
  const delegation: {
    setting: Extract<
      ReasoningEffortPolicyIssue,
      { kind: 'delegationDefaultLevelDisabled' }
    >['setting'];
    model: string | undefined;
    effort: ReasoningEffort | undefined;
  }[] = [
    {
      setting: 'missionModelSettings.workerReasoningEffort',
      model: mission?.workerModel,
      effort: mission?.workerReasoningEffort,
    },
    {
      setting: 'missionModelSettings.validationWorkerReasoningEffort',
      model: mission?.validationWorkerModel,
      effort: mission?.validationWorkerReasoningEffort,
    },
    {
      setting: 'subagentModelSettings.lightReasoningEffort',
      model: subagent?.lightModel,
      effort: subagent?.lightReasoningEffort,
    },
    {
      setting: 'subagentModelSettings.mediumReasoningEffort',
      model: subagent?.mediumModel,
      effort: subagent?.mediumReasoningEffort,
    },
    {
      setting: 'subagentModelSettings.heavyReasoningEffort',
      model: subagent?.heavyModel,
      effort: subagent?.heavyReasoningEffort,
    },
  ];
  for (const { setting, model, effort } of delegation) {
    if (
      model !== undefined &&
      effort !== undefined &&
      getEffectiveDisabledReasoningEfforts(policy, model).includes(effort)
    ) {
      issues.push({ kind: 'delegationDefaultLevelDisabled', setting });
    }
  }
  return issues;
}

/**
 * Whether the LLM proxy reads the exact reasoning level from a request for
 * this model, so a disabled level is rejected by the server whatever client
 * sent it. That holds on two wire formats: OpenAI Responses, whose
 * `reasoning.effort` is the level itself, and Anthropic Messages for models
 * that send every level as `output_config.effort`.
 *
 * It does not hold for Anthropic models that send a thinking token budget,
 * Gemini, and Chat Completions: there the level arrives coarsened or coerced
 * (on Gemini, XHigh and Max both arrive as High), so the proxy only rejects
 * what it can see and an up-to-date client does the rest. Unknown and custom
 * models return false.
 */
export function isReasoningEffortServerEnforced(modelId: string): boolean {
  const resolvedModelId = resolveRegistryModelId(modelId);
  if (resolvedModelId === undefined) return false;
  const model = getModel(resolvedModelId);
  const sendsEveryLevelAsAnthropicEffort = (): boolean =>
    getRankableReasoningEfforts(model.reasoningEffort.supported).every(
      (effort) => model.thinking?.(effort)?.output_config?.effort === effort
    );
  // Mirrors the transport a client picks for a registry model.
  switch (model.provider) {
    case ModelProvider.ANTHROPIC:
      return sendsEveryLevelAsAnthropicEffort();
    case ModelProvider.OPENAI:
    case ModelProvider.XAI:
      return true;
    case ModelProvider.FACTORY:
      return model.apiModelProvider === ModelProvider.ANTHROPIC
        ? sendsEveryLevelAsAnthropicEffort()
        : model.apiEndpoint === ModelApiEndpoint.Responses;
    case ModelProvider.GOOGLE:
    case ModelProvider.GENERIC_CHAT_COMPLETION_API:
    case ModelProvider.BEDROCK_CONVERSE:
      return false;
    default:
      return model.provider satisfies never;
  }
}

const joinLabels = (labels: readonly string[]): string =>
  labels.length < 2
    ? (labels[0] ?? '')
    : `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}`;

/**
 * The `detail` sentence of the reasoning level 403. Clients that predate the
 * code print it verbatim, so it is a complete sentence.
 *
 * `sentAsLabels` names the other levels the model sends on the wire as the
 * disabled one: the proxy reads only the wire level, so the user may have
 * picked one of those.
 */
export function formatReasoningEffortPolicyDetail({
  levelLabel,
  modelName,
  sentAsLabels = [],
}: {
  levelLabel: string;
  modelName: string;
  sentAsLabels?: readonly string[];
}): string {
  const sentAs =
    sentAsLabels.length > 0
      ? ` ${modelName} sends ${joinLabels(sentAsLabels)} reasoning as ${levelLabel}, so ${sentAsLabels.length > 1 ? 'they are' : 'it is'} disabled too.`
      : '';
  return (
    `Your organization has disabled ${levelLabel} reasoning for ${modelName}.` +
    `${sentAs} Choose a different reasoning level or contact your organization admin.`
  );
}

/** The reasoning level 403 body as both proxies send it; for client tests. */
export function buildProxyReasoningEffortPolicyRejectionBody(
  detail: Parameters<typeof formatReasoningEffortPolicyDetail>[0]
): ProxyReasoningEffortPolicyRejectionBody {
  return {
    detail: formatReasoningEffortPolicyDetail(detail),
    code: PROXY_REASONING_EFFORT_POLICY_CODE,
    displayToUser: true,
  };
}
