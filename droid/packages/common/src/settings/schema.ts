import { z } from 'zod';

import {
  DroidHookEventSchema,
  type DroidHookEvent,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  ModelID,
  ReasoningEffort,
  ROUTER_MODEL_IDS,
  type BuiltInModelID,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  createCustomModelSchemas,
  McpOAuthConfigSchema,
  SandboxModeSchema,
  MissionModelSettingsSchema,
  SettingsLevel,
  ModelProviderWriteSchema,
} from '@factory/droid-sdk-core/protocol/settings';
import {
  AnthropicConversationCacheMode,
  AutonomyLevel,
  AutonomyMode,
  DroidInteractionModeSchema,
  filterInvalidArrayEntries,
  tolerantPinnedOptional,
  wireRole,
} from '@factory/droid-sdk-core/protocol/shared';

import { PERSONA_CONNECTOR_SLUGS } from '../api/connectors/constants';
import { MAX_EVAL_TASK_CONCURRENCY } from '../api/evaluations/constants';
import { ImageModelId } from '../api/image-models/enums';
import { UserMcpServersPolicySchema } from '../api/mcp-servers/user/schemas';
import { AuditSource } from '../api/organization/audit';
import {
  OpenAiPspConsentRequestSchema,
  OpenAiPspConsentResponseSchema,
} from '../api/organization/compliance-restrictions/schemas';
import {
  OrgMcpServersConfigSchema,
  OrgMcpServersSchema,
  SetOrgMcpServerRequestSchema,
} from '../api/organization/mcp-servers/schemas';
import { TranscriptionModelId } from '../api/transcription-models/enums';
import { LocalSignalsIssueTrackerSchema } from '../api/v0/local-signals/schemas';
import { UpdateComputerAccessRequestSchema } from '../api/v0/organization/computer-access/schema';
import {
  LogoAnimationMode,
  ToolOutputDisplay,
  ToolResultDisplay,
  TuiDisplay,
} from '../cli/enums';
import {
  API_KEY_MAX_LIFETIME_MAX_DAYS,
  API_KEY_MAX_LIFETIME_MIN_DAYS,
} from '../factoryApiKeys/constants';
import { ONBOARDING_WORK_ROLES } from '../organization/constants';
import { FactoryTier } from '../organization/enums';
import { OnboardingWorkRole } from '../organization/onboarding/enums';
import { MODEL_EXPLICIT_OPT_IN_INTENDED_USE_MAX_LENGTH } from '../policy/constants';
import { ModelExplicitOptInRequirementKind } from '../policy/enums';
import { StrictPermissionRulesConfigSchema } from '../policy/ruleSchemas';
import {
  TolerantPolicyModelIdArraySchema,
  UserModelPolicySchema,
} from '../policy/schemas';
import {
  ADVANCED_ANALYTICS_CONSENT_VERSION,
  ENV_VAR_REFERENCE_REGEX_SOURCE,
  FACTORY_ROUTER_CANDIDATE_CARD_MAX_LENGTH,
  FACTORY_ROUTER_GUIDANCE_MAX_LENGTH,
  FACTORY_ROUTER_RULE_GUIDANCE_MAX_LENGTH,
  FACTORY_ROUTER_RULE_WHEN_MAX_LENGTH,
  FACTORY_ROUTER_RULES_MAX_COUNT,
  HOOK_TIMEOUT_MAX_SECONDS,
  MAX_OUTPUT_STYLE_PROMPT_BYTES,
  MODEL_ALLOW_LIST_NAMES_NO_RECOGNIZED_MODEL_MESSAGE,
  UNRESOLVABLE_ENV_VAR_SIGIL_REGEX_SOURCE,
} from './constants';
import {
  DiffMode,
  FileEditToolProfile,
  McpImpactLevel,
  ReadinessReportUploadMode,
  RoutedModelVisibilityPolicy,
  SoundFocusMode,
  SubagentAutonomyLevel,
  SubagentSoundMode,
  TodoDisplayMode,
} from './enums';

import type { LocalSignalsIssueTracker } from '../api/v0/local-signals/types';
import type { ValidationError } from './types';

// =============================================================================
// Session Default Settings Schema
// =============================================================================

const ReasoningEffortSchema = z.nativeEnum(ReasoningEffort);

/** Internal harness setting, never part of public SDK model authoring. */
export const InternalCustomModelFieldsSchema = z.object({
  fileEditToolProfile: z
    .nativeEnum(FileEditToolProfile)
    .optional()
    .describe(
      'Optional file-tool override for exceptional model harnesses. Use "apply-patch" to advertise ApplyPatch or "create-edit" to advertise Create and Edit. This setting takes precedence over registry overrides, registry provider identity, and GPT/Codex/o-series name inference.'
    ),
});

// Supplied to the SDK-core custom-model contracts rather than defined there,
// so the public SDK bundle never carries the `ModelID` values.
const BuiltInModelIDSchema = z.custom<BuiltInModelID>(
  (value) =>
    typeof value === 'string' &&
    Object.values(ModelID).some((modelId) => modelId === value) &&
    !ROUTER_MODEL_IDS.some((routerId) => routerId === value),
  {
    message: 'Must be a supported built-in model ID.',
  }
);

const customModelSchemas = createCustomModelSchemas(BuiltInModelIDSchema);

/**
 * Public configuration consumed by both authoring and runtime parsing.
 * Internal harness settings extend this contract separately.
 * Runtime must preserve this output, applying only runtime defaults and
 * environment resolution. Historical tolerance belongs in its compatibility
 * adapter, not in this contract.
 * Reject unknown fields rather than silently dropping a pasted override.
 * Environment references remain unresolved until the model is used.
 */
export const CustomModelConfigurationSchema = wireRole(
  customModelSchemas.configuration,
  'write'
);

/**
 * The managed contract without the internal harness fields: V0's
 * enterprise-controls schema derives from it, while runtime parsing reads
 * `ManagedCustomModelSchema`.
 */
export const ManagedCustomModelWithoutInternalFieldsSchema =
  customModelSchemas.managed;

export const ManagedCustomModelObjectSchema = customModelSchemas.managed
  .innerType()
  .extend(InternalCustomModelFieldsSchema.shape);

export const ManagedCustomModelSchema = customModelSchemas.managed.and(
  InternalCustomModelFieldsSchema
);
export const CustomModelsSchema = z.array(ManagedCustomModelSchema);

export const AutonomyModeSchema = z.nativeEnum(AutonomyMode);

export const SessionDefaultSettingsSchema = z.object({
  model: z.string().optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  interactionMode: DroidInteractionModeSchema.optional(),
  autonomyLevel: z.nativeEnum(AutonomyLevel).optional(),
  autonomyMode: AutonomyModeSchema.optional().describe(
    'Deprecated: use interactionMode + autonomyLevel instead.'
  ),
  specModeModel: z.string().optional(),
  specModeReasoningEffort: ReasoningEffortSchema.optional(),
  /** New sessions start in Fusion; saved together with the Fusion lead as `model`. */
  fusion: z.boolean().optional(),
});

// =============================================================================
// Model Policy Schema (for org-level model access control)
// =============================================================================

/**
 * A lenient model ID array that silently drops unrecognized values instead of
 * failing validation. This is critical for backward compatibility: when a ModelID
 * enum value is removed (e.g. after an EAP model cleanup), any Firestore
 * documents still referencing the old ID will have it filtered out rather than
 * causing the entire settings object to fail parsing. Image and transcription
 * model ids left `ModelID`, but stored settings may still name them, so they
 * are kept.
 */
const modelIdValues: ReadonlySet<string> = new Set(Object.values(ModelID));
const FormerModelIdSchema = z.nativeEnum({
  ...ModelID,
  ...ImageModelId,
  ...TranscriptionModelId,
});
const formerModelIdValues: ReadonlySet<string> = new Set(
  Object.values(FormerModelIdSchema.enum)
);
const tolerantModelIdArray = z
  .array(z.string())
  .transform((ids) =>
    ids.filter((id): id is ModelID | ImageModelId | TranscriptionModelId =>
      formerModelIdValues.has(id)
    )
  );
// Image and transcription ids are still accepted but dropped: none requires
// explicit opt-in.
const isModelId = (id: string): id is ModelID => modelIdValues.has(id);
const strictModelIdArray = z
  .array(FormerModelIdSchema)
  .transform((ids) => ids.filter(isModelId));

export const ModelPolicySchema = z.object({
  allowedModelIds: TolerantPolicyModelIdArraySchema.optional(),
  blockedModelIds: TolerantPolicyModelIdArraySchema.optional(),
  allowCustomModels: z.boolean().optional(),
  allowedBaseUrls: z.array(z.string()).optional(),
  allowAllFactoryModels: z.boolean().optional(),
  isFastModelsAllowed: z.boolean().optional(),
  requireExplicitOptInModelIds: tolerantModelIdArray.optional(),
  allowFactoryRouterByok: z.boolean().optional(),
  factoryRouterByokOnly: z.boolean().optional(),
  /**
   * Reasoning levels the org has disabled, by model id. A denylist: a model
   * or level that is absent stays allowed. Unrecognized levels are dropped
   * rather than failing the whole settings document, so a level added later
   * never breaks a reader that predates it.
   */
  disabledReasoningEfforts: z
    .record(z.string(), filterInvalidArrayEntries(ReasoningEffortSchema))
    .optional(),
  /**
   * Server-derived, never admin-set: the org has no active subscription, so
   * the LLM proxy rejects Factory-managed inference. Auto Model then routes
   * only to the user's own models.
   */
  managedInferenceUnentitled: z.boolean().optional(),
});

// =============================================================================
// Plugin Schemas
// =============================================================================

// The installable subset of `SettingsLevel`; a plugin has no folder-level
// install. A `nativeEnum` over that subset, not a `z.enum`, because only
// `nativeEnum` infers `SettingsLevel`, and a string-literal union will not
// assign to the enum-typed `scope`.
const PluginScopeSchema = z.nativeEnum({
  Org: SettingsLevel.Org,
  Project: SettingsLevel.Project,
  User: SettingsLevel.User,
});

const PluginAuthorSchema = z.object({
  name: z.string(),
  email: z.string().email().optional(),
  url: z.string().url().optional(),
});

const InstalledNpmMetadataSchema = z.object({
  spec: z.string(),
  version: z.string(),
  resolved: z.string().optional(),
  integrity: z.string().optional(),
});

// =============================================================================
// Marketplace Schemas
// =============================================================================

// A Git branch or tag name. A full commit SHA must use the `sha` field. Git
// refuses ref names starting with `-`, and `git fetch` would read one as an
// option.
const GitRefSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (ref) => !ref.startsWith('-'),
    'A branch or tag name can\'t start with "-". Remove the leading dash.'
  );
// A full 40-character Git commit SHA (matches Claude Code's plugin source schema).
// The case classes are spelled out because OpenAPI `pattern` generation drops
// the `i` flag, which would reject mixed-case SHAs at the API boundary.
const GitShaSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{40}$/, 'Expected a full 40-character commit SHA');
// A github.com clone URL, browser link or SSH address, with optional userinfo.
// Only the first two path segments are captured so a deep link such as
// `/owner/repo/tree/main/dir` still resolves to the repository. A numeric
// `:port` after a scheme host is never read as the owner, and git reads
// everything after an SCP `:` as the path, so that form must name exactly
// `owner/repo`.
const GITHUB_REPOSITORY_URL_PATTERN =
  /^(?:(?:git\+)?(?:https?|git|ssh):\/\/(?:[^@/]+@)?github\.com(?:\/|:(?!\d+(?:\/|$)))|(?:[^@/]+@)?github\.com(?:\/|:(?=[^/]+\/[^/]+$)))([^/]+)\/([^/]+)/i;

// Persisted `repo` values may be clone URLs, browser links, or carry a
// trailing `.git`; all must canonicalize to `owner/repo` rather than be
// rejected, because one failing entry invalidates the whole managed-settings
// document and with it the org's `strictKnownMarketplaces` allowlist.
const canonicalizeGitHubRepository = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim().replace(/\/+$/, '');
  const repositoryUrl = GITHUB_REPOSITORY_URL_PATTERN.exec(trimmed);
  const repository = repositoryUrl
    ? `${repositoryUrl[1]}/${repositoryUrl[2]}`
    : trimmed;
  return repository.replace(/\.git$/i, '');
};

const GitHubRepositorySchema = z.preprocess(
  canonicalizeGitHubRepository,
  z
    .string()
    .regex(
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
      'Expected a GitHub repository in owner/repo format'
    )
);

const GitHubMarketplaceSourceSchema = z.object({
  source: z.literal('github'),
  repo: GitHubRepositorySchema,
  ref: GitRefSchema.optional(),
  sha: GitShaSchema.optional(),
});

const UrlMarketplaceSourceSchema = z.object({
  source: z.literal('url'),
  url: z.string(),
  ref: GitRefSchema.optional(),
  sha: GitShaSchema.optional(),
});

const LocalMarketplaceSourceSchema = z.object({
  source: z.literal('local'),
  path: z.string(),
});

/**
 * The spellings that address the repository root itself. Accepted for
 * compatibility with persisted `git-subdir` rows; every other subdirectory
 * path must stay relative and contained within the clone.
 */
export const GIT_SUBDIR_ROOT_PATHS = new Set(['', '.']);

// A trailing separator is decoration on an otherwise valid path, so it is
// dropped before validation. Dropping it must not turn a rejected absolute
// path such as `/` into the accepted root spelling.
const normalizeGitSubdirPath = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  const withoutTrailingSeparators = trimmed.replace(/[/\\]+$/, '');
  return withoutTrailingSeparators === '' ? trimmed : withoutTrailingSeparators;
};

