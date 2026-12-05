import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import {
  ENV_VAR_REFERENCE_REGEX_SOURCE,
  GeneralSettingsSchema,
  HOOK_EVENT_MATCHING,
  HookCommandSchema,
  HookSettingsIssueOutcome,
  HookSettingsSchema,
  InternalCustomModelFieldsSchema,
  LoadableHookCommandSchema,
  ManagedCustomModelSchema,
  McpConfigSchema,
  PluginHookCommandSchema,
  type CustomModel,
  type CustomModelBedrockConfig,
  type CustomModelSettings,
  type GeneralSettings,
  type HookCommand,
  type HookConfig,
  type HookSettings,
  type HookSettingsIssue,
  type ManagedCustomModel,
  type McpSettings,
  CustomModelConfigurationSchema,
  type CustomModelConfiguration,
} from '@factory/common/settings';
import {
  DroidHookEventSchema,
  type DroidHookEvent,
} from '@factory/droid-sdk-core/protocol/droid';
import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import {
  CustomModelAuthModeSchema,
  CustomModelBedrockAuthMethod,
  CustomModelBedrockAuthMethodSchema,
  CustomModelBedrockRequestMetadataSchema,
  CustomModelCredentialSourceSchema,
  CustomModelProviderSchema,
  isPlaceholderCustomModelApiKey,
} from '@factory/droid-sdk-core/protocol/settings';
import { wireRole } from '@factory/droid-sdk-core/protocol/shared';
import {
  CLAUDE_CODE_MCP_TOOL_NAME_PREFIX,
  CLAUDE_CODE_MCP_TOOL_NAME_SEPARATOR,
  MCP_TOOL_NAME_SEPARATOR,
} from '@factory/droid-sdk-core/protocol/tools';
import { logWarn, logWarnOnce } from '@factory/logging';
import { MetaError, ResponseError400BadRequest } from '@factory/logging/errors';
import { assertNever } from '@factory/utils/errors';
import {
  CREDENTIAL_SOURCE_BASE_URLS,
  parseBuiltInModelID,
  parseReasoningEffort,
} from '@factory/utils/llm';
import {
  buildCustomModelId,
  CUSTOM_MODEL_SESSION_ID_PLACEHOLDER,
  getStableCustomModelEntries,
  resolveAzureCustomModel,
} from '@factory/utils/models';
import { getHookMatcherExactNames } from '@factory/utils/settings';
import { sanitizeTerminalText } from '@factory/utils/text';

import { getProcessEnvironmentVariable } from '../../environment/src';
import {
  HOOK_PREFERENCE_KEYS,
  LEGACY_SESSION_FIELDS,
  LEGACY_SHOW_ROUTED_MODEL_FIELD,
} from './constants';
import { SettingsOrigin } from './enums';
import { parseJsoncText } from './jsonc';

import type {
  AuthoredGeneralSettings,
  HookSettingsParseResult,
  InvalidGeneralValue,
  SettingsUpdate,
  UnresolvedCustomModelCredential,
} from './types';

export function isPluginOrigin(origin: SettingsOrigin): boolean {
  return (
    origin === SettingsOrigin.OrgPlugin ||
    origin === SettingsOrigin.ProjectPlugin ||
    origin === SettingsOrigin.UserPlugin
  );
}

/**
 * Origins allowed to select credential helpers and provider destinations.
 * `allowCommands` authorizes credential helpers; `allowEnvRefs` authorizes
 * credential environment references and provider destinations, including Runtime
 * without command execution. Missing provenance grants no capability.
 *
 * A `credentialSource` spends a Factory-managed credential on the user's
 * behalf, so only the user's own settings (and rows generated from them) may
 * claim it.
 */
export function getCustomModelCredentialTrust(
  origin: SettingsOrigin | undefined
) {
  const allowCredentialSource =
    origin === SettingsOrigin.UserSettings ||
    origin === SettingsOrigin.RuntimeGenerated;
  const allowCommands =
    allowCredentialSource ||
    origin === SettingsOrigin.OrgRemote ||
    origin === SettingsOrigin.OrgPlugin;
  return {
    allowCommands,
    allowCredentialSource,
    allowEnvRefs: allowCommands || origin === SettingsOrigin.Runtime,
  };
}

interface EnvVarRefOptions {
  /** References, such as `${sessionId}`, that something other than the environment fills in later. */
  preserve?: readonly string[];
}

/**
 * Expand `${VAR}` references in a settings value. Unresolved references are
 * left as the literal `${VAR}` so callers can detect and report them rather
 * than silently substituting an empty string.
 */
export function expandSettingsEnvVarRefs(
  value: string,
  { preserve = [] }: EnvVarRefOptions = {}
): string {
  return value.replace(
    new RegExp(ENV_VAR_REFERENCE_REGEX_SOURCE, 'g'),
    (match: string, envVarName: string) =>
      preserve.includes(match)
        ? match
        : (getProcessEnvironmentVariable(envVarName) ?? match)
  );
}

/**
 * The counterpart to `expandSettingsEnvVarRefs`: finds the references that
 * survived expansion, meaning the machine never had those variables set.
 *
 * Callers are expected to refuse the value rather than pass it on. A literal
 * `${VAR}` handed to a third party turns a configuration mistake into an opaque
 * downstream failure -- an AWS "not a valid hostname component" error, a 401
 * from a collector, a DNS lookup for a host named `${VAR}` -- none of which
 * name the variable that is actually missing.
 *
 * Keyed by field so the caller can tell the operator *which* setting is broken.
 */
export function findUnresolvedEnvVarRefs(
  fields: Record<string, string | undefined>,
  { preserve = [] }: EnvVarRefOptions = {}
): { field: string; envVar: string }[] {
  const unresolved: { field: string; envVar: string }[] = [];
  for (const [field, value] of Object.entries(fields)) {
    if (!value) continue;
    for (const match of value.matchAll(
      new RegExp(ENV_VAR_REFERENCE_REGEX_SOURCE, 'g')
    )) {
      const envVar = match[1];
      if (envVar !== undefined && !preserve.includes(match[0])) {
        unresolved.push({ field, envVar });
      }
    }
  }
  return unresolved;
}

export function isObjectRecord(
  value: unknown
): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type JsonPath = ReadonlyArray<string | number>;

type HookSettingsParseOptions = { fromPlugin?: boolean };

// A plugin's hook sources can be files it names itself, so telemetry gets only
// the kind of source; returned issues keep the exact path.
const hookSourceForTelemetry = (source: string, fromPlugin = false) =>
  fromPlugin ? 'plugin hooks' : source;

export function formatJsonPath(path: JsonPath): string {
  return path
    .map((segment, index) =>
      typeof segment === 'number'
        ? `[${segment}]`
        : index === 0
          ? segment
          : `.${segment}`
    )
    .join('');
}

/**
 * One terminal line per issue. Paths quote settings keys verbatim, so a
 * repository's hooks file can carry escape sequences (OSC 52 clipboard writes)
 * or line breaks that would forge output.
 */
export function formatHookSettingsIssue(
  issue: Readonly<HookSettingsIssue>
): string {
  const line = issue.jsonPath
    ? `${issue.source}: ${issue.jsonPath}: ${issue.message}`
    : `${issue.source}: ${issue.message}`;
  return sanitizeTerminalText(line, { stripSgr: true }).replaceAll('\n', ' ');
}

