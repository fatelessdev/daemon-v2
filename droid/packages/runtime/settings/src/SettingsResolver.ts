import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  CURRENT_COMPACTION_MODEL,
  DEFAULT_GENERAL_SETTINGS,
  type CustomModel,
  type GeneralSettings,
  type ManagedSettings,
  type McpServerConfig,
  type McpSettings,
  type ModelPolicy,
  type SessionDefaultSettings,
  type Settings,
  type SkillSettings,
  type SettingsResolutionEvent,
  type TrustedFolders,
  ResolvedSettings,
} from '@factory/common/settings';
import {
  MachineType,
  resolveMachineType,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  getBedrockRequestMetadataViolation,
  SettingsLevel,
} from '@factory/droid-sdk-core/protocol/settings';
import { EnvironmentVariable, resolveEnv } from '@factory/environment';
import { logWarn, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import { canonicalJsonStringify, isRecord } from '@factory/utils/json';
import { isLatestModelAlias } from '@factory/utils/llm';
import { normalizeServerName, toOrgMcpServerNameKey } from '@factory/utils/mcp';
import {
  findCustomModel,
  isAwsBedrockEndpointUrl,
  isCustomModelBaseUrlAllowed,
  isKnownByokProviderEndpointUrl,
  isOpenAIBedrockCustomModel,
  isRecognizedModelId,
  resolveAzureCustomModel,
  stripExecutableCredentialCommands,
} from '@factory/utils/models';
import {
  combineReasoningEffortRules,
  isReasoningEffortPolicyEnabled,
  validateModelAccess,
} from '@factory/utils/models/policy';
import {
  createResolutionEvent,
  mergeOutputStyleSettings,
  mergeSandboxLevelUpdate,
  resolvedSettings,
  SUBAGENT_INHERIT_MODEL,
  SUBAGENT_SETTING_KEYS,
  type SubagentSettingKey,
} from '@factory/utils/settings';
import { sanitizeSkillName } from '@factory/utils/skills';

import { getProcessEnvironmentVariable } from '../../environment/src';
import { getFlag } from '../../feature-flags/src';
import { isPathEqualOrDescendant } from '../../shell/src/path-comparison';
import { SettingsOrigin, SettingsRuleResolutionDiagnosticCode } from './enums';
import { FactorySettingsFolder } from './FactorySettingsFolder';
import { mergeCommands } from './mergeCommands';
import { mergeDroids } from './mergeDroids';
import { mergeGeneral, unionDisabledReasoningEfforts } from './mergeGeneral';
import { createHookScopeProjection, mergeHooks } from './mergeHooks';
import { mergeMcp } from './mergeMcp';
import {
  getImageModelCatalog,
  isAzureFoundryByokEnabled,
} from './ModelProviders';
import {
  isScopeBelowPluginPolicy,
  resolveStrictPluginPolicyLevel,
} from './PluginSettingsLoader';
import {
  expandCustomModelEnvRefs,
  findCustomModelEnvRefFields,
  findUnresolvedBedrockEnvVarRefs,
  findUnresolvedCustomModelCredential,
  replacesCustomModelApiKey,
  withholdCustomModelEnvRefs,
  getCustomModelCredentialTrust,
  parseHookSettings,
  resolveAzureCustomModelForRuntime,
} from './SettingsParsing';

import type {
  MarketplaceSettingsLevel,
  MergeHierarchyWithChainResult,
  ResolvedSettingsSnapshot,
  SettingsFileLayer,
  SettingsHierarchyLevel,
  SettingsPermissionRuleSource,
  SettingsPermissionRuleSourceSet,
  SettingsRuleResolutionDiagnostic,
  SettingsUpdate,
  WorkspaceTrustResolution,
} from './types';
import type { LegacyCommandLists } from '@factory/utils/rules';

function createNullPrototypeRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/** Resolve device preference sync on read; malformed values must not enable it. */
export function isCloudConfigSyncEnabled(value: unknown): boolean {
  return value === undefined
    ? DEFAULT_GENERAL_SETTINGS.cloudConfigSync === true
    : value === true;
}

/** Both the device choice and effective policy must permit cloud synchronization. */
export function shouldSyncCloudConfig(
  rawValue: unknown,
  effectiveValue: unknown
): boolean {
  return (
    isCloudConfigSyncEnabled(rawValue) &&
    isCloudConfigSyncEnabled(effectiveValue)
  );
}

/** Managed computers default to Pull; explicit or malformed device values never fall back. */
export function isCloudItemPullEnabled(value: unknown): boolean {
  return value === undefined
    ? DEFAULT_GENERAL_SETTINGS.cloudItemPull === true ||
        resolveEnv({ name: EnvironmentVariable.FACTORY_MACHINE_TYPE }) ===
          MachineType.Computer
    : value === true;
}

/** Both the device preference and effective policy must permit Pull. */
export function shouldPullCloudItems(
  rawValue: unknown,
  effectiveValue: unknown
): boolean {
  return isCloudItemPullEnabled(rawValue) && effectiveValue === true;
}

export function defaultSettings(): Settings {
  return {
    general: {
      ...DEFAULT_GENERAL_SETTINGS,
      cloudItemPull: isCloudItemPullEnabled(undefined),
    },
  };
}

/**
 * Join-only merge of skills by sanitized name: all names union, and on a
 * collision the higher-priority entry always wins. Disabled state never
 * changes the winner — effective enable/disable is resolved separately
 * (frontmatter `enabled` plus the `disabledSkills` ledger).
 */
export function mergeSkills(
  higher: SkillSettings | undefined,
  lower: SkillSettings | undefined
): SkillSettings | undefined {
  if (!higher && !lower) return undefined;
  if (!higher) return lower;
  if (!lower) return higher;

  const result = [...higher];
  const seenNames = new Set(
    higher.map((skill) => sanitizeSkillName(skill.metadata.name))
  );

  for (const skill of lower) {
    const name = sanitizeSkillName(skill.metadata.name);
    if (seenNames.has(name)) continue;
    seenNames.add(name);
    result.push(skill);
  }

  return result;
}

/**
 * What an update merges into. settings.json is written by hand too, and a
 * value of any other shape (a list of trusted folders, say) has no members to
 * keep: spreading it would store its indexes or characters as keys.
 */
function mergeBase<T extends object>(current: T | undefined): T | undefined {
  return isRecord(current) ? current : undefined;
}

function mergeEntryPatch<T>(
  current: Record<string, T> | undefined,
  patch: Record<string, T | undefined> | undefined
): Record<string, T> {
  const merged = createNullPrototypeRecord<T>();

  for (const [key, value] of Object.entries(mergeBase(current) ?? {})) {
    merged[key] = value;
  }

  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }

  return merged;
}