const GitSubdirPathSchema = z.preprocess(
  normalizeGitSubdirPath,
  z
    .string()
    .refine(
      (subdirPath) =>
        GIT_SUBDIR_ROOT_PATHS.has(subdirPath) ||
        (!/^(?:[A-Za-z]:)?[/\\]/.test(subdirPath) &&
          !subdirPath
            .split(/[/\\]/)
            .some(
              (segment) => segment === '.' || segment === '..' || segment === ''
            )),
      'Expected a relative subdirectory path without parent traversal'
    )
);

const GitSubdirMarketplaceSourceSchema = z.object({
  source: z.literal('git-subdir'),
  url: z.string(),
  path: GitSubdirPathSchema,
  ref: GitRefSchema.optional(),
  sha: GitShaSchema.optional(),
});

export const MarketplaceSourceSchema = z.discriminatedUnion('source', [
  GitHubMarketplaceSourceSchema,
  UrlMarketplaceSourceSchema,
  LocalMarketplaceSourceSchema,
  GitSubdirMarketplaceSourceSchema,
]);

export const InstalledPluginEntrySchema = z.object({
  scope: PluginScopeSchema,
  installPath: z.string(),
  version: z.string(),
  installedAt: z.string(),
  lastUpdated: z.string(),
  // Source is a string identifier (e.g., "github:owner/repo" or marketplace name)
  // Not MarketplaceSourceSchema to keep plugin tracking simple
  source: z.string(),
  marketplaceSourceHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  // The source outside the marketplace this artifact was cloned from, which
  // load-time policy authorizes instead of the mutable current manifest. Null
  // when the artifact came from the marketplace itself or npm. Absent (or
  // unreadable) on older entries, which fall back to the manifest check.
  externalSource: MarketplaceSourceSchema.nullable()
    .optional()
    .catch(undefined),
  // The full commit an unpinned external source was cloned at, which its
  // short `version` cannot fetch again. Absent for every other artifact.
  externalCommit: GitShaSchema.optional().catch(undefined),
  // npm-source plugins additionally record the resolved package metadata
  // so auto-update can detect new publishes for `latest`/range specs and so
  // the installed cache identity ties to the npm version, not the wrapper
  // marketplace's git revision.
  npm: InstalledNpmMetadataSchema.optional(),
  // Cloud-only installs load portable components, including executable hooks,
  // but do not grant MCP or output styles. This is not an execution sandbox.
  portableOnly: z.boolean().optional(),
});

export const InstalledPluginsRegistrySchema = z.object({
  schemaVersion: z.number(),
  plugins: z.record(z.array(InstalledPluginEntrySchema)),
});

// POSIX root, Windows drive or UNC root, or a `~` home reference. Deliberately
// a regex and not `path.isAbsolute`: this runs in the browser and on the
// backend, where the authoring admin's platform is unknown, so a Windows
// admin's `C:\approved-plugins` has to pass validation on a Linux server. The
// client-side counterpart (`isStableLocalMarketplaceSource` in
// @factory/runtime/plugins) uses the platform's own `path.isAbsolute`, since
// there the only question is how *this* machine will resolve the path.
export const STABLE_LOCAL_PATH_PATTERN =
  /^(?:\/|[A-Za-z]:[/\\]|\\\\|~(?:$|[/\\]))/;

// Whether a local marketplace path names one fixed directory. A relative path
// such as `./plugins` resolves against whatever directory the CLI happens to
// run in, so it names a different marketplace per project and can never be
// matched against a recorded registration source. The path is tested as
// saved, untrimmed, because clients apply `path.isAbsolute` to the raw value.
const isStableLocalMarketplacePath = (localPath: string): boolean =>
  STABLE_LOCAL_PATH_PATTERN.test(localPath);

/** A source the strict allowlist can match; clients drop relative local paths. */
const StableMarketplaceSourceSchema = MarketplaceSourceSchema.refine(
  (source) =>
    source.source !== 'local' || isStableLocalMarketplacePath(source.path)
);

// npm package names: scoped (`@scope/name`) or unscoped. Allow lowercase
// letters, digits, `_`, `-`, `.`, and a single optional scope prefix.
const NpmPackageNameSchema = z
  .string()
  .trim()
  .min(1)
  .regex(
    /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/,
    'Expected an npm package name (e.g. "lodash" or "@scope/pkg")'
  );

// npm version/range/dist-tag. Reject specs that would bypass the
// package-name + registry contract: file:, git+https:, http:, npm: aliases,
// tarball URLs, and relative or absolute paths. Allows exact versions
// (`2.1.0`), ranges (`^2.0.0`, `~1.5.0`, `>=1 <2`, `1.x`, `*`), and
// dist-tags (`latest`, `next`).
const NpmVersionSpecSchema = z
  .string()
  .trim()
  .min(1)
  .refine((v) => !/[:/\\]/.test(v) && !v.startsWith('.'), {
    message:
      'Expected a semver version, range, or dist-tag (e.g. "2.1.0", "^2.0.0", "latest"); file/git/url/path/alias specs are not accepted',
  });

// Plugin-only registry URL. Tighter than `z.string().url()`: require https,
// no embedded userinfo, no query, no fragment. Hostnames are unrestricted
// so internal/private registries continue to work.
const NpmRegistryUrlSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) => {
      if (!URL.canParse(value)) return false;
      const parsed = new URL(value);
      if (parsed.protocol !== 'https:') return false;
      if (parsed.username !== '' || parsed.password !== '') return false;
      if (parsed.search !== '' || parsed.hash !== '') return false;
      return true;
    },
    {
      message:
        'Expected an https registry URL with no embedded credentials, query string, or fragment',
    }
  );

// Plugin-only source. Not part of MarketplaceSourceSchema, so it's only
// accepted inside an individual plugin entry's `source` field — matching
// Claude Code, which rejects `npm` as a marketplace source.
const NpmAuthTokenEnvVarSchema = z
  .string()
  .trim()
  .min(1)
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]*$/,
    'Expected a valid environment variable name (e.g. "JFROG_NPM_TOKEN")'
  );

export const NpmMarketplacePluginSourceSchema = z.object({
  source: z.literal('npm'),
  package: NpmPackageNameSchema,
  version: NpmVersionSpecSchema.optional(),
  registry: NpmRegistryUrlSchema.optional(),
  authTokenEnvVar: NpmAuthTokenEnvVarSchema.optional(),
});

// Plugin-only source, like `npm`: a zip downloaded over HTTPS. Only the gated
// install path parses it. Manifests read every archive entry as an unknown
// source, so one malformed entry cannot reject the whole manifest on a client
// where archive sources are off. URL, pin, and token-variable rules are
// enforced by the installer (`installArchivePluginSource`).
export const ArchiveMarketplacePluginSourceSchema = z.object({
  source: z.literal('archive'),
  url: z.string().trim().min(1),
  sha256: z.string().trim().toLowerCase().optional(),
  authTokenEnvVar: z.string().trim().optional(),
});

/** Plugin entry sources this client can install. */
export const KnownMarketplacePluginSourceSchema = z.union([
  MarketplaceSourceSchema,
  NpmMarketplacePluginSourceSchema,
]);

export const MarketplaceEntrySchema = z.object({
  source: MarketplaceSourceSchema,
  installLocation: z.string(),
  lastUpdated: z.string(),
  autoUpdate: z.boolean().default(true),
});

// Plugin entries in third-party manifests may use source types we don't know about yet.
// Accept known types with full validation, fall through to a generic object for unknown ones.
// The refine guard ensures malformed known sources (e.g. git-subdir missing path) are
// rejected rather than silently accepted as unknown.
const knownSourceTypes = new Set([
  'github',
  'url',
  'local',
  'git-subdir',
  'npm',
]);

const MarketplacePluginSourceSchema = z.union([
  z.string(),
  KnownMarketplacePluginSourceSchema,
  z
    .object({ source: z.string() })
    .passthrough()
    .refine((obj) => !knownSourceTypes.has(obj.source), {
      message: 'Known source type with invalid shape',
    }),
]);

const MarketplacePluginEntrySchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  source: MarketplacePluginSourceSchema,
  category: z.string().optional(),
  homepage: z.string().optional(),
  tags: z.array(z.string()).optional(),
});

function isPrintableCharacter(character: string): boolean {
  const codePoint = character.codePointAt(0);
  return (
    codePoint !== undefined &&
    codePoint > 0x1f &&
    (codePoint < 0x7f || codePoint > 0x9f)
  );
}

const MarketplaceManifestNameSchema = z
  .string()
  .transform((value) => [...value].filter(isPrintableCharacter).join(''));

/** Ordered manifest candidates shared by every marketplace reader. */
export const MARKETPLACE_MANIFEST_PATHS: readonly string[] = [
  '.factory-plugin/marketplace.json',
  '.claude-plugin/marketplace.json',
];

export const MarketplaceManifestSchema = z.object({
  name: MarketplaceManifestNameSchema,
  description: z.string().optional(),
  owner: PluginAuthorSchema.optional(),
  plugins: z.array(MarketplacePluginEntrySchema),
});

const ExtraMarketplaceEntrySchema = z.object({
  source: MarketplaceSourceSchema,
});

export const ValidationErrorSchema = z.object({
  path: z.string(),
  message: z.string(),
});

// Enum issues quote the rejected input; repair details must never echo a
// stored source value back to the admin UI or logs.
const describeEntryIssue = (issue: z.ZodIssue): string =>
  issue.code === z.ZodIssueCode.invalid_enum_value ||
  issue.code === z.ZodIssueCode.invalid_union_discriminator
    ? `Use one of: ${issue.options.map(String).join(', ')}.`
    : issue.message;

// =============================================================================
// MCP Policy Schema (for org-level MCP server access control)
// =============================================================================

export const McpPolicySchema = z.object({
  enabled: z.boolean().default(false),
  allowlist: z.array(z.string()).optional(),
});

// =============================================================================
// Mission Policy Schema (org-level access control: `missionPolicy` governs
// Missions 1.0 and `workstreamPolicy` governs Workstreams)
// =============================================================================

export const MissionPolicySchema = z.object({
  restrictedAccess: z.boolean().default(false),
  allowedUserIds: z.array(z.string()).optional(),
});

// =============================================================================
// Network Policy Schema (for org-level network access control)
// IP format validation is handled by @factory/utils/ip (isValidIpOrCidr).
// The schema only enforces shape: non-empty array of trimmed strings.
// =============================================================================

const NetworkPolicySchema = z.object({
  allowedIps: z
    .array(z.string().trim())
    .min(1, 'IP allowlist must contain at least one entry when enabled'),
});

// =============================================================================
// Sandbox Settings Schema
// =============================================================================

export const SandboxFilesystemSettingsSchema = z.object({
  allowWrite: z.array(z.string()).optional(),
  allowRead: z.array(z.string()).optional(),
  denyWrite: z.array(z.string()).optional(),
  denyRead: z.array(z.string()).optional(),
});

// A bare "*" cannot be enforced by the sandbox proxy; deny-all is expressed as
// deny-by-default (no "*" in allowedDomains).
export const SandboxDeniedDomainSchema = z
  .string()
  .refine((v) => v.trim() !== '*', {
    message:
      'deniedDomains cannot contain "*". Remove "*" from allowedDomains to deny unlisted domains by default.',
  });

export const SandboxNetworkSettingsSchema = z.object({
  allowedDomains: z.array(z.string()).optional(),
  deniedDomains: z.array(SandboxDeniedDomainSchema).optional(),
  allowUnixSockets: z.array(z.string()).optional(),
  allowAllUnixSockets: z.boolean().optional(),
  allowLocalBinding: z.boolean().optional(),
  httpProxyPort: z.number().optional(),
  socksProxyPort: z.number().optional(),
});

export const SandboxSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  mode: SandboxModeSchema.optional(),
  filesystem: SandboxFilesystemSettingsSchema.optional(),
  network: SandboxNetworkSettingsSchema.optional(),
});

const HookOnFailureSchema = z.enum(['continue', 'block']);

export const HookCommandSchema = z.object({
  type: z.literal('command'),
  command: z.string(),
  timeout: z.number().optional(),
  /**
   * PreToolUse only. When this hook rewrites an Execute command via
   * `updatedInput`, keep the model's `riskLevel`/`riskLevelReason` instead of
   * discarding them as stale. Opt in for hooks whose rewrite does not change
   * what the command does (e.g. prepending environment setup).
   */
  preserveRiskLevel: z.boolean().optional(),
  /**
   * Whether the action that triggered the hook goes ahead when the hook
   * fails: `continue` (the default) or `block`, which blocks it as exit 2
   * would. Stop and SubagentStop, where a block keeps the agent going, and
   * events that cannot block ignore it. A stored or response read takes a
   * value from a later release as unset instead of failing; settings load
   * reports it as Defaulted.
   */
  onFailure: HookOnFailureSchema.optional().catch(undefined),
});

export const HookConfigSchema = z.object({
  matcher: z.string().optional(),
  commandRegex: z.string().optional(),
  hooks: z.array(HookCommandSchema),
});

function refineRegExp(pattern: string, ctx: z.RefinementCtx): void {
  try {
    // Compiled only to surface syntax errors before dispatch matches against it.
    RegExp(pattern);
  } catch (error) {
    if (error instanceof SyntaxError) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: error.message });
      return;
    }
    throw error;
  }
}

const HOOK_TIMEOUT_MESSAGE = `Expected a whole number of seconds from 1 to ${HOOK_TIMEOUT_MAX_SECONDS}`;

/**
 * A hook command as dispatch can run it. Applied where an entry is admitted
 * (settings load) or authored (managed writes); stored and response schemas
 * keep `HookCommandSchema`, so a value saved before these limits still parses.
 * Validated like a request: settings load drops a command it cannot run and
 * reads an invalid option as unset.
 */