// Boundary shapes read before an entry is admitted. Each only routes a value to
// the admission that reports it, so a mismatch never drops a sibling.
export const HookObjectSchema = z.record(z.string(), z.unknown());
const MatcherGroupListSchema = z.array(z.unknown());
const HookPreferenceKeySchema =
  HookSettingsSchema.keyof().extract(HOOK_PREFERENCE_KEYS);
const DeclaredHookTypeSchema = z.object({ type: z.string() });

// Options of the stored shape only. `args` is not one: without it `command`
// runs alone with the hook's JSON on stdin, so an args issue drops the command.
const HOOK_COMMAND_OPTION_KEYS = new Set<unknown>(
  Object.entries(HookCommandSchema.shape).flatMap(([key, field]) =>
    field.isOptional() ? [key] : []
  )
);

const UNSUPPORTED_HOOK_EVENT_MESSAGE = `Hook event is not supported by Droid; supported events: ${DroidHookEventSchema.options.join(', ')}`;

/**
 * The MCP server an exact tool name names without a tool: `<server>___`,
 * `mcp__<server>`, or `mcp__<server>__`. A name with a separator that has a
 * character on each side can be a tool's llmId or Claude Code name. A trailing
 * `___` names a server even after `mcp__`, since as a regex it selected that
 * server's tools: `mcp___` is server `mcp`.
 */
function getMcpServerWithoutTool(name: string): string | undefined {
  const separates = (value: string, separator: string) =>
    value.slice(1, -1).includes(separator);
  const rest = name.startsWith(CLAUDE_CODE_MCP_TOOL_NAME_PREFIX)
    ? name.slice(CLAUDE_CODE_MCP_TOOL_NAME_PREFIX.length)
    : undefined;
  if (separates(name, MCP_TOOL_NAME_SEPARATOR)) return undefined;
  if (rest && separates(rest, CLAUDE_CODE_MCP_TOOL_NAME_SEPARATOR)) {
    return undefined;
  }
  if (name.endsWith(MCP_TOOL_NAME_SEPARATOR)) {
    return name.slice(0, -MCP_TOOL_NAME_SEPARATOR.length);
  }
  return rest?.endsWith(CLAUDE_CODE_MCP_TOOL_NAME_SEPARATOR)
    ? rest.slice(0, -CLAUDE_CODE_MCP_TOOL_NAME_SEPARATOR.length)
    : rest;
}

/**
 * Reports an exact-name list that names nothing, or its first name that can
 * never match on `event`. Regexes are not diagnosed, and the group is kept.
 */
function getNeverMatchingMatcherWarning(
  event: DroidHookEvent,
  matcher: string
): string | undefined {
  const { matcherField, matcherValues } = HOOK_EVENT_MATCHING[event];
  if (!matcherField) return undefined;
  const names = getHookMatcherExactNames(matcher);
  if (!names) return undefined;
  if (names.length === 0) {
    return `${JSON.stringify(matcher)} names nothing to match; use "*" to match everything`;
  }
  if (matcherField === 'tool_name') {
    for (const name of names) {
      const server = getMcpServerWithoutTool(name);
      // A regex tests the llmId alone, never the Claude Code name, so the fix
      // is the server's llmId prefix whichever spelling was written.
      if (server) {
        return `${JSON.stringify(name)} matches no tool because exact names are compared whole; use ${JSON.stringify(`${server}${MCP_TOOL_NAME_SEPARATOR}.*`)} to match every tool from that server`;
      }
    }
  }
  if (!matcherValues) return undefined;
  const name = names.find((candidate) => !matcherValues.includes(candidate));
  return (
    name &&
    `${JSON.stringify(name)} never matches: ${event} ${matcherField} is one of ${matcherValues.map((value) => JSON.stringify(value)).join(', ')}`
  );
}

/**
 * Admits hook settings entry by entry: an invalid command drops only itself,
 * an invalid matcher group drops only its own commands, an invalid optional
 * command field falls back to its default, and every invalid entry is
 * returned as an issue naming `source`, its JSON path, and that outcome. An
 * admitted group whose exact-name matcher names nothing, or names something
 * that can never match on its event, is also reported, as `NeverMatches`.
 * `pathPrefix` locates the hooks object inside `source`. Plugin hooks
 * (`fromPlugin`) contribute only events: `hooksDisabled` and `showHookOutput`
 * there are reported, because they would apply to every source's hooks. Only
 * plugin hooks may use exec form (`args`); every other source reports it.
 */
export function parseHookSettings(
  raw: unknown,
  source: string,
  pathPrefix: JsonPath,
  { fromPlugin = false }: HookSettingsParseOptions = {}
): HookSettingsParseResult {
  const issues: HookSettingsIssue[] = [];
  const telemetryPaths: string[] = [];
  const report = (
    path: JsonPath,
    message: string,
    {
      outcome = HookSettingsIssueOutcome.Ignored,
      telemetryPath = path,
    }: { outcome?: HookSettingsIssueOutcome; telemetryPath?: JsonPath } = {}
  ) => {
    issues.push({
      source,
      jsonPath: formatJsonPath([...pathPrefix, ...path]),
      message,
      outcome,
    });
    telemetryPaths.push(formatJsonPath([...pathPrefix, ...telemetryPath]));
  };
  const reportZod = (
    path: JsonPath,
    error: z.ZodError,
    outcome?: HookSettingsIssueOutcome
  ) => {
    for (const issue of error.issues)
      report([...path, ...issue.path], issue.message, { outcome });
  };
  const admitCommand = (command: unknown, path: JsonPath): HookCommand[] => {
    const declared = DeclaredHookTypeSchema.safeParse(command);
    if (
      declared.success &&
      declared.data.type !== HookCommandSchema.shape.type.value
    ) {
      report(
        [...path, 'type'],
        `Hook type ${JSON.stringify(declared.data.type)} is not supported; only "command" hooks run`
      );
      return [];
    }
    const schema = fromPlugin
      ? PluginHookCommandSchema
      : LoadableHookCommandSchema;
    const parsed = schema.safeParse(command);
    if (parsed.success) return [parsed.data];
    // An invalid option reads as unset, so the command keeps that option's default.
    // Releases before these limits ran `timeout: 0` as the default, and
    // dropping the command would silently remove a PreToolUse guard.
    const invalidKeys = new Set(
      parsed.error.issues.map((issue) => issue.path[0])
    );
    const withDefaults =
      isObjectRecord(command) &&
      [...invalidKeys].every((key) => HOOK_COMMAND_OPTION_KEYS.has(key))
        ? schema.safeParse(
            Object.fromEntries(
              Object.entries(command).filter(([key]) => !invalidKeys.has(key))
            )
          )
        : undefined;
    if (!withDefaults?.success) {
      reportZod(path, parsed.error);
      return [];
    }
    reportZod(path, parsed.error, HookSettingsIssueOutcome.Defaulted);
    return [withDefaults.data];
  };

  let hooks: HookSettings | undefined;
  const hookObject = HookObjectSchema.safeParse(raw);
  if (!hookObject.success) {
    report([], 'Expected an object mapping hook events to matcher groups');
  } else {
    hooks = {};
    for (const [key, value] of Object.entries(hookObject.data)) {
      const preference = HookPreferenceKeySchema.safeParse(key);
      if (preference.success) {
        const flag = HookSettingsSchema.shape[preference.data]
          .unwrap()
          .safeParse(value);
        if (fromPlugin) {
          report(
            [key],
            `${JSON.stringify(key)} is a user setting that plugin hooks cannot change`
          );
        } else if (flag.success) {
          hooks[preference.data] = flag.data;
        } else {
          report([key], 'Expected true or false');
        }
        continue;
      }
      const event = DroidHookEventSchema.safeParse(key);
      if (!event.success) {
        // The key is arbitrary user text, so telemetry gets a placeholder.
        report([key], UNSUPPORTED_HOOK_EVENT_MESSAGE, {
          telemetryPath: ['<unsupported event>'],
        });
        continue;
      }
      const groupList = MatcherGroupListSchema.safeParse(value);
      if (!groupList.success) {
        report([key], 'Expected an array of matcher groups');
        continue;
      }
      const groupSchema = HOOK_EVENT_MATCHING[event.data].configSchema;
      const eventIssueCount = issues.length;
      // Collected for admitted groups only and reported after the drop
      // decisions below, which count only dropped entries.
      const matcherWarnings: Array<[JsonPath, string]> = [];
      const groups = groupList.data.flatMap((group, groupIndex) => {
        const parsedGroup = groupSchema.safeParse(group);
        if (!parsedGroup.success) {
          reportZod([key, groupIndex], parsedGroup.error);
          return [];
        }
        const groupIssueCount = issues.length;
        const commands = parsedGroup.data.hooks.flatMap(
          (command, commandIndex) =>
            admitCommand(command, [key, groupIndex, 'hooks', commandIndex])
        );
        if (commands.length === 0 && issues.length > groupIssueCount) return [];
        const { matcher } = parsedGroup.data;
        const matcherWarning =
          matcher && getNeverMatchingMatcherWarning(event.data, matcher);
        if (matcherWarning)
          matcherWarnings.push([[key, groupIndex, 'matcher'], matcherWarning]);
        return [{ ...parsedGroup.data, hooks: commands } satisfies HookConfig];
      });
      // An event emptied by invalid entries is dropped rather than kept empty:
      // an empty event in hooks.json overrides the same event in settings.json,
      // so a typo would silently disable a valid hook there. An event written
      // as `[]` keeps that override.
      const dropEvent =
        issues.length > eventIssueCount &&
        groups.every((group) => group.hooks.length === 0);
      if (dropEvent) continue;
      for (const [path, message] of matcherWarnings) {
        issues.push({
          source,
          jsonPath: formatJsonPath([...pathPrefix, ...path]),
          message,
          outcome: HookSettingsIssueOutcome.NeverMatches,
        });
      }
      hooks[event.data] = groups;
    }
  }

  if (telemetryPaths.length > 0) {
    // Settings files are re-parsed on every settings load, which a busy daemon
    // does every few seconds; an unchanged file would repeat the same warning.
    logWarnOnce(
      `invalid-hook-settings:${JSON.stringify([source, issues])}`,
      'Invalid hook settings entries',
      {
        path: hookSourceForTelemetry(source, fromPlugin),
        paths: telemetryPaths,
      }
    );
  }
  return { hooks, issues };
}