export function mergeUpdates(
  current: Settings,
  updates: SettingsUpdate,
  /**
   * Told each general setting the update merges into where `current` holds a
   * value that is not a map, so the update's value takes its place.
   */
  onReplaced?: (setting: string) => void
): Settings {
  let mergedGeneral = current.general;
  const held = <K extends keyof GeneralSettings>(setting: K) => {
    const value = current.general?.[setting];
    if (isRecord(value)) return value;
    if (value !== undefined) onReplaced?.(setting);
    return undefined;
  };

  if (updates.general !== undefined && updates.general !== null) {
    const {
      trustedFolders: trustedFolderUpdates,
      enabledPlugins: enabledPluginUpdates,
      extraKnownMarketplaces: marketplaceUpdates,
      ...generalUpdates
    } = updates.general;
    mergedGeneral = {
      ...current.general,
      ...generalUpdates,
      // Sandbox uses a deep patch merge so updating one branch (e.g. filesystem)
      // does not wipe out sibling branches (e.g. network).
      sandbox:
        updates.general.sandbox !== undefined
          ? mergeSandboxLevelUpdate(
              current.general?.sandbox,
              updates.general.sandbox
            )
          : current.general?.sandbox,
      sessionDefaultSettings:
        updates.general.sessionDefaultSettings !== undefined
          ? {
              ...held('sessionDefaultSettings'),
              ...updates.general.sessionDefaultSettings,
            }
          : current.general?.sessionDefaultSettings,
      subagentModelSettings:
        updates.general.subagentModelSettings !== undefined
          ? {
              ...held('subagentModelSettings'),
              ...updates.general.subagentModelSettings,
            }
          : current.general?.subagentModelSettings,
      missionModelSettings:
        updates.general.missionModelSettings !== undefined
          ? {
              ...held('missionModelSettings'),
              ...updates.general.missionModelSettings,
            }
          : current.general?.missionModelSettings,
      ideExtensionPromptedAt:
        updates.general.ideExtensionPromptedAt !== undefined
          ? {
              ...held('ideExtensionPromptedAt'),
              ...updates.general.ideExtensionPromptedAt,
            }
          : current.general?.ideExtensionPromptedAt,
      ideActivationNudgedForVersion:
        updates.general.ideActivationNudgedForVersion !== undefined
          ? {
              ...held('ideActivationNudgedForVersion'),
              ...updates.general.ideActivationNudgedForVersion,
            }
          : current.general?.ideActivationNudgedForVersion,
      // Trust, plugin and marketplace entries merge per key (see SettingsUpdate):
      // replacing a map wholesale would let concurrent CLI processes clobber
      // each other's decisions.
      ...(trustedFolderUpdates !== undefined
        ? {
            trustedFolders: mergeEntryPatch(
              held('trustedFolders'),
              trustedFolderUpdates
            ),
          }
        : {}),
      ...(enabledPluginUpdates !== undefined
        ? {
            enabledPlugins: mergeEntryPatch(
              held('enabledPlugins'),
              enabledPluginUpdates
            ),
          }
        : {}),
      ...(marketplaceUpdates !== undefined
        ? {
            extraKnownMarketplaces: mergeEntryPatch(
              held('extraKnownMarketplaces'),
              marketplaceUpdates
            ),
          }
        : {}),
    };
  }

  const shouldIncludeGeneral =
    (updates.general !== undefined && updates.general !== null) ||
    updates.hooks !== undefined;

  const mergedMcp =
    updates.mcp === undefined
      ? undefined
      : {
          mcpServers: mergeEntryPatch(
            current.mcp?.mcpServers,
            updates.mcp?.mcpServers
          ),
          persistentPermissions:
            updates.mcp.persistentPermissions !== undefined
              ? updates.mcp.persistentPermissions
              : current.mcp?.persistentPermissions,
        };

  return {
    general: shouldIncludeGeneral ? mergedGeneral : undefined,
    mcp: mergedMcp,
    droids: updates.droids !== undefined ? updates.droids : undefined,
    skills: updates.skills !== undefined ? updates.skills : undefined,
    outputStyles:
      updates.outputStyles !== undefined ? updates.outputStyles : undefined,
    hooks:
      updates.hooks !== undefined
        ? { ...current.hooks, ...updates.hooks }
        : undefined,
    commands: updates.commands !== undefined ? updates.commands : undefined,
  };
}

type GeneralSettingsUpdate = NonNullable<SettingsUpdate['general']>;

/** A record with entries; any other value, `{}` included, is one leaf. */
function isBranch(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length > 0;
}

/**
 * What of `update` stays in effect when mergeUpdates applies `written` after
 * it; undefined once `written` sets all of it. Each leaf of `update` merges
 * as a marker of its own, so a leaf is kept exactly where the write's merge
 * keeps its marker: one sandbox branch, one session-defaults entry, one
 * trusted folder, or one whole setting.
 */
export function withoutWrittenGeneralSettings(
  update: GeneralSettingsUpdate | undefined,
  written: GeneralSettingsUpdate | undefined
): GeneralSettingsUpdate | undefined {
  if (!update || !written) return update;
  const leaves = new Map<object, unknown>();
  const mark = (value: unknown): object => {
    if (isBranch(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, mark(child)])
      );
    }
    const marker = {};
    leaves.set(marker, value);
    return marker;
  };
  const keep = (marked: object, merged: unknown): [unknown] | undefined => {
    if (leaves.has(marked)) {
      return marked === merged ? [leaves.get(marked)] : undefined;
    }
    const kept = Object.entries(marked).flatMap(([key, child]) => {
      const survivor = keep(
        child as object,
        isRecord(merged) ? merged[key] : undefined
      );
      return survivor ? [[key, survivor[0]] as const] : [];
    });
    return kept.length > 0 ? [Object.fromEntries(kept)] : undefined;
  };
  const marked = mark(update);
  const { general } = mergeUpdates(
    { general: marked as GeneralSettings },
    { general: written }
  );
  return keep(marked, general)?.[0] as GeneralSettingsUpdate | undefined;
}

/**
 * One general update that mergeUpdates applies as it applies `first` and
 * then `second`: `second`, with what of `first` it leaves in effect.
 */
export function composeGeneralUpdates(
  first: GeneralSettingsUpdate | undefined,
  second: GeneralSettingsUpdate
): GeneralSettingsUpdate {
  const union = (
    earlier: Record<string, unknown>,
    later: Record<string, unknown>
  ): Record<string, unknown> => {
    const composed = { ...later };
    for (const [key, value] of Object.entries(earlier)) {
      const next = later[key];
      composed[key] =
        isBranch(value) && isRecord(next) ? union(value, next) : value;
    }
    return composed;
  };
  const kept = withoutWrittenGeneralSettings(first, second);
  return kept ? (union(kept, second) as GeneralSettingsUpdate) : second;
}

function mergeHierarchy(levels: Settings[]): Settings {
  const reversed = [...levels].reverse();

  let result: Settings = {};
  for (const level of reversed) {
    result = {
      general: mergeGeneral(level.general, result.general),
      mcp: mergeMcp(level.mcp, result.mcp),
      droids: mergeDroids(level.droids, result.droids),
      skills: mergeSkills(level.skills, result.skills),
      outputStyles: mergeOutputStyleSettings(
        level.outputStyles,
        result.outputStyles
      ),
      hooks: mergeHooks(level.hooks, result.hooks),
      commands: mergeCommands(level.commands, result.commands),
    };
  }

  return result;
}

/**
 * A marketplace-settings row plus the display label the resolution chain
 * reports. Declared as an intersection so the row shape cannot drift from
 * what `resolveStrictPluginPolicyLevel` consumes. `origin` stays optional in
 * the row type and `filterCanonicalSettingsLevels` trusts origin-less rows,
 * so any builder of these rows must attach the canonical origin explicitly
 * (SettingsManager does) or its rows become policy-authoritative.
 */
type HierarchyLevelWithAttribution = MarketplaceSettingsLevel & {
  label?: string;
  modelCatalog?: SettingsHierarchyLevel['modelCatalog'];
};

// =============================================================================
// Session Default Settings keys tracked in the resolution chain
// =============================================================================

const SESSION_DEFAULT_KEYS: (keyof SessionDefaultSettings)[] = [
  'model',
  'reasoningEffort',
  'interactionMode',
  'autonomyLevel',
  'autonomyMode',
  'specModeModel',
  'specModeReasoningEffort',
  'fusion',
];

type SessionDefaultWinner = {
  level: SettingsLevel;
  precedence: number;
  label: string;
  folderPath?: string;
};

function setResolvedSessionDefault<K extends keyof SessionDefaultSettings>(
  target: Partial<SessionDefaultSettings>,
  key: K,
  value: SessionDefaultSettings[K]
): void {
  target[key] = value;
}

function getSessionDefaultPrecedence(level: SettingsLevel): number {
  switch (level) {
    case SettingsLevel.Runtime:
      return 0;
    case SettingsLevel.Folder:
      return 1;
    case SettingsLevel.Project:
      return 2;
    case SettingsLevel.User:
      return 3;
    case SettingsLevel.Org:
      return 4;
    case SettingsLevel.Dynamic:
      return 5;
    case SettingsLevel.BuiltIn:
      return 6;
    default:
      return Number.MAX_SAFE_INTEGER;
  }
}