export const LoadableHookCommandSchema = wireRole(
  HookCommandSchema.extend({
    timeout: z
      .number({ invalid_type_error: HOOK_TIMEOUT_MESSAGE })
      .refine(
        (seconds) =>
          Number.isInteger(seconds) &&
          seconds >= 1 &&
          seconds <= HOOK_TIMEOUT_MAX_SECONDS,
        HOOK_TIMEOUT_MESSAGE
      )
      .optional(),
    onFailure: HookOnFailureSchema.optional(),
    // Refused, not stripped: a command kept without its `args` runs alone
    // with the hook's JSON on stdin, so `"command": "bash"` would execute
    // that JSON, here and on every released client. Exec form exists only in
    // plugin hook files, which no settings source or managed write carries.
    args: z
      .never({
        invalid_type_error:
          '"args" (exec form) runs only in plugin hooks; write the whole command line in "command"',
      })
      .optional(),
  }),
  'write'
);

/**
 * A command in a plugin's hook file, which follows Claude Code's format: with
 * `args`, `command` names the executable, spawned directly with these
 * arguments and no shell; without them, `command` runs in the shell.
 */
export const PluginHookCommandSchema = wireRole(
  LoadableHookCommandSchema.extend({
    args: z.array(z.string()).optional(),
  }),
  'write'
);

/** A matcher group whose commands are admitted one by one. */
const HookConfigShapeSchema = HookConfigSchema.extend({
  hooks: z.array(z.unknown()),
});

type LoadableHookConfigSchema = z.ZodType<
  z.infer<typeof HookConfigShapeSchema>
>;

/** The closed value set of each non-tool matcher field, as Droid emits them. */
const HOOK_MATCHER_VALUES = {
  source: ['startup', 'resume', 'clear', 'compact'],
  reason: ['clear', 'logout', 'prompt_input_exit', 'other'],
  notification_type: [
    'permission_prompt',
    'idle_prompt',
    'auth_success',
    'elicitation_dialog',
  ],
  trigger: ['manual', 'auto'],
} as const;
export type HookMatcherValue<F extends keyof typeof HOOK_MATCHER_VALUES> =
  (typeof HOOK_MATCHER_VALUES)[F][number];

type HookMatcherField = 'tool_name' | keyof typeof HOOK_MATCHER_VALUES;

// Claude Code's matcher grammar: a matcher made only of these characters is a
// `|` or `,` separated list of exact names; any other matcher is an
// unanchored regular expression.
export const HOOK_EXACT_NAMES_MATCHER = /^[\w\- ,|]+$/;

// `*`, the empty string, and exact-name lists are never compiled by dispatch.
const HookMatcherSchema = z.string().superRefine((matcher, ctx) => {
  if (
    matcher !== '*' &&
    matcher !== '' &&
    !HOOK_EXACT_NAMES_MATCHER.test(matcher)
  ) {
    refineRegExp(matcher, ctx);
  }
});

// Validated like a request: settings load rejects the groups it cannot run.
// The marker sits on the instance, so each extension is marked on its own.
const MatcherHookConfigSchema = wireRole(
  HookConfigShapeSchema.extend({
    matcher: HookMatcherSchema.optional(),
  }),
  'write'
);

const ToolHookConfigSchema = wireRole(
  MatcherHookConfigSchema.extend({
    commandRegex: z.string().superRefine(refineRegExp).optional(),
  }),
  'write'
);

interface HookEventMatching {
  /** The hook input field matchers filter on, as in Claude Code. */
  matcherField: HookMatcherField | undefined;
  /** Every value `matcherField` can take, when it is a closed set. */
  matcherValues: readonly string[] | undefined;
  /**
   * A matcher group as dispatch can run it. Patterns are compiled only where
   * dispatch matches against them: elsewhere a pattern is inert, as in Claude
   * Code.
   */
  configSchema: LoadableHookConfigSchema;
}

function hookEventMatching(matcherField?: HookMatcherField): HookEventMatching {
  if (matcherField === 'tool_name') {
    return {
      matcherField,
      matcherValues: undefined,
      configSchema: ToolHookConfigSchema,
    };
  }
  return {
    matcherField,
    matcherValues: matcherField && HOOK_MATCHER_VALUES[matcherField],
    configSchema: matcherField
      ? MatcherHookConfigSchema
      : HookConfigShapeSchema,
  };
}

/**
 * How each hook event's matchers filter. Events without a matcher field
 * ignore matchers. Exhaustive, so a new event must declare its field.
 */
export const HOOK_EVENT_MATCHING: Readonly<
  Record<DroidHookEvent, HookEventMatching>
> = {
  PreToolUse: hookEventMatching('tool_name'),
  PostToolUse: hookEventMatching('tool_name'),
  Notification: hookEventMatching('notification_type'),
  PreCompact: hookEventMatching('trigger'),
  SessionStart: hookEventMatching('source'),
  SessionEnd: hookEventMatching('reason'),
  UserPromptSubmit: hookEventMatching(),
  Stop: hookEventMatching(),
  SubagentStop: hookEventMatching(),
};

// Event keys reference the canonical DroidHookEventSchema enum so they stay in
// sync with the rest of the system.
function hookEventsShape<Command extends z.ZodTypeAny>(command: Command) {
  const configs = z
    .array(HookConfigSchema.extend({ hooks: z.array(command) }))
    .optional();
  return {
    [DroidHookEventSchema.enum.PreToolUse]: configs,
    [DroidHookEventSchema.enum.PostToolUse]: configs,
    [DroidHookEventSchema.enum.Notification]: configs,
    [DroidHookEventSchema.enum.UserPromptSubmit]: configs,
    [DroidHookEventSchema.enum.Stop]: configs,
    [DroidHookEventSchema.enum.SubagentStop]: configs,
    [DroidHookEventSchema.enum.PreCompact]: configs,
    [DroidHookEventSchema.enum.SessionStart]: configs,
    [DroidHookEventSchema.enum.SessionEnd]: configs,
  } satisfies Record<DroidHookEvent, z.ZodTypeAny>;
}

// Non-strict like other nested managed-settings objects; unknown event keys
// are warned about at the ingestion boundary rather than rejected.
export const HookSettingsSchema = z.object({
  ...hookEventsShape(HookCommandSchema),
  hooksDisabled: z.boolean().optional(),
  showHookOutput: z.boolean().optional(),
});

/**
 * Managed hooks as an admin may write them: every entry loadable and every key
 * a known event, so the runtime never drops part of a saved policy. Stored and
 * read schemas keep the tolerant `HookSettingsSchema`.
 */
export const StrictHookSettingsSchema = z.preprocess(
  (hooks, ctx) => {
    // Event names are a closed enum on this write. Stripped, a misspelled
    // event saves as an empty policy, and no reader can report what is gone.
    const unknownKeys =
      typeof hooks === 'object' && hooks !== null
        ? Object.keys(hooks).filter(
            (key) => !Object.hasOwn(HookSettingsSchema.shape, key)
          )
        : [];
    if (unknownKeys.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.unrecognized_keys,
        keys: unknownKeys,
      });
    }
    return hooks;
  },
  // Commands are parsed as loadable here, not refined after the tolerant
  // parse: that parse strips keys, so a refused key such as `args` would be
  // dropped from the saved command instead of reported.
  HookSettingsSchema.extend(
    hookEventsShape(LoadableHookCommandSchema)
  ).superRefine((hooks, ctx) => {
    for (const event of DroidHookEventSchema.options) {
      hooks[event]?.forEach((group, groupIndex) => {
        for (const issue of HOOK_EVENT_MATCHING[event].configSchema.safeParse(
          group
        ).error?.issues ?? []) {
          ctx.addIssue({ ...issue, path: [event, groupIndex, ...issue.path] });
        }
      });
    }
  })
);

// =============================================================================
// Session Retention Constants
// =============================================================================

export const SESSION_RETENTION_MIN_DAYS = 14;
export const SESSION_RETENTION_MAX_DAYS = 365;

/**
 * Capped at `MAX_EVAL_TASK_CONCURRENCY` only on writes (see
 * `StrictManagedSettingsSchema`), so a later release can raise the cap
 * without stored values failing to parse here.
 */
const EvaluationsConcurrencyLimitSchema = z.number().int().min(1);

/**
 * Lower bound only: the write cap lives on `StrictManagedSettingsSchema` so a
 * later release can raise it without stored values failing to parse here.
 */
const ApiKeyMaxLifetimeDaysSchema = z
  .number()
  .int()
  .min(API_KEY_MAX_LIFETIME_MIN_DAYS);

export const PERSONA_CONNECTORS_MAX_PER_ROLE = 20;
export const PERSONA_PLUGINS_MAX_PER_ROLE = 20;

const PersonaConnectorSlugSchema = z.enum(PERSONA_CONNECTOR_SLUGS);

/**
 * A `pluginName@marketplaceName` id, the shape every admin-distributed plugin
 * list (persona plugins, agent profile plugins) must use so the
 * serve-time merge into `enabledPlugins` stays installable. Mirrors
 * `parsePluginId` in @factory/runtime/plugins (not importable from common):
 * the separator is the first `@` at index >= 1, so scoped plugin names
 * (`@scope/name`) keep their leading `@`, and the marketplace component must
 * be non-empty.
 */
export const MarketplacePluginIdSchema = z
  .string()
  .trim()
  .refine(
    (pluginId) => {
      const atIndex = pluginId.indexOf('@', 1);
      return atIndex !== -1 && pluginId.slice(atIndex + 1).length > 0;
    },
    {
      message: 'Expected a plugin id in "plugin-name@marketplace" format',
    }
  );

export const PersonaSettingsSchema = z
  .object({
    /** Personas available to users; undefined means all roles are enabled. */
    enabledRoles: z
      .array(z.nativeEnum(OnboardingWorkRole))
      .min(1, 'At least one persona must be enabled')
      .max(ONBOARDING_WORK_ROLES.length)
      .refine((roles) => new Set(roles).size === roles.length, {
        message: 'Persona roles must be unique',
      })
      .transform((roles) =>
        ONBOARDING_WORK_ROLES.filter((role) => roles.includes(role))
      )
      .optional(),
    /**
     * Connectors suggested to users of a persona (e.g. during onboarding).
     * Personas without an entry fall back to generic suggestions.
     */
    personaConnectors: z
      .record(
        z.nativeEnum(OnboardingWorkRole),
        z
          .array(PersonaConnectorSlugSchema)
          .min(1)
          .max(PERSONA_CONNECTORS_MAX_PER_ROLE)
          .refine((slugs) => new Set(slugs).size === slugs.length, {
            message: 'Persona connectors must be unique',
          })
      )
      .optional(),
    /**
     * Plugins installed by default for users of a persona. Served merged into
     * the caller's effective `enabledPlugins`, so they force-install at org
     * scope like org-wide enabled plugins. Auto-install still requires the
     * plugin's marketplace to be registered in `extraKnownMarketplaces`.
     */
    personaPlugins: z
      .record(
        z.nativeEnum(OnboardingWorkRole),
        z
          .array(MarketplacePluginIdSchema)
          .min(1)
          .max(PERSONA_PLUGINS_MAX_PER_ROLE)
          .refine((pluginIds) => new Set(pluginIds).size === pluginIds.length, {
            message: 'Persona plugins must be unique',
          })
      )
      .optional(),
  })
  .refine(
    (value) =>
      value.enabledRoles !== undefined ||
      value.personaConnectors !== undefined ||
      value.personaPlugins !== undefined,
    {
      message:
        'personaSettings must set enabledRoles, personaConnectors, or personaPlugins',
    }
  );

/**
 * An OTLP endpoint: an `http(s)` URL that may contain `${VAR}` references, or
 * a single reference standing in for the whole URL.
 *
 * A partially interpolated endpoint is checked for URL shape by substituting
 * each reference, since the real value is only known on the developer's
 * machine. `1` is the stand-in because it is simultaneously a valid host and
 * a valid port, so a variable port (`https://host:${PORT}`) still validates.
 */
const OtlpEndpointSchema = z.string().refine((value) => {
  if (new RegExp(`^${ENV_VAR_REFERENCE_REGEX_SOURCE}$`).test(value)) {
    return true;
  }
  const substituted = value.replace(
    new RegExp(ENV_VAR_REFERENCE_REGEX_SOURCE, 'g'),
    '1'
  );
  // A leftover sigil is a reference no expander resolves, and WHATWG URL parsing
  // happily accepts `${1BAD}` as a hostname, so the check below cannot catch it.
  if (new RegExp(UNRESOLVABLE_ENV_VAR_SIGIL_REGEX_SOURCE).test(substituted)) {
    return false;
  }
  // The runtime appends `/v1/metrics` / `/v1/traces` to the endpoint
  // (CustomerOtelClient's getMetricsUrl/getTracesUrl), so the derived URL is
  // what must hold up: a query or fragment would swallow the appended path
  // and misroute every batch. Checked on the raw string because WHATWG URL
  // erases a bare trailing delimiter (`new URL('https://x?').search === ''`),
  // and neither delimiter can appear anywhere else in a legal base URL.
  if (substituted.includes('?') || substituted.includes('#')) {
    return false;
  }
  if (!URL.canParse(substituted)) {
    return false;
  }
  const parsed = new URL(substituted);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  // Trailing whitespace survives the base parse above but not the derived
  // one, so the derived URL is the one that must parse.
  return URL.canParse(`${substituted.replace(/\/+$/, '')}/v1/metrics`);
  // eslint-disable-next-line no-template-curly-in-string
}, 'Must be an http(s) URL with no query or fragment, or a ${VAR} reference, with no unresolvable references');

/**
 * Conventions the customer telemetry leg can carry. The runtime resolver
 * (`CustomerOtelClient`) validates env-sourced and unrecognized values against
 * this same list, so the setting and the fallback share one value space.
 */
export const CUSTOMER_TELEMETRY_FORMATS = ['legacy', 'genai'] as const;

/**
 * Granularity modes the customer telemetry leg can run in. The runtime
 * resolver (`isAggregateGranularity`) validates the machine-level
 * `OTEL_TELEMETRY_GRANULARITY` against this same list, so the setting and the
 * env var share one value space.
 */
export const TELEMETRY_GRANULARITIES = ['user', 'aggregate'] as const;