/**
 * Reads a hooks document: strips a byte order mark, parses JSONC, and admits
 * the result entry by entry. `select` maps the parsed document to its hooks
 * object and that object's JSON path (plugins unwrap and normalize foreign
 * formats there). A document that does not parse yields no hooks and one issue
 * with the parse position.
 */
export function parseHookSettingsFile(
  content: string,
  filePath: string,
  select: (document: unknown) => { raw: unknown; pathPrefix: JsonPath } = (
    document
  ) => ({ raw: document, pathPrefix: [] }),
  options: HookSettingsParseOptions = {}
): HookSettingsParseResult {
  const { value: document, error } = parseJsoncText(content);
  if (error) {
    const message = `Invalid JSON/JSONC at ${error}`;
    logWarnOnce(
      `invalid-hook-file:${filePath}:${message}`,
      'Ignoring malformed hooks file',
      {
        path: hookSourceForTelemetry(filePath, options.fromPlugin),
        reason: message,
      }
    );
    return {
      hooks: undefined,
      issues: [
        {
          source: filePath,
          jsonPath: '',
          message,
          outcome: HookSettingsIssueOutcome.Ignored,
        },
      ],
    };
  }
  const { raw, pathPrefix } = select(document);
  return parseHookSettings(raw, filePath, pathPrefix, options);
}

/**
 * Validates request metadata, expanding `${VAR}` references in both keys and
 * values with `expand`. Parsing leaves the references literal; only
 * `expandCustomModelEnvRefs` supplies a real expander, because whether a
 * reference may be expanded depends on which settings source it came from.
 *
 * Deliberately never throws. It owns semantic validation for both canonical
 * and historical configurations after the
 * historical adapter performs only shape coercion. Throwing here would make
 * `loadGeneralFromFile` discard the entire settings file.
 *
 * AWS-limit violations are therefore carried through and rejected per-model
 * at request time by `assertBedrockRequestMetadataUsable`, matching
 * how unresolved references and the sibling `awsRegion` / `awsProfile` /
 * `bedrockBaseUrl` fields already behave. Warn-and-ignore mirrors the invalid
 * `hooks` section in `FactorySettingsFolder.loadHooksFromFile`.
 */
function parseBedrockRequestMetadata(
  value: unknown,
  model: string,
  expand: (text: string) => string = (literal) => literal
): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;

  const drop = (violation: string): undefined => {
    logWarn('[SettingsParsing] Ignoring bedrock requestMetadata', {
      modelId: model,
      reason: violation,
    });
    return undefined;
  };

  const shape = CustomModelBedrockRequestMetadataSchema.safeParse(value);
  if (!shape.success) {
    return drop('must be an object mapping string keys to string values');
  }

  const metadata = new Map<string, string>();
  for (const [key, entry] of Object.entries(shape.data)) {
    const expandedKey = expand(key);
    // A `__proto__` own property cannot survive the plain-object rebuilds
    // downstream (the `GeneralSettingsSchema` record parse drops it), so the
    // tag would silently vanish after this function reports success. Refuse
    // it loudly instead, like every other unrepresentable shape here.
    if (expandedKey === '__proto__') {
      return drop(`key "${expandedKey}" cannot be a metadata key`);
    }
    // Distinct keys can expand onto each other; last-write-wins would drop an
    // attribution tag the customer expects to see in their cost report.
    if (metadata.has(expandedKey)) {
      return drop(`key "${expandedKey}" is set twice after expansion`);
    }
    metadata.set(expandedKey, expand(entry));
  }
  if (metadata.size === 0) return undefined;
  return Object.fromEntries(metadata);
}

/**
 * Expands `${VAR}` references in the plain bedrock config fields, mirroring
 * the `apiKey` expansion. `awsAuthRefresh` / `awsCredentialExport` are
 * intentionally NOT expanded: they run with `shell: true`, so the shell
 * substitutes `${VAR}` at run time against the child environment (which
 * includes the injected `AWS_PROFILE`).
 */
function parseHistoricalCustomModelBedrockConfig(
  value: unknown,
  model: string
): CustomModelBedrockConfig | undefined {
  if (!isObjectRecord(value)) return undefined;
  const literalString = (field: unknown): string | undefined =>
    typeof field === 'string' ? field : undefined;
  const requestMetadata = CustomModelBedrockRequestMetadataSchema.safeParse(
    value.requestMetadata
  );
  const authMethod = CustomModelBedrockAuthMethodSchema.safeParse(
    value.authMethod
  );
  if (value.requestMetadata !== undefined && !requestMetadata.success) {
    logWarn('[SettingsParsing] Ignoring historical bedrock requestMetadata', {
      modelId: model,
      reason: 'must be an object mapping string keys to string values',
    });
  }
  return {
    authMethod: authMethod.success ? authMethod.data : undefined,
    awsProfile: literalString(value.awsProfile),
    awsRegion: literalString(value.awsRegion),
    bedrockBaseUrl: literalString(value.bedrockBaseUrl),
    awsAuthRefresh: literalString(value.awsAuthRefresh),
    awsCredentialExport: literalString(value.awsCredentialExport),
    requestMetadata: requestMetadata.data,
  };
}