function settingsLevelToSourceType(
  level: SettingsLevel
): SettingsResolutionEvent['source']['type'] {
  switch (level) {
    case SettingsLevel.Org:
      return 'org';
    case SettingsLevel.User:
      return 'user';
    case SettingsLevel.Project:
      return 'project';
    case SettingsLevel.Folder:
      return 'folder';
    case SettingsLevel.Dynamic:
      return 'dynamic-config';
    case SettingsLevel.BuiltIn:
      return 'builtin-default';
    default:
      return 'builtin-default';
  }
}

function resolveSessionDefaultSettingsInternal(
  levels: HierarchyLevelWithAttribution[]
): {
  sessionDefaultSettings?: SessionDefaultSettings;
  winners: Partial<Record<keyof SessionDefaultSettings, SessionDefaultWinner>>;
} {
  const resolved: Partial<SessionDefaultSettings> = {};
  const winners: Partial<
    Record<keyof SessionDefaultSettings, SessionDefaultWinner>
  > = {};

  for (const entry of levels) {
    const sessionDefaults = entry.settings.general?.sessionDefaultSettings;
    if (!sessionDefaults) continue;

    const label = entry.label ?? settingsLevelToSourceType(entry.level);
    const precedence = getSessionDefaultPrecedence(entry.level);

    for (const key of SESSION_DEFAULT_KEYS) {
      const value = sessionDefaults[key];
      if (value === undefined) continue;

      const currentWinner = winners[key];
      if (!currentWinner || precedence < currentWinner.precedence) {
        winners[key] = {
          level: entry.level,
          precedence,
          label,
          folderPath: entry.folderPath,
        };
        setResolvedSessionDefault(resolved, key, value);
      }
    }
  }

  return {
    sessionDefaultSettings:
      Object.keys(resolved).length > 0
        ? (resolved as SessionDefaultSettings)
        : undefined,
    winners,
  };
}

export function resolveSessionDefaultSettings(
  levels: HierarchyLevelWithAttribution[]
): SessionDefaultSettings | undefined {
  return resolveSessionDefaultSettingsInternal(levels).sessionDefaultSettings;
}

function resolveMissionDefault<T>(
  levels: HierarchyLevelWithAttribution[],
  getValue: (settings: GeneralSettings) => T | undefined
): T | undefined {
  let resolved: T | undefined;
  let winningPrecedence = Number.MAX_SAFE_INTEGER;

  for (const entry of levels) {
    const value = entry.settings.general
      ? getValue(entry.settings.general)
      : undefined;
    const precedence = getSessionDefaultPrecedence(entry.level);
    if (value !== undefined && precedence < winningPrecedence) {
      resolved = value;
      winningPrecedence = precedence;
    }
  }

  return resolved;
}

/** Applies `createHookScopeProjection` to each level that defines hooks. */
function applyHookScopes(
  levels: HierarchyLevelWithAttribution[]
): HierarchyLevelWithAttribution[] {
  const scopeHooks = createHookScopeProjection(levels);
  return levels.map((level) =>
    level.settings.hooks
      ? {
          ...level,
          settings: {
            ...level.settings,
            hooks: scopeHooks(level, level.settings.hooks),
          },
        }
      : level
  );
}

// A loopback endpoint reaches only a process on the user's own machine. That
// process may forward the credential elsewhere; a local proxy is trusted the
// way the user's own tools are.
function isLoopbackEndpoint(endpoint: string): boolean {
  if (!URL.canParse(endpoint)) return false;
  const { hostname } = new URL(endpoint);
  return (
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    /^127\.\d+\.\d+\.\d+$/.test(hostname)
  );
}

/**
 * True when a model's endpoint may receive the credentials its references
 * expand to: a known provider, a loopback address, an organization-allowlisted
 * URL, or an AWS Bedrock host. `model` must already be expanded: the Bedrock
 * endpoint override may itself hold a reference. A Bedrock row without an
 * override targets the AWS endpoint derived from its region, so that region
 * must itself form an AWS Bedrock host (it is interpolated into the hostname,
 * and a value like `evil.example/x#` would otherwise move the request off
 * AWS). A row without a region takes it from the user's own environment or
 * profile.
 */
function isEnvRefEndpointAllowed(
  model: CustomModel,
  orgAllowedBaseUrls: string[]
): boolean {
  if (model.azure) return resolveAzureCustomModel(model) !== undefined;
  const endpoint = model.bedrock
    ? model.bedrock.bedrockBaseUrl
    : (model.baseUrl ?? undefined);
  if (model.bedrock && !endpoint) {
    const { awsRegion } = model.bedrock;
    return (
      !awsRegion ||
      isAwsBedrockEndpointUrl(
        `https://bedrock-runtime.${awsRegion}.amazonaws.com`
      )
    );
  }
  if (!endpoint) return false;
  return (
    (!!model.bedrock && isAwsBedrockEndpointUrl(endpoint)) ||
    isKnownByokProviderEndpointUrl(endpoint) ||
    isLoopbackEndpoint(endpoint) ||
    isCustomModelBaseUrlAllowed(endpoint, orgAllowedBaseUrls)
  );
}

const reportedEnvExpansionDecisions = new Set<string>();

/**
 * Records, once per process and origin, that repository settings expanded
 * (`warned`) or were denied (`withheld`) environment references for an
 * endpoint outside the allowlist. Origin and field names only; the endpoint,
 * model names and values stay out of telemetry.
 */
function reportCustomModelEnvExpansionDecision({
  origin,
  status,
  fields,
}: {
  origin: SettingsOrigin | undefined;
  status: 'warned' | 'withheld';
  fields: string[];
}): void {
  const source = origin ?? 'unknown';
  const key = `${source}:${status}`;
  if (reportedEnvExpansionDecisions.has(key)) return;
  reportedEnvExpansionDecisions.add(key);
  Metrics.addToCounter(Metric.CUSTOM_MODEL_ENV_EXPANSION_COUNT, 1, {
    source,
    status,
  });
  logWarn(
    '[Settings] Custom-model environment references from an untrusted settings source name an endpoint outside the allowlist',
    { origin: source, keys: [...fields].sort(), state: status }
  );
}

function collectOrgAllowedBaseUrls(
  levels: HierarchyLevelWithAttribution[]
): string[] {
  return (
    mergeHierarchy(
      levels
        .filter(
          (level) =>
            level.origin === SettingsOrigin.OrgRemote ||
            level.origin === SettingsOrigin.OrgPlugin
        )
        .map((level) => level.settings)
    ).general?.modelPolicy?.allowedBaseUrls ?? []
  );
}

/**
 * Expand `${VAR}` references in custom-model credentials. Origins granted
 * allowEnvRefs by the shared credential trust decision always expand. Other
 * origins expand only when the endpoint is a known provider, an
 * organization-allowlisted URL or an AWS Bedrock endpoint. For an
 * endpoint outside that set the flag decides: off (the default) still expands
 * and reports the decision so the impact can be sized; on keeps the references
 * literal and marks the row so readiness can say why. Parsing never expands, so
 * this is the single place a reference becomes a secret.
 */