/**
 * Shape of a customer metric-name prefix. Prefixed names must stay valid
 * OpenTelemetry instrument names (`^[A-Za-z][A-Za-z0-9_./-]{0,254}$`), so the
 * prefix starts with a letter and uses only that character set. The runtime
 * validates `OTEL_TELEMETRY_METRIC_PREFIX` against this same pattern.
 */
export const TELEMETRY_METRIC_PREFIX_REGEX = /^[A-Za-z][A-Za-z0-9_./-]*$/;

const TELEMETRY_METRIC_PREFIX_MAX_LENGTH = 64;

/**
 * Write-side shape of `telemetry.metricPrefix`. Reads accept any string so a
 * stored value a newer rule rejects cannot fail the whole managed object; the
 * CLI re-checks only the character rule, since the length cap is write policy
 * that may be raised later. The empty string is how an admin clears a saved
 * prefix: an omitted one is carried over from storage, because older clients
 * drop the field on unrelated saves.
 */
const TelemetryMetricPrefixWriteSchema = z
  .literal('')
  .or(
    z
      .string()
      .max(TELEMETRY_METRIC_PREFIX_MAX_LENGTH)
      .regex(
        TELEMETRY_METRIC_PREFIX_REGEX,
        'Expected a letter followed by letters, digits, "_", ".", "-" or "/"'
      )
  );

/**
 * Customer OpenTelemetry sink configuration.
 *
 * Org-managed only: consumers must read this from the Org settings level, not
 * from merged settings, so a user/project/folder config cannot redirect an
 * organization's telemetry stream. Takes precedence over the `OTEL_*`
 * environment variables. Does NOT configure Factory's own collector.
 *
 * Prefer `${VAR}` references for the collector credential so the secret is
 * distributed to machines out of band (MDM, secret manager) and never stored
 * in Factory's control plane.
 */
export const TelemetrySettingsSchema = z.object({
  /**
   * Master switch for the customer telemetry pipeline. Tri-state:
   * - `true`: enabled, even if `OTEL_CUSTOMER_ENABLED=false` locally.
   * - `false`: disabled, even if `OTEL_CUSTOMER_ENABLED=true` locally.
   * - unset: falls back to `OTEL_CUSTOMER_ENABLED`.
   *
   * Airgap mode disables telemetry regardless of this value.
   */
  enabled: z.boolean().optional(),
  /**
   * Whether droid emits message content — user and assistant message text,
   * tool call inputs, and tool results — as telemetry. Content is only ever
   * exported to the customer sink (`endpoint`, or the `OTEL_*` environment
   * sink when `endpoint` is unset); it never reaches Factory's collector, and
   * with no customer sink configured it is dropped. Tri-state:
   * - `true`: emit, even if `OTEL_LOG_MESSAGE_CONTENT` is unset locally.
   * - `false`: never emit, even if `OTEL_LOG_MESSAGE_CONTENT` is set or the
   *   Factory-mediated SensitiveCustomerOtel flag is on.
   * - unset: falls back to the SensitiveCustomerOtel flag or
   *   `OTEL_LOG_MESSAGE_CONTENT`.
   *
   * Token-usage telemetry is not content and stays governed by the
   * SensitiveCustomerOtel flag alone.
   */
  logMessageContent: z.boolean().optional(),
  /**
   * Compliance mode for organizations whose regime forbids per-individual
   * metrics (e.g. works-council or jurisdictional bans on per-user analytics).
   * - `user`: datapoints carry user identity. Default when unset.
   * - `aggregate`: direct and indirect user identifiers are stripped from
   *   metric datapoints at the source, and message-content capture is forced
   *   off regardless of `logMessageContent`.
   *
   * Resolved most-restrictive-wins against the machine-level
   * `OTEL_TELEMETRY_GRANULARITY` env var: either source asking for `aggregate`
   * yields `aggregate`.
   */
  granularity: z.enum(TELEMETRY_GRANULARITIES).optional(),
  /**
   * Which telemetry convention the CUSTOMER endpoint receives. Factory-bound
   * telemetry is unaffected by this setting.
   * - `legacy`: the five event spans (`droid.message.*`, `droid.tool.*`,
   *   `droid.turn.complete`) plus the `droid.*` metric mirror — the shape
   *   existing org dashboards consume. Default when unset.
   * - `genai`: OpenTelemetry GenAI semantic conventions (`gen_ai.*` spans and
   *   `gen_ai.client.*` metrics), replacing the legacy shape on the customer
   *   endpoint.
   *
   * The org-managed value wins over the `OTEL_TELEMETRY_FORMAT` env var, which
   * applies only when this is unset. Any unrecognized value resolves to
   * `legacy`.
   *
   * FAC-21282 tracks flipping the default to `genai` and retiring the legacy
   * shape.
   */
  format: z.enum(CUSTOMER_TELEMETRY_FORMATS).optional(),
  /** OTLP base URL, or a `${VAR}` reference resolved on the developer's machine. */
  endpoint: OtlpEndpointSchema.optional(),
  /**
   * Static OTLP headers. Values may contain `${VAR}` references.
   *
   * Every org member's machine needs these to authenticate to the sink, so
   * they are served to all members, not just managers. A literal credential
   * here is therefore readable by any member; use a `${VAR}` reference to keep
   * the secret out of Factory entirely.
   *
   * When `endpoint` is set, `OTEL_*` header env vars never apply to it — an
   * omitted `headers` means the org sink is called with none.
   */
  headers: z.record(z.string(), z.string()).optional(),
  /**
   * Literal prefix prepended to every metric name sent to the customer
   * endpoint, separator included (`pp.` turns `droid.session.count` into
   * `pp.droid.session.count`). Factory's own collector always receives the
   * unprefixed names, and span names are unaffected.
   *
   * The org-managed value wins over the `OTEL_TELEMETRY_METRIC_PREFIX` env
   * var, which applies only when this is unset. Writes are validated by
   * {@link StrictManagedSettingsSchema}; reads accept any string, and the CLI
   * ignores one that is not a valid prefix. An empty string means no prefix
   * and, like any org value, keeps the env var from applying.
   */
  metricPrefix: z.string().optional(),
  /**
   * Metric flush interval in milliseconds. Capped at the Node timer maximum
   * (2^31 - 1): longer delays overflow and fire every millisecond instead,
   * inverting the configured intent into an export storm.
   */
  metricExportIntervalMs: z
    .number()
    .int()
    .positive()
    .max(2_147_483_647)
    .optional(),
});

export const FactoryRouterRuleSchema = z.object({
  when: z.string().max(FACTORY_ROUTER_RULE_WHEN_MAX_LENGTH).optional(),
  guidance: z.string().max(FACTORY_ROUTER_RULE_GUIDANCE_MAX_LENGTH),
});

/**
 * The organization's Auto Model override for one model: a built-in id, or an
 * organization custom model id (`custom:...`) to add that endpoint as its
 * own candidate. `enabled` turns the model on or off for the router; `card`
 * is free text describing it (`strengths:` / `weaknesses:` /
 * `custom guidelines:`). A model outside Factory's default pool requires
 * guidance unless it is a custom model inheriting a Factory card from its
 * base model or upstream model name. The card cap is enforced on
 * write by `StrictManagedSettingsSchema`, not here, so a stored value always
 * parses.
 */
export const FactoryRouterCandidateOverrideSchema = z.object({
  enabled: z.boolean().optional(),
  card: z.string().optional(),
});

/**
 * Auto Model candidate overrides keyed by built-in or custom model id. Keys
 * stay free-form strings so a client that does not know an id (an older CLI
 * reading a custom key, or a retired built-in) ignores that entry instead of
 * failing the whole managed-settings parse.
 */
export const FactoryRouterCandidatesSchema = z.record(
  z.string(),
  FactoryRouterCandidateOverrideSchema
);

// =============================================================================
// Managed Settings Schema
// =============================================================================

export const ToolAutonomyLevelSchema = z.enum([
  AutonomyLevel.Low,
  AutonomyLevel.Medium,
  AutonomyLevel.High,
]);

const McpAutonomyUrlOverrideSchema = z.object({
  urlPattern: z.string().trim().min(1),
  defaultLevel: ToolAutonomyLevelSchema,
});

// Compile-time guard: every `AutonomyLevel` value must also exist on
// `SubagentAutonomyLevel` (which adds `inherit`). `enums.ts` cannot import
// `AutonomyLevel`, so the shared values are mirrored there and verified here.
// Adding a value to `AutonomyLevel` without mirroring it breaks this build.
type AssertTrue<T extends true> = T;
type _SubagentAutonomyLevelInSync = AssertTrue<
  `${AutonomyLevel}` extends `${SubagentAutonomyLevel}` ? true : false
>;

const SubagentAutonomyLevelSchema = z.nativeEnum(SubagentAutonomyLevel);

const SubagentModelSettingsSchema = z.object({
  lightModel: z.string().optional(),
  lightReasoningEffort: ReasoningEffortSchema.optional(),
  mediumModel: z.string().optional(),
  mediumReasoningEffort: ReasoningEffortSchema.optional(),
  heavyModel: z.string().optional(),
  heavyReasoningEffort: ReasoningEffortSchema.optional(),
});

const ManagedMissionModelSettingsSchema = MissionModelSettingsSchema.pick({
  workerModel: true,
  workerReasoningEffort: true,
  validationWorkerModel: true,
  validationWorkerReasoningEffort: true,
});

/** Persisted built-in or source-qualified output-style identity. */
export const OutputStyleIdSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => [...value].every(isPrintableCharacter), {
    message: 'Output style id must not contain control characters',
  });

export const OutputStyleSourceSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('file'),
    rootPath: z.string(),
  }),
  z.object({
    type: z.literal('plugin'),
    pluginId: z.string(),
  }),
]);

export const OutputStyleDefinitionSchema = z.object({
  id: OutputStyleIdSchema,
  name: z.string(),
  description: z.string().optional(),
  promptSection: z
    .string()
    .refine(
      (value) =>
        new TextEncoder().encode(value).byteLength <=
        MAX_OUTPUT_STYLE_PROMPT_BYTES,
      {
        message: `Output style prompt section must not exceed ${MAX_OUTPUT_STYLE_PROMPT_BYTES} UTF-8 bytes`,
      }
    ),
  filePath: z.string(),
  source: OutputStyleSourceSchema,
});

export const OutputStyleIssueSchema = z.object({
  id: OutputStyleIdSchema,
  name: z.string(),
  description: z.string().optional(),
  code: z.enum(['empty-body', 'prompt-too-large', 'read-error']),
  message: z.string(),
  filePath: z.string(),
  source: OutputStyleSourceSchema,
  actualBytes: z.number().int().nonnegative().optional(),
  maxBytes: z.number().int().positive().optional(),
});

export const OutputStyleSettingsSchema = z.object({
  definitions: z.array(OutputStyleDefinitionSchema),
  issues: z.array(OutputStyleIssueSchema),
});

/** A provider status persisted by stable id and display name. */
const CycleTimeStatusRefSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
});

/** Valid start and completion statuses for one issue-tracker scope. */
export const CycleTimeBoundarySchema = z
  .object({
    startStatuses: z.array(CycleTimeStatusRefSchema).min(1),
    endStatuses: z.array(CycleTimeStatusRefSchema).min(1),
  })
  .superRefine(({ startStatuses, endStatuses }, ctx) => {
    const startIds = new Set<string>();
    startStatuses.forEach((status, index) => {
      if (startIds.has(status.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['startStatuses', index, 'id'],
          message: 'Cycle-time start status ids must be unique',
        });
      }
      startIds.add(status.id);
    });

    const endIds = new Set<string>();
    endStatuses.forEach((status, index) => {
      if (endIds.has(status.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['endStatuses', index, 'id'],
          message: 'Cycle-time end status ids must be unique',
        });
      }
      if (startIds.has(status.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['endStatuses', index, 'id'],
          message: 'A status cannot be both a cycle-time start and end',
        });
      }
      endIds.add(status.id);
    });
  });

/** Organization cycle-time boundaries grouped by provider and scope id. */
export const CycleTimeBoundariesSchema = z.object({
  linear: z.record(z.string(), CycleTimeBoundarySchema).optional(),
  jira: z.record(z.string(), CycleTimeBoundarySchema).optional(),
});

/**
 * MCP servers a directory group adds to the organization's MCP allowlist.
 * Entries match servers the same way `McpPolicySchema.allowlist` does.
 */
export const DirectoryGroupMcpPolicySchema = z.object({
  allowlist: z.array(z.string().trim().min(1)).min(1),
});

/** Settings an admin can scope to one directory group. */
const DirectoryGroupOverrideSchema = z.object({
  modelPolicy: UserModelPolicySchema.optional(),
  mcpPolicy: DirectoryGroupMcpPolicySchema.optional(),
  /**
   * A `RoutedModelVisibilityPolicy` that replaces the org's
   * `routedModelVisibilityPolicy` for the group's members. Read as the stored
   * string so a value from a newer release still shows up for admins to find
   * and clear; resolution applies only recognized policies, so such a value
   * leaves the org policy in place.
   */
  routedModelVisibilityPolicy: z.string().optional(),
});

/**
 * Per-group overrides keyed by stable WorkOS directory group id (the ids on
 * `FirestoreUserProfile.directoryGroups`). A user's own override beats every
 * group, and groups beat the org-wide value. Model access is the OR of every
 * group the user belongs to. MCP servers only add to an enforced org
 * allowlist: a member may use every server the org or any of their groups
 * allows, and groups never turn enforcement on or off. Auto Model visibility
 * is the most permissive value among the user's groups.
 */
export const GroupOverridesSchema = z.record(
  z.string(),
  DirectoryGroupOverrideSchema
);

