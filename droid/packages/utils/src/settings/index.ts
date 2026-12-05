import { CLOUD_SYNC_OMITTED_SESSION_SETTINGS_KEYS } from '@factory/common/session/settings';
import {
  ENV_VAR_REFERENCE_REGEX_SOURCE,
  HOOK_EXACT_NAMES_MATCHER,
  RETIRED_MANAGED_SETTINGS_KEYS,
  SETTINGS_STATE,
  type HookCommand,
  type ManagedSettingsResponse,
  type ResolvedSettings,
  type Settings,
} from '@factory/common/settings';
import { AnthropicConversationCacheMode } from '@factory/droid-sdk-core/protocol/shared';
import { MetaError } from '@factory/logging/errors';

import { formatShellCommand } from '../git';
import { scrubSecrets } from '../secretScrubber';
import { isCredentialIdentifier } from '../secretScrubber/helpers';

import type { SessionSettings } from '@factory/common/session/settings';
import type { HookExecutionStartedNotification } from '@factory/droid-sdk-core/protocol/droid';

/** Keep the existing value shape, but distinguish effective roots from edits. */
export function resolvedSettings(settings: Settings): ResolvedSettings {
  return Object.defineProperty(
    { ...settings, [SETTINGS_STATE]: 'resolved' as const },
    SETTINGS_STATE,
    { enumerable: false }
  );
}

export function assertAuthoredSettings(settings: unknown): void {
  if (
    settings &&
    typeof settings === 'object' &&
    SETTINGS_STATE in settings &&
    settings[SETTINGS_STATE] === 'resolved'
  ) {
    throw new MetaError('Resolved settings cannot be persisted');
  }
}

type CloudSessionSettings = Omit<
  SessionSettings,
  keyof typeof CLOUD_SYNC_OMITTED_SESSION_SETTINGS_KEYS
>;

const MAX_CLOUD_CHILD_SESSION_USAGE_RECORDS = 1_000;

/** Remove machine-local settings before persisting a session settings snapshot. */
export function getCloudSessionSettings(
  settings: SessionSettings
): CloudSessionSettings {
  const cloudSettings = { ...settings };
  for (const key of Object.keys(CLOUD_SYNC_OMITTED_SESSION_SETTINGS_KEYS)) {
    Reflect.deleteProperty(cloudSettings, key);
  }
  if (
    cloudSettings.childInclusiveTokenUsageBySessionId &&
    Object.keys(cloudSettings.childInclusiveTokenUsageBySessionId).length >
      MAX_CLOUD_CHILD_SESSION_USAGE_RECORDS
  ) {
    cloudSettings.childInclusiveTokenUsageBySessionId = Object.fromEntries(
      Object.entries(cloudSettings.childInclusiveTokenUsageBySessionId).slice(
        -MAX_CLOUD_CHILD_SESSION_USAGE_RECORDS
      )
    );
  }
  return cloudSettings;
}

const WHOLE_VALUE_ENV_VAR_REFERENCE_REGEX = new RegExp(
  `^(?:${ENV_VAR_REFERENCE_REGEX_SOURCE})$`
);

/**
 * Returns whether a managed custom-model value is entirely a `${VAR}`
 * reference, which callers preserve because it contains no inline secret.
 *
 * Shared so the write-time validator, the member projection, and the
 * organization settings editor agree on what counts as secret-free.
 */
export function isEnvVarReference(value: string | undefined): boolean {
  return value !== undefined && WHOLE_VALUE_ENV_VAR_REFERENCE_REGEX.test(value);
}

// `Cookie` carries session credentials but is not named like a credential.
function isCredentialCustomModelExtraHeaderName(name: string): boolean {
  return isCredentialIdentifier(name) || name.toLowerCase() === 'cookie';
}

/**
 * Returns whether a header is `X-Client-Id`, the only header members received
 * before credential detection existed. It skips the value check so stored
 * configurations keep working; servers warn when its value looks secret.
 */
export function isClientIdCustomModelExtraHeader(name: string): boolean {
  return name.toLowerCase() === 'x-client-id';
}