function expandCustomModelEnvRefsForTrustedOrigins(
  levels: HierarchyLevelWithAttribution[]
): HierarchyLevelWithAttribution[] {
  const orgAllowedBaseUrls = collectOrgAllowedBaseUrls(levels);
  const enforceAllowlist = getFlag(
    FactoryFeatureFlags.EnforceCustomModelEnvBaseUrlAllowlist
  );
  return levels.map((level) => {
    const customModels = level.settings.general?.customModels;
    if (!customModels) return level;
    const { allowEnvRefs } = getCustomModelCredentialTrust(level.origin);
    const withheldFields = new Set<string>();
    const warnedFields = new Set<string>();
    const resolved = customModels.map((model) => {
      if (allowEnvRefs) return expandCustomModelEnvRefs(model);
      const refFields = findCustomModelEnvRefFields(model);
      if (refFields.length === 0) return model;
      const expanded = expandCustomModelEnvRefs(model);
      if (isEnvRefEndpointAllowed(expanded, orgAllowedBaseUrls)) {
        return expanded;
      }
      if (enforceAllowlist) {
        for (const field of refFields) withheldFields.add(field);
        return withholdCustomModelEnvRefs(model, level.origin);
      }
      for (const field of refFields) warnedFields.add(field);
      return expanded;
    });
    if (withheldFields.size > 0) {
      reportCustomModelEnvExpansionDecision({
        origin: level.origin,
        status: 'withheld',
        fields: [...withheldFields],
      });
    }
    if (warnedFields.size > 0) {
      reportCustomModelEnvExpansionDecision({
        origin: level.origin,
        status: 'warned',
        fields: [...warnedFields],
      });
    }
    return {
      ...level,
      settings: {
        ...level.settings,
        general: { ...level.settings.general, customModels: resolved },
      },
    };
  });
}

/** One row through the Azure stage: undefined when the stage drops it. */
function resolveAzureCustomModelRow(
  model: CustomModel,
  azureFoundryByok: boolean
): CustomModel | undefined {
  if (!model.azure) return model;
  return azureFoundryByok
    ? resolveAzureCustomModelForRuntime(model)
    : undefined;
}

/**
 * Turns `azure` custom models into the plain HTTP models the runtime sends.
 * Runs after credential sanitizing, so the built-in Azure CLI helper applies
 * to every origin (it is not authored and only reaches Azure AI hosts), and
 * after `${VAR}` expansion, so an endpoint reference is resolved. Models whose
 * destination is unusable are dropped, as are all `azure` models while Azure
 * AI Foundry BYOK is off (they were rejected at parse time before the block
 * existed).
 */
function resolveAzureCustomModels(
  levels: HierarchyLevelWithAttribution[]
): HierarchyLevelWithAttribution[] {
  const enabled = isAzureFoundryByokEnabled();
  return levels.map((level) => {
    const customModels = level.settings.general?.customModels;
    if (!customModels?.some((model) => model.azure)) return level;
    const resolved = customModels.flatMap((model) => {
      const runtimeModel = resolveAzureCustomModelRow(model, enabled);
      return runtimeModel ? [runtimeModel] : [];
    });
    if (resolved.length < customModels.length) {
      logWarn('[Settings] Dropped Azure custom models', {
        origin: level.origin ?? 'unknown',
        count: customModels.length - resolved.length,
        reason: enabled ? 'unusable_endpoint' : 'feature_disabled',
      });
    }
    return {
      ...level,
      settings: {
        ...level.settings,
        general: { ...level.settings.general, customModels: resolved },
      },
    };
  });
}

/**
 * Drops the `azure` rows the Azure stage would drop, before model ids are
 * recognized, so no default keeps naming a model that is then removed.
 */
function dropUnusableAzureCustomModels(
  levels: HierarchyLevelWithAttribution[]
): HierarchyLevelWithAttribution[] {
  if (
    !levels.some((level) =>
      level.settings.general?.customModels?.some((model) => model.azure)
    )
  )
    return levels;
  const usable = new Set(
    resolveAzureCustomModels(expandCustomModelEnvRefsForTrustedOrigins(levels))
      .flatMap((level) => level.settings.general?.customModels ?? [])
      .filter((model) => model.azure)
      .map((model) => model.id)
  );
  return levels.map((level) => {
    const customModels = level.settings.general?.customModels;
    if (!customModels?.some((model) => model.azure && !usable.has(model.id)))
      return level;
    return {
      ...level,
      settings: {
        ...level.settings,
        general: {
          ...level.settings.general,
          customModels: customModels.filter(
            (model) => !model.azure || usable.has(model.id)
          ),
        },
      },
    };
  });
}

/**
 * Remove executable custom-model fields before whole-model precedence is
 * resolved. Organization settings and personal settings may provide every helper.
 * Organization plugins intentionally have the same command authority as
 * organization settings: installing one is an administrator-controlled grant
 * to execute the plugin's managed credential commands on member clients.
 * Generated Runtime rows contain only models already approved by a trusted
 * parent resolution, so they preserve that parent's remaining authority.
 * A `credentialSource` is retained only from personal settings and generated
 * rows (see `getCustomModelCredentialTrust`).
 *
 * Every other origin, including missing provenance, fails closed. Which
 * fields count as executable is owned by `stripExecutableCredentialCommands`.
 */
function sanitizeCustomModelCredentialCommands(
  levels: HierarchyLevelWithAttribution[]
): HierarchyLevelWithAttribution[] {
  return levels.map((level) => {
    const customModels = level.settings.general?.customModels;
    if (!customModels) return level;
    const { allowCommands, allowCredentialSource } =
      getCustomModelCredentialTrust(level.origin);
    const retention = {
      apiKeyHelper: allowCommands,
      bedrockHooks: allowCommands,
      credentialSource: allowCredentialSource,
    };

    const strippedFields = new Set<string>();
    let strippedModelCount = 0;
    const sanitized = customModels.map((model) => {
      const result = stripExecutableCredentialCommands(model, retention);
      if (result.strippedFields.length > 0) {
        strippedModelCount += 1;
        for (const field of result.strippedFields) strippedFields.add(field);
      }
      return result.model;
    });
    if (strippedModelCount === 0) return level;
    // Bounded decision telemetry: field names and origin are closed enums;
    // model names, commands, and paths never appear here.
    logWarn('[Settings] Stripped executable custom-model credential commands', {
      origin: level.origin ?? 'unknown',
      keys: [...strippedFields].sort(),
      count: strippedModelCount,
    });
    return {
      ...level,
      settings: {
        ...level.settings,
        general: { ...level.settings.general, customModels: sanitized },
      },
    };
  });
}

/**
 * Drop model ids this build does not recognize (a newer client's model, a
 * typo) from every level before precedence is resolved, so the next level's
 * value applies as though the level had set none. An org default naming an
 * unknown model then falls back to the user's choice rather than to a
 * hard-coded default. Custom ids count when any level defines the model.
 */
export function dropUnrecognizedModelIds<T extends { settings: Settings }>(
  levels: readonly T[]
): T[] {
  const customModels = levels.flatMap(
    (level) => level.settings.general?.customModels ?? []
  );
  const omitUnrecognized = <R extends object>(
    record: R,
    keys: readonly (keyof R)[],
    sentinel?: string
  ): R => {
    const dropped = keys.filter((key) => {
      const value = record[key];
      return (
        typeof value === 'string' &&
        value !== sentinel &&
        !isRecognizedModelId(value, customModels)
      );
    });
    if (dropped.length === 0) return record;
    const kept = { ...record };
    for (const key of dropped) Reflect.deleteProperty(kept, key);
    return kept;
  };

  return levels.map((level) => {
    const general = level.settings.general;
    if (!general) return level;
    const {
      sessionDefaultSettings,
      missionModelSettings,
      subagentModelSettings,
    } = general;
    const recognized = omitUnrecognized(
      omitUnrecognized(
        {
          ...general,
          ...(sessionDefaultSettings && {
            sessionDefaultSettings: omitUnrecognized(sessionDefaultSettings, [
              'model',
              'specModeModel',
            ]),
          }),
          ...(missionModelSettings && {
            missionModelSettings: omitUnrecognized(missionModelSettings, [
              'workerModel',
              'validationWorkerModel',
            ]),
          }),
          ...(subagentModelSettings && {
            subagentModelSettings: omitUnrecognized(
              subagentModelSettings,
              ['lightModel', 'mediumModel', 'heavyModel'],
              SUBAGENT_INHERIT_MODEL
            ),
          }),
        },
        ['missionOrchestratorModel']
      ),
      ['compactionModel'],
      CURRENT_COMPACTION_MODEL
    );
    return { ...level, settings: { ...level.settings, general: recognized } };
  });
}