const ManagedSettingsBaseSchema = z.object({
  sessionDefaultSettings: SessionDefaultSettingsSchema.optional(),
  missionOrchestratorModel: z.string().optional(),
  missionOrchestratorReasoningEffort: ReasoningEffortSchema.optional(),
  missionModelSettings: ManagedMissionModelSettingsSchema.optional(),
  maxAutonomyLevel: z.nativeEnum(AutonomyLevel).optional(),
  subagentAutonomyLevel: SubagentAutonomyLevelSchema.optional(),
  subagentModelSettings: SubagentModelSettingsSchema.optional(),
  /**
   * Org-only. `true` makes the org's `subagentModelSettings` defaults that
   * members may override; absent or `false` locks each tier the org sets.
   */
  allowSubagentModelOverrides: z.boolean().optional(),
  mcpAutonomyOverrides: z
    .record(
      z.string(),
      z.object({
        defaultLevel: ToolAutonomyLevelSchema.optional(),
        tools: z.record(z.string(), ToolAutonomyLevelSchema).optional(),
      })
    )
    .optional(),
  mcpAutonomyUrlOverrides: z.array(McpAutonomyUrlOverrideSchema).optional(),
  builtInToolAutonomyOverrides: z
    .record(z.string(), ToolAutonomyLevelSchema)
    .optional(),
  cloudSessionSync: z.boolean().optional(),
  /**
   * Org opt-in for storing the session title alongside the metadata Factory
   * keeps for sessions created while Cloud Sync is off. Only explicit `true`
   * grants; absent/false keeps titles off the server. Servers enforce it.
   */
  allowSessionTitleInMetadata: z.boolean().optional(),
  /**
   * Org opt-in for Missions 2.0 shared folders while the org itself has turned
   * session contents sync off. Ignored while contents sync is on or unset,
   * where shared folders stay available. Servers enforce it.
   */
  allowSharedFoldersWhenSyncOff: z.boolean().optional(),
  /**
   * Whether members may create new shared sessions and Multiplayer workstreams
   * in the app. Unset, enterprise orgs keep creation off and every other plan
   * keeps it on (`isSharedSessionCreationAllowed`). Joining existing shared
   * sessions and chat delegations don't consult it. Servers enforce it.
   */
  allowSharedSessionCreation: z.boolean().optional(),
  /** Device-local preference sync, enabled by default; never included in cloud snapshots. */
  cloudConfigSync: z.boolean().optional(),
  /** Device-local pull consent for versioned configuration items; never grants publication. */
  cloudItemPull: z.boolean().optional(),
  voiceDictationEnabled: z.boolean().optional(),
  /**
   * Whether session model labels (CLI TUI + composer) name the concrete model
   * picked behind Auto Model; see `RoutedModelVisibilityPolicy`. Absent = off.
   * Replaces the legacy boolean `routedModelVisibilityEnabled`, which client
   * reads, member responses and the update request still accept and convert
   * (`true` = on for everyone, `false` = off for everyone); the boolean key
   * itself is gone from the org level.
   */
  routedModelVisibilityPolicy: z
    .nativeEnum(RoutedModelVisibilityPolicy)
    .optional(),
  /**
   * Org opt-out for image generation. Image-generation models are hidden
   * from model pickers and admin model policy (reachable only via the
   * `generate_image` tool), so this toggle (not the model allow/block lists)
   * governs whether the LLM proxy accepts image-model requests for the org.
   * Absent/true = enabled.
   */
  imageGenerationEnabled: z.boolean().optional(),
  /**
   * Image-generation model the `generate_image` tool drives first; the other
   * allowed registry image models remain content-policy fallbacks. A soft
   * default like `missionOrchestratorModel`: the org value seeds new
   * installs and a user (or project/folder) value overrides it. Absent =
   * Factory's registry preference order.
   */
  imageGenerationModel: z.string().optional(),
  /**
   * Org allowlist of image-generation model IDs the `generate_image` tool
   * may drive and the LLM proxy accepts. Org-authoritative (lower levels
   * cannot broaden it). Absent = every registry image model; an empty list
   * allows none, which disables the tool like `imageGenerationEnabled:
   * false`.
   */
  imageGenerationAllowedModelIds: tolerantModelIdArray.optional(),
  /**
   * Org opt-out for the `WebSearch` tool. Web search always leaves the
   * customer environment for a Factory-hosted provider path, so connected
   * on-prem deployments that cannot permit that egress disable it here
   * without enabling full airgap mode. Governs only `WebSearch`; `FetchUrl`
   * keeps its own autonomy and network policy. Absent/false = enabled.
   */
  webSearchDisabled: z.boolean().optional(),
  /**
   * Whether an Agent Readiness report may be uploaded to Factory. `never`
   * from any settings level wins, so an org can prohibit uploads outright;
   * `always` is honored only from levels a repository cannot write, so a
   * checked-in settings.json cannot skip the consent question. Interactive
   * sessions ask before each upload by default.
   */
  readinessReportUpload: z.nativeEnum(ReadinessReportUploadMode).optional(),
  wikiCloudSync: z.boolean().optional(),
  advancedAnalyticsEnabled: z.boolean().optional(),
  /** Org-wide classifier context and Agent Effectiveness default; unset uses automatic detection. */
  preferredIssueProvider: LocalSignalsIssueTrackerSchema.transform(
    (provider): `${LocalSignalsIssueTracker}` => provider
  ).optional(),
  /**
   * Explicit organization-admin approval for uploading local transcript
   * excerpts to Factory-hosted embeddings. Absent/false means denied.
   * Distinct from Advanced Analytics consent and chat model policy.
   */
  hostedSessionEmbeddingsEnabled: z.boolean().optional(),
  /**
   * Org-admin approval for direct OpenAI BYOK transcript uploads. This is
   * independent of the Factory-hosted embeddings permission.
   */
  sessionIndexByokEmbeddingsEnabled: z.boolean().optional(),
  cycleTimeBoundaries: CycleTimeBoundariesSchema.optional(),
  includeCoAuthoredByDroid: z.boolean().optional(),
  enableDroidShield: z.boolean().optional(),
  anthropicConversationCacheMode: z
    .nativeEnum(AnthropicConversationCacheMode)
    .optional(),
  /**
   * Org opt-in for Droid Shield 2.0 learned classification. The shield
   * classifier models are hidden from model pickers and admin model policy,
   * so this toggle (not the model allow/block lists) governs whether the
   * LLM proxy accepts shield-model requests for the org.
   */
  droidShield20OptIn: z.boolean().optional(),
  ideAutoConnect: z.boolean().optional(),
  outputStyle: OutputStyleIdSchema.optional(),
  commandAllowlist: z.array(z.string()).optional(),
  commandDenylist: z.array(z.string()).optional(),
  commandBlocklist: z.array(z.string()).optional(),
  customModels: CustomModelsSchema.optional(),
  /** Org-only selector presentation. Unset preserves the legacy gate during migration. */
  hideDisabledModels: z.boolean().optional(),
  modelPolicy: ModelPolicySchema.optional(),
  mcpPolicy: McpPolicySchema.optional(),
  /** Whether members can add and receive user servers (cloud). Unset is off. */
  userMcpServersPolicy: UserMcpServersPolicySchema.optional(),
  missionPolicy: MissionPolicySchema.optional(),
  /** Narrows Workstreams (Missions 2.0) to chosen users; unset allows everyone. */
  workstreamPolicy: MissionPolicySchema.optional(),
  userModelPolicies: z.record(z.string(), UserModelPolicySchema).optional(),
  groupOverrides: GroupOverridesSchema.optional(),
  enabledPlugins: z.record(z.boolean()).optional(),
  /**
   * Strict plugin policy. Resolved with standard precedence (org > project >
   * user, higher level wins); the highest level that defines it is the policy
   * level. When the resolved value is `true`, the `enabledPlugins` maps at and
   * above the policy level are the complete enablement universe: entries from
   * lower levels resolve to disabled and are attributed to the policy level,
   * while each entry stays where it was authored; auto-install skips them,
   * and manual enables/installs targeting a lower scope fail
   * closed. Enforcement is resolve-time only -- nothing is uninstalled or
   * rewritten, so plugins disabled by policy reactivate when the policy lifts.
   * The dynamic-config level cannot set or clear this flag and sits below
   * every policy level, so Factory's default plugin set (shipped through
   * dynamic config) loads only when listed at or above the policy level.
   */
  strictEnabledPlugins: z.boolean().optional(),
  /**
   * Ledger of skill names the user (or project/org) has chosen to disable.
   * Entries are sanitized skill names (see sanitizeSkillName). Merged as a
   * union across settings levels: once a skill is disabled at any level it
   * stays disabled; there is deliberately no lower-level re-enable override.
   * All detected skills not listed here default to enabled.
   */
  disabledSkills: z.array(z.string()).optional(),
  extraKnownMarketplaces: z.record(ExtraMarketplaceEntrySchema).optional(),
  strictKnownMarketplaces: z.array(MarketplaceSourceSchema).optional(),
  /**
   * The one host each archive `authTokenEnvVar` may be sent to. Honored from
   * user and org settings only, since a marketplace names the variable.
   * Read verbatim; the installer normalizes each host when it compares.
   */
  pluginTokenHosts: z.record(z.string(), z.string()).optional(),
  networkPolicy: NetworkPolicySchema.optional(),
  sandbox: SandboxSettingsSchema.optional(),
  allowManagedHooksOnly: z.boolean().optional(),
  hooks: HookSettingsSchema.optional(),
  restrictMemberVisibility: z.boolean().optional(),
  restrictApiKeyCreationToManagers: z.boolean().optional(),
  /**
   * Longest lifetime, in days, a user-created Factory API key (human or
   * service account) may be minted or rotated with. Keys requested without an
   * expiry default to this cap; later expiries are refused. Unset means no
   * cap. Applies at mint time only, so existing keys keep their expiry.
   */
  apiKeyMaxLifetimeDays: ApiKeyMaxLifetimeDaysSchema.optional(),
  /** Allows Local execution in the desktop app. Unset/true allows it; CLI and BYOM access are unaffected. */
  localComputersEnabled: z.boolean().optional(),
  managedComputersEnabled: z.boolean().optional(),
  managedComputersAllowedEmails: z.array(z.string().trim()).optional(),
  byomComputersEnabled: z.boolean().optional(),
  byomComputersAllowedEmails: z.array(z.string().trim()).optional(),
  /** Org-wide OpenCompute toggle. Only true admits every member; deployment enablement remains separate. */
  openComputeEnabled: z.boolean().optional(),
  /** Human users admitted while `openComputeEnabled` is not true. */
  openComputeAllowedEmails: z.array(z.string().trim()).optional(),
  /** Org toggle for the evaluations and datasets APIs. Only true admits every member. */
  evaluationsEnabled: z.boolean().optional(),
  /** Human users admitted while `evaluationsEnabled` is not true. */
  evaluationsAllowedEmails: z.array(z.string().trim()).optional(),
  /**
   * Most tasks one eval run may execute at once; unset uses
   * `DEFAULT_EVAL_RUN_TASK_CONCURRENCY_LIMIT`.
   */
  evaluationsMaxConcurrentTasksPerRun:
    EvaluationsConcurrencyLimitSchema.optional(),
  /**
   * Eval tasks one human may run at once across all of their live runs;
   * unset uses `DEFAULT_EVAL_USER_TASK_CONCURRENCY_LIMIT`. Service
   * principals are not limited.
   */
  evaluationsMaxConcurrentTasksPerUser:
    EvaluationsConcurrencyLimitSchema.optional(),
  /**
   * Most credits one eval run is estimated to use, from the org's past runs of
   * its dataset and model; a run estimated above it is not started. Unset
   * admits every run.
   */
  evaluationsMaxEstimatedRunCredits: z.number().int().positive().optional(),
  /**
   * When true, only org Owners and Managers can set, change, or remove a
   * workstream's FSC limit. Unset or false lets everyone who can manage the
   * workstream change it.
   */
  restrictWorkstreamLimitChangesToManagers: z.boolean().optional(),
  disableAutoUpdate: z.boolean().optional(),
  personaSettings: PersonaSettingsSchema.optional(),
  sessionRetentionDays: z
    .number()
    .int()
    .min(SESSION_RETENTION_MIN_DAYS)
    .max(SESSION_RETENTION_MAX_DAYS)
    .optional(),
  factoryRouterGuidance: z
    .string()
    .max(FACTORY_ROUTER_GUIDANCE_MAX_LENGTH)
    .optional(),
  factoryRouterRules: z
    .array(FactoryRouterRuleSchema)
    .max(FACTORY_ROUTER_RULES_MAX_COUNT)
    .optional(),
  /**
   * Which models Auto Model may pick between. Factory's pool stays on unless
   * an entry turns a model off; any other built-in model joins only when an
   * entry turns it on with a card. Cards are appended to Factory's card in
   * the classifier prompt, or stand in for it when Factory has none.
   * Org-only: a value at any other settings level is ignored.
   */
  factoryRouterCandidates: FactoryRouterCandidatesSchema.optional(),
  /**
   * Org-level opt-OUT for the weekly usage-cap summary email sent to org
   * admins (lists users at/above 80% of their monthly credit cap). Manager-
   * controlled. Opt-out semantics: absent/false = not disabled = summary is
   * sent (default ON); set `true` to suppress. Stored here so the value rides
   * alongside other admin preferences and inherits the existing revision-
   * history audit trail. The per-user 80%/100% threshold alerts are controlled
   * separately by each user via `FirestoreUserProfile.disableUsageLimitAlerts`.
   */
  disableWeeklyUsageSummary: z.boolean().optional(),
  env: z.record(z.string(), z.string()).optional(),
  telemetry: TelemetrySettingsSchema.optional(),
});

const MARKETPLACE_ENTRIES_FIELDS = [
  'extraKnownMarketplaces',
  'strictKnownMarketplaces',
] as const;

type MarketplaceEntriesField = (typeof MARKETPLACE_ENTRIES_FIELDS)[number];

/**
 * Parses a stored marketplace field one entry at a time, against the entry
 * schema of its `ManagedSettingsBaseSchema` field. Reads keep the entries
 * that parse, so one legacy record cannot invalidate the whole org document
 * and with it every enterprise control; a dropped allowlist entry only
 * narrows `strictKnownMarketplaces`. Writes stay strict. Returns `undefined`
 * when the stored value is not the field's container shape.
 */