/** Returns whether a literal header value is detected as a secret. */
export function isLikelySecretCustomModelExtraHeaderValue(
  name: string,
  value: string | undefined
): boolean {
  if (value === undefined || isEnvVarReference(value)) return false;
  const header = `${name}: ${value}`;
  return scrubSecrets(header) !== header;
}

/**
 * Returns whether a managed custom-model header is safe to deliver to
 * organization members. A `${VAR}` reference is always safe because it is
 * resolved on the client. Otherwise the header must not be named like a
 * credential, and its literal value must not be detected as a secret.
 */
export function isMemberVisibleCustomModelExtraHeader(
  name: string,
  value: string | undefined
): boolean {
  if (isEnvVarReference(value)) return true;
  if (isCredentialCustomModelExtraHeaderName(name)) return false;
  if (isClientIdCustomModelExtraHeader(name)) return true;
  return !isLikelySecretCustomModelExtraHeaderValue(name, value);
}

/**
 * The form two managed-settings allowlist emails share when they name the same
 * member. Allowlist writers dedupe and remove with it so they agree with
 * `isEmailInAllowlist`.
 */
export function normalizeAllowlistEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Case-insensitive match against a managed-settings email allowlist. */
export function isEmailInAllowlist(
  allowlist: readonly string[] | undefined,
  email: string | null | undefined
): boolean {
  if (!email || !allowlist || allowlist.length === 0) return false;
  const normalized = normalizeAllowlistEmail(email);
  return allowlist.some(
    (entry) => normalizeAllowlistEmail(entry) === normalized
  );
}

/**
 * Drops retired managed-settings keys from a known object without altering
 * stored source data.
 */
export function omitRetiredManagedSettingsPolicy<T>(value: T): T {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !RETIRED_MANAGED_SETTINGS_KEYS.some((key) => key in value)
  ) {
    return value;
  }
  const rest = { ...value };
  for (const key of RETIRED_MANAGED_SETTINGS_KEYS) {
    Reflect.deleteProperty(rest, key);
  }
  return rest;
}

/**
 * The stored Anthropic conversation cache mode. An unset value, or one written
 * by a newer release, reads as the five-minute default.
 */
export function resolveAnthropicConversationCacheMode(
  value: unknown
): AnthropicConversationCacheMode {
  return (
    Object.values(AnthropicConversationCacheMode).find(
      (mode) => mode === value
    ) ?? AnthropicConversationCacheMode.FiveMinutes
  );
}

/**
 * Whether a member managed-settings response admits the caller to evaluation
 * surfaces. Legacy servers (no `evaluationsPolicySupported`) sent the raw org
 * toggle, which can be false for an allowlisted member, so they keep
 * flag-only exposure. Failed reads never admit. The backend still authorizes
 * every operation.
 */
export function isEvaluationsMemberResponseAdmitted(
  response: ManagedSettingsResponse | undefined
): boolean {
  if (!response?.success) return false;
  if (response.evaluationsPolicySupported !== true) return true;
  return response.settings?.evaluationsEnabled === true;
}

/**
 * The names a hook matcher lists, or undefined when Claude Code's matcher
 * grammar reads it as a regular expression.
 */
export function getHookMatcherExactNames(
  matcher: string
): string[] | undefined {
  if (!HOOK_EXACT_NAMES_MATCHER.test(matcher)) return undefined;
  return matcher
    .split(/[|,]/)
    .map((name) => name.trim())
    .filter(Boolean);
}

