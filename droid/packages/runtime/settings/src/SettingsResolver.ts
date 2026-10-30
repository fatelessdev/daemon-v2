import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  CURRENT_COMPACTION_MODEL,
  DEFAULT_GENERAL_SETTINGS,
  type CustomModel,
  type GeneralSettings,
  type ManagedSettings,
  type SessionDefaultSettings,
  type Settings,
  type SkillSettings,
  type SettingsResolutionEvent,
  type TrustedFolders,
  ResolvedSettings,
} from '@factory/common/settings';
import { MachineType } from '@factory/droid-sdk-core/protocol/daemon';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { EnvironmentVariable, resolveEnv } from '@factory/environment';
import { logWarn, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import { PROVIDER_PUBLIC_BASE_URLS } from '@factory/utils/llm';
import {
  isAwsBedrockEndpointUrl,
  isCustomModelBaseUrlAllowed,
  isRecognizedModelId,
  stripExecutableCredentialCommands,
} from '@factory/utils/models';
import {
  createResolutionEvent,
  mergeOutputStyleSettings,
  mergeSandboxLevelUpdate,
  resolvedSettings,
  SUBAGENT_INHERIT_MODEL,
} from '@factory/utils/settings';
import { sanitizeSkillName } from '@factory/utils/skills';

import { SettingsOrigin, SettingsRuleResolutionDiagnosticCode } from './enums';
import { FactorySettingsFolder } from './FactorySettingsFolder';
import { mergeCommands } from './mergeCommands';
import { mergeDroids } from './mergeDroids';
import { mergeGeneral } from './mergeGeneral';
import { mergeHooks } from './mergeHooks';
import { mergeMcp } from './mergeMcp';
import { getImageModelCatalog } from './ModelProviders';
import {
  isScopeBelowPluginPolicy,
  resolveStrictPluginPolicyLevel,
} from './PluginSettingsLoader';
import {
  expandCustomModelEnvRefs,
  findCustomModelEnvRefFields,
  withholdCustomModelEnvRefs,
  getCustomModelCredentialTrust,
} from './SettingsParsing';
import { getFlag } from '../../feature-flags/src';
import { isPathEqualOrDescendant } from '../../shell/src/path-comparison';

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

function mergeEntryPatch<T>(
  current: Record<string, T> | undefined,
  patch: Record<string, T | undefined> | undefined
): Record<string, T> {
  const merged = createNullPrototypeRecord<T>();

  for (const [key, value] of Object.entries(current ?? {})) {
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
  updates: SettingsUpdate
): Settings {
  let mergedGeneral = current.general;

  if (updates.general !== undefined && updates.general !== null) {
    const {
      trustedFolders: trustedFolderUpdates,
      enabledPlugins: enabledPluginUpdates,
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
              ...current.general?.sessionDefaultSettings,
              ...updates.general.sessionDefaultSettings,
            }
          : current.general?.sessionDefaultSettings,
      subagentModelSettings:
        updates.general.subagentModelSettings !== undefined
          ? {
              ...current.general?.subagentModelSettings,
              ...updates.general.subagentModelSettings,
            }
          : current.general?.subagentModelSettings,
      missionModelSettings:
        updates.general.missionModelSettings !== undefined
          ? {
              ...current.general?.missionModelSettings,
              ...updates.general.missionModelSettings,
            }
          : current.general?.missionModelSettings,
      ideExtensionPromptedAt:
        updates.general.ideExtensionPromptedAt !== undefined
          ? {
              ...current.general?.ideExtensionPromptedAt,
              ...updates.general.ideExtensionPromptedAt,
            }
          : current.general?.ideExtensionPromptedAt,
      ideActivationNudgedForVersion:
        updates.general.ideActivationNudgedForVersion !== undefined
          ? {
              ...current.general?.ideActivationNudgedForVersion,
              ...updates.general.ideActivationNudgedForVersion,
            }
          : current.general?.ideActivationNudgedForVersion,
      // Trust and plugin entries merge per key (see SettingsUpdate):
      // replacing a map wholesale would let concurrent CLI processes clobber
      // each other's decisions.
      ...(trustedFolderUpdates !== undefined
        ? {
            trustedFolders: mergeEntryPatch(
              current.general?.trustedFolders,
              trustedFolderUpdates
            ),
          }
        : {}),
      ...(enabledPluginUpdates !== undefined
        ? {
            enabledPlugins: mergeEntryPatch(
              current.general?.enabledPlugins,
              enabledPluginUpdates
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

function resolveSessionDefaultSettings(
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

/**
 * When the org sets `allowManagedHooksOnly`, only Org-level hooks survive:
 * managed settings and org-enabled plugins. User/project hooks (including from
 * locally enabled plugins) are dropped so members cannot reintroduce hooks.
 */
function applyManagedHooksOnly(
  levels: HierarchyLevelWithAttribution[]
): HierarchyLevelWithAttribution[] {
  const enabled = levels.some(
    (level) =>
      level.level === SettingsLevel.Org &&
      level.settings.general?.allowManagedHooksOnly === true
  );
  if (!enabled) return levels;

  return levels.map((level) => {
    if (
      level.level === SettingsLevel.Org ||
      level.settings.hooks === undefined
    ) {
      return level;
    }
    const { hooks: _dropped, ...settingsWithoutHooks } = level.settings;
    return { ...level, settings: settingsWithoutHooks };
  });
}

const KNOWN_PROVIDER_BASE_URLS = Object.values(
  PROVIDER_PUBLIC_BASE_URLS
).flatMap((byModelProvider) => Object.values(byModelProvider));

/**
 * True when a model's endpoint may receive the credentials its references
 * expand to: a known provider, an organization-allowlisted URL, or an AWS
 * Bedrock host. `model` must already be expanded: the Bedrock endpoint override
 * may itself hold a reference. A Bedrock row without an override targets the
 * AWS endpoint derived from its region, so that region must itself form an AWS
 * Bedrock host (it is interpolated into the hostname, and a value like
 * `evil.example/x#` would otherwise move the request off AWS). A row without a
 * region takes it from the user's own environment or profile.
 */
function isEnvRefEndpointAllowed(
  model: CustomModel,
  orgAllowedBaseUrls: string[]
): boolean {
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
    isCustomModelBaseUrlAllowed(endpoint, KNOWN_PROVIDER_BASE_URLS) ||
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

export function isWorkspaceTrusted(options: {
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
    isWorkspaceTrusted({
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

function mergeRecognizedHierarchy(
  levels: HierarchyLevelWithAttribution[]
): Settings {
  const effectiveLevels = expandCustomModelEnvRefsForTrustedOrigins(
    sanitizeCustomModelCredentialCommands(
      applyManagedHooksOnly(
        applyStrictEnabledPlugins(stripPermissionRules(levels))
      )
    )
  );
  const merged = mergeHierarchy(effectiveLevels.map((level) => level.settings));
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
    mergeRecognizedHierarchy(dropUnrecognizedModelIds(levels))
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

  const recognizedLevels = dropUnrecognizedModelIds(levels);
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

export function transformManagedSettingsToSettings(
  managed: ManagedSettings
): Settings {
  const hasFields = Object.keys(managed).length > 0;
  if (!hasFields) return {};

  const general = { ...managed } as GeneralSettings;
  if (Array.isArray(general.customModels)) {
    general.customModels = FactorySettingsFolder.parseCustomModelsFromSettings(
      general.customModels
    );
  }

  // Lift hooks to top-level Settings.hooks where consumers read them.
  const hooks = general.hooks;
  delete general.hooks;

  return hooks !== undefined ? { general, hooks } : { general };
}