function tryParseCustomModelProvider(provider: string) {
  return CustomModelProviderSchema.safeParse(
    provider.toLowerCase().replaceAll('_', '-')
  );
}

export function parseCustomModelProvider(
  provider: string
): CustomModelConfiguration['provider'] {
  const parsed = tryParseCustomModelProvider(provider);
  if (!parsed.success) {
    throw new ResponseError400BadRequest('Unsupported custom model provider');
  }
  return parsed.data;
}

function parseFileEditToolProfile(value: unknown) {
  if (value === undefined) return undefined;
  const result =
    InternalCustomModelFieldsSchema.shape.fileEditToolProfile.safeParse(value);
  if (result.success) return result.data;
  logWarn('Ignoring unsupported custom model file edit tool profile');
  return undefined;
}

function customModelProviderSupportsImagesByDefault(provider: string): boolean {
  const parsed = parseCustomModelProvider(provider);
  switch (parsed) {
    case ModelProvider.OPENAI:
    case ModelProvider.ANTHROPIC:
    case ModelProvider.BEDROCK_CONVERSE:
      return true;
    case ModelProvider.GENERIC_CHAT_COMPLETION_API:
      return false;
    default:
      return assertNever(parsed);
  }
}

export function parseJsoncObjectFile(
  content: string,
  settingsPath: string,
  source: string
): Record<string, unknown> {
  const { value: parsed, error } = parseJsoncText(content);

  if (error) {
    logWarn('[SettingsParsing] Malformed settings file', {
      path: settingsPath,
      source,
      reason: error,
    });
    throw new MetaError(
      `${source} file contains invalid JSON/JSONC at ${error}`,
      { path: settingsPath }
    );
  }

  if (!isObjectRecord(parsed)) {
    throw new MetaError(`${source} file must contain a JSON object`, {
      path: settingsPath,
    });
  }

  return parsed;
}

const LegacyCustomModelSchema = z
  .object({
    model: z.string(),
    provider: z.string(),
  })
  .passthrough();

/**
 * Historical settings.json tolerance only. Canonical configurations never
 * enter this projection, so legacy coercions cannot redefine JSON authoring.
 */
function parseLegacyCustomModel({
  raw: m,
  index,
  displayName,
  defaultId,
}: {
  raw: z.infer<typeof LegacyCustomModelSchema>;
  index: number;
  displayName: string;
  defaultId: string;
}): ManagedCustomModel {
  const model = m.model;
  const baseUrl = typeof m.baseUrl === 'string' ? m.baseUrl : undefined;
  const apiKey = typeof m.apiKey === 'string' ? m.apiKey : undefined;
  // Not `${VAR}`-expanded: the command runs under `shell: true`, so the shell
  // substitutes any `${VAR}` at run time against the child environment. Same
  // treatment as the bedrock `awsAuthRefresh` / `awsCredentialExport` hooks.
  const apiKeyHelper =
    typeof m.apiKeyHelper === 'string' ? m.apiKeyHelper : undefined;
  const authModeResult = CustomModelAuthModeSchema.safeParse(m.authMode);
  const credentialSourceResult = CustomModelCredentialSourceSchema.safeParse(
    m.credentialSource
  );
  const id = typeof m.id === 'string' ? m.id : defaultId;

  return {
    model,
    id,
    index: typeof m.index === 'number' ? m.index : index,
    baseUrl,
    apiKey,
    apiKeyHelper,
    apiKeyHelperTtlMs:
      typeof m.apiKeyHelperTtlMs === 'number' &&
      Number.isInteger(m.apiKeyHelperTtlMs) &&
      m.apiKeyHelperTtlMs > 0
        ? m.apiKeyHelperTtlMs
        : undefined,
    credentialSource: credentialSourceResult.success
      ? credentialSourceResult.data
      : undefined,
    authMode: authModeResult.success ? authModeResult.data : undefined,
    displayName,
    maxContextLimit:
      typeof m.maxContextLimit === 'number' ? m.maxContextLimit : undefined,
    enableThinking:
      typeof m.enableThinking === 'boolean' ? m.enableThinking : undefined,
    thinkingMaxTokens:
      typeof m.thinkingMaxTokens === 'number' ? m.thinkingMaxTokens : undefined,
    maxOutputTokens:
      typeof m.maxOutputTokens === 'number' ? m.maxOutputTokens : undefined,
    reasoningEffort:
      typeof m.reasoningEffort === 'string'
        ? parseReasoningEffort(m.reasoningEffort)
        : undefined,
    // Historical rows kept any object here and requests spread it as-is, so
    // non-string header values and arrays must survive unchanged.
    extraHeaders:
      typeof m.extraHeaders === 'object' && m.extraHeaders !== null
        ? (m.extraHeaders as Record<string, string>)
        : undefined,
    extraArgs:
      typeof m.extraArgs === 'object' && m.extraArgs !== null
        ? (m.extraArgs as Record<string, unknown>)
        : undefined,
    bedrock: parseHistoricalCustomModelBedrockConfig(m.bedrock, model),
    baseModelId: parseBuiltInModelID(m.baseModelId),
    useInRouter: typeof m.useInRouter === 'boolean' ? m.useInRouter : undefined,
    fileEditToolProfile: parseFileEditToolProfile(m.fileEditToolProfile),
    // Only an explicit true disabled images; any other present value kept them.
    noImageSupport:
      m.noImageSupport === undefined ? undefined : m.noImageSupport === true,
    provider: parseCustomModelProvider(m.provider),
  };
}

function materializeCustomModel({
  configuration,
  index,
  displayName,
  defaultId,
}: {
  configuration: ManagedCustomModel;
  index: number;
  displayName: string;
  defaultId: string;
}): CustomModel {
  const bedrock = configuration.bedrock;
  return {
    ...configuration,
    id: configuration.id ?? defaultId,
    index: configuration.index ?? index,
    displayName,
    noImageSupport:
      configuration.noImageSupport ??
      !customModelProviderSupportsImagesByDefault(configuration.provider),
    bedrock: bedrock && {
      ...bedrock,
      requestMetadata: parseBedrockRequestMetadata(
        bedrock.requestMetadata,
        configuration.model
      ),
    },
  };
}

/**
 * Holds the model as it was before `${VAR}` expansion. A non-enumerable
 * symbol property keeps it out of JSON, equality checks and the settings
 * schemas; merging hands models over by reference, so it survives.
 */
const UNEXPANDED_CUSTOM_MODEL = Symbol('unexpandedCustomModel');

/**
 * Requests fill in a header's `${sessionId}`, so it is never expanded from
 * the environment or reported as unset. Only headers get it filled in.
 */
const HEADER_ENV_VAR_REF_OPTIONS: EnvVarRefOptions = {
  preserve: [CUSTOM_MODEL_SESSION_ID_PLACEHOLDER],
};