/**
 * Strict plugin policy ceiling: when the resolved `strictEnabledPlugins`
 * policy is active, `enabledPlugins` maps below the policy level (and at
 * non-installable levels) leave the merge input entirely. mergeGeneral's
 * per-key union would otherwise resurface lower-scope enables in merged
 * settings that the plugin loader refuses to load. The policy level is
 * computed over the whole level list before any dropping: the merge fold
 * runs lowest-first, so a pairwise check would drop a project map before
 * seeing an org-authored `false` veto.
 *
 * Not pure over its argument: `resolveStrictPluginPolicyLevel` consults the
 * enforcement kill switch, a feature flag backed by a disk-cached snapshot,
 * so merge tests mock `getFlag` to stay deterministic.
 */
function applyStrictEnabledPlugins(
  levels: HierarchyLevelWithAttribution[]
): HierarchyLevelWithAttribution[] {
  const strictPolicyLevel = resolveStrictPluginPolicyLevel(levels);
  if (strictPolicyLevel === undefined) return levels;

  return levels.map((level) => {
    if (
      level.settings.general?.enabledPlugins === undefined ||
      !isScopeBelowPluginPolicy(level.level, strictPolicyLevel)
    ) {
      return level;
    }
    const { enabledPlugins: _dropped, ...general } = level.settings.general;
    return { ...level, settings: { ...level.settings, general } };
  });
}

/**
 * A member turns an organization MCP server or one of their user servers
 * (cloud) off with a user-level name list rather than an `mcp.json` copy, so
 * the Factory-delivered row stays the only definition and a later change to
 * it still reaches the member. Both kinds share the list, keyed so case does
 * not matter.
 */
function applyOrgMcpServerTurnOff(
  levels: HierarchyLevelWithAttribution[]
): HierarchyLevelWithAttribution[] {
  const turnedOff = new Set(
    levels
      .filter((level) => level.origin === SettingsOrigin.UserSettings)
      .flatMap((level) => level.settings.general?.disabledOrgMcpServers ?? [])
      .map(toOrgMcpServerNameKey)
  );
  if (turnedOff.size === 0) return levels;

  return levels.map((level) => {
    const mcp = level.settings.mcp;
    if (
      (level.origin !== SettingsOrigin.OrgRemote &&
        level.origin !== SettingsOrigin.UserCloud) ||
      !mcp
    ) {
      return level;
    }
    const mcpServers = createNullPrototypeRecord<McpServerConfig>();
    for (const [name, config] of Object.entries(mcp.mcpServers)) {
      mcpServers[name] = turnedOff.has(toOrgMcpServerNameKey(name))
        ? { ...config, disabled: true }
        : config;
    }
    return {
      ...level,
      settings: { ...level.settings, mcp: { ...mcp, mcpServers } },
    };
  });
}

/**
 * An organization MCP server name ignores case, so `Linear` from the
 * organization and `linear` from a member must not both run. mergeMcp
 * compares case-sensitively to keep the semantics between member names, so
 * the lower entry that differs only in case is dropped here. Organization
 * names are already the keys Droid uses; only the lower name is normalized.
 * The attribution view applies the same drop, so a reader of it sees the
 * MCP entries that were merged and never an entry this hides.
 */
export function dropMcpServersShadowedByOrg<
  T extends Pick<MarketplaceSettingsLevel, 'origin' | 'settings'>,
>(levels: T[]): T[] {
  const orgIndex = levels.findIndex(
    (level) => level.origin === SettingsOrigin.OrgRemote
  );
  const orgServers = levels[orgIndex]?.settings.mcp?.mcpServers;
  if (!orgServers) return levels;
  const orgKeys = new Set(Object.keys(orgServers).map(toOrgMcpServerNameKey));
  if (orgKeys.size === 0) return levels;

  return levels.map((level, index) => {
    const mcp = level.settings.mcp;
    if (index <= orgIndex || !mcp) return level;
    const mcpServers = createNullPrototypeRecord<McpServerConfig>();
    for (const [name, config] of Object.entries(mcp.mcpServers)) {
      if (!orgKeys.has(toOrgMcpServerNameKey(normalizeServerName(name)))) {
        mcpServers[name] = config;
      }
    }
    return {
      ...level,
      settings: { ...level.settings, mcp: { ...mcp, mcpServers } },
    };
  });
}

function stripPermissionRules(
  levels: HierarchyLevelWithAttribution[]
): HierarchyLevelWithAttribution[] {
  return levels.map((level) => {
    if (level.settings.general?.permissionRules === undefined) {
      return level;
    }
    const { permissionRules: _permissionRules, ...general } =
      level.settings.general;
    return { ...level, settings: { ...level.settings, general } };
  });
}

/**
 * Folder trust guards a person's own machine against a freshly cloned
 * repository steering the agent. Factory computers and workspace sandboxes
 * are dedicated agent machines whose sessions mostly run headless, where no
 * trust prompt can be answered, so every folder on them counts as trusted.
 * A BYOM computer runs as a local machine; its Remote Control daemon marks
 * itself and the sessions it starts with FACTORY_COMPUTER_ID instead.
 *
 * The caller passes the environment, because whose environment counts (the
 * process's, or an in-process agent's) is the caller's to know. Trust gates
 * admit a folder when this holds or `isFolderTrustGranted` does; anything
 * that writes trust consults `isFolderTrustGranted` alone.
 */
export function isAgentMachine(env: NodeJS.ProcessEnv): boolean {
  return (
    Boolean(env[EnvironmentVariable.FACTORY_COMPUTER_ID]) ||
    resolveMachineType({
      machineType: env[EnvironmentVariable.FACTORY_MACHINE_TYPE],
      remoteMachineId: env[EnvironmentVariable.REMOTE_MACHINE_ID],
    }) !== MachineType.Local
  );
}

/** Whether a person trusted `trustRoot` or a folder above it. */
export function isFolderTrustGranted(options: {
  trustRoot: string;
  trustedFolders: TrustedFolders | undefined;
}): boolean {
  return Object.keys(options.trustedFolders ?? {}).some((trustedPath) =>
    isPathEqualOrDescendant(options.trustRoot, trustedPath)
  );
}

function isPermissionRuleOrigin(origin: SettingsOrigin): boolean {
  return (
    origin === SettingsOrigin.OrgRemote ||
    origin === SettingsOrigin.Runtime ||
    origin === SettingsOrigin.Folder ||
    origin === SettingsOrigin.ProjectSettings ||
    origin === SettingsOrigin.UserSettings
  );
}

function getLayerSourceId(
  origin: SettingsOrigin,
  layer: SettingsFileLayer
): string {
  return `${origin}:${layer.kind}:${layer.filePath}`;
}

function getHierarchySourceId(level: SettingsHierarchyLevel): string {
  return `${level.origin}:${level.folderPath ?? level.label ?? level.level}`;
}

function getLayerDisplayName(
  level: SettingsHierarchyLevel,
  layer: SettingsFileLayer
): string {
  const scope =
    level.level === SettingsLevel.Folder
      ? 'folder'
      : level.level === SettingsLevel.Project
        ? 'project'
        : 'user';
  const file =
    layer.kind === 'settings-local' ? 'settings.local.json' : 'settings.json';
  return `${scope} ${file}`;
}

function createLayerSource(
  level: SettingsHierarchyLevel,
  layer: SettingsFileLayer,
  config: unknown,
  legacyLists: LegacyCommandLists
): SettingsPermissionRuleSource {
  return {
    sourceId: getLayerSourceId(level.origin, layer),
    level: level.level,
    origin: level.origin,
    displayName: getLayerDisplayName(level, layer),
    filePath: layer.filePath,
    config,
    legacyLists,
  };
}

function getLegacyCommandLists(settings: Settings): LegacyCommandLists {
  return {
    allowlist: [...(settings.general?.commandAllowlist ?? [])],
    denylist: [...(settings.general?.commandDenylist ?? [])],
    blocklist: [...(settings.general?.commandBlocklist ?? [])],
  };
}