function partitionMarketplaceEntries(
  field: MarketplaceEntriesField,
  entries: unknown
): { valid: unknown; quarantined: ValidationError[] } | undefined {
  const container = ManagedSettingsBaseSchema.shape[field].unwrap();
  const shape = (
    container instanceof z.ZodArray
      ? z.array(z.unknown())
      : z.record(z.unknown())
  ).safeParse(entries);
  if (!shape.success) return undefined;
  const quarantined: ValidationError[] = [];
  const kept = Object.entries(shape.data).filter(([key, value]) => {
    const parsed = container.element.safeParse(value);
    if (!parsed.success) {
      quarantined.push(
        ...parsed.error.issues.map((issue) => ({
          path: [field, key, ...issue.path].join('.'),
          message: describeEntryIssue(issue),
        }))
      );
    }
    return parsed.success;
  });
  return {
    valid: Array.isArray(shape.data)
      ? kept.map(([, entry]) => entry)
      : Object.fromEntries(kept),
    quarantined,
  };
}

// Preprocess, not transform: the generated OpenAPI spec documents the inner
// schema, so the entry shape stays published. Callers pass the base field
// schema because `shape[field]` under a generic field infers as ZodTypeAny,
// which turns every downstream read type into `any`.
function tolerantMarketplaceEntries<T extends z.ZodTypeAny>(
  field: MarketplaceEntriesField,
  baseSchema: T
) {
  return z.preprocess(
    (entries) => partitionMarketplaceEntries(field, entries)?.valid ?? entries,
    baseSchema
  );
}

/**
 * The issues of every marketplace entry the read schemas drop from stored
 * settings, by schema path. Carries no source values.
 */
export const QuarantinedMarketplaceEntriesSchema = z
  .record(z.unknown())
  .transform((settings): ValidationError[] =>
    MARKETPLACE_ENTRIES_FIELDS.flatMap(
      (field) =>
        partitionMarketplaceEntries(field, settings[field])?.quarantined ?? []
    )
  );

const ManagedSettingsReadBaseSchema = ManagedSettingsBaseSchema.extend({
  preferredIssueProvider:
    ManagedSettingsBaseSchema.shape.preferredIssueProvider.catch(undefined),
  // Preserve raw source input on reads. Permission-rule versioning, per-rule
  // validation, and fallback belong to CommandPolicyEngine.
  permissionRules: z.unknown().optional(),
  // Forward-compat read fallback: a newer client writing an unknown upload
  // mode must not invalidate the whole managed object and drop unrelated
  // restrictions (docs/api-compatibility.md). Admin writes stay strict through
  // StrictManagedSettingsSchema.
  readinessReportUpload: z
    .nativeEnum(ReadinessReportUploadMode)
    .optional()
    .catch(undefined),
  // A policy value from a newer release reads as unset (off) instead of
  // failing the whole payload; strict writes keep the closed enum.
  routedModelVisibilityPolicy: z
    .nativeEnum(RoutedModelVisibilityPolicy)
    .optional()
    .catch(undefined),
  // A policy this version cannot read, such as a `mode` stored before the
  // switch, reads as off instead of failing the whole payload.
  userMcpServersPolicy: UserMcpServersPolicySchema.optional().catch({
    enabled: false,
  }),
  // A cache mode from a newer release reads as unset (5-minute default).
  anthropicConversationCacheMode: z
    .nativeEnum(AnthropicConversationCacheMode)
    .optional()
    .catch(undefined),
});

// A stored org source a tightened rule now rejects drops alone, because failing
// the whole object would also drop unrelated org safeguards such as
// allowManagedHooksOnly. An all-rejected allowlist reads as `[]`, which fails
// closed for marketplaces. Org reads only: user settings keep rejecting.
const ManagedMarketplaceSourcesReadShape = {
  extraKnownMarketplaces: tolerantMarketplaceEntries(
    'extraKnownMarketplaces',
    ManagedSettingsBaseSchema.shape.extraKnownMarketplaces
  ),
  strictKnownMarketplaces: tolerantMarketplaceEntries(
    'strictKnownMarketplaces',
    ManagedSettingsBaseSchema.shape.strictKnownMarketplaces
  ),
};

// `modelProviders` stays an unvalidated value at this layer: the settings
// runtime reads it entry by entry, dropping unreadable ones, where the feature
// gate is known. It is kept out of the shared read base because the server's
// stored-revision schema is generated into the public OpenAPI spec. Strict
// writes check provider shape only; organization rules belong to the server.
const ByokProvidersSettingShape = {
  modelProviders: z.unknown().optional(),
};

/**
 * Extends the base schema for read/response paths. Deprecated fields are
 * parsed and stripped; response-only fields stay out of strict writes and
 * stored revision schemas.
 */
const ManagedSettingsWithDeprecatedSchema =
  ManagedSettingsReadBaseSchema.extend({
    ...ByokProvidersSettingShape,
    ...ManagedMarketplaceSourcesReadShape,
    // One malformed hook entry must not drop the whole managed object, which
    // would also drop allowManagedHooksOnly. The settings runtime admits hooks
    // entry by entry and reports the rest; strict writes keep the typed schema.
    hooks: z.unknown().optional(),
    chatWarningDescription: z.string().optional(),
    // Response-only: the host sends the organization's MCP servers to members.
    // An unreadable server is skipped and an unreadable value reads as
    // absent, so neither drops the rest of the managed object.
    orgMcpServers: tolerantPinnedOptional(OrgMcpServersSchema.optional()),
    allowBackgroundProcesses: z.unknown().optional(),
    // Superseded: the org-level opt-in flag was replaced by opt-out
    // `disableWeeklyUsageSummary` (admin summary) + per-user
    // `disableUsageLimitAlerts` (threshold alerts). Parsed-then-stripped so
    // stale Firestore values never leak into strict writes.
    usageCapAlertsEnabled: z.unknown().optional(),
    // Superseded by the single Advanced Analytics enterprise control. These
    // legacy fields are accepted only on reads so old org documents can be
    // loaded, then stripped before they reach clients or future writes.
    localSignalsOptIn: z.unknown().optional(),
    localSignalsBackfillOptIn: z.unknown().optional(),
    localSignalsBackfillFromDate: z.unknown().optional(),
    // Internal consent marker written by the backend when an owner enables the
    // unified control. It is intentionally excluded from strict client writes.
    advancedAnalyticsConsentVersion: z.unknown().optional(),
    // Superseded by the three-state `routedModelVisibilityPolicy`. Read-only so
    // organizations that forced the pick on before the policy existed keep
    // it on; converted by `resolveLegacyRoutedModelVisibility` and stripped
    // so the next strict admin write drops it.
    routedModelVisibilityEnabled: z.unknown().optional(),
  });

/**
 * The stored policy wins; otherwise the legacy boolean maps `true` to on for
 * everyone and `false` to off for everyone. Absent stays absent so readers
 * apply the off default.
 */
function resolveLegacyRoutedModelVisibility(
  routedModelVisibilityPolicy: RoutedModelVisibilityPolicy | undefined,
  legacyEnabled: unknown
): { routedModelVisibilityPolicy?: RoutedModelVisibilityPolicy } {
  const resolved =
    routedModelVisibilityPolicy ??
    (legacyEnabled === true
      ? RoutedModelVisibilityPolicy.OnForEveryone
      : legacyEnabled === false
        ? RoutedModelVisibilityPolicy.OffForEveryone
        : undefined);
  return resolved === undefined
    ? {}
    : { routedModelVisibilityPolicy: resolved };
}

/**
 * Rewrites the legacy org boolean on an unparsed object. An admin tab that
 * predates `routedModelVisibilityPolicy` still submits the whole settings object
 * with the boolean, and the strict schema would otherwise reject every save
 * from it. The policy key wins when both are present; a non-boolean legacy
 * value is left in place for the strict schema to reject.
 */
function normalizeLegacyRoutedModelVisibility(value: unknown): unknown {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('routedModelVisibilityEnabled' in value) ||
    typeof value.routedModelVisibilityEnabled !== 'boolean'
  ) {
    return value;
  }
  const { routedModelVisibilityEnabled, ...rest } = value;
  return 'routedModelVisibilityPolicy' in rest
    ? rest
    : {
        ...rest,
        ...resolveLegacyRoutedModelVisibility(
          undefined,
          routedModelVisibilityEnabled
        ),
      };
}

/** Keys retired from managed settings that readers and writes ignore. */
export const RETIRED_MANAGED_SETTINGS_KEYS = [
  // App Permissions, now stored per organization outside managed settings.
  'disabledUserIntegrations',
  // Replaced by anthropicConversationCacheMode, without a migration.
  'enableOneHourAnthropicCaching',
] as const;

/** Retired from settings: ignore old drafts without altering stored source data. */
function omitRetiredManagedSettingsPolicy<T>(value: T): T {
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
 * Resolves the organization's routed-model visibility policy from stored
 * settings, which keep the legacy org boolean until an admin re-saves them.
 * Use this where stored settings are served to members.
 */
export const StoredRoutedModelVisibilitySchema = z
  .object({
    routedModelVisibilityPolicy:
      ManagedSettingsReadBaseSchema.shape.routedModelVisibilityPolicy,
    routedModelVisibilityEnabled: z.unknown().optional(),
  })
  .transform(({ routedModelVisibilityPolicy, routedModelVisibilityEnabled }) =>
    resolveLegacyRoutedModelVisibility(
      routedModelVisibilityPolicy,
      routedModelVisibilityEnabled
    )
  );

/**
 * Validates managed settings after deprecated fields and consent markers have
 * already been resolved. Unlike ManagedSettingsSchema, this is idempotent.
 * Unknown keys pass through so fields written by newer app versions survive a
 * service-to-service hop, matching StoredManagedSettingsSchema.
 */
export const ResolvedManagedSettingsSchema =
  ManagedSettingsReadBaseSchema.extend({
    ...ManagedMarketplaceSourcesReadShape,
    chatWarningDescription: z.string().optional(),
  }).passthrough();

/**
 * The stored computer-access keys the v0 computer-access route reads and
 * Prem's `update-computer-access` write returns.
 */
export const ComputerAccessSettingsSchema = ResolvedManagedSettingsSchema.pick({
  openComputeEnabled: true,
  openComputeAllowedEmails: true,
  managedComputersEnabled: true,
  managedComputersAllowedEmails: true,
});

/**
 * Resolves whether raw stored settings represent a current Advanced Analytics
 * opt-in. Use this before internal consent markers are stripped by parsing.
 */
export const AdvancedAnalyticsConsentSchema = z
  .object({
    advancedAnalyticsEnabled: z.unknown().optional(),
    advancedAnalyticsConsentVersion: z.unknown().optional(),
  })
  .transform(
    (settings) =>
      settings.advancedAnalyticsEnabled === true &&
      settings.advancedAnalyticsConsentVersion ===
        ADVANCED_ANALYTICS_CONSENT_VERSION
  );

/**
 * Client read schema for served settings: API responses, caches of them, and
 * local org files. Consent is resolved once, where raw stored settings are
 * read (`StoredManagedSettingsSchema`, `hasAdvancedAnalyticsConsent`), and
 * served settings no longer carry the marker that check needs, so this schema
 * keeps `advancedAnalyticsEnabled` as given. Checking consent again here would
 * turn a served `true` into `false`, and a client that saves the parsed value
 * back would silently turn the control off.
 */
export const ManagedSettingsSchema =
  ManagedSettingsWithDeprecatedSchema.transform(
    ({
      allowBackgroundProcesses: _deprecated,
      usageCapAlertsEnabled: _deprecatedUsageCapAlertsEnabled,
      localSignalsOptIn: _deprecatedLocalSignalsOptIn,
      localSignalsBackfillOptIn: _deprecatedLocalSignalsBackfillOptIn,
      localSignalsBackfillFromDate: _deprecatedLocalSignalsBackfillFromDate,
      routedModelVisibilityEnabled: _legacyRoutedModelVisibilityEnabled,
      routedModelVisibilityPolicy,
      advancedAnalyticsConsentVersion: _consentMarker,
      ...rest
    }) => ({
      ...rest,
      ...resolveLegacyRoutedModelVisibility(
        routedModelVisibilityPolicy,
        _legacyRoutedModelVisibilityEnabled
      ),
    })
  );

/**
 * Auto Model candidate overrides as written: a card over the cap is refused,
 * so routing applies every stored card whole. No `.trim()`: the admin form
 * re-parses the draft through this schema on every keystroke, and a trim
 * here would make trailing whitespace unenterable.
 */
const FactoryRouterCandidatesWriteSchema = z.record(
  z.string(),
  FactoryRouterCandidateOverrideSchema.extend({
    card: z.string().max(FACTORY_ROUTER_CANDIDATE_CARD_MAX_LENGTH).optional(),
  })
);

const SubmittedModelAllowListSchema = z.object({
  allowAllFactoryModels: z.unknown(),
  allowedModelIds: TolerantPolicyModelIdArraySchema.innerType().nonempty(),
});

/**
 * The org model policy as written. The allow list drops ids this server does
 * not recognize, and `parseModelPolicy` reads an empty allow list as
 * allow-all unless `allowAllFactoryModels` is false, so a save whose allow
 * list names only unrecognized ids would lift the restriction it asked for.
 * Such a save is rejected before the drop, even beside
 * `allowAllFactoryModels: true`: a non-empty allow list restricts whatever
 * that flag says. With `allowAllFactoryModels: false` the emptied list
 * already denies every Factory model, so it is accepted. Readers keep
 * dropping unrecognized ids, so stored policies from other builds still parse.
 * The message never echoes the submitted ids.
 */
const ModelPolicyWriteSchema = z.preprocess(
  (policy, ctx) => {
    const submitted = SubmittedModelAllowListSchema.safeParse(policy);
    if (
      submitted.success &&
      submitted.data.allowAllFactoryModels !== false &&
      TolerantPolicyModelIdArraySchema.parse(submitted.data.allowedModelIds)
        .length === 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allowedModelIds'],
        message: MODEL_ALLOW_LIST_NAMES_NO_RECOGNIZED_MODEL_MESSAGE,
      });
    }
    return policy;
  },
  ModelPolicySchema.extend({
    // Readers drop unknown levels; a write naming one is rejected so an admin
    // never saves a rule that silently disables nothing.
    disabledReasoningEfforts: z
      .record(z.string(), z.array(ReasoningEffortSchema))
      .optional(),
  })
);