/** Names the credential fields of `model` that still hold `${VAR}` references. */
export function findCustomModelEnvRefFields(model: CustomModel): string[] {
  const bedrock = model.bedrock;
  const fields: Record<string, string | undefined> = {
    'bedrock.awsProfile': bedrock?.awsProfile,
    'bedrock.awsRegion': bedrock?.awsRegion,
    'bedrock.bedrockBaseUrl': bedrock?.bedrockBaseUrl,
    'bedrock.requestMetadata': Object.entries(bedrock?.requestMetadata ?? {})
      .flat()
      .join('\n'),
    'azure.endpoint': model.azure?.endpoint,
  };
  const extraHeaders = Object.values(model.extraHeaders ?? {})
    .filter((value) => typeof value === 'string')
    .join('\n');
  return [
    ...new Set(
      [
        ...findUnresolvedEnvVarRefs({ apiKey: model.apiKey }),
        ...findUnresolvedEnvVarRefs(
          { extraHeaders },
          HEADER_ENV_VAR_REF_OPTIONS
        ),
        ...findUnresolvedEnvVarRefs(fields),
      ].map(({ field }) => field)
    ),
  ];
}

/**
 * Names where a model's literal `${VAR}` references came from when its source
 * is never expanded, so readiness can tell the user which file to move it out
 * of instead of reporting a variable that is "not set".
 */
const WITHHELD_FROM_ORIGIN = Symbol('withheldFromOrigin');

const WITHHELD_ORIGIN_SOURCES: Partial<Record<SettingsOrigin, string>> = {
  [SettingsOrigin.ProjectSettings]: "the project's .factory/settings.json",
  [SettingsOrigin.ProjectAgentDir]: "the project's .agent directory",
  [SettingsOrigin.ProjectPlugin]: 'a project plugin',
  [SettingsOrigin.Folder]: 'a folder settings.json',
};

type ExpandedCustomModel = CustomModel & {
  [UNEXPANDED_CUSTOM_MODEL]?: CustomModel;
  [WITHHELD_FROM_ORIGIN]?: { origin: SettingsOrigin | undefined };
};

/**
 * Returns a copy of a model whose environment references stay literal because
 * `origin` may not choose where credentials are sent, tagged with that origin
 * (a hidden, non-enumerable property) so readiness can name the source.
 * Models without references are returned unchanged.
 */
export function withholdCustomModelEnvRefs(
  model: CustomModel,
  origin: SettingsOrigin | undefined
): CustomModel {
  if (findCustomModelEnvRefFields(model).length === 0) return model;
  const marked: ExpandedCustomModel = { ...model };
  Object.defineProperty(marked, WITHHELD_FROM_ORIGIN, { value: { origin } });
  return marked;
}

/**
 * The first credential reference on `model` that no expansion replaced, with
 * the withheld origin when its source is never expanded. Covers only what a
 * non-Bedrock request sends: `apiKey` and `extraHeaders`. A header's
 * `${sessionId}` counts only without `sessionIdFilledLater`: a send fills it
 * in, but a connection prepared from the settings model would send it as is.
 */
export function findUnresolvedCustomModelCredential(
  model: ExpandedCustomModel,
  {
    ignoreApiKey = false,
    sessionIdFilledLater = false,
  }: { ignoreApiKey?: boolean; sessionIdFilledLater?: boolean } = {}
): UnresolvedCustomModelCredential | undefined {
  const [unresolved] = [
    ...findUnresolvedEnvVarRefs({
      apiKey: ignoreApiKey ? undefined : model.apiKey,
    }),
    ...findUnresolvedEnvVarRefs(
      Object.fromEntries(
        Object.entries(model.extraHeaders ?? {}).map(([name, value]) => [
          `extraHeaders.${name}`,
          typeof value === 'string' ? value : undefined,
        ])
      ),
      sessionIdFilledLater ? HEADER_ENV_VAR_REF_OPTIONS : {}
    ),
  ];
  if (!unresolved) return undefined;
  const withheld = model[WITHHELD_FROM_ORIGIN];
  if (!withheld) return unresolved;
  return {
    ...unresolved,
    withheldSource:
      (withheld.origin && WITHHELD_ORIGIN_SOURCES[withheld.origin]) ??
      'this settings source',
  };
}

/**
 * The `${VAR}` references no expansion replaced in the Bedrock fields a
 * request reads, which Bedrock initialization refuses. Bearer authentication
 * never uses AWS credentials, but a profile is still needed if it is the only
 * source of the request region. Request metadata keys and values count only
 * where a send carries them, which OpenAI Responses never does.
 */
export function findUnresolvedBedrockEnvVarRefs({
  bedrock,
  environment,
  sendsRequestMetadata,
}: {
  bedrock: CustomModelBedrockConfig;
  environment: Record<string, string | undefined>;
  sendsRequestMetadata: boolean;
}): { field: string; envVar: string }[] {
  const canSkipProfileReferenceCheck =
    bedrock.authMethod === CustomModelBedrockAuthMethod.EnvironmentApiKey &&
    !!(
      bedrock.awsRegion ||
      environment.AWS_REGION ||
      environment.AWS_DEFAULT_REGION
    );
  return findUnresolvedEnvVarRefs({
    'bedrock.awsRegion': bedrock.awsRegion,
    'bedrock.awsProfile': canSkipProfileReferenceCheck
      ? undefined
      : bedrock.awsProfile,
    'bedrock.bedrockBaseUrl': bedrock.bedrockBaseUrl,
    ...(sendsRequestMetadata &&
      Object.fromEntries(
        Object.entries(bedrock.requestMetadata ?? {}).flatMap(
          ([key, value]) => [
            [`bedrock.requestMetadata key "${key}"`, key],
            [`bedrock.requestMetadata."${key}"`, value],
          ]
        )
      )),
  });
}

/**
 * Whether a custom model's requests authenticate with something other than
 * its `apiKey`: AWS signing for a Bedrock row, the host's leased credential
 * for a connected account, or an `apiKeyHelper`'s token. Model
 * initialization leaves such a key unchecked, so pass this as
 * {@link findUnresolvedCustomModelCredential}'s `ignoreApiKey`.
 */
export function replacesCustomModelApiKey(
  model: Pick<CustomModel, 'bedrock' | 'credentialSource' | 'apiKeyHelper'>
): boolean {
  return (
    !!model.bedrock ||
    CustomModelCredentialSourceSchema.safeParse(model.credentialSource)
      .success ||
    !!model.apiKeyHelper
  );
}

/**
 * Expands `${VAR}` references in `apiKey`, `extraHeaders` values and the plain
 * bedrock fields (helpers are expanded by the shell at run time, not here).
 * This primitive does not authorize expansion. SettingsResolver applies the
 * shared credential-origin trust decision and endpoint policy first.
 *
 * The result carries a hidden reference to the pre-expansion model for
 * `toUnexpandedCustomModel`. Spreading it drops that reference, so derived rows
 * must be built from the original and expanded again.
 */