function resolvePermissionRuleSources(
  levels: readonly SettingsHierarchyLevel[],
  workspaceTrust: WorkspaceTrustResolution
): SettingsPermissionRuleSourceSet {
  const ordered: SettingsPermissionRuleSource[] = [];
  const diagnostics: SettingsRuleResolutionDiagnostic[] = [];
  const userSettings = levels.find(
    (level) => level.origin === SettingsOrigin.UserSettings
  );
  const workspaceTrusted =
    workspaceTrust.mode === 'bypass' ||
    isFolderTrustGranted({
      trustRoot: workspaceTrust.trustRoot,
      trustedFolders: userSettings?.settings.general?.trustedFolders,
    });

  for (const level of levels) {
    const config = level.settings.general?.permissionRules;
    const eligible = isPermissionRuleOrigin(level.origin);
    if (!eligible) {
      if (config !== undefined) {
        const sourceId = getHierarchySourceId(level);
        diagnostics.push({
          sourceId,
          code: SettingsRuleResolutionDiagnosticCode.OriginExcluded,
          message: `${level.label ?? level.origin} cannot define permission rules`,
        });
      }
    }

    const remoteOrRuntime =
      level.origin === SettingsOrigin.OrgRemote ||
      level.origin === SettingsOrigin.Runtime;
    if (!eligible || remoteOrRuntime || level.layers === undefined) {
      const legacyLists = getLegacyCommandLists(level.settings);
      const nativeConfig = remoteOrRuntime ? config : undefined;
      if (
        nativeConfig !== undefined ||
        Object.values(legacyLists).some((list) => list.length > 0)
      ) {
        ordered.push({
          sourceId: remoteOrRuntime
            ? level.origin
            : getHierarchySourceId(level),
          level: level.level,
          origin: level.origin,
          displayName: level.label ?? level.origin,
          config: nativeConfig,
          legacyLists,
        });
      }
      continue;
    }

    const workspaceAuthored =
      level.origin === SettingsOrigin.Folder ||
      level.origin === SettingsOrigin.ProjectSettings;
    for (const layer of level.layers ?? []) {
      const sourceId = getLayerSourceId(level.origin, layer);
      if ('error' in layer) {
        diagnostics.push({
          sourceId,
          code: SettingsRuleResolutionDiagnosticCode.SourceUnreadable,
          message: `${layer.filePath}: ${layer.error.message}`,
        });
        continue;
      }

      let layerConfig = layer.settings.general?.permissionRules;
      if (layerConfig !== undefined && workspaceAuthored && !workspaceTrusted) {
        diagnostics.push({
          sourceId,
          code: SettingsRuleResolutionDiagnosticCode.WorkspaceUntrusted,
          message: `${getLayerDisplayName(level, layer)} was excluded because ${workspaceTrust.trustRoot} is not trusted`,
        });
        layerConfig = undefined;
      }
      const legacyLists = getLegacyCommandLists(layer.settings);
      if (
        layerConfig !== undefined ||
        Object.values(legacyLists).some((list) => list.length > 0)
      ) {
        ordered.push(createLayerSource(level, layer, layerConfig, legacyLists));
      }
    }
  }

  return { ordered, diagnostics };
}

/**
 * Whether the org lets members override its subagent tier models. Read from
 * the org level only, so a user file cannot lift the lock.
 */
export function allowsSubagentModelOverrides(
  levels: readonly { level: SettingsLevel; settings: Settings }[]
): boolean {
  return levels.some(
    (entry) =>
      entry.level === SettingsLevel.Org &&
      entry.settings.general?.allowSubagentModelOverrides === true
  );
}

/**
 * A level's subagent tier value, or undefined when it names a concrete model
 * the merged model policy rejects. Skipping it lets the next level's default
 * (usually the org's) apply instead of a model the tier could not run.
 */
export function getPolicyAllowedSubagentSetting(
  level: GeneralSettings,
  key: SubagentSettingKey,
  merged: GeneralSettings
): string | undefined {
  const value = level.subagentModelSettings?.[key];
  if (
    value === undefined ||
    !key.endsWith('Model') ||
    value === SUBAGENT_INHERIT_MODEL ||
    isLatestModelAlias(value)
  ) {
    return value;
  }
  const customModel = findCustomModel(value, merged.customModels ?? []);
  const { allowed } = validateModelAccess({
    model: customModel ? { id: value, customModel } : { id: value },
    policy: merged.modelPolicy,
    deferUnresolvedEndpoint: true,
  });
  return allowed ? value : undefined;
}

let isCustomerHostedDeployment: () => boolean = () => false;

/**
 * Install the process-wide check for a customer-hosted deployment, which
 * this package cannot derive from the host's auth config itself. Read on
 * every resolution, so install it before the first one.
 */
export function setCustomerHostedDeploymentProvider(
  provider: (() => boolean) | null
): void {
  isCustomerHostedDeployment = provider ?? (() => false);
}

/**
 * Whether resolved settings keep the organization's reasoning level rules.
 * The settings manager snapshots this with its other flag inputs so a flag
 * commit that flips it re-resolves.
 */
export function readReasoningEffortPolicyEnabled(): boolean {
  return isReasoningEffortPolicyEnabled({
    flagEnabled: getFlag(FactoryFeatureFlags.OrgReasoningEffortPolicy),
    customerHosted: isCustomerHostedDeployment(),
  });
}

/**
 * Drops reasoning level rules the rollout does not apply, so every reader of
 * resolved settings can treat rules that are present as enforced.
 */
function withoutInactiveReasoningEffortRules(merged: Settings): Settings {
  const modelPolicy = merged.general?.modelPolicy;
  if (!modelPolicy?.disabledReasoningEfforts) return merged;
  if (readReasoningEffortPolicyEnabled()) return merged;
  const { disabledReasoningEfforts: _inactive, ...rest } = modelPolicy;
  return { ...merged, general: { ...merged.general, modelPolicy: rest } };
}

/**
 * Anchors the merged reasoning level rules to the org layer: other layers
 * may add disabled levels, but never switch the org rule off by leaving a
 * model no level (see `combineReasoningEffortRules`).
 */
function withOrgAnchoredReasoningEffortRules(
  merged: Settings,
  levels: readonly HierarchyLevelWithAttribution[]
): Settings {
  const modelPolicy = merged.general?.modelPolicy;
  if (!modelPolicy?.disabledReasoningEfforts) return merged;
  const rulesOf = (fromOrg: boolean) =>
    levels
      .filter((level) => (level.level === SettingsLevel.Org) === fromOrg)
      .reduce<ModelPolicy['disabledReasoningEfforts']>(
        (rules, level) =>
          unionDisabledReasoningEfforts(
            rules,
            level.settings.general?.modelPolicy?.disabledReasoningEfforts
          ),
        undefined
      );
  const disabledReasoningEfforts = combineReasoningEffortRules(
    { disabledReasoningEfforts: rulesOf(true) },
    { disabledReasoningEfforts: rulesOf(false) }
  );
  const { disabledReasoningEfforts: _merged, ...rest } = modelPolicy;
  return {
    ...merged,
    general: {
      ...merged.general,
      modelPolicy: disabledReasoningEfforts
        ? { ...rest, disabledReasoningEfforts }
        : rest,
    },
  };
}