/**
 * Strict version of ManagedSettingsSchema that rejects unrecognized top-level keys.
 * Used for write paths (backend update endpoint, frontend admin UI validation)
 * to prevent silently storing incomplete or wrong-schema objects.
 *
 * Note: .strict() only applies to the top-level object. Nested object schemas
 * (e.g. SessionDefaultSettingsSchema, ModelPolicySchema) remain lenient --
 * unknown keys inside them are silently stripped, not rejected.
 * Zod does not support deep/recursive strict mode.
 *
 * Also rejects local `strictKnownMarketplaces` paths that no client can match
 * (see below). Write-only: `StoredManagedSettingsSchema` still accepts them, so
 * an org that already saved one keeps parsing the rest of its settings. The
 * same holds for an org allow list naming no recognized model
 * ({@link ModelPolicyWriteSchema}).
 */
export const StrictManagedSettingsSchema = z.preprocess(
  omitRetiredManagedSettingsPolicy,
  ManagedSettingsBaseSchema.extend({
    modelPolicy: ModelPolicyWriteSchema.optional(),
    hooks: StrictHookSettingsSchema.optional(),
    modelProviders: z.array(ModelProviderWriteSchema).optional(),
    permissionRules: StrictPermissionRulesConfigSchema.optional(),
    factoryRouterCandidates: FactoryRouterCandidatesWriteSchema.optional(),
    evaluationsMaxConcurrentTasksPerRun: EvaluationsConcurrencyLimitSchema.max(
      MAX_EVAL_TASK_CONCURRENCY
    ).optional(),
    evaluationsMaxConcurrentTasksPerUser: EvaluationsConcurrencyLimitSchema.max(
      MAX_EVAL_TASK_CONCURRENCY
    ).optional(),
    apiKeyMaxLifetimeDays: ApiKeyMaxLifetimeDaysSchema.max(
      API_KEY_MAX_LIFETIME_MAX_DAYS
    ).optional(),
    telemetry: TelemetrySettingsSchema.extend({
      metricPrefix: TelemetryMetricPrefixWriteSchema.optional(),
    }).optional(),
  })
    .strict()
    // A relative local path resolves against the CLI's working directory, so the
    // allowlist entry matches no recorded registration source and gets dropped
    // client-side. An allowlist that keeps only unmatchable entries is empty, and
    // an empty allowlist denies everything -- the opposite of what the admin who
    // typed the path intended.
    .superRefine((settings, ctx) => {
      settings.strictKnownMarketplaces?.forEach((source, index) => {
        if (StableMarketplaceSourceSchema.safeParse(source).success) return;
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['strictKnownMarketplaces', index, 'path'],
          message:
            'Allowlisted local marketplaces need an absolute path or one starting with ~; a relative path points at a different directory for every user',
        });
      });
    })
);

/**
 * Validates that a stored managed-settings blob is an object without parsing
 * its fields, so every nested value can cross wire contracts verbatim. Applying
 * the typed settings schemas at this boundary would strip unknown nested fields
 * and run the lossy, non-idempotent consent transform.
 */
export const RawStoredManagedSettingsSchema = z.object({}).passthrough();

/**
 * A raw managed-settings object with renamed fields rewritten and everything
 * else verbatim, for a caller that edits and writes the object back (the
 * admin draft) and so must not run the lossy read transform.
 */
export const ManagedSettingsLegacyInputSchema = z.preprocess(
  (value) =>
    omitRetiredManagedSettingsPolicy(
      normalizeLegacyRoutedModelVisibility(value)
    ),
  RawStoredManagedSettingsSchema
);

/**
 * Lenient version of ManagedSettingsSchema that allows unrecognized keys.
 * Used when reading stored data from Firestore, which may contain fields
 * from newer app versions.
 *
 * The legacy org boolean `routedModelVisibilityEnabled` passes through as
 * stored, so admin and history responses stay saveable from admin pages that
 * predate `routedModelVisibilityPolicy` until an admin re-saves on a current page.
 * Member responses resolve it with `StoredRoutedModelVisibilitySchema`.
 */
export const StoredManagedSettingsSchema = ManagedSettingsReadBaseSchema.extend(
  ManagedMarketplaceSourcesReadShape
)
  .passthrough()
  .transform(
    ({
      allowBackgroundProcesses: _deprecated,
      usageCapAlertsEnabled: _deprecatedUsageCapAlertsEnabled,
      localSignalsOptIn: _deprecatedLocalSignalsOptIn,
      localSignalsBackfillOptIn: _deprecatedLocalSignalsBackfillOptIn,
      localSignalsBackfillFromDate: _deprecatedLocalSignalsBackfillFromDate,
      advancedAnalyticsConsentVersion,
      advancedAnalyticsEnabled,
      ...rest
    }) => ({
      ...rest,
      ...(advancedAnalyticsEnabled !== undefined
        ? {
            advancedAnalyticsEnabled: AdvancedAnalyticsConsentSchema.parse({
              advancedAnalyticsEnabled,
              advancedAnalyticsConsentVersion,
            }),
          }
        : {}),
    })
  );

// =============================================================================
// Managed Settings Response Schema (for API responses)
// =============================================================================

export const ManagedSettingsResponseSchema = z.discriminatedUnion('success', [
  z.object({
    success: z.literal(true),
    settings: ManagedSettingsSchema.nullable(),
    revision: z.number().optional(),
    factoryTier: z.nativeEnum(FactoryTier).optional(),
    isUnpaidEnterprise: z.boolean().optional(),
    approvedExplicitModelOptInModelIds: z
      .array(z.nativeEnum(ModelID))
      .optional(),
    explicitOptInExemptModelIds: z.array(z.nativeEnum(ModelID)).optional(),
    hasStoredSettings: z.boolean().optional(),
    /** Server-admitted provider consent; omitted by servers that do not support it. */
    openAiPspConsent:
      OpenAiPspConsentResponseSchema.shape.disclosure.optional(),
    /** The admin's raw model policy does not reflect the organization's managed-inference lock. */
    managedInferenceDisabledByCompliance: z.boolean().optional(),
    /**
     * Whether the org has CMEK enabled. Derived from org config (not an
     * admin-editable setting); surfaced so clients can gracefully disable
     * features that can't be CMEK-encrypted (e.g. wiki video overviews,
     * which upload directly to S3 and bypass the field-encryption path).
     */
    cmekEnabled: z.boolean().optional(),
    /** Server-derived admission for versioned configuration content, including rollout and compliance. */
    configItemSyncEnabled: z.boolean().optional(),
    /** Member response can resolve evaluations policy; omission identifies legacy servers. */
    evaluationsPolicySupported: z.boolean().optional(),
    /**
     * Whether a compliance ban forces session contents sync off. The admin
     * variant's stored settings do not reflect the ban, and the member variant
     * folds it into `cloudSessionSync`, so neither can tell otherwise.
     * Omitted when the server cannot tell, and from member reads by servers
     * that predate it.
     */
    cloudSyncDisabledByCompliance: z.boolean().optional(),
    /**
     * Caller IP (from `x-real-ip`), for the network-policy UI's "your
     * current IP". Set only by the admin variant; `null` if no header.
     */
    clientIp: z.string().nullable().optional(),
    /** Stored marketplace entries the read dropped, for admin repair. Never carries source values. */
    quarantinedMarketplaceEntries: z.array(ValidationErrorSchema).optional(),
    /**
     * Stored strict marketplace entries the read dropped. Set on member reads,
     * absent when zero, so clients never act on a narrowed allowlist.
     */
    quarantinedStrictMarketplaceCount: z.number().int().positive().optional(),
    /**
     * The organization's MCP servers for their editor, keyed by name like the
     * member read. Set only by the admin variant for the caller's own
     * organization once the staged rollout admits it, and by a
     * `set-org-mcp-server` write. Builds that read the earlier top-level
     * `orgMcpServers` list do not know this key, so they hide the editor
     * instead of failing.
     */
    orgMcpServersConfig: OrgMcpServersConfigSchema.optional(),
  }),
  z.object({
    success: z.literal(false),
    errors: z.array(ValidationErrorSchema),
  }),
]);

export const ManagedSettingsUpdateRequestSchema = z.object({
  // A removed command must not become a full save when its body also has
  // settings. Also the write request's discriminator: a full save is the
  // branch without an operation.
  operation: z.literal(undefined, {
    errorMap: () => ({
      message: 'Full settings saves cannot include an operation.',
    }),
  }),
  settings: z.preprocess(
    normalizeLegacyRoutedModelVisibility,
    StrictManagedSettingsSchema
  ),
  revision: z.number(),
  explicitModelOptInModelIds: strictModelIdArray.optional(),
  explicitModelOptInIntendedUse: z
    .record(
      FormerModelIdSchema,
      z.string().max(MODEL_EXPLICIT_OPT_IN_INTENDED_USE_MAX_LENGTH)
    )
    .transform((intendedUse): Partial<Record<ModelID, string>> =>
      Object.fromEntries(
        Object.entries(intendedUse).filter(([id]) => isModelId(id))
      )
    )
    .optional(),
});

/**
 * Operations change named fields without replacing other policy: the
 * compatibility command sets the OpenCompute toggle,
 * `update-computer-access` applies the v0 computer-access delta to the raw
 * stored document, and `set-org-mcp-server` changes one organization MCP
 * server. Discriminated so a rejected full save reports its own field paths
 * rather than one pathless union failure.
 */
export const ManagedSettingsWriteRequestSchema = z.discriminatedUnion(
  'operation',
  [
    ManagedSettingsUpdateRequestSchema,
    z.object({
      operation: z.literal('set-open-compute-enabled'),
      enabled: z.boolean(),
    }),
    UpdateComputerAccessRequestSchema.extend({
      operation: z.literal('update-computer-access'),
    }),
    ...OpenAiPspConsentRequestSchema.options,
    SetOrgMcpServerRequestSchema,
  ],
  {
    // The default lists the full save's absent tag as an empty option.
    errorMap: (issue, ctx) => ({
      message:
        issue.code === z.ZodIssueCode.invalid_union_discriminator
          ? "Unknown operation. Omit it for a full settings save, or use 'set-open-compute-enabled', 'update-computer-access', or 'set-org-mcp-server'."
          : ctx.defaultError,
    }),
  }
);

/**
 * Storage-independent explicit-model opt-in metadata. Persistence adapters
 * add their timestamp representation for `approvedAt` with `.extend()`.
 */
export const ExplicitModelOptInApprovalMetadataSchema = z.object({
  approvedByUserId: z.string().min(1),
  /** Free-text justification persisted for audit and never exposed to clients. */
  intendedUse: z
    .string()
    .max(MODEL_EXPLICIT_OPT_IN_INTENDED_USE_MAX_LENGTH)
    .optional(),
  // Stored approvals remain readable when newer requirement kinds are added.
  kind: z.string().min(1),
  // Stored approvals remain readable after the current TOS version advances.
  tosVersion: z.string().min(1),
});

export const ExplicitModelOptInChangeSchema = z.object({
  action: z.enum(['approved', 'revoked']),
  modelId: z.nativeEnum(ModelID),
  requirementKind: z.nativeEnum(ModelExplicitOptInRequirementKind),
});

// =============================================================================
// Managed Settings Version History Schemas
// =============================================================================

export const ManagedSettingsVersionSchema = z.object({
  revision: z.number(),
  settings: StoredManagedSettingsSchema,
  source: z.nativeEnum(AuditSource).optional(),
  updatedBy: z.string(),
  updatedAt: z.string(),
});

export const ManagedSettingsHistoryResponseSchema = z.object({
  versions: z.array(ManagedSettingsVersionSchema),
  nextCursor: z.string().nullable(),
});

// =============================================================================
// General Settings Schema (CLI settings.json / settings.local.json)
// =============================================================================

const StatusLineConfigSchema = z.object({
  type: z.literal('command').optional(),
  command: z.string(),
  padding: z.number().optional(),
  maxRows: z.number().int().min(1).max(3).optional(),
});

const TrustedFolderEntrySchema = z.object({
  trustedAt: z.string(),
});

const TrustedFoldersSchema = z.record(TrustedFolderEntrySchema);