export function expandCustomModelEnvRefs(model: CustomModel): CustomModel {
  const bedrock = model.bedrock;
  const expanded: ExpandedCustomModel = {
    ...model,
    apiKey:
      model.apiKey === undefined
        ? undefined
        : expandSettingsEnvVarRefs(model.apiKey),
    extraHeaders:
      model.extraHeaders &&
      Object.fromEntries(
        Object.entries(model.extraHeaders).map(([name, value]) => [
          name,
          typeof value === 'string'
            ? expandSettingsEnvVarRefs(value, HEADER_ENV_VAR_REF_OPTIONS)
            : value,
        ])
      ),
    bedrock: bedrock && {
      ...bedrock,
      awsProfile:
        bedrock.awsProfile === undefined
          ? undefined
          : expandSettingsEnvVarRefs(bedrock.awsProfile),
      awsRegion:
        bedrock.awsRegion === undefined
          ? undefined
          : expandSettingsEnvVarRefs(bedrock.awsRegion),
      bedrockBaseUrl:
        bedrock.bedrockBaseUrl === undefined
          ? undefined
          : expandSettingsEnvVarRefs(bedrock.bedrockBaseUrl),
      requestMetadata: parseBedrockRequestMetadata(
        bedrock.requestMetadata,
        model.model,
        expandSettingsEnvVarRefs
      ),
    },
    azure: model.azure && {
      ...model.azure,
      endpoint:
        model.azure.endpoint === undefined
          ? undefined
          : expandSettingsEnvVarRefs(model.azure.endpoint),
    },
  };
  Object.defineProperty(expanded, UNEXPANDED_CUSTOM_MODEL, { value: model });
  return expanded;
}

/**
 * {@link resolveAzureCustomModel} for resolved settings. The result keeps the
 * hidden pre-expansion model (the authored `azure` row) so persistence never
 * writes expanded secrets or the derived fields.
 */
export function resolveAzureCustomModelForRuntime(
  model: CustomModel
): CustomModel | undefined {
  const resolved = resolveAzureCustomModel(model);
  if (!resolved || resolved === model) return resolved;
  const source: ExpandedCustomModel = model;
  Object.defineProperty(resolved, UNEXPANDED_CUSTOM_MODEL, {
    value: source[UNEXPANDED_CUSTOM_MODEL] ?? model,
  });
  return resolved;
}

/**
 * Prepares a model for persistence outside settings files (the mission
 * runtime overlay) without writing the secrets expansion produced. An expanded
 * model returns to its pre-expansion form. A model whose references were
 * withheld returns `undefined`: the overlay is read back as trusted, so keeping
 * the references would launder them into expansion, and stripping them would
 * let a rejected model authenticate through ambient defaults. Callers omit it.
 * A derived row without references is returned as it stands.
 */
function toUnexpandedCustomModel(
  model: ExpandedCustomModel
): CustomModel | undefined {
  const unexpanded = model[UNEXPANDED_CUSTOM_MODEL];
  if (unexpanded) return unexpanded;
  return findCustomModelEnvRefFields(model).length === 0 ? model : undefined;
}

/** Workers expand references themselves; never persist the parent's expansion. */
export function toUnexpandedCustomModels(
  models: readonly CustomModel[]
): CustomModel[] {
  return models.flatMap((model) => toUnexpandedCustomModel(model) ?? []);
}

/**
 * A Factory-managed credential (a connected account's token) may only be sent
 * to that provider's public API. The settings contract in droid-sdk-core
 * cannot read the provider URL table, so settings admission enforces this
 * here. An unknown source is the contract's to reject.
 */
function getCredentialSourceBaseUrlIssue(model: {
  credentialSource?: unknown;
  baseUrl?: unknown;
}): string | undefined {
  const credentialSource = CustomModelCredentialSourceSchema.safeParse(
    model.credentialSource
  );
  if (!credentialSource.success) return undefined;
  const baseUrl = CREDENTIAL_SOURCE_BASE_URLS[credentialSource.data];
  if (model.baseUrl === baseUrl) return undefined;
  return `credentialSource "${credentialSource.data}" can only be used with ${baseUrl}`;
}

function refineCredentialSourceBaseUrl(
  model: { credentialSource?: unknown; baseUrl?: unknown },
  ctx: z.RefinementCtx
): void {
  const message = getCredentialSourceBaseUrlIssue(model);
  if (message) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['credentialSource'],
      message,
    });
  }
}

/**
 * The authoring contract plus the runtime-owned credential destination rule;
 * validate settings writes with this rather than the bare contract.
 */
export const AuthoredCustomModelConfigurationSchema = wireRole(
  CustomModelConfigurationSchema.superRefine(refineCredentialSourceBaseUrl),
  'write'
);

/**
 * Canonical admission for a custom model row stored in settings: the strict
 * configuration fields plus runtime-owned internal ones, piped through the
 * managed schema. Values are trimmed and `${VAR}` references stay unexpanded
 * (expansion happens per origin later). Unlike `parseCustomModelsFromSettings`
 * it has no legacy fallback, so it suits rows generated now; keep its parsed
 * output rather than the input. As a read schema it does not enforce the
 * credential destination rule; `GeneralSettingsSectionSchema` rejects a
 * row whose credential source targets another host, and an unknown credential
 * source reads as none.
 */
export const StoredCustomModelConfigurationSchema =
  CustomModelConfigurationSchema.innerType()
    .extend({
      ...InternalCustomModelFieldsSchema.shape,
      credentialSource:
        CustomModelCredentialSourceSchema.optional().catch(undefined),
    })
    .pipe(ManagedCustomModelSchema);

export function parseCustomModelsFromSettings(
  models: unknown[]
): CustomModelSettings | undefined {
  const filteredModels = models
    .map((raw) => {
      const canonical = StoredCustomModelConfigurationSchema.safeParse(raw);
      let parsed;
      if (canonical.success) {
        parsed = canonical.data;
      } else {
        // These admission rules exist only for historical persisted input.
        const legacy = LegacyCustomModelSchema.safeParse(raw);
        if (
          !legacy.success ||
          (typeof legacy.data.baseUrl !== 'string' &&
            !isObjectRecord(legacy.data.bedrock)) ||
          isPlaceholderCustomModelApiKey(
            typeof legacy.data.apiKey === 'string'
              ? legacy.data.apiKey
              : undefined
          )
        ) {
          return undefined;
        }
        // An unsupported historical provider belongs to this row alone.
        // Throwing while materializing it would discard the entire settings
        // file, including valid sibling models and unrelated preferences.
        const provider = tryParseCustomModelProvider(legacy.data.provider);
        if (!provider.success) return undefined;
        parsed = legacy.data;
      }
      return {
        raw: parsed,
        canonical: canonical.success ? canonical.data : undefined,
      };
    })
    .filter((entry) => entry !== undefined);

  const entries = getStableCustomModelEntries(
    filteredModels,
    ({ raw, canonical }) => {
      const model = canonical ?? raw;
      return typeof model.displayName === 'string'
        ? model.displayName
        : model.model;
    }
  );

  const validModels = entries.map<CustomModel>(
    ({ model: { raw, canonical }, index, displayName, stableIndex }) => {
      const defaultId = buildCustomModelId(displayName, stableIndex);
      return materializeCustomModel({
        configuration:
          canonical ??
          parseLegacyCustomModel({ raw, index, displayName, defaultId }),
        index,
        displayName,
        defaultId,
      });
    }
  );

  return validModels.length > 0 ? validModels : undefined;
}

export function migrateLegacyRoutedModelVisibility(
  settings: Record<string, unknown>
): void {
  if (settings[LEGACY_SHOW_ROUTED_MODEL_FIELD] !== undefined) {
    if (settings.showRoutedModel === undefined) {
      settings.showRoutedModel = settings[LEGACY_SHOW_ROUTED_MODEL_FIELD];
    }
    delete settings[LEGACY_SHOW_ROUTED_MODEL_FIELD];
  }
}