function mergeRecognizedHierarchy(
  levels: HierarchyLevelWithAttribution[]
): Settings {
  const effectiveLevels = resolveAzureCustomModels(
    expandCustomModelEnvRefsForTrustedOrigins(
      sanitizeCustomModelCredentialCommands(
        applyHookScopes(
          applyStrictEnabledPlugins(
            applyOrgMcpServerTurnOff(
              dropMcpServersShadowedByOrg(stripPermissionRules(levels))
            )
          )
        )
      )
    )
  );
  const merged = withoutInactiveReasoningEffortRules(
    withOrgAnchoredReasoningEffortRules(
      mergeHierarchy(effectiveLevels.map((level) => level.settings)),
      effectiveLevels
    )
  );
  const sessionDefaultSettings = resolveSessionDefaultSettings(levels);
  const missionOrchestratorModel = resolveMissionDefault(
    levels,
    (settings) => settings.missionOrchestratorModel
  );
  const missionOrchestratorReasoningEffort = resolveMissionDefault(
    levels,
    (settings) => settings.missionOrchestratorReasoningEffort
  );
  const workerModel = resolveMissionDefault(
    levels,
    (settings) => settings.missionModelSettings?.workerModel
  );
  const workerReasoningEffort = resolveMissionDefault(
    levels,
    (settings) => settings.missionModelSettings?.workerReasoningEffort
  );
  const validationWorkerModel = resolveMissionDefault(
    levels,
    (settings) => settings.missionModelSettings?.validationWorkerModel
  );
  const validationWorkerReasoningEffort = resolveMissionDefault(
    levels,
    (settings) => settings.missionModelSettings?.validationWorkerReasoningEffort
  );
  // Same soft-default precedence as the mission defaults: the org value seeds
  // the choice and a user-level value overrides it. A value the merged
  // model policy no longer admits is skipped so the next level's default wins;
  // otherwise the tool would run Factory order while clients show that default.
  const availableImageGenerationModelIds = getImageModelCatalog(
    levels,
    merged.general ?? {}
  ).map((model) => model.id);
  const imageGenerationModel = resolveMissionDefault(levels, (settings) =>
    availableImageGenerationModelIds.find(
      (modelId) => modelId === settings.imageGenerationModel
    )
  );
  // Locked tiers keep the generic merge, where an org value wins.
  const subagentModelSettings = !allowsSubagentModelOverrides(levels)
    ? {}
    : Object.fromEntries(
        SUBAGENT_SETTING_KEYS.flatMap((key) => {
          const value = resolveMissionDefault(levels, (settings) =>
            getPolicyAllowedSubagentSetting(settings, key, merged.general ?? {})
          );
          return value === undefined ? [] : [[key, value]];
        })
      );
  const hasSubagentDefaults = Object.keys(subagentModelSettings).length > 0;
  const hasMissionDefaults =
    missionOrchestratorModel !== undefined ||
    missionOrchestratorReasoningEffort !== undefined ||
    workerModel !== undefined ||
    workerReasoningEffort !== undefined ||
    validationWorkerModel !== undefined ||
    validationWorkerReasoningEffort !== undefined;

  if (
    !sessionDefaultSettings &&
    !hasMissionDefaults &&
    !hasSubagentDefaults &&
    imageGenerationModel === undefined
  ) {
    return merged;
  }

  return {
    ...merged,
    general: {
      ...(merged.general ?? {}),
      sessionDefaultSettings,
      ...(missionOrchestratorModel !== undefined
        ? { missionOrchestratorModel }
        : {}),
      ...(imageGenerationModel !== undefined ? { imageGenerationModel } : {}),
      ...(hasSubagentDefaults
        ? {
            subagentModelSettings: {
              ...merged.general?.subagentModelSettings,
              ...subagentModelSettings,
            },
          }
        : {}),
      ...(missionOrchestratorReasoningEffort !== undefined
        ? { missionOrchestratorReasoningEffort }
        : {}),
      ...(workerModel !== undefined ||
      workerReasoningEffort !== undefined ||
      validationWorkerModel !== undefined ||
      validationWorkerReasoningEffort !== undefined
        ? {
            missionModelSettings: {
              ...merged.general?.missionModelSettings,
              ...(workerModel !== undefined ? { workerModel } : {}),
              ...(workerReasoningEffort !== undefined
                ? { workerReasoningEffort }
                : {}),
              ...(validationWorkerModel !== undefined
                ? { validationWorkerModel }
                : {}),
              ...(validationWorkerReasoningEffort !== undefined
                ? { validationWorkerReasoningEffort }
                : {}),
            },
          }
        : {}),
    },
  };
}

export function mergeHierarchyWithSessionDefaults(
  levels: HierarchyLevelWithAttribution[]
): ResolvedSettings {
  return resolvedSettings(
    mergeRecognizedHierarchy(
      dropUnrecognizedModelIds(dropUnusableAzureCustomModels(levels))
    )
  );
}

/**
 * Custom model ids that only the organization's remote settings define, so
 * the effective model for such an id is the organization's own. An id another
 * level also defines can resolve to that level's model, for example when
 * resolution drops the organization's row as an unusable Azure endpoint, so
 * it is left out rather than credited to the organization. A generated
 * runtime row identical to the organization's is not another definition: a
 * mission worker's overlay copies the parent's effective models, the
 * organization's own included.
 */
export function getOrganizationOnlyCustomModelIds(
  levels: readonly {
    origin: SettingsOrigin;
    settings: { general?: { customModels?: readonly { id: string }[] } };
  }[]
): ReadonlySet<string> {
  const organizationRows = new Map<string, string>();
  for (const level of levels) {
    if (level.origin !== SettingsOrigin.OrgRemote) continue;
    for (const model of level.settings.general?.customModels ?? []) {
      organizationRows.set(model.id, canonicalJsonStringify(model));
    }
  }
  const origins = new Map<string, Set<SettingsOrigin>>();
  for (const level of levels) {
    for (const model of level.settings.general?.customModels ?? []) {
      if (
        level.origin === SettingsOrigin.RuntimeGenerated &&
        organizationRows.get(model.id) === canonicalJsonStringify(model)
      ) {
        continue;
      }
      const definedBy = origins.get(model.id) ?? new Set<SettingsOrigin>();
      definedBy.add(level.origin);
      origins.set(model.id, definedBy);
    }
  }
  return new Set(
    [...origins]
      .filter(
        ([, definedBy]) =>
          definedBy.size === 1 && definedBy.has(SettingsOrigin.OrgRemote)
      )
      .map(([modelId]) => modelId)
  );
}

/**
 * Every custom-model definition the merge keeps, in authored form and
 * hierarchy order, with its origin. The merge's Azure stage judges each
 * `azure` definition on its own, after `${VAR}` expansion, so one it drops
 * does not shadow a later definition with the same id, even when another
 * definition makes that id usable.
 */
function getMergedCustomModelDefinitions(
  levels: readonly HierarchyLevelWithAttribution[]
): { origin: SettingsOrigin | undefined; model: CustomModel }[] {
  const azureFoundryByok = getFlag(FactoryFeatureFlags.AzureFoundryByok);
  const effectiveLevels = expandCustomModelEnvRefsForTrustedOrigins([
    ...levels,
  ]);
  return levels.flatMap((level, levelIndex) => {
    const effectiveModels =
      effectiveLevels[levelIndex]?.settings.general?.customModels ?? [];
    return (level.settings.general?.customModels ?? []).flatMap(
      (model, modelIndex) => {
        const effectiveModel = effectiveModels[modelIndex];
        return effectiveModel &&
          resolveAzureCustomModelRow(effectiveModel, azureFoundryByok)
          ? [{ origin: level.origin, model }]
          : [];
      }
    );
  });
}

/**
 * The origin of the row that wins `modelId` once resolution drops unusable
 * Azure rows, as the merge picks it. A mission worker's generated overlay
 * copies its parent's effective rows without their origins, so a generated
 * row answers to the first authored level that defines the same row (its
 * position aside), and to none when no level does.
 */
function getEffectiveCustomModelOrigin(
  levels: readonly HierarchyLevelWithAttribution[],
  modelId: string
): SettingsOrigin | undefined {
  const definitions = getMergedCustomModelDefinitions(levels);
  const winner = definitions.find(({ model }) => model.id === modelId);
  if (winner?.origin !== SettingsOrigin.RuntimeGenerated) {
    return winner?.origin;
  }
  const positionless = (model: CustomModel) =>
    canonicalJsonStringify({ ...model, index: undefined });
  const copied = positionless(winner.model);
  return definitions.find(
    ({ origin, model }) =>
      origin !== SettingsOrigin.RuntimeGenerated &&
      positionless(model) === copied
  )?.origin;
}