export const GeneralSettingsSchema = ManagedSettingsReadBaseSchema.extend({
  ...ByokProvidersSettingShape,
  /**
   * The member's own Auto Model pick toggle (default off). Applies only
   * when the organization's `routedModelVisibilityPolicy` is `users_choose`.
   */
  showRoutedModel: z.boolean().optional(),
  /** User-level only: absent means no transcript upload consent. */
  sessionEmbeddingChoice: z
    .discriminatedUnion('provider', [
      z.object({ provider: z.literal('off') }).strict(),
      z.object({ provider: z.literal('hosted') }).strict(),
      z
        .object({
          provider: z.literal('openai-byok'),
          customModelId: z.string().min(1),
        })
        .strict(),
    ])
    .optional(),
  /** Whether the Script tool may bind Task, captured for a new session. */
  allowSubagentsInScripts: z.boolean().optional(),
  /**
   * When true, every agent turn waits (bounded) for MCP servers to reach a
   * settled status before the LLM request starts, so MCP tools are available
   * from turn one. Sessions can also opt in per-session via the
   * initialize_session `blockOnStartupLoad` param, which takes precedence.
   */
  blockOnStartupLoad: z.boolean().optional(),
  /**
   * User-level only: Factory-delivered MCP servers the member turned off on
   * this device, by name, ignoring case. Organization MCP servers and the
   * member's user servers (cloud) share the list, so turning one off never
   * copies it into mcp.json. The trade-off of one list: an organization
   * server that later takes the name of a turned-off user server (cloud)
   * arrives turned off.
   */
  disabledOrgMcpServers: z.array(z.string()).optional(),
  diffMode: z.nativeEnum(DiffMode).optional(),
  ideExtensionPromptedAt: z.record(z.number()).optional(),
  ideActivationNudgedForVersion: z.record(z.string()).optional(),
  enableCompletionBell: z.boolean().optional(),
  completionSound: z.string().optional(),
  awaitingInputSound: z.string().optional(),
  soundVolume: z.number().min(0).max(100).optional(),
  soundFocusMode: z.nativeEnum(SoundFocusMode).optional(),
  completionSoundFocusMode: z.nativeEnum(SoundFocusMode).optional(),
  awaitingInputSoundFocusMode: z.nativeEnum(SoundFocusMode).optional(),
  specSaveEnabled: z.boolean().optional(),
  specSaveDir: z.string().optional(),
  todoDisplayMode: z.nativeEnum(TodoDisplayMode).optional(),
  toolResultDisplay: z.nativeEnum(ToolResultDisplay).optional(),
  /**
   * TUI tool output mode; local levels only. A mode from a newer release
   * reads as unset, so the resolver falls back to `toolResultDisplay`
   * instead of the file failing to parse.
   */
  toolOutputDisplay: z
    .nativeEnum(ToolOutputDisplay)
    .optional()
    .catch(undefined),
  showThinkingInMainView: z.boolean().optional(),
  inlineImages: z.boolean().optional(),
  /**
   * User-level only. A display from a newer release reads as unset, so the
   * built-in default applies and general-settings writes keep working.
   */
  tuiDisplay: z.nativeEnum(TuiDisplay).optional().catch(undefined),
  streamAssistantResponses: z.boolean().optional(),
  keepSystemAwakeDuringMissions: z.boolean().optional(),
  showTokenUsageIndicator: z.boolean().optional(),
  missionOrchestratorReasoningEffort: ReasoningEffortSchema.optional(),
  droidCoreModel: z.string().optional(),
  /**
   * The inference provider the user chose per model, as the model key to the
   * chosen catalog row id, oldest choice first. Written by the daemon's
   * session-defaults update; not synced through cloud preferences.
   */
  modelProviderChoices: z.record(z.string(), z.string()).optional(),
  modelFavorites: z.array(z.string()).optional(),
  dismissedNewModels: z.array(z.string()).optional(),
  machineFavorites: z.array(z.string()).optional(),
  logoAnimation: z.nativeEnum(LogoAnimationMode).optional(),
  missionModelSettings: MissionModelSettingsSchema.optional(),
  statusLine: StatusLineConfigSchema.optional(),
  theme: z.string().optional(),
  overrideTerminalColors: z.boolean().optional(),
  hasSeenMissionOnboarding: z.boolean().optional(),
  reauthBannerShownTui: z.boolean().optional(),
  hasUsedPromptStash: z.boolean().optional(),
  worktreeDirectory: z.string().optional(),
  worktreeAutoDeleteLimit: z.number().int().min(1).optional(),
  /**
   * Daemon, airgapped: the Workstream Defaults budget, here because the
   * backend's mission defaults can't be reached (`mission-v2/compaction.ts`).
   */
  orchestratorCompactionTokenLimit: z
    .number()
    .int()
    .positive()
    .max(2_000_000)
    .optional(),
  maxDaemonSessions: z.number().int().min(1).optional(),
  windowZoomLevel: z.number().finite().optional(),
  remoteAccessEnabled: z.boolean().optional(),
  automationQuitWarningDismissed: z.boolean().optional(),
  keepAwakeEnabled: z.boolean().optional(),
  desktopAutoUpdateEnabled: z.boolean().optional(),
  menuBarEnabled: z.boolean().optional(),
  locale: z.string().optional(),
  llmRequestTimeout: z.number().min(1000).optional(),
  subagentInactivityTimeout: z.number().min(1000).optional(),
  subagentSounds: z.nativeEnum(SubagentSoundMode).optional(),
  nerdFont: z.boolean().optional(),
  vimMode: z.boolean().optional(),
  compactionTokenLimit: z.number().optional(),
  compactionTokenLimitPerModel: z.record(z.number()).optional(),
  compactionModel: z.string().optional(),
  compactionThresholdCheckEnabled: z.boolean().optional(),
  trustedFolders: TrustedFoldersSchema.optional(),
  modelFallbacks: z.record(z.string(), z.string()).optional(),
  sessionVisibleOrganizationIds: z.array(z.string()).optional(),
  legacyModelOverrides: z.array(z.string()).optional(),
});

// =============================================================================
// MCP Settings Schemas
// =============================================================================

/**
 * Schema for validating STDIO transport MCP server configurations.
 * The `type` field is optional and defaults to 'stdio' for backward compatibility.
 */
const McpStdioServerBaseSchema = z.object({
  type: z.literal('stdio').optional().default('stdio'),
  command: z.string(),
  args: z.array(z.string()).optional().default([]),
  env: z.record(z.string(), z.string()).optional(),
});

/**
 * Schema for validating streamable HTTP MCP server configurations.
 */
const McpHttpServerBaseSchema = z.object({
  type: z.literal('http'),
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
  oauth: McpOAuthConfigSchema.optional(),
});

/**
 * Schema for validating SSE MCP server configurations.
 */
const McpSseServerBaseSchema = z.object({
  type: z.literal('sse'),
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
  oauth: McpOAuthConfigSchema.optional(),
});

/**
 * Discriminated union of all supported MCP server base configurations.
 * Note: McpStdioServerBaseSchema must come first for proper parsing of configs without `type`.
 */
export const McpServerBaseSchema = z.discriminatedUnion('type', [
  McpStdioServerBaseSchema,
  McpHttpServerBaseSchema,
  McpSseServerBaseSchema,
]);

/**
 * Full MCP server config including disabled state, tool settings, and timeouts.
 *
 * `enabledTools` is a restrictive allowlist. When present and non-empty, only
 * matching tools are exposed. `disabledTools` is a denylist and always wins
 * over `enabledTools`.
 *
 * `timeout` bounds a direct tool call. For a task, it bounds the call until
 * the handle arrives, then each poll or result request, not the task's
 * total runtime. `connectTimeout` is the budget for
 * connecting to the server, shared by its retries and fallbacks; it is not
 * a wall-clock bound on startup, and a wait for interactive authorization
 * does not spend it. If omitted, the default connection timeout applies.
 * One exception: with 2026-07-28 negotiation enabled, a stdio server with
 * no cached era verdict may first get a bounded probe (up to 10 seconds)
 * and its teardown before the budget starts; a probe that negotiates
 * 2026-07-28 becomes the connection. A caller deadline caps every attempt,
 * the probe included. Cleanup can outlast the budget or a deadline. Both
 * settings use milliseconds.
 */
export const McpServerConfigSchema = McpServerBaseSchema.and(
  z.object({
    disabled: z.boolean().optional().default(false),
    enabledTools: z.array(z.string()).optional(),
    disabledTools: z.array(z.string()).optional(),
    timeout: z.number().int().positive().max(2_147_483_647).optional(),
    connectTimeout: z.number().int().positive().max(2_147_483_647).optional(),
  })
);

/**
 * Schema for persistent MCP tool permissions.
 * Allows users to approve MCP tools once and have that approval persist across sessions.
 *
 * `serverIdentity` is a stable fingerprint of the approved server's transport
 * config (stdio command+args, or http/sse url). When set, auto-approval is
 * gated on the current server config producing the same fingerprint — so
 * re-pointing a previously trusted server name at a different command/URL
 * does NOT inherit the approval. Optional for backward compatibility with
 * entries written before this field was added.
 */
const McpPersistentPermissionEntrySchema = z.object({
  approvedAt: z.string(),
  impactLevel: z.nativeEnum(McpImpactLevel),
  serverIdentity: z.string().optional(),
});

export const McpPersistentPermissionsSchema = z.object({
  // Server-level: auto-approve ALL tools from this server.
  servers: z.record(z.string(), McpPersistentPermissionEntrySchema).optional(),
  // Tool-level: approve specific tools, nested by server. Previously this
  // was a flat map keyed by `${serverName}___${toolName}`, but that scheme
  // is ambiguous when names contain triple-underscores (e.g. `a` + `b___c`
  // would collide with `a___b` + `c`). The load path migrates flat keys
  // forward; new writes always use the nested shape.
  tools: z
    .record(
      z.string(),
      z.record(z.string(), McpPersistentPermissionEntrySchema)
    )
    .optional(),
});

/**
 * Schema for the entire MCP configuration file.
 */
export const McpConfigSchema = z.object({
  mcpServers: z.record(z.string(), McpServerConfigSchema),
  persistentPermissions: McpPersistentPermissionsSchema.optional(),
});

// =============================================================================
// Droid/Skill Frontmatter Schemas (for plugin loading)
// =============================================================================

export const DroidFrontmatterSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  tools: z.union([z.string(), z.array(z.string())]).optional(),
  mcpServers: z
    .preprocess(
      (value) =>
        typeof value === 'string'
          ? value
              .split(',')
              .map((server) => server.trim())
              .filter((server) => server.length > 0)
          : value,
      z.array(z.string())
    )
    .optional(),
});

/** The Agent Skills specification caps `compatibility` at 500 characters. */
const MAX_SKILL_COMPATIBILITY_LENGTH = 500;
const SKILL_COMPATIBILITY_SEPARATOR = ', ';

/**
 * Joins a YAML list of strings into the single string the spec defines. YAML
 * aliases can repeat one long scalar thousands of times at no parse cost, so
 * the joined length, separators included, is measured before joining, and a
 * list over the spec's limit is left unjoined for the string schema to reject.
 */
function joinSkillCompatibilityList(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const entries: readonly unknown[] = value;
  let joinedLength = 0;
  for (const [index, entry] of entries.entries()) {
    if (typeof entry !== 'string') return value;
    joinedLength +=
      entry.length + (index > 0 ? SKILL_COMPATIBILITY_SEPARATOR.length : 0);
    if (joinedLength > MAX_SKILL_COMPATIBILITY_LENGTH) return value;
  }
  return entries.join(SKILL_COMPATIBILITY_SEPARATOR);
}

/**
 * Skill frontmatter schema aligned with the Agent Skills specification
 * (https://agentskills.io/specification).
 *
 * Core agentskills.io fields: name, description, license, compatibility, metadata, allowed-tools.
 * Factory extensions: tools (deprecated, use allowed-tools), enabled, user-invocable, disable-model-invocation.
 *
 */
export const SkillFrontmatterSchema = z.object({
  // --- agentskills.io spec fields (name and description are required per spec) ---
  name: z.string(),
  description: z.string(),
  // license, compatibility, and metadata are informational: a malformed value
  // degrades to undefined instead of failing the parse and disabling the skill.
  license: z.string().optional().catch(undefined),
  // The spec says string, but YAML lists (`- factory-ai`) are common in
  // published skills, so a list of strings is joined rather than rejected.
  compatibility: z
    .preprocess(joinSkillCompatibilityList, z.string())
    .optional()
    .catch(undefined),
  metadata: z.record(z.unknown()).optional().catch(undefined),
  'allowed-tools': z.union([z.string(), z.array(z.string())]).optional(),
  // Cosmetic; a non-string value (e.g. YAML `version: 1.0`) degrades to
  // undefined instead of failing the whole frontmatter parse.
  version: z.string().optional().catch(undefined),

  // --- Factory extensions ---
  // @deprecated Use allowed-tools instead
  tools: z.union([z.string(), z.array(z.string())]).optional(),
  enabled: z.boolean().default(true),
  'user-invocable': z.boolean().default(true),
  'disable-model-invocation': z.boolean().default(false),
});

// =============================================================================
// Settings Resolution Chain Schemas
// =============================================================================

export const SettingsSourceTypeEnum = z.enum([
  /** Factory's hardcoded defaults (lowest priority) */
  'builtin-default',
  /** Remote dynamic config (e.g. Statsig dynamic configs) */
  'dynamic-config',
  /** Organization-level settings pushed from the server */
  'org',
  /** User-level settings from ~/.factory/settings.json */
  'user',
  /** Project-level settings from <git-root>/.factory/settings.json */
  'project',
  /** Folder-level settings from ancestor .factory/settings.json files */
  'folder',
  /** Model availability determined by a feature flag gate */
  'feature-flag',
  /** Value read from browser localStorage (CLOUD path only) */
  'localstorage',
  /** Value provided via React Router navigation state (e.g. template launch, session continuation) */
  'nav-state',
  /** Model/effort override enforced for orchestrator (mission) sessions */
  'orchestrator-override',
  /** Last-resort fallback when no model was selected after all other sources */
  'auto-select',
  /** Settings restored from the daemon's CLI process for this session — re-resolved from the settings hierarchy if the daemon restarts */
  'session-state',
]);

export const SettingsSourceSchema = z.object({
  type: SettingsSourceTypeEnum,
  filePath: z.string().optional(),
  flagName: z.string().optional(),
  key: z.string().optional(),
  orgId: z.string().optional(),
});

export const SettingsActionEnum = z.enum([
  'set',
  'override',
  'skip',
  'fallback',
]);

const SettingsResolutionLocationSchema = z.object({
  package: z.string(),
  file: z.string(),
  function: z.string().optional(),
});

export const SettingsResolutionEventSchema = z.object({
  timestamp: z.string(),
  keys: z.array(z.string()),
  action: SettingsActionEnum,
  source: SettingsSourceSchema,
  value: z.record(z.unknown()).optional(),
  reason: z.string().optional(),
  location: SettingsResolutionLocationSchema.optional(),
});