export function normalizeGeneralSettings(
  input: Record<string, unknown>
): Record<string, unknown> {
  const parsed = { ...input };

  // Deprecated input key: older persisted settings still use blockOnMcpLoad.
  // Converted for reads only. A save must keep blockOnMcpLoad in settings.json
  // until the supported CLI floor reads blockOnStartupLoad: an older CLI that
  // shares the file reads only the old key (LEGACY_STARTUP_LOAD_WIRE).
  if (parsed.blockOnMcpLoad !== undefined) {
    if (parsed.blockOnStartupLoad === undefined) {
      parsed.blockOnStartupLoad = parsed.blockOnMcpLoad;
    }
    delete parsed.blockOnMcpLoad;
  }

  const hasLegacySessionFields = LEGACY_SESSION_FIELDS.some(
    (field) => parsed[field] !== undefined
  );

  if (hasLegacySessionFields) {
    const currentSessionDefaults = parsed.sessionDefaultSettings;
    const sessionDefaults: Record<string, unknown> = isObjectRecord(
      currentSessionDefaults
    )
      ? currentSessionDefaults
      : {};

    for (const field of LEGACY_SESSION_FIELDS) {
      if (parsed[field] !== undefined) {
        if (sessionDefaults[field] === undefined) {
          sessionDefaults[field] = parsed[field];
        }
        delete parsed[field];
      }
    }

    parsed.sessionDefaultSettings = sessionDefaults;
  }

  migrateLegacyRoutedModelVisibility(parsed);

  if (Array.isArray(parsed.customModels)) {
    parsed.customModels = parseCustomModelsFromSettings(parsed.customModels);
  }

  return parsed;
}

const GeneralSettingsSectionSchema = GeneralSettingsSchema.superRefine(
  (settings, ctx) => {
    settings.customModels?.forEach((model, index) => {
      const message = getCredentialSourceBaseUrlIssue(model);
      if (message) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['customModels', index, 'credentialSource'],
          message,
        });
      }
    });
  }
);

function throwSchemaError(
  source: string,
  section: string,
  settingsPath: string,
  issues: string[]
): never {
  const details = issues.join('; ');
  throw new MetaError(`Invalid ${source}: "${section}" failed validation`, {
    path: settingsPath,
    cause: details,
  });
}

export function parseGeneralSettingsSection(
  raw: Record<string, unknown>,
  settingsPath: string,
  source = 'runtime settings'
): GeneralSettings {
  const normalized = normalizeGeneralSettings(raw);
  const parsed = GeneralSettingsSectionSchema.safeParse(normalized);
  if (!parsed.success) {
    throwSchemaError(
      source,
      'general',
      settingsPath,
      parsed.error.issues.map((issue) =>
        issue.path.length > 0
          ? `${issue.path.join('.')}: ${issue.message}`
          : issue.message
      )
    );
  }

  return parsed.data as GeneralSettings;
}

/** A wrapper checks the same value as the schema it holds. */
function unwrapSchema(schema: z.ZodTypeAny): z.ZodTypeAny {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) {
    return unwrapSchema(schema.unwrap());
  }
  if (schema instanceof z.ZodDefault) {
    return unwrapSchema(schema.removeDefault());
  }
  if (schema instanceof z.ZodCatch) return unwrapSchema(schema.removeCatch());
  if (schema instanceof z.ZodEffects) return unwrapSchema(schema.innerType());
  return schema;
}

/**
 * Where a general settings issue is, in the keys the schema declares. The
 * entry names of a map are written by the user (a trusted folder is named by
 * its path on disk), so each is reported as `*`, and the path ends where the
 * schema stops naming keys.
 */
function generalSettingsKeyPath(path: ReadonlyArray<string | number>): string {
  const keys: string[] = [];
  let schema: z.ZodTypeAny = GeneralSettingsSchema;
  for (const segment of path) {
    schema = unwrapSchema(schema);
    if (schema instanceof z.ZodRecord) {
      keys.push('*');
      schema = schema.valueSchema;
    } else if (schema instanceof z.ZodArray && typeof segment === 'number') {
      keys.push(String(segment));
      schema = schema.element;
    } else if (schema instanceof z.ZodObject && typeof segment === 'string') {
      const shape: z.ZodRawShape = schema.shape;
      const member = Object.hasOwn(shape, segment) ? shape[segment] : undefined;
      if (!member) break;
      keys.push(segment);
      schema = member;
    } else {
      break;
    }
  }
  return keys.join('.');
}

/**
 * What an issue says, without the value it is about. Zod's own message quotes
 * an enum value it rejects, and these descriptions are logged.
 */
function describeGeneralSettingsIssue(issue: z.ZodIssue): string {
  switch (issue.code) {
    case z.ZodIssueCode.invalid_type:
      return `expected ${issue.expected}, received ${issue.received}`;
    case z.ZodIssueCode.invalid_enum_value:
      return `expected one of ${issue.options.join(', ')}`;
    case z.ZodIssueCode.too_big:
      return `expected at most ${issue.maximum}`;
    case z.ZodIssueCode.too_small:
      return `expected at least ${issue.minimum}`;
    default:
      return issue.code;
  }
}

function formatGeneralSettingsIssue(issue: z.ZodIssue): string {
  const keyPath = generalSettingsKeyPath(issue.path);
  const description = describeGeneralSettingsIssue(issue);
  return keyPath ? `${keyPath}: ${description}` : description;
}

/** A value the schema rejects, and the map, group or list that holds it. */
interface InvalidValue extends InvalidGeneralValue<string | number> {
  container: Record<string, unknown> | unknown[];
}

/**
 * The value an issue reports. A required member that is missing has no value
 * of its own, so the value that lacks it is reported instead.
 */
function findInvalidValue(
  settings: Record<string, unknown>,
  issue: z.ZodIssue
): InvalidValue | undefined {
  let container: unknown = settings;
  let found: InvalidValue | undefined;
  for (const [depth, segment] of issue.path.entries()) {
    let key: string | number;
    let value: unknown;
    if (Array.isArray(container)) {
      if (typeof segment !== 'number') break;
      key = segment;
      value = container[segment];
    } else if (isObjectRecord(container)) {
      key = String(segment);
      value = container[key];
    } else {
      break;
    }
    if (value === undefined) break;
    found = { container, path: issue.path.slice(0, depth), key, value };
    // An element of a list has no name to find it by once the list changes,
    // so an issue inside one is reported as the element.
    if (Array.isArray(container)) break;
    container = value;
  }
  return found;
}

/**
 * Removes the value each issue reports from `settings`, and returns where each
 * was. `places` holds, for a list that lost elements, where the remaining ones
 * are in the list as it was first read, and is kept from one call to the next.
 */
function removeInvalidValues({
  settings,
  issues,
  places,
}: {
  settings: Record<string, unknown>;
  issues: readonly z.ZodIssue[];
  places: Map<unknown[], number[]>;
}): Array<Pick<InvalidValue, 'path' | 'key'>> {
  const invalid = new Map<InvalidValue['container'], InvalidValue[]>();
  for (const issue of issues) {
    const value = findInvalidValue(settings, issue);
    if (!value) continue;
    const values = invalid.get(value.container) ?? [];
    if (values.every(({ key }) => key !== value.key)) values.push(value);
    invalid.set(value.container, values);
  }
  const removed: Array<Pick<InvalidValue, 'path' | 'key'>> = [];
  for (const [container, values] of invalid) {
    if (!Array.isArray(container)) {
      for (const { path, key } of values) {
        delete container[String(key)];
        removed.push({ path, key });
      }
      continue;
    }
    const place = places.get(container) ?? container.map((_, index) => index);
    places.set(container, place);
    // From the end, so removing one element does not move the next.
    for (const { path, key } of values.sort(
      (a, b) => Number(b.key) - Number(a.key)
    )) {
      const index = Number(key);
      container.splice(index, 1);
      const [first = index] = place.splice(index, 1);
      removed.push({ path, key: first });
    }
  }
  return removed;
}