/**
 * Whether a latest-model alias may fall back to `customModel` on this
 * machine without the user naming it. The level whose row wins its id must
 * be allowed to choose provider destinations (see
 * `getCustomModelCredentialTrust`), so a repository's settings cannot
 * redirect prompts aimed at a Factory model. A row whose credentials or
 * Bedrock fields reference an environment variable this machine lacks, or
 * whose sent request metadata breaks Bedrock's limits, would only fail to
 * start, judged as model initialization judges it.
 */
export function canLatestModelAliasUseCustomModel(
  levels: readonly HierarchyLevelWithAttribution[],
  customModel: CustomModel
): boolean {
  const origin = getEffectiveCustomModelOrigin(levels, customModel.id);
  if (!getCustomModelCredentialTrust(origin).allowEnvRefs) return false;
  if (
    findUnresolvedCustomModelCredential(customModel, {
      ignoreApiKey: replacesCustomModelApiKey(customModel),
      sessionIdFilledLater: true,
    }) !== undefined
  ) {
    return false;
  }
  const { bedrock } = customModel;
  if (!bedrock) return true;
  const sendsRequestMetadata = !isOpenAIBedrockCustomModel(customModel);
  return (
    findUnresolvedBedrockEnvVarRefs({
      bedrock,
      environment: {
        AWS_REGION: getProcessEnvironmentVariable('AWS_REGION'),
        AWS_DEFAULT_REGION: getProcessEnvironmentVariable('AWS_DEFAULT_REGION'),
      },
      sendsRequestMetadata,
    }).length === 0 &&
    !(
      sendsRequestMetadata &&
      bedrock.requestMetadata &&
      getBedrockRequestMetadataViolation(bedrock.requestMetadata)
    )
  );
}

/**
 * Merge settings hierarchy and produce a resolution chain tracking how
 * session default settings were resolved. The chain records which level
 * set or was skipped for each session default key.
 */
export function mergeHierarchyWithChain(
  levels: HierarchyLevelWithAttribution[]
): MergeHierarchyWithChainResult {
  const chain: SettingsResolutionEvent[] = [];
  const resolvedBy: Partial<
    Record<keyof SessionDefaultSettings, SessionDefaultWinner>
  > = {};

  const recognizedLevels = dropUnrecognizedModelIds(
    dropUnusableAzureCustomModels(levels)
  );
  // Walk levels in hierarchy order while applying dedicated session-default
  // precedence. Lower config levels may override org defaults for these keys.
  for (const entry of recognizedLevels) {
    const displayLabel = entry.label ?? settingsLevelToSourceType(entry.level);
    const sessionDefaults = entry.settings.general?.sessionDefaultSettings;

    if (!sessionDefaults) {
      chain.push(
        createResolutionEvent('hierarchy-skip-no-defaults', {
          keys: [],
          action: 'skip',
          source: {
            type: settingsLevelToSourceType(entry.level),
            filePath: entry.folderPath,
          },
          reason: `${displayLabel} — checked, no sessionDefaultSettings found`,
        })
      );
      continue;
    }

    const setKeys: string[] = [];
    const setValues: Record<string, unknown> = {};
    const overrideKeys: string[] = [];
    const overrideValues: Record<string, unknown> = {};
    const overriddenSources = new Set<string>();
    const skipKeys: string[] = [];
    const skippedSources = new Set<string>();
    const precedence = getSessionDefaultPrecedence(entry.level);

    for (const key of SESSION_DEFAULT_KEYS) {
      const value = sessionDefaults[key];
      if (value === undefined) continue;

      const currentWinner = resolvedBy[key];
      if (!currentWinner) {
        resolvedBy[key] = {
          level: entry.level,
          precedence,
          label: displayLabel,
          folderPath: entry.folderPath,
        };
        setKeys.push(key);
        setValues[key] = value;
      } else if (precedence < currentWinner.precedence) {
        resolvedBy[key] = {
          level: entry.level,
          precedence,
          label: displayLabel,
          folderPath: entry.folderPath,
        };
        overrideKeys.push(key);
        overrideValues[key] = value;
        overriddenSources.add(currentWinner.label);
      } else {
        skipKeys.push(key);
        skippedSources.add(currentWinner.label);
      }
    }

    if (setKeys.length > 0) {
      chain.push(
        createResolutionEvent('hierarchy-set', {
          keys: setKeys,
          action: 'set',
          source: {
            type: settingsLevelToSourceType(entry.level),
            filePath: entry.folderPath,
          },
          value: setValues,
          reason: displayLabel,
        })
      );
    }

    if (overrideKeys.length > 0) {
      chain.push(
        createResolutionEvent('hierarchy-override-session-defaults', {
          keys: overrideKeys,
          action: 'override',
          source: {
            type: settingsLevelToSourceType(entry.level),
            filePath: entry.folderPath,
          },
          value: overrideValues,
          reason: `${displayLabel} — overrides ${[...overriddenSources].join(', ')}`,
        })
      );
    }

    if (skipKeys.length > 0) {
      chain.push(
        createResolutionEvent('hierarchy-skip-lower-priority', {
          keys: skipKeys,
          action: 'skip',
          source: {
            type: settingsLevelToSourceType(entry.level),
            filePath: entry.folderPath,
          },
          reason: `${displayLabel} — ignored, overridden by higher-precedence source: ${[...skippedSources].join(', ')}`,
        })
      );
    }
  }

  const settings = mergeRecognizedHierarchy(recognizedLevels);
  return { settings: resolvedSettings(settings), resolutionChain: chain };
}

export function resolveSettingsSnapshot(
  levels: SettingsHierarchyLevel[],
  options: {
    workspaceTrust: WorkspaceTrustResolution;
    revision: number;
  }
): ResolvedSettingsSnapshot {
  const { settings, resolutionChain } = mergeHierarchyWithChain(levels);
  return {
    settings,
    permissionRuleSources: resolvePermissionRuleSources(
      levels,
      options.workspaceTrust
    ),
    resolutionChain,
    revision: options.revision,
  };
}

const ORG_MANAGED_SETTINGS_SOURCE = 'organization managed settings';

/**
 * Organization MCP servers become org-level `mcp.json` entries, so the
 * org row wins a name clash with a member entry. They exist only in memory:
 * when the host stops sending them, they disappear with nothing to clean up.
 */
function toOrgMcpSettings(
  servers: ManagedSettings['orgMcpServers']
): McpSettings | undefined {
  const entries = Object.entries(servers ?? {});
  if (entries.length === 0) return undefined;
  const mcpServers = createNullPrototypeRecord<McpServerConfig>();
  for (const [name, { type, url }] of entries) {
    mcpServers[name] = { type, url, disabled: false };
  }
  return { mcpServers };
}

export function transformManagedSettingsToSettings(
  managed: ManagedSettings
): Settings {
  const hasFields = Object.keys(managed).length > 0;
  if (!hasFields) return {};

  const { orgMcpServers, ...rest } = managed;
  const general = { ...rest } as GeneralSettings;
  if (Array.isArray(general.customModels)) {
    general.customModels = FactorySettingsFolder.parseCustomModelsFromSettings(
      general.customModels
    );
  }
  const mcp = toOrgMcpSettings(orgMcpServers);

  // Lift hooks to top-level Settings.hooks where consumers read them.
  const rawHooks = general.hooks;
  delete general.hooks;
  if (rawHooks === undefined) return { general, ...(mcp && { mcp }) };

  const { hooks, issues } = parseHookSettings(
    rawHooks,
    ORG_MANAGED_SETTINGS_SOURCE,
    ['hooks']
  );
  return {
    general,
    ...(mcp && { mcp }),
    hooks,
    ...(issues.length > 0 ? { hookIssues: issues } : {}),
  };
}