export {
  MISSION_SETTING_KEYS,
  MISSION_WORKER_ROLES,
  PROVIDER_ID_PATTERN,
  SUBAGENT_INHERIT_MODEL,
  SUBAGENT_SETTING_KEYS,
  SUBAGENT_TIERS,
} from './constants';
export {
  domainMatchesPattern,
  mergeOutputStyleSettings,
  unionMergeArrays,
} from './merge-utils';
export {
  getIndependentCustomCandidates,
  normalizeFactoryRouterRules,
  resolveAutoModelCandidates,
  resolveAutoModelPoolModelIds,
  isRoutedModelVisibilityPolicy,
  resolveGroupRoutedModelVisibilityPolicy,
  resolveRoutedModelVisibility,
} from './factoryRouterRules';
export {
  getGitHubRepoFromGitUrl,
  getGitHubRepoFromShorthand,
  parseMarketplaceSource,
  redactGitUrl,
  redactGitUrlsInText,
  replaceGitUrlsInText,
  stripQueryAndFragment,
  toClassifiedError,
  toRedactedGitError,
} from './marketplaceSource';
export {
  missionWorkerRoleModelKey,
  missionWorkerRoleReasoningKey,
} from './mission';
export {
  createResolutionEvent,
  settingsProvenance,
  modelFacts,
  modelChange,
  effortChanges,
  modelPreferenceChanges,
  modelUpgradeFacts,
  settingsProvenanceFromChain,
} from './resolution';
export { mergeSandboxSettings, mergeSandboxLevelUpdate } from './sandbox';
export { resolveSubagentBehavior, shouldPlayInFocusMode } from './soundGating';
export {
  bracePluginEnvVars,
  expandPluginEnvVars,
  pluginEnvVars,
  referencesPluginData,
  referencesPluginRoot,
  toCmdPluginEnvVars,
} from './pluginEnvVars';
export { subagentModelKey, subagentReasoningKey } from './subagent';
export {
  canUseCustomModelForm,
  createCustomModelEditorJson,
  createCustomModelEditorState,
  customModelPresetChangeRisksUserData,
  detectCustomModelBaseModelId,
  getCustomModelEditorFields,
  getCaseInsensitiveDuplicateHeaderNames,
  getCustomModelEditorIssueMessage,
  getCustomModelEditorPresets,
  getCustomModelEditorSecrets,
  getCustomModelPreset,
  getCustomModelSuggestions,
  getWrappedCustomModel,
  parseCustomModelObject,
  reduceCustomModelEditor,
  validateCustomModelEditor,
  validateModelProviderEditor,
} from './customModelEditor';
export { getAzureProviderModelCandidate } from './schema';
export {
  configurationReviewFiles,
  configurationReviewText,
} from './configurationReview';
export type { ConfigurationReviewState } from './types';

export function formatPluginInstallPath(installPath: string): string {
  const normalized = installPath.replace(/\\/g, '/');
  for (const marker of ['/.factory-dev/', '/.factory/']) {
    const markerIndex = normalized.indexOf(marker);
    if (markerIndex !== -1) {
      return `~${normalized.slice(markerIndex)}`;
    }
  }
  if (normalized.length <= 96) return normalized;
  return `…${normalized.slice(-95)}`;
}

/**
 * How a hook command reads to people. Exec form renders as a quoted shell
 * line, so a file path containing spaces stays visibly one word.
 */
export function describeHookCommand(
  hook: Readonly<Pick<HookCommand, 'command' | 'args'>>
): string {
  return hook.args
    ? formatShellCommand([hook.command, ...hook.args])
    : hook.command;
}

/**
 * The `hookCommands` every hook display and persistence surface carries: a
 * command as people read it (exec form quoted as one shell line) and its
 * timeout, with the runtime-only fields left behind.
 */
export function toProtocolHookCommands(
  commands: readonly Readonly<
    Pick<HookCommand, 'command' | 'args' | 'timeout'>
  >[]
): HookExecutionStartedNotification['hookCommands'] {
  return commands.map((cmd) => ({
    command: describeHookCommand(cmd),
    timeout: cmd.timeout,
  }));
}

export type {
  SettingsProvenanceFact,
  MissionWorkerRole,
  ResolvedAutoModelCandidate,
  ResolvedRoutedModelVisibility,
  SubagentSettingKey,
  SubagentTier,
} from './types';

export {
  SettingsProvenanceSource,
  SettingsProvenanceIntent,
  SettingsProvenanceReason,
} from './enums';