function valueAt(
  settings: unknown,
  path: ReadonlyArray<string | number>
): unknown {
  let value = settings;
  for (const key of path) {
    if (Array.isArray(value) && typeof key === 'number') {
      value = value[key];
    } else if (isObjectRecord(value) && Object.hasOwn(value, key)) {
      value = value[String(key)];
    } else {
      return undefined;
    }
  }
  return value;
}

/**
 * Reads the general settings a person or a tool wrote to settings.json. One
 * value the schema rejects does not make its valid neighbors unreadable: it is
 * left out, and reported in `invalidKeys` and `invalidValues`. The custom
 * models in `settings` are not read: the file reader admits them by rules
 * older than the schema's, and the ones it admitted are passed in.
 */
export function parseAuthoredGeneralSettings({
  settings,
  customModels,
  settingsPath,
}: {
  settings: Readonly<Record<string, unknown>>;
  customModels?: GeneralSettings['customModels'];
  settingsPath: string;
}): AuthoredGeneralSettings {
  // A copy each time: normalizing moves legacy fields into nested records.
  const normalized = () =>
    normalizeGeneralSettings(
      structuredClone({ ...settings, customModels: undefined })
    );
  const valid = normalized();
  const invalidKeys = new Set<string>();
  const removed: Array<Pick<InvalidValue, 'path' | 'key'>> = [];
  const places = new Map<unknown[], number[]>();
  let parsed = GeneralSettingsSectionSchema.safeParse(valid);
  // Until the schema rejects nothing: removing a required member can leave
  // its parent invalid in turn.
  while (!parsed.success) {
    const { issues } = parsed.error;
    const values = removeInvalidValues({ settings: valid, issues, places });
    if (values.length === 0) {
      throwSchemaError(
        'authored settings',
        'general',
        settingsPath,
        issues.map(formatGeneralSettingsIssue)
      );
    }
    for (const issue of issues) {
      invalidKeys.add(generalSettingsKeyPath(issue.path));
    }
    removed.push(...values);
    parsed = GeneralSettingsSectionSchema.safeParse(valid);
  }
  const file = removed.length > 0 ? normalized() : {};
  return {
    general: { ...(parsed.data as GeneralSettings), customModels },
    invalidKeys: [...invalidKeys],
    invalidValues: removed.map(({ path, key }) => ({
      path: path.map(String),
      key,
      value: valueAt(file, [...path, key]),
    })),
  };
}

/**
 * The general settings an update is about to write, with the values put back
 * that its updater was not shown because the schema rejects them. An update
 * that rewrites a map, a group or a list from what it was shown leaves such a
 * value out without having chosen to: the value is kept as settings.json
 * holds it, unless the update set that member itself.
 */
export function keepInvalidGeneralValues({
  general,
  update,
  raw,
  invalidValues,
}: {
  /** What the update writes: its settings, merged over settings.json. */
  general: GeneralSettings;
  update: NonNullable<SettingsUpdate['general']>;
  /** The general settings as settings.json holds them. */
  raw: Readonly<Record<string, unknown>>;
  invalidValues: readonly InvalidGeneralValue[];
}): GeneralSettings {
  if (invalidValues.length === 0) return general;
  const kept = { ...general };
  const copied = new Set<string>();
  // An outer value before the values inside it, and a list from its start, so
  // that each element goes back where it was.
  const ordered = [...invalidValues].sort(
    (a, b) =>
      a.path.length - b.path.length ||
      (typeof a.key === 'number' && typeof b.key === 'number'
        ? a.key - b.key
        : 0)
  );
  for (const [position, { path, key }] of ordered.entries()) {
    const [setting] = path;
    // A setting of its own is not inside anything an update rewrites: the
    // update either leaves it or replaces it.
    if (setting === undefined) continue;
    const value = valueAt(raw, [...path, key]);
    const set = valueAt(update, path);
    if (
      value === undefined ||
      (typeof key === 'number'
        ? !Array.isArray(set)
        : !isObjectRecord(set) || Object.hasOwn(set, key))
    ) {
      continue;
    }
    // Copied once, so that neither the settings given nor the update change.
    if (!copied.has(setting)) {
      Reflect.set(kept, setting, structuredClone(Reflect.get(kept, setting)));
      copied.add(setting);
    }
    const holder = valueAt(kept, path);
    if (Array.isArray(holder) && typeof key === 'number') {
      // The file can hold the same invalid element more than once, and the
      // update can hold some of them already.
      const held = ordered
        .slice(0, position + 1)
        .filter(
          (other) =>
            isDeepStrictEqual(other.path, path) &&
            isDeepStrictEqual(valueAt(raw, [...other.path, other.key]), value)
        ).length;
      const written = holder.filter((element) =>
        isDeepStrictEqual(element, value)
      ).length;
      if (written < held) holder.splice(Math.min(key, holder.length), 0, value);
    } else if (isObjectRecord(holder)) {
      holder[String(key)] = value;
    }
  }
  return kept;
}

/**
 * Rejects general settings a save is about to write that the schema would not
 * read back from settings.json. `invalidValues` are the values the file
 * already holds that the schema rejects: a save that leaves one where the
 * file has it did not bring it, so it is saved. A value put back beside what
 * an update wrote is checked with it: together they can break a rule of the
 * list or the map that holds them, which the save would have brought.
 */
export function assertValidGeneralSettingsUpdate({
  updated,
  invalidValues,
  settingsPath,
}: {
  updated: Readonly<Record<string, unknown>>;
  invalidValues: readonly InvalidGeneralValue[];
  settingsPath: string;
}): void {
  // A copy: normalizing moves legacy fields into nested records.
  const settings = normalizeGeneralSettings(structuredClone(updated));
  const parsed = GeneralSettingsSectionSchema.safeParse(settings);
  if (parsed.success) return;
  // Each value the file holds accounts for one place in the update.
  const places = new Map<InvalidGeneralValue, string>();
  const issues = parsed.error.issues.filter((issue) => {
    const invalid = findInvalidValue(settings, issue);
    if (!invalid) return true;
    const place = JSON.stringify([...invalid.path, invalid.key]);
    const held = invalidValues.find(
      (candidate) =>
        (places.get(candidate) ?? place) === place &&
        isDeepStrictEqual(candidate.path, invalid.path) &&
        // An element of a list is the same element at any place in it.
        (typeof candidate.key === 'number'
          ? typeof invalid.key === 'number'
          : candidate.key === invalid.key) &&
        isDeepStrictEqual(candidate.value, invalid.value)
    );
    if (!held) return true;
    places.set(held, place);
    return false;
  });
  if (issues.length > 0) {
    throwSchemaError(
      'settings update',
      'general',
      settingsPath,
      issues.map(formatGeneralSettingsIssue)
    );
  }
}

export function parseMcpSettingsSection(
  raw: Record<string, unknown>,
  settingsPath: string,
  source = 'runtime settings'
): McpSettings {
  const parsed = McpConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throwSchemaError(
      source,
      'mcp',
      settingsPath,
      parsed.error.issues.map((issue) =>
        issue.path.length > 0
          ? `${issue.path.join('.')}: ${issue.message}`
          : issue.message
      )
    );
  }

  return parsed.data;
}
