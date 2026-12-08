import path from 'path';

import { getLineInfo } from 'acorn';
import picomatch from 'picomatch';

import { INBOX_MESSAGE_SELF_RECIPIENT } from '@factory/common/api/inbox';
import {
  BUILT_IN_TOOL_AUTONOMY_DEFAULTS,
  type McpServerConfig,
} from '@factory/common/settings';
import { riskLevelToNumber as impactLevelToNumber } from '@factory/droid-core/messages/utils';
import {
  AnswerPromptInputSchema,
  sendInboxMessageCliTool,
  StartSessionInputSchema,
  StartWorkstreamInputSchema,
} from '@factory/droid-core/tools/definitions';
import { isDroidCommandTool } from '@factory/droid-core/tools/definitions/cli';
import {
  normalizeScriptToolInput,
  scriptCliLlmSchema,
} from '@factory/droid-core/tools/definitions/cli/script';
import { parseRiskLevel } from '@factory/droid-core/tools/utils';
import { splitPatchHunks } from '@factory/droid-core/tools/utils/apply-patch';
import {
  AutomationTriggerSchema,
  CURRENT_SESSION_REFERENCE,
  ToolConfirmationType,
  type AutomationTrigger,
  type ScriptToolConfirmationCall,
} from '@factory/droid-sdk-core/protocol/droid';
import { MissionMachineTargetKind } from '@factory/droid-sdk-core/protocol/session';
import {
  DROID_TOOL_NAMES,
  MCP_TOOL_NAME_SEPARATOR,
  RiskLevel,
  TOOL_LLM_ID_ARCHIVE_AGENT,
  TOOL_LLM_ID_CREATE_TASK,
  TOOL_LLM_ID_DELETE_TASK,
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_INTERRUPT_AGENT,
  TOOL_LLM_ID_LIST_AGENTS,
  TOOL_LLM_ID_LIST_TASKS,
  TOOL_LLM_ID_MESSAGE_USER,
  TOOL_LLM_ID_READ_TASK,
  TOOL_LLM_ID_RENAME_AGENT,
  TOOL_LLM_ID_REQUEST_ATTENTION,
  TOOL_LLM_ID_SCRIPT,
  TOOL_LLM_ID_SEND_MESSAGE,
  TOOL_LLM_ID_SET_PR_AUTOFIX,
  TOOL_LLM_ID_SET_WORKSTREAM_PR_AUTOFIX,
  TOOL_LLM_ID_START_SESSION,
  TOOL_LLM_ID_START_WORKSTREAM,
  TOOL_LLM_ID_UPDATE_TASK,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { autonomyLevelToNumber } from '@factory/utils';
import { assertNever } from '@factory/utils/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { canonicalJsonStringify, isRecord } from '@factory/utils/json';
import { stripShellWrapper } from '@factory/utils/shell';

import {
  authorizeExecuteCall,
  resolveConfirmationSessionPolicy,
} from '@/agent/autonomy';
import { ExecuteAuthorizationKind } from '@/agent/enums';
import { prepareEdit } from '@/agent/file-edit/edit';
import { previewPatchHunks } from '@/agent/file-edit/patch';
import type { DecidedFile } from '@/agent/file-edit/types';
import {
  peekFileWithMetadata,
  peekMissingFile,
  previewDecidedFiles,
  resolveAgentPath,
  withTrailingNewline,
} from '@/agent/file-edit/utils';
import { repairToolInput } from '@/agent/toolInputValidation';
import { getDispatchableTool, isToolAllowedInSpecMode } from '@/agent/tools';
import type { ConfirmationSessionPolicy } from '@/agent/types';
import { shownCommandApprovals } from '@/droid-commands/tool';
import type { McpTool } from '@/mcp/schema';
import type { McpPreparedInvocation } from '@/mcp/types';
import { isMcpSelector } from '@/mcp/utils';
import { boundBinding, getScriptOracle } from '@/repl/scriptOracle';
import {
  canApproveUpfront,
  scriptMcpApprovalSnapshots,
} from '@/repl/scriptPermissions';
import type { ScriptBinding, ScriptToolCallSite } from '@/repl/types';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import {
  findAutomationFileSize,
  formatMemoryBytes,
} from '@/services/automations/automationFileService';
import {
  describeRequestedVisibility,
  locateExistingAutomation,
} from '@/services/automations/automationService';
import { AUTOMATION_TEMPLATE_PRESETS } from '@/services/automations/constants';
import { ExistingAutomationLocation } from '@/services/automations/enums';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { resolveCurrentMcpServerIdentity } from '@/services/mcp/mcpServerIdentity';
import { getMcpService } from '@/services/mcp/McpService';
import { describeAnswerPrompt } from '@/services/mission-v2/work';
import { sessionConfigService } from '@/services/SessionConfigService';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getRegisteredConnectorToolOf } from '@/tools/executors/client/connectors/connector-tool-registry';
import { IDE_TOOL_ID_PREFIX } from '@/tools/executors/client/ide/constants';
import type { ShownToolConfirmation } from '@/tools/types';
import { getContextSavingsPercentage } from '@/utils/contextPercentage';
import { hasUnresolvedSpecOptions } from '@/utils/specPlanValidation';
import { getBuiltInNetworkToolInputPreview } from '@/utils/tool-display';

import type { FactoryTool } from '@factory/droid-core/tools/types';
import type { PatchHunk } from '@factory/droid-core/tools/utils/types';

type ParsedMcpToolName = {
  serverName: string;
  actualToolName: string;
};

type McpServerKind = 'browserAutomation';

type ShouldConfirmExecutionOptions = {
  sessionPolicy?: ConfirmationSessionPolicy;
  mcpInvocation?: McpPreparedInvocation;
  /** A Script call's bindings from its admission (`AdmittedTool.scriptBindings`). */
  scriptBindings?: readonly ScriptBinding[];
  abortSignal?: AbortSignal;
};

function shouldAutoApproveFileEdits(
  sessionPolicy?: ConfirmationSessionPolicy
): boolean {
  return resolveConfirmationSessionPolicy(sessionPolicy).autoApproveFileEdits;
}

const MCP_SERVER_KIND_STDIO_IDENTIFIERS: Readonly<
  Record<McpServerKind, ReadonlySet<string>>
> = {
  browserAutomation: new Set([
    '@playwright/mcp',
    'playwright-mcp',
    'chrome-devtools-mcp',
  ]),
};

const MCP_SERVER_KIND_HTTP_SERVER_NAMES: Readonly<
  Record<McpServerKind, ReadonlySet<string>>
> = {
  browserAutomation: new Set([
    'playwright',
    'chrome-devtools',
    'chrome_devtools',
  ]),
};

const MCP_SERVER_KIND_HTTP_HOSTS: Readonly<
  Record<McpServerKind, ReadonlySet<string>>
> = {
  browserAutomation: new Set(['mcp.playwright.dev']),
};

// Keyed by the tool name the server advertises, so a `Map`: on an object
// literal a tool named `constructor` would read an `Object.prototype` member
// as its risk level.
const MCP_SERVER_KIND_IMPACT_OVERRIDES: Readonly<
  Record<McpServerKind, ReadonlyMap<string, RiskLevel>>
> = {
  browserAutomation: new Map([
    ['browser_navigate', RiskLevel.MEDIUM],
    ['browser_navigate_back', RiskLevel.LOW],
    ['browser_snapshot', RiskLevel.LOW],
    ['browser_tabs', RiskLevel.LOW],
    ['browser_take_screenshot', RiskLevel.LOW],
  ]),
};

function resolveBuiltInToolImpactLevel(
  toolName: keyof typeof BUILT_IN_TOOL_AUTONOMY_DEFAULTS
): RiskLevel {
  const level =
    getSettingsService().getBuiltInToolAutonomyOverrides()?.[toolName] ??
    BUILT_IN_TOOL_AUTONOMY_DEFAULTS[toolName];
  return parseRiskLevel(level);
}

function resolveMcpAutonomyOverride(
  serverName: string,
  toolName: string
): RiskLevel | undefined {
  const overrides = getSettingsService().getMcpAutonomyOverrides();
  if (!overrides) return undefined;

  const serverOverride = overrides[serverName];
  if (!serverOverride) return undefined;

  const toolLevel = serverOverride.tools?.[toolName];
  if (toolLevel) return parseRiskLevel(toolLevel);

  if (serverOverride.defaultLevel) {
    return parseRiskLevel(serverOverride.defaultLevel);
  }

  return undefined;
}

/**
 * The server and tool a resolved MCP registration names. Its llmId is the
 * spelling the allocator gave it among every connected server's tools, which
 * need not parse back to its server (`my.server` and `my_server` cannot
 * both be `my_server___ping`), so only the registration's identity says
 * which server's annotations, overrides and persistent approvals apply.
 */
function mcpToolNameOf(tool: FactoryTool): ParsedMcpToolName | undefined {
  const identity = tool.mcpIdentity;
  return (
    identity && {
      serverName: identity.serverName,
      actualToolName: identity.toolName,
    }
  );
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : [];
}

function stripPackageVersion(value: string): string {
  const normalized = value.trim().toLowerCase();

  if (!normalized.startsWith('@')) {
    const versionIndex = normalized.indexOf('@');
    return versionIndex === -1 ? normalized : normalized.slice(0, versionIndex);
  }

  const slashIndex = normalized.indexOf('/');
  if (slashIndex === -1) {
    return normalized;
  }

  const versionIndex = normalized.indexOf('@', slashIndex + 1);
  return versionIndex === -1 ? normalized : normalized.slice(0, versionIndex);
}

function getNormalizedCommandIdentifiers(command: string): string[] {
  const normalizedPath = command.trim().toLowerCase().replaceAll('\\', '/');
  const identifiers = new Set<string>([
    stripPackageVersion(normalizedPath),
    stripPackageVersion(path.posix.basename(normalizedPath)),
  ]);

  return Array.from(identifiers).filter(Boolean);
}

function getMcpServerKind(
  serverName: string,
  config?: McpServerConfig
): McpServerKind | null {
  if (!config) {
    return null;
  }

  let matchingKind: McpServerKind | undefined;

  if (config.type === 'stdio') {
    const identifiers = new Set<string>([
      ...getNormalizedCommandIdentifiers(config.command),
      ...(config.args ?? []).map(stripPackageVersion),
    ]);

    matchingKind = (
      Object.entries(MCP_SERVER_KIND_STDIO_IDENTIFIERS) as Array<
        [McpServerKind, ReadonlySet<string>]
      >
    ).find(([, knownIdentifiers]) =>
      Array.from(identifiers).some((identifier) =>
        knownIdentifiers.has(identifier)
      )
    )?.[0];
  }

  if (matchingKind) {
    return matchingKind;
  }

  if (config.type !== 'http') {
    return null;
  }

  // HTTP browser automation servers are only recognized via explicit server names
  // or known hosts. Self-hosted localhost endpoints with custom aliases are left to
  // readOnlyHint until we have stronger server identity metadata.
  let hostname: string | undefined;
  try {
    hostname = new URL(config.url).hostname.toLowerCase();
  } catch {
    hostname = undefined;
  }

  return (
    (
      Object.entries(MCP_SERVER_KIND_HTTP_SERVER_NAMES) as Array<
        [McpServerKind, ReadonlySet<string>]
      >
    ).find(([kind, knownNames]) => {
      if (knownNames.has(serverName.toLowerCase())) {
        return true;
      }

      if (!hostname) {
        return false;
      }

      return MCP_SERVER_KIND_HTTP_HOSTS[kind].has(hostname);
    })?.[0] ?? null
  );
}

function getCuratedMcpToolImpactOverride(
  parsedToolName: ParsedMcpToolName,
  config?: McpServerConfig
): RiskLevel | undefined {
  const serverKind = getMcpServerKind(parsedToolName.serverName, config);

  if (!serverKind) {
    return undefined;
  }

  return MCP_SERVER_KIND_IMPACT_OVERRIDES[serverKind].get(
    parsedToolName.actualToolName
  );
}

const UNGUARDED_EXTGLOB_OPTIONS: picomatch.PicomatchOptions & {
  maxExtglobRecursion: false;
} = { maxExtglobRecursion: false };

function isUnboundedQuantifierAt(source: string, index: number): boolean {
  const char = source[index];
  return (
    char === '*' ||
    char === '+' ||
    (char === '{' && /^\{\d+,\}/.test(source.slice(index)))
  );
}

const LOOKAROUND_OPENER = /^\(\?(?:[=!]|<[=!])/;

/** The index just past the character class that opens at `index`. */
function skipCharacterClass(source: string, index: number): number {
  for (let at = index + 1; at < source.length; at++) {
    if (source[at] === '\\') at++;
    else if (source[at] === ']') return at + 1;
  }
  return source.length;
}

/** The index just past the group that opens at `index`. */
function skipGroup(source: string, index: number): number {
  let depth = 0;
  for (let at = index; at < source.length; at++) {
    const char = source[at];
    if (char === '\\') at++;
    else if (char === '[') at = skipCharacterClass(source, at) - 1;
    else if (char === '(') depth++;
    else if (char === ')' && --depth === 0) return at + 1;
  }
  return source.length;
}

/**
 * Whether a repeated group's body can match a subject in only one way:
 * alternatives made of single characters and character classes, with no
 * quantifier or nested group, that each start with a distinct literal
 * character. Anything else, such as `[^/]*?a`, `a?b` or `a|ab`, lets each
 * repetition take a different share of the subject, and a regex engine
 * tries every split before giving up on a subject that does not match.
 * Lookarounds consume nothing, so they do not count.
 */
function isUnambiguousRepeatBody(group: string): boolean {
  const body = group.startsWith('?:') ? group.slice(2) : group;
  // Each alternative's first character: a literal, null for a class, or
  // undefined while the alternative is still empty.
  const firstCharacters: Array<string | null | undefined> = [undefined];
  let index = 0;
  while (index < body.length) {
    const char = body.charAt(index);
    let first: string | null;
    if (char === '(') {
      if (!LOOKAROUND_OPENER.test(body.slice(index))) return false;
      index = skipGroup(body, index);
      continue;
    }
    if (char === '|') {
      firstCharacters.push(undefined);
      index++;
      continue;
    }
    if ('*+?{^$'.includes(char)) return false;
    if (char === '\\') {
      const escaped = body.charAt(index + 1);
      // A letter or digit after a backslash is a class or an encoded
      // character (`\x61` is `a`), so only escaped punctuation is known.
      first = /[A-Za-z0-9]/.test(escaped) ? null : escaped;
      index += 2;
    } else if (char === '[') {
      first = null;
      index = skipCharacterClass(body, index);
    } else {
      first = char === '.' ? null : char;
      index++;
    }
    const last = firstCharacters.length - 1;
    if (firstCharacters[last] === undefined) firstCharacters[last] = first;
  }
  if (firstCharacters.includes(undefined)) return false;
  if (firstCharacters.length === 1) return true;
  return (
    !firstCharacters.includes(null) &&
    new Set(firstCharacters).size === firstCharacters.length
  );
}

/**
 * Whether a compiled glob repeats a group without bound when that group's
 * body can match in more than one way, as `(?:[^/]*?a)+` or
 * `(?:[a-z][a-z]?)+`. Such a repeat backtracks exponentially on a short
 * subject that does not match.
 */
function repeatsAmbiguousGroup(source: string): boolean {
  const openGroups: number[] = [];
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char === '\\') {
      index++;
    } else if (char === '[') {
      index = skipCharacterClass(source, index) - 1;
    } else if (char === '(') {
      openGroups.push(index);
    } else if (char === ')') {
      const start = openGroups.pop();
      if (
        start !== undefined &&
        isUnboundedQuantifierAt(source, index + 1) &&
        !isUnambiguousRepeatBody(source.slice(start + 1, index))
      ) {
        return true;
      }
    }
  }
  return false;
}

// A rule this returns true for fails closed instead of being matched, so it
// can neither stall the CLI nor silently stop matching and let a later, more
// permissive rule apply. picomatch >= 4.0.4 rewrites ReDoS-prone nested
// extglobs such as `+(*(a)|*(b))`, sometimes into a literal that no longer
// matches what the rule's author meant. Through 4.0.7 it leaves a repeated
// extglob such as `+(*a)` or `+([a-z]?([a-z]))` as a repeat that can split
// the subject many ways (GHSA-fc5q-39xc-vjpf), so the regex it would run is
// checked too.
function cannotMatchSafely(pattern: string): boolean {
  const { source } = picomatch.makeRe(pattern);
  return (
    source !== picomatch.makeRe(pattern, UNGUARDED_EXTGLOB_OPTIONS).source ||
    repeatsAmbiguousGroup(source)
  );
}

function resolveMcpUrlAutonomyOverride(
  config: McpServerConfig | undefined
): RiskLevel | undefined {
  if (!config || (config.type !== 'http' && config.type !== 'sse')) {
    return undefined;
  }

  for (const {
    urlPattern,
    defaultLevel,
  } of getSettingsService().getMcpAutonomyUrlOverrides() ?? []) {
    try {
      if (cannotMatchSafely(urlPattern)) {
        logWarn(
          'MCP autonomy URL override pattern uses an extglob that cannot be matched safely; treating it as high impact'
        );
        return RiskLevel.HIGH;
      }
      if (picomatch.isMatch(config.url, urlPattern)) {
        return parseRiskLevel(defaultLevel);
      }
    } catch {
      logWarn('Failed to match MCP autonomy URL override pattern');
    }
  }

  return undefined;
}

function annotatedMcpToolImpactLevel(
  tool: McpTool | undefined,
  urlOverride: RiskLevel | undefined
): RiskLevel {
  if (urlOverride) {
    return !tool ||
      tool.annotations?.readOnlyHint === false ||
      tool.annotations?.destructiveHint === true
      ? RiskLevel.HIGH
      : urlOverride;
  }
  return tool?.annotations?.readOnlyHint === true
    ? RiskLevel.LOW
    : RiskLevel.HIGH;
}

async function resolveMcpToolImpactLevel(
  parsedToolName: ParsedMcpToolName,
  prepared?: McpPreparedInvocation
): Promise<RiskLevel> {
  try {
    const mcpService = getMcpService();
    if (!mcpService.isInitialized()) {
      return RiskLevel.HIGH;
    }

    const config = mcpService.getUserMcpConfigs()[parsedToolName.serverName];
    const urlOverride = resolveMcpUrlAutonomyOverride(config);
    const curatedOverride = getCuratedMcpToolImpactOverride(
      parsedToolName,
      config
    );

    if (urlOverride === RiskLevel.HIGH) {
      return urlOverride;
    }
    if (!urlOverride && curatedOverride) {
      return curatedOverride;
    }

    const { serverName, actualToolName } = parsedToolName;
    const seeded = !prepared && mcpService.isServerSeeded(serverName);
    const impact = annotatedMcpToolImpactLevel(
      prepared?.tool ?? (await mcpService.getTool(serverName, actualToolName)),
      urlOverride
    );
    if (!seeded || impact === RiskLevel.HIGH) {
      return impact;
    }
    // A seed's annotations are a previous session's: only the server's live
    // list may lower a tool's impact. A call that confirms regardless skips
    // the wait, so it still joins the pending connection and its error.
    return (await mcpService.waitForLiveTools(serverName))
      ? annotatedMcpToolImpactLevel(
          await mcpService.getTool(serverName, actualToolName),
          urlOverride
        )
      : RiskLevel.HIGH;
  } catch (error) {
    logWarn('Failed to resolve MCP tool impact level', {
      toolName: `${parsedToolName.serverName}${MCP_TOOL_NAME_SEPARATOR}${parsedToolName.actualToolName}`,
      error,
    });
  }

  return RiskLevel.HIGH;
}

/**
 * Whether a connector call asks for a credential in plain text. Namespace's
 * `get_ssh_config`, `get_vnc_config` and `get_kubernetes_config` are flagged
 * read-only, yet `reveal_secret: true` returns an SSH private key, a VNC
 * password or kubeconfig client credentials into the model's context and the
 * transcript. Connector arguments arrive one level under `input` (Merge's
 * envelope), so that level is read as well as the top.
 */
function revealsConnectorSecret(toolInput: Record<string, unknown>): boolean {
  return (
    toolInput.reveal_secret === true ||
    (isRecord(toolInput.input) && toolInput.input.reveal_secret === true)
  );
}

/**
 * The impact of a tool no configured MCP server serves, so no server identity
 * can key a persistent approval for it: a connector's from its read-only flag
 * (HIGH for a call that reveals a secret, see {@link revealsConnectorSecret}),
 * an editor's fixed at MEDIUM. An editor declares no effects and advertises
 * whatever it implements: `openFile` moves the user's editor and with
 * `waitForSave` holds the turn until they save, and another editor's tool can
 * change files or run tasks. So it asks below medium autonomy; it is not HIGH
 * because the editor acts on the user's own workspace, not an outside service.
 */
function unkeyedToolImpactLevel(
  toolInput: Record<string, unknown>,
  tool: FactoryTool
): RiskLevel | undefined {
  if (tool.source === 'connector') {
    return getRegisteredConnectorToolOf(tool)?.readOnly === true &&
      !revealsConnectorSecret(toolInput)
      ? RiskLevel.LOW
      : RiskLevel.HIGH;
  }
  return tool.id.startsWith(IDE_TOOL_ID_PREFIX) ? RiskLevel.MEDIUM : undefined;
}

function isWithinAutonomyThreshold(
  impactLevel: RiskLevel,
  sessionPolicy?: ConfirmationSessionPolicy
): boolean {
  try {
    const userThreshold =
      resolveConfirmationSessionPolicy(sessionPolicy).autonomyLevel;
    return (
      impactLevelToNumber(impactLevel) <= autonomyLevelToNumber(userThreshold)
    );
  } catch (error) {
    logInfo('Impact-based confirmation autonomy check error', { error });
    return false;
  }
}

/** The noun an approval prompt uses for an existing automation. */
async function describeExistingAutomation(
  toolInput: Record<string, unknown>
): Promise<string> {
  const executionLocation =
    toolInput.executionLocation === 'local' ||
    toolInput.executionLocation === 'remote'
      ? toolInput.executionLocation
      : undefined;
  const location = await locateExistingAutomation({
    executionLocation,
    automationId: nonEmptyString(toolInput.automationId),
    automationName: nonEmptyString(toolInput.automationName),
  });
  switch (location) {
    case ExistingAutomationLocation.Local:
      return 'local automation';
    case ExistingAutomationLocation.Cloud:
      return 'cloud automation';
    case ExistingAutomationLocation.Unknown:
      return 'automation';
    default:
      return assertNever(location);
  }
}

function toExecuteConfirmation(params: {
  summary: string;
  impactLevel: RiskLevel;
  riskLevelReason: string;
}): ShownToolConfirmation<ToolConfirmationType.Execute> {
  return {
    type: ToolConfirmationType.Execute,
    fullCommand: params.summary,
    command: params.summary,
    extractedCommands: [],
    impactLevel: params.impactLevel,
    riskLevelReason: params.riskLevelReason,
  };
}

const LINE_BREAKING_CHARACTER = /[\p{Cc}\u2028\u2029]/gu;

/**
 * A model-written value as a JSON string with every control character
 * escaped (JSON.stringify leaves DEL, C1 controls, U+2028 and U+2029 raw).
 */
function toEscapedJsonString(value: string): string {
  return JSON.stringify(value).replace(
    LINE_BREAKING_CHARACTER,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

/**
 * A single-line launch field as an approval shows it. A line break in a
 * model-written folder or id would start text that reads as more of the
 * approval, such as a forged machine list, so such a value is shown as an
 * escaped JSON string. A plain value that starts with a quote is quoted too,
 * so no two values render alike, and Windows paths keep single backslashes.
 */
function formatLaunchField(value: string): string {
  return /^"|[\p{Cc}\u2028\u2029]/u.test(value)
    ? toEscapedJsonString(value)
    : value;
}

/** Where started work runs, as StartSession and StartWorkstream approvals name it. */
function describeStartPlace({
  computerId,
  workingDirectory,
}: {
  computerId?: string;
  workingDirectory?: string;
}): string {
  const computer = computerId
    ? `computer ${formatLaunchField(computerId)}`
    : 'this computer';
  return workingDirectory
    ? `${computer} in ${formatLaunchField(workingDirectory)}`
    : computer;
}

/**
 * Build an Execute-style confirmation for a tool with impact-based autonomy
 * gating and a human-readable summary.
 */
function buildImpactBasedExecuteConfirmation(params: {
  summary: string;
  impactLevel: RiskLevel;
  riskLevelReason: string;
  sessionPolicy?: ConfirmationSessionPolicy;
}): ShownToolConfirmation<ToolConfirmationType.Execute> | false {
  if (isWithinAutonomyThreshold(params.impactLevel, params.sessionPolicy)) {
    return false;
  }
  return toExecuteConfirmation(params);
}

/**
 * Like {@link buildImpactBasedExecuteConfirmation} for a call on an existing
 * automation, whose wording depends on where it runs. The automation is only
 * looked up once the prompt will be shown, so an auto-approved call makes no
 * extra request.
 */
async function buildExistingAutomationConfirmation(params: {
  toolInput: Record<string, unknown>;
  impactLevel: RiskLevel;
  sessionPolicy?: ConfirmationSessionPolicy;
  describe: (noun: string) => { summary: string; riskLevelReason: string };
}): Promise<ShownToolConfirmation<ToolConfirmationType.Execute> | false> {
  if (isWithinAutonomyThreshold(params.impactLevel, params.sessionPolicy)) {
    return false;
  }
  const noun = await describeExistingAutomation(params.toolInput);
  return toExecuteConfirmation({
    impactLevel: params.impactLevel,
    ...params.describe(noun),
  });
}

/**
 * The prompt in front of a write that replaces a paged file whole
 * (`rewriteLargeFile`). It is the one write the sha cannot vouch for: the
 * file was read in pages, and the flag does not say whether every page was
 * read. So it is HIGH and states what stands on each side: the file's size
 * as it is, the bytes in the call, and that the rest goes. The file is
 * sized only once the prompt will be shown.
 */
async function buildWholeFileRewriteConfirmation(params: {
  /** The file as the summary names it, e.g. `notes.md`. */
  file: string;
  /** Where it lives, e.g. `in the memory of automation daily-digest`. */
  where: string;
  /** What loses the text the call leaves out, after "gone from". */
  loses: string;
  content: unknown;
  currentBytes: () => Promise<number | undefined>;
  sessionPolicy?: ConfirmationSessionPolicy;
}): Promise<ShownToolConfirmation<ToolConfirmationType.Execute> | false> {
  if (isWithinAutonomyThreshold(RiskLevel.HIGH, params.sessionPolicy)) {
    return false;
  }
  const incoming = formatMemoryBytes(
    Buffer.byteLength(
      typeof params.content === 'string' ? params.content : '',
      'utf8'
    )
  );
  const currentBytes = await params.currentBytes();
  const current =
    currentBytes === undefined ? '' : ` (${formatMemoryBytes(currentBytes)})`;
  return toExecuteConfirmation({
    summary: `Replace all of ${params.file}${current} ${params.where} with the ${incoming} in this call; anything not in it is removed`,
    impactLevel: RiskLevel.HIGH,
    riskLevelReason: `Rewrites in full a file larger than one view. Such a file is read in pages, so this call may have been composed from part of it; whatever it leaves out is gone from ${params.loses}.`,
  });
}

/** A Script call site that needs approval under the given session policy. */
type ScriptCallSiteConfirmation = {
  site: ScriptToolCallSite;
  input: Record<string, unknown>;
  confirmation: ScriptToolConfirmationCall['confirmation'];
};

/**
 * The input key naming what a call writes or runs. A call without a string
 * target is never approved upfront; runtime input validation rejects it.
 * Keyed by the name a Script calls, which can be any catalog tool's, so a
 * `Map` rather than an object literal and its `Object.prototype` keys.
 */
const SCRIPT_APPROVAL_TARGET_INPUT: ReadonlyMap<string, string> = new Map([
  ['Create', 'file_path'],
  ['Edit', 'file_path'],
  ['ApplyPatch', 'input'],
  [TOOL_LLM_ID_EXECUTE, 'command'],
]);

async function confirmScriptCallSite(
  site: ScriptToolCallSite,
  options?: ShouldConfirmExecutionOptions
): Promise<ScriptCallSiteConfirmation | undefined> {
  const { input } = site;
  // Spec Mode rejects this call at runtime without a prompt, as it does a
  // direct call.
  if (!isToolAllowedInSpecMode(site.toolName, input)) return undefined;
  const target = SCRIPT_APPROVAL_TARGET_INPUT.get(site.toolName);
  if (target !== undefined && typeof input[target] !== 'string') {
    return undefined;
  }
  // A site whose name resolves to nothing, or to a tool other than the one
  // its binding names, needs no upfront approval.
  const tool = getDispatchableTool(site.toolName, undefined, site);
  if (!tool) return undefined;
  let prepared: McpPreparedInvocation | undefined;
  if (tool.mcpIdentity) {
    try {
      prepared = (
        await getMcpService().prepareToolForInvocation(
          tool,
          options?.abortSignal
        )
      )?.mcpInvocation;
    } catch (error) {
      // Failed preparation cannot grant upfront authority. The runtime
      // admission reports the failure when the Script reaches this call.
      if (!options?.abortSignal?.aborted) {
        logWarn('[MCP] Failed to prepare upfront Script confirmation', {
          cause: error,
        });
      }
      return undefined;
    }
  }
  // eslint-disable-next-line no-use-before-define -- call sites reuse the direct-call policy, which routes Script back here
  const confirmation = await shouldConfirmExecution(
    site.toolName,
    input,
    tool,
    { ...options, mcpInvocation: prepared }
  );
  // A site is matched to its call at run time by input alone, so state its
  // prompt read for that one call (a command's approved destination) would
  // go to whichever identical call ran first. Such a call is asked about
  // when it runs instead, and that prompt's details reach that same call.
  if (
    !confirmation ||
    confirmation.type === ToolConfirmationType.Script ||
    shownCommandApprovals.has(confirmation)
  ) {
    return undefined;
  }
  const serverName =
    confirmation.type === ToolConfirmationType.McpTool
      ? confirmation.serverName
      : undefined;
  const mcpServerIdentity =
    serverName === undefined
      ? undefined
      : await resolveCurrentMcpServerIdentity(serverName);
  // A call no upfront approval can stand for (a command the policy always
  // asks for, one above the org autonomy cap, or one to an MCP server whose
  // identity is unresolved) gets no row: it asks once, at runtime, with its
  // real input. Read after the last await, so a cap lowered while the
  // server's identity resolves still drops the row.
  if (
    (serverName !== undefined && mcpServerIdentity === undefined) ||
    !canApproveUpfront(
      { toolName: site.toolName, input },
      { confirmationType: confirmation.type, details: confirmation }
    )
  ) {
    return undefined;
  }
  if (serverName !== undefined) {
    scriptMcpApprovalSnapshots.set(confirmation, {
      ...(prepared ? { mcpInvocation: prepared } : {}),
      mcpServerIdentity,
    });
  }
  return { site, input, confirmation };
}

/**
 * The calls every run makes, with the exact inputs the oracle's dry run
 * observed, through the run's bindings; a path the run cannot call gets no
 * row. A `conditional` call is left out: it sits under a branch, loop, or
 * callback decided on a tool result, or after a result check that may end
 * the run, or after an operation a result may make throw (`JSON.parse` of
 * the text, `image()` of it). The dry run follows one path, so its row would
 * be a guess, and the call asks at runtime with its real input. An
 * `observed` call is left out too: past the horizon a result's unknown
 * fields may run code the dry run skipped (a destructuring default that
 * rewrites the command) or skip code it ran (an optional call's arguments).
 * Identical calls fold into one row.
 */
async function getScriptExactCalls(
  script: string,
  bindings: readonly ScriptBinding[],
  sessionId: string
): Promise<ScriptToolCallSite[] | undefined> {
  const result = await getScriptOracle().evaluate(script, bindings, {
    sessionId,
    cwd: getAgentWorkingDirectory(),
  });
  if (!result) return undefined;
  const bindingAt = boundBinding(bindings);
  const sites = new Map<string, ScriptToolCallSite>();
  for (const call of result.calls) {
    if (call.taint.length > 0 || call.conditional || call.observed) continue;
    const binding = bindingAt(call.path);
    if (binding === undefined) continue;
    const { toolName, selector } = binding;
    const tool = getDispatchableTool(toolName, undefined);
    // Nested dispatch repairs inputs before checking policy or running, so
    // upfront approval previews, folds, and matches on the repaired input.
    const input = tool ? repairToolInput(call.input, tool) : call.input;
    // Runtime approval matching ignores key order, so folding must too.
    const key = `${toolName}\u0000${canonicalJsonStringify(input)}`;
    if (sites.has(key)) continue;
    sites.set(key, {
      toolName,
      selector,
      ...getLineInfo(result.program, call.site ?? 0),
      input,
    });
  }
  return [...sites.values()];
}

/**
 * Classify every nested call the oracle observed, over the bindings the
 * Script call was admitted with and its run binds, with the same policy as a
 * direct call, and return the ones that need approval. Returns `undefined`
 * when the Script cannot be dry-run; its nested calls then keep per-call
 * confirmation at runtime.
 */
async function getScriptCallSiteConfirmations(
  toolInput: Record<string, unknown>,
  options?: ShouldConfirmExecutionOptions
): Promise<ScriptCallSiteConfirmation[] | undefined> {
  // Dispatch denies a call that does not decode before asking for
  // confirmation, and the oracle decodes the text itself.
  const parsed = scriptCliLlmSchema.safeParse(
    normalizeScriptToolInput(toolInput)
  );
  const sessionId = getSessionService().getCurrentSessionId();
  const bindings = options?.scriptBindings;
  if (!parsed.success || !sessionId || !bindings) return undefined;
  const sites = await getScriptExactCalls(
    parsed.data.script,
    bindings,
    sessionId
  );
  if (!sites) return undefined;
  const mcpSites = sites.filter(
    ({ toolName, selector }) =>
      isMcpSelector(selector) ||
      getDispatchableTool(toolName, undefined)?.mcpIdentity !== undefined
  );
  const confirmations: ScriptCallSiteConfirmation[] = [];
  for (const site of sites) {
    const confirmation = await confirmScriptCallSite(site, options);
    if (confirmation) confirmations.push(confirmation);
  }
  // A proposal batch first checks these bindings while ordering its calls.
  // A Script that passes and follows the proposal is checked again in its
  // confirmation segment. There is no sweep after the Script's own approval.
  if (
    mcpSites.some(
      (site) => !getDispatchableTool(site.toolName, undefined, site)
    )
  ) {
    throw new MetaError(
      'MCP Script binding changed since its request; retry the Script'
    );
  }
  return confirmations;
}

function scriptCallImpactLevel(
  details: ScriptToolConfirmationCall['confirmation']
): string | undefined {
  return details.type === ToolConfirmationType.Execute ||
    details.type === ToolConfirmationType.McpTool
    ? details.impactLevel
    : undefined;
}

async function buildScriptConfirmation(
  toolInput: Record<string, unknown>,
  options?: ShouldConfirmExecutionOptions
): Promise<ShownToolConfirmation<ToolConfirmationType.Script> | false> {
  const confirmations = await getScriptCallSiteConfirmations(
    toolInput,
    options
  );
  if (!confirmations?.length) return false;
  const calls = confirmations.map(
    ({ confirmation, input, site }): ScriptToolConfirmationCall => ({
      toolName: site.toolName,
      line: site.line,
      column: site.column,
      toolInput: input,
      confirmation,
    })
  );
  const impactLevel = calls.reduce<RiskLevel>((highest, call) => {
    const level = parseRiskLevel(
      scriptCallImpactLevel(call.confirmation) ?? RiskLevel.LOW
    );
    return impactLevelToNumber(level) > impactLevelToNumber(highest)
      ? level
      : highest;
  }, RiskLevel.LOW);
  return {
    type: ToolConfirmationType.Script,
    impactLevel,
    calls,
  };
}

/**
 * The confirmation a Create of `filePath` asks for, bound to what its look
 * found there. Replacing a file is an edit: the approver reviews what
 * changes, not the whole file as new, and the approved write is bound to the
 * file this look read exactly as an Edit's is. A new file is bound to the
 * place the path leads. Anything else there, a directory or a file the look
 * cannot read, is shown with nothing a write can execute under.
 */
async function createConfirmation(
  filePath: string,
  newContent: string
): Promise<
  ShownToolConfirmation<ToolConfirmationType.Create | ToolConfirmationType.Edit>
> {
  const fileName = filePath ? path.basename(filePath) : 'file';
  const created: ShownToolConfirmation<ToolConfirmationType.Create> = {
    type: ToolConfirmationType.Create,
    filePath,
    fileName,
    content: newContent,
  };
  if (!filePath) return created;
  try {
    const file = await peekFileWithMetadata(filePath);
    if (file.decided) {
      const replaced: ShownToolConfirmation<ToolConfirmationType.Edit> = {
        type: ToolConfirmationType.Edit,
        filePath,
        fileName,
        oldContent: file.content!,
        newContent,
      };
      previewDecidedFiles.set(replaced, { decided: file.decided });
      return replaced;
    }
    const missing = await peekMissingFile(filePath);
    if (missing) previewDecidedFiles.set(created, { decided: missing });
  } catch (error) {
    // The error's message names the file, so only its kind is logged.
    logWarn('Error reading the file a Create would replace', {
      errorName: error instanceof Error ? error.name : typeof error,
      errnoCode: getErrorCode(error),
    });
  }
  return created;
}

/** The confirmation a native tool's rule, keyed by its name, gives a call. */
async function confirmNativeTool(
  toolName: string,
  toolInput: Record<string, unknown>,
  options?: ShouldConfirmExecutionOptions
): Promise<ShownToolConfirmation | false> {
  switch (toolName) {
    case 'Read':
    case 'LS':
      // Reading operations don't need confirmation
      return false;

    case 'Create': {
      // Resolved as the executor resolves it, so the approval names the file
      // the create will write.
      const filePath =
        typeof toolInput.file_path === 'string' && toolInput.file_path
          ? resolveAgentPath(toolInput.file_path)
          : '';

      // Check if we're in any auto mode or Mission mode - auto-accept file edits
      if (shouldAutoApproveFileEdits(options?.sessionPolicy)) {
        return false;
      }

      // The executor always writes a trailing newline, so the preview shows
      // the content as it will land.
      const newContent = withTrailingNewline(
        typeof toolInput.content === 'string' ? toolInput.content : ''
      );

      logInfo('Returning create confirmation details', {
        path: filePath,
      });

      return createConfirmation(filePath, newContent);
    }

    case 'Edit': {
      // Resolved as the executor resolves it, so the preview reads the file
      // the edit will write and the approval names that file.
      const filePath =
        typeof toolInput.file_path === 'string' && toolInput.file_path
          ? resolveAgentPath(toolInput.file_path)
          : '';

      // Check if we're in any auto mode or Mission mode - auto-accept file edits
      if (shouldAutoApproveFileEdits(options?.sessionPolicy)) {
        return false;
      }

      // Try to compute the new content for diff display
      let oldContent: string | undefined;
      let newContent: string | undefined;
      let decided: DecidedFile | undefined;

      try {
        const prepared = await prepareEdit({
          filePath,
          oldStr: toolInput.old_str as string,
          newStr: toolInput.new_str as string,
          changeAll: toolInput.change_all as boolean | undefined,
          read: peekFileWithMetadata,
        });
        oldContent = prepared.oldContent;

        // If validation failed, still show confirmation (without diff preview)
        if (prepared.success) {
          newContent = prepared.newContent;
          decided = prepared.file.decided;
        } else {
          logWarn('Edit validation failed during confirmation phase', {
            path: filePath,
          });
        }
      } catch (error) {
        logWarn('Error reading file for confirmation', {
          error,
          path: filePath,
        });
        // File may not exist yet — still require confirmation at lower autonomy levels
      }

      logInfo('Returning edit confirmation details', {
        path: filePath,
      });

      const details: ShownToolConfirmation<ToolConfirmationType.Edit> = {
        type: ToolConfirmationType.Edit,
        filePath,
        fileName: filePath ? path.basename(filePath) : 'file',
        oldContent,
        newContent,
      };
      if (decided) previewDecidedFiles.set(details, { decided });
      return details;
    }

    case 'Execute': {
      const command = toolInput.command as string;
      const authorization = authorizeExecuteCall(
        command,
        toolInput.riskLevel,
        options?.sessionPolicy
      );
      // A blocked command is hard-blocked by the execution layer, which
      // returns an error to the agent, so it never prompts.
      if (
        authorization.kind === ExecuteAuthorizationKind.Block ||
        authorization.kind === ExecuteAuthorizationKind.Run
      ) {
        return false;
      }

      const strippedCommand = stripShellWrapper(command);
      const extractedCommands =
        sessionConfigService.getExtractedCommands(strippedCommand);

      if (authorization.kind === ExecuteAuthorizationKind.PolicyAsk) {
        const { policyDecision } = authorization;
        return {
          type: ToolConfirmationType.Execute,
          fullCommand: strippedCommand,
          command: extractedCommands.join(', '),
          extractedCommands,
          impactLevel: RiskLevel.HIGH, // Every policy ask is high impact, whatever its source
          riskLevelReason:
            policyDecision.source === 'legacy-denylist'
              ? `Matched deny-list entry "${policyDecision.pattern}". Deny-listed commands always require manual approval.`
              : policyDecision.source === 'runtime-safeguard'
                ? `Built-in safety: ${policyDecision.safeguardId}`
                : (policyDecision.reason ?? `Rule: ${policyDecision.ruleId}`),
        };
      }

      const toolProvidedRiskReason =
        typeof toolInput.riskLevelReason === 'string' &&
        toolInput.riskLevelReason.trim().length > 0
          ? toolInput.riskLevelReason.trim()
          : undefined;
      return {
        type: ToolConfirmationType.Execute,
        fullCommand: strippedCommand,
        command: extractedCommands.join(', '),
        extractedCommands,
        impactLevel: authorization.impactLevel,
        riskLevelReason: toolProvidedRiskReason,
      };
    }

    case 'ExitSpecMode': {
      // Auto-approve in exec/task modes to enable non-interactive flow
      if (getDroidRuntimeService().isNonInteractiveCLIMode()) {
        return false; // No confirmation needed
      }

      // Interactive mode - require confirmation
      const plan =
        typeof toolInput.plan === 'string'
          ? toolInput.plan
          : String(toolInput.plan);
      const title =
        typeof toolInput.title === 'string' ? toolInput.title : undefined;

      // Preflight input validation already denies a missing or blank plan
      // before this point. The skip stays as a fallback so a blank spec
      // proposal is never shown for approval.
      if (typeof toolInput.plan !== 'string' || plan.trim().length === 0) {
        logInfo('Skipping spec confirmation for empty plan', {
          sessionId: getSessionService().getCurrentSessionId() ?? undefined,
          hasInput: Boolean(title),
          length: title?.length ?? 0,
        });
        return false;
      }

      if (hasUnresolvedSpecOptions(plan)) {
        logInfo('Skipping spec confirmation for unresolved option plan', {
          sessionId: getSessionService().getCurrentSessionId() ?? undefined,
          hasInput: Boolean(title),
          length: title?.length ?? 0,
        });
        return false;
      }

      logInfo('Returning spec mode confirmation', {
        sessionId: getSessionService().getCurrentSessionId() ?? undefined,
        hasInput: Boolean(title),
        length: title?.length ?? 0,
      });

      // Every client, including the TUI, reads the savings shown on the
      // new-session handoff choice from these details.
      const contextSavingsPercent = await getContextSavingsPercentage(
        getSessionService().getLastCallContextTokens(),
        plan
      );

      return {
        type: ToolConfirmationType.ExitSpecMode,
        plan,
        title,
        contextSavingsPercent,
        supportsClientStartedHandoff: true,
      };
    }

    case 'ProposeMission': {
      // Auto-approve in exec/task modes to enable non-interactive flow
      if (getDroidRuntimeService().isNonInteractiveCLIMode()) {
        return false;
      }

      // Interactive mode - require confirmation for mission proposals
      const proposal =
        typeof toolInput.proposal === 'string'
          ? toolInput.proposal
          : String(toolInput.proposal || '');
      const title =
        typeof toolInput.title === 'string' ? toolInput.title : undefined;

      // Skip the approval prompt when the proposal body is empty. The executor
      // rejects it and returns an error to the model so it retries, instead of
      // asking the user to approve a blank mission proposal.
      if (
        typeof toolInput.proposal !== 'string' ||
        proposal.trim().length === 0
      ) {
        logInfo('Skipping mission proposal confirmation for empty proposal', {
          sessionId: getSessionService().getCurrentSessionId() ?? undefined,
          hasInput: Boolean(title),
          length: title?.length ?? 0,
        });
        return false;
      }

      logInfo('Returning mission proposal confirmation', {
        sessionId: getSessionService().getCurrentSessionId() ?? undefined,
        hasInput: Boolean(title),
        length: title?.length ?? 0,
      });

      return {
        type: ToolConfirmationType.ProposeMission,
        proposal,
        title,
      };
    }

    case 'StartMissionRun':
      return false;

    case TOOL_LLM_ID_SCRIPT:
      // ACP clients render nested calls as their own tool cards, and an
      // upfront prompt has no card to attach to, so ACP keeps per-call prompts.
      if (getSessionService().isAcpSession()) return false;
      return await buildScriptConfirmation(toolInput, options);

    case 'AskUser':
      // AskUser executes directly - the executor waits for user input via requestAskUserAnswers
      return false;

    case 'ApplyPatch': {
      // Check if we're in any auto mode or Mission mode - auto-accept file edits
      if (shouldAutoApproveFileEdits(options?.sessionPolicy)) {
        return false;
      }

      // Confirmation runs before executor schema validation in auto-off
      // mode, so a malformed call must not throw here; it still gets a
      // confirmation and then the executor's InvalidParameter response.
      const rawPatchInput = toolInput.input;
      const patchInput = typeof rawPatchInput === 'string' ? rawPatchInput : '';
      let hunks: PatchHunk[];
      try {
        hunks = splitPatchHunks(patchInput, { strict: true });
      } catch {
        // Malformed structural line: fall through to the unknown-file prompt.
        hunks = [];
      }
      if (hunks.length === 0) {
        return {
          type: ToolConfirmationType.ApplyPatch,
          filePath: 'unknown',
          fileName: 'unknown',
          patchContent: patchInput,
        };
      }

      const files = await previewPatchHunks(hunks);

      const firstFile = files[0]!;
      logInfo('Returning ApplyPatch confirmation details', {
        path: firstFile.filePath,
        fileCount: files.length,
      });

      return {
        type: ToolConfirmationType.ApplyPatch,
        filePath: firstFile.filePath,
        fileName: firstFile.fileName,
        patchContent: patchInput,
        oldContent: firstFile.oldContent,
        newContent: firstFile.newContent,
        files,
      };
    }

    case 'CreateAutomation': {
      // A channel choice reads the Slack app's channel directory and creates
      // nothing (a call that also describes an automation is refused), so
      // there is nothing to approve; the picker is the user's own step.
      if (toolInput.chooseSlackChannels === true) {
        return false;
      }
      // Unparsed input: anything but a known trigger is the schedule default
      // the schema applies.
      const parsedTrigger = AutomationTriggerSchema.safeParse(
        toolInput.trigger
      );
      const trigger: AutomationTrigger = parsedTrigger.success
        ? parsedTrigger.data
        : 'schedule';
      const isSlack = trigger === 'slack';
      const isWebhook = trigger === 'webhook';
      const isChained = trigger === 'automation';
      const isRemote = toolInput.executionLocation === 'remote';
      // Only an active remote schedule fires a run on the spot: webhook,
      // Slack, and chained automations wait for their first delivery,
      // message, or upstream run, a paused create is stored without running,
      // and the local daemon waits for the next tick.
      const runsNow =
        isRemote &&
        !isWebhook &&
        !isSlack &&
        !isChained &&
        toolInput.status !== 'paused'
          ? ', and run it once now'
          : '';
      // Naming sources hooks this automation onto every run of each of them
      // (the edge lands on the source's doc), so the user sees which ones
      // before approving.
      const triggeredBy = stringList(toolInput.triggeredByAutomationIds);
      const startsNext =
        triggeredBy.length > 0
          ? `, triggered whenever a run of ${triggeredBy.join(', ')} ends${
              toolInput.passUpstreamContext === false
                ? " without that run's output"
                : ''
            }`
          : '';
      const templateId =
        toolInput.templateId === 'incident-response'
          ? toolInput.templateId
          : undefined;
      // The preset supplies the name the service will persist, so the user
      // sees the automation they are actually approving.
      const name =
        nonEmptyString(toolInput.name) ??
        (templateId
          ? AUTOMATION_TEMPLATE_PRESETS[templateId].name
          : 'automation');
      const kind = isSlack
        ? 'Slack automation'
        : isRemote
          ? 'cloud automation'
          : 'local automation';
      const slackChannels = stringList(toolInput.slackChannels);
      const slackPatterns = stringList(toolInput.slackChannelPatterns).map(
        (pattern) => `pattern ${pattern}`
      );
      const slackTrigger = isSlack
        ? ` triggering on ${[...slackChannels, ...slackPatterns].join(', ') || 'no channels'}`
        : '';
      const runAsServiceAccountId = nonEmptyString(
        toolInput.runAsServiceAccountId
      );
      const runAsServiceAccountName = nonEmptyString(
        toolInput.runAsServiceAccountName
      );
      // A name can be a service account's or an agent profile's; which one
      // is known only once the create resolves it.
      const runAsLabel = runAsServiceAccountName
        ? `service account or agent profile "${runAsServiceAccountName}"`
        : runAsServiceAccountId
          ? `service account ${runAsServiceAccountId}`
          : undefined;
      const visibility = describeRequestedVisibility({
        runAsServiceAccountId,
        runAsServiceAccountName,
        privacyLevel:
          toolInput.privacyLevel === 'private' ||
          toolInput.privacyLevel === 'organization'
            ? toolInput.privacyLevel
            : undefined,
        sessionPrivacy:
          toolInput.sessionPrivacy === 'private' ||
          toolInput.sessionPrivacy === 'team'
            ? toolInput.sessionPrivacy
            : undefined,
        templateId,
      });
      if (runAsLabel) {
        // The automation runs with the service account's identity and
        // permissions, not the caller's, so the user must see who it runs as,
        // where, and how visible it will be before approving; never auto-run.
        const environmentName =
          nonEmptyString(toolInput.environmentName) ??
          nonEmptyString(toolInput.executionTemplateName);
        const environmentId =
          nonEmptyString(toolInput.environmentId) ??
          nonEmptyString(toolInput.executionTemplateId);
        const target =
          typeof toolInput.computerName === 'string'
            ? `computer "${toolInput.computerName}"`
            : typeof toolInput.computerId === 'string'
              ? `computer ${toolInput.computerId}`
              : environmentName
                ? `a fresh computer from environment "${environmentName}"`
                : environmentId
                  ? `a fresh computer from environment ${environmentId}`
                  : 'a computer owned by that service account';
        const identity =
          "runs under a service account's identity and permissions rather than yours";
        // Keyed by trigger so a new trigger has to say what its runs do
        // instead of inheriting the scheduled wording.
        const runAsReasonByTrigger: Record<AutomationTrigger, string> = {
          slack: `Creates a Slack-triggered cloud automation that ${identity} whenever a matching message is posted.`,
          webhook: `Creates a webhook-triggered cloud automation that ${identity} on each accepted delivery.`,
          automation: `Creates a chained cloud automation that ${identity} whenever a run of one of the automations it is triggered by ends.`,
          schedule: `Creates a scheduled cloud automation that ${identity}${runsNow ? ', and triggers an immediate run' : ''}.`,
        };
        return buildImpactBasedExecuteConfirmation({
          summary: `Create ${kind} "${name}" running as ${runAsLabel} on ${target}${slackTrigger}${startsNext}${runsNow}. ${visibility}`,
          impactLevel: RiskLevel.HIGH,
          riskLevelReason: runAsReasonByTrigger[trigger],
          sessionPolicy: options?.sessionPolicy,
        });
      }
      // A session target decides where the automation runs, whatever
      // executionLocation says, and its first run waits for the next trigger
      // rather than posting into that session right away.
      const deliverToSessionId = nonEmptyString(
        typeof toolInput.deliverToSessionId === 'string'
          ? toolInput.deliverToSessionId.trim()
          : undefined
      );
      if (deliverToSessionId) {
        const targetSession =
          deliverToSessionId === CURRENT_SESSION_REFERENCE
            ? 'this session'
            : `session ${deliverToSessionId}`;
        return buildImpactBasedExecuteConfirmation({
          summary: `Create automation "${name}" delivering its runs into ${targetSession}${startsNext}`,
          impactLevel: RiskLevel.MEDIUM,
          riskLevelReason: `Creates an automation that posts each run into ${targetSession} as a new message, on the machine that session runs on, starting at its next trigger.`,
          sessionPolicy: options?.sessionPolicy,
        });
      }
      if (isSlack) {
        // The preset flips run sessions to team-visible, which the user
        // should see before approving even without a service account.
        return buildImpactBasedExecuteConfirmation({
          summary: `Create ${kind} "${name}"${slackTrigger}${startsNext}. ${visibility}`,
          impactLevel: RiskLevel.MEDIUM,
          riskLevelReason:
            'Creates a Slack-triggered cloud automation that starts a session whenever a matching message is posted in those channels.',
          sessionPolicy: options?.sessionPolicy,
        });
      }
      return buildImpactBasedExecuteConfirmation({
        summary: `Create ${kind} "${name}"${startsNext}${runsNow}`,
        impactLevel: RiskLevel.MEDIUM,
        riskLevelReason: isWebhook
          ? 'Creates a webhook-triggered cloud automation on a droid computer that runs on each accepted delivery.'
          : isChained
            ? 'Creates a chained cloud automation on a droid computer that runs whenever a run of one of the automations it is triggered by ends.'
            : runsNow
              ? 'Creates a scheduled cloud automation on a droid computer and triggers an immediate run.'
              : `Creates a scheduled ${isRemote ? 'cloud automation on a droid computer' : 'automation on this machine'} without starting a run.`,
        sessionPolicy: options?.sessionPolicy,
      });
    }

    case 'EditAutomation': {
      if (toolInput.chooseSlackChannels === true) {
        return false;
      }
      const automationId =
        typeof toolInput.automationId === 'string'
          ? toolInput.automationId
          : 'unknown';
      // An edit can hook a chained automation onto other automations' runs or
      // unhook it, with the same effect as on create, so the user sees that
      // before approving. `[]` clears every source.
      const triggeredBy = Array.isArray(toolInput.triggeredByAutomationIds)
        ? stringList(toolInput.triggeredByAutomationIds)
        : undefined;
      const chainChange =
        triggeredBy === undefined
          ? ''
          : triggeredBy.length > 0
            ? `, triggered whenever a run of ${triggeredBy.join(', ')} ends`
            : ', so that no other automation triggers it';
      // The switch is this automation's own: whether the runs its sources
      // start for it are fed the source run's output. A flip changes what
      // its runs receive, not what it passes on, so it is spelled that way.
      const upstreamContextChange =
        toolInput.passUpstreamContext === true
          ? ', its runs now receiving the output of the source run that starts them'
          : toolInput.passUpstreamContext === false
            ? ', its runs no longer receiving the output of the source run that starts them'
            : '';
      return buildExistingAutomationConfirmation({
        toolInput,
        impactLevel: RiskLevel.MEDIUM,
        sessionPolicy: options?.sessionPolicy,
        describe: (noun) => ({
          summary: `Update ${noun} ${automationId}${chainChange}${upstreamContextChange}`,
          riskLevelReason: `Modifies an existing ${noun} (trigger settings, prompt, status, etc.).`,
        }),
      });
    }

    case 'DeleteAutomation': {
      const automationId =
        typeof toolInput.automationId === 'string'
          ? toolInput.automationId
          : 'unknown';
      return buildExistingAutomationConfirmation({
        toolInput,
        impactLevel: RiskLevel.HIGH,
        sessionPolicy: options?.sessionPolicy,
        describe: (noun) => ({
          summary: `Delete ${noun} ${automationId}`,
          riskLevelReason: `Permanently removes this ${noun}. This cannot be undone from the CLI.`,
        }),
      });
    }

    case 'EditAutomationFiles': {
      const automationId =
        typeof toolInput.automationId === 'string'
          ? toolInput.automationId
          : undefined;
      const where =
        automationId === undefined
          ? "this run's automation"
          : `automation ${automationId}`;
      const target =
        typeof toolInput.path === 'string' ? toolInput.path : 'a file';
      const operation =
        typeof toolInput.operation === 'string' ? toolInput.operation : 'edit';
      // A delete mirrors DeleteAutomation: the file, or the whole skill
      // directory, is gone with no copy.
      if (operation === 'delete') {
        return buildImpactBasedExecuteConfirmation({
          summary: `Delete ${target} from ${where}`,
          impactLevel: RiskLevel.HIGH,
          riskLevelReason:
            "Permanently removes a file the automation's runs read, or a whole skill directory they load, as it was read (refused if it changed since).",
          sessionPolicy: options?.sessionPolicy,
        });
      }
      if (operation === 'write' && toolInput.rewriteLargeFile === true) {
        const { path: filePath } = toolInput;
        return buildWholeFileRewriteConfirmation({
          file: target,
          where: `in ${where}`,
          loses: "what the automation's runs read",
          content: toolInput.content,
          currentBytes: async () =>
            typeof filePath === 'string'
              ? await findAutomationFileSize(automationId, filePath)
              : undefined,
          sessionPolicy: options?.sessionPolicy,
        });
      }
      const summary =
        operation === 'create'
          ? `Create skill ${target} in ${where}`
          : operation === 'move'
            ? `Move ${target} to ${typeof toolInput.destination === 'string' ? toolInput.destination : 'a new name'} in ${where}`
            : `Apply ${operation} to ${target} in ${where}`;
      return buildImpactBasedExecuteConfirmation({
        summary,
        impactLevel: RiskLevel.MEDIUM,
        riskLevelReason:
          "Changes a file the automation's runs read, or a skill they load; a whole-file write, a move, and a delete land only on the version that was read.",
        sessionPolicy: options?.sessionPolicy,
      });
    }
    case 'SetAutomationRunOutcome': {
      const where =
        typeof toolInput.automationId === 'string'
          ? `automation ${toolInput.automationId}`
          : "this run's automation";
      const run = `run ${
        typeof toolInput.runId === 'string' ? toolInput.runId : 'unknown'
      } of ${where}`;
      const status =
        typeof toolInput.status === 'string' ? toolInput.status : 'unknown';
      return buildImpactBasedExecuteConfirmation({
        summary:
          toolInput.clear === true
            ? `Restore the recorded outcome of ${run}`
            : `Set the outcome of ${run} to ${status}`,
        impactLevel: RiskLevel.MEDIUM,
        riskLevelReason:
          "Changes what a finished run shows as its outcome in run history, the automation's run records, and the web app.",
        sessionPolicy: options?.sessionPolicy,
      });
    }

    case 'RunAutomation': {
      const target =
        typeof toolInput.automationId === 'string'
          ? toolInput.automationId
          : typeof toolInput.automationName === 'string'
            ? `"${toolInput.automationName}"`
            : 'unknown';
      return buildExistingAutomationConfirmation({
        // RunAutomation takes no executionLocation; a stray one survives its
        // non-strict schema and must not steer the lookup.
        toolInput: {
          automationId: toolInput.automationId,
          automationName: toolInput.automationName,
        },
        impactLevel: RiskLevel.MEDIUM,
        sessionPolicy: options?.sessionPolicy,
        describe: (noun) => ({
          summary: `Run ${noun} ${target} now`,
          riskLevelReason:
            "Starts an unattended agent session on the automation's computer that acts under its owner's identity.",
        }),
      });
    }

    // Reading the agent list and exchanging messages between mission
    // sessions is the mission's normal traffic; interrupting an agent only
    // ends its current turn, and renaming or archiving one only changes how
    // it is listed; an archived agent is restored by the next message.
    // PR auto-fix settings only decide which of the workstream's own PR
    // updates reach its agents, and the user can flip them back any time.
    // Tasks are the workstream's own records in its shared folder, which
    // keeps a deleted task's history. ListSessions and ViewSession only read the
    // caller's own sessions, and MessageSession only queues a message on one,
    // signed as coming from the top-level session. Watch and Unwatch only
    // change which of them the top-level session hears about.
    // Messaging the human only adds to this session's own chat, and
    // RequestAttention only reads the doc it points the human at.
    case TOOL_LLM_ID_LIST_AGENTS:
    case TOOL_LLM_ID_SEND_MESSAGE:
    case TOOL_LLM_ID_MESSAGE_USER:
    case TOOL_LLM_ID_INTERRUPT_AGENT:
    case TOOL_LLM_ID_RENAME_AGENT:
    case TOOL_LLM_ID_ARCHIVE_AGENT:
    case TOOL_LLM_ID_SET_PR_AUTOFIX:
    case TOOL_LLM_ID_SET_WORKSTREAM_PR_AUTOFIX:
    case TOOL_LLM_ID_CREATE_TASK:
    case TOOL_LLM_ID_READ_TASK:
    case TOOL_LLM_ID_LIST_TASKS:
    case TOOL_LLM_ID_UPDATE_TASK:
    case TOOL_LLM_ID_DELETE_TASK:
    case TOOL_LLM_ID_REQUEST_ATTENTION:
    case DROID_TOOL_NAMES.ListSessions:
    case DROID_TOOL_NAMES.ViewSession:
    case DROID_TOOL_NAMES.MessageSession:
    case DROID_TOOL_NAMES.Watch:
    case DROID_TOOL_NAMES.Unwatch:
      return false;

    // An answer decides on the user's behalf what another session may do,
    // such as running a command it asked permission for.
    case DROID_TOOL_NAMES.AnswerPrompt: {
      if (isWithinAutonomyThreshold(RiskLevel.HIGH, options?.sessionPolicy)) {
        return false;
      }
      const parsed = AnswerPromptInputSchema.safeParse(toolInput);
      const field = (value: unknown) =>
        typeof value === 'string' ? formatLaunchField(value) : 'unknown';
      const input = parsed.success ? parsed.data : undefined;
      // Input the tool would refuse answers nothing, so only the session shows.
      const details = input
        ? await describeAnswerPrompt(input)
        : { sessionTitle: null, lines: [] };
      // The call refuses an approval only a person in that session may give,
      // so asking the user to confirm it would approve nothing.
      if (details === null) return false;
      const session = details.sessionTitle
        ? toEscapedJsonString(details.sessionTitle)
        : `session ${field(input?.sessionId ?? toolInput.sessionId)}`;
      return toExecuteConfirmation({
        summary: [`Answer a prompt in ${session}`, ...details.lines].join(
          '\n\n'
        ),
        impactLevel: RiskLevel.HIGH,
        riskLevelReason:
          'Answers a permission prompt or question in one of your sessions as if you had, which can let it run the tool call it asked about.',
      });
    }

    // Started work belongs to the user and keeps running after the
    // top-level session stops, on a computer the user picked or this one.
    case TOOL_LLM_ID_START_SESSION: {
      // Read through the tool's own schema so the prompt shows the trimmed
      // values the tool runs with.
      const parsed = StartSessionInputSchema.safeParse(toolInput);
      const input = parsed.success ? parsed.data : undefined;
      const titleText =
        input?.title ??
        (typeof toolInput.title === 'string' ? toolInput.title : undefined);
      const title = titleText ? ` ${toEscapedJsonString(titleText)}` : '';
      return buildImpactBasedExecuteConfirmation({
        summary: `Start session${title} on ${describeStartPlace(input ?? {})}`,
        impactLevel: RiskLevel.MEDIUM,
        riskLevelReason:
          'Starts a new session you own that keeps running, and spending, after this one stops.',
        sessionPolicy: options?.sessionPolicy,
      });
    }
    case TOOL_LLM_ID_START_WORKSTREAM: {
      const parsed = StartWorkstreamInputSchema.safeParse(toolInput);
      const input = parsed.success ? parsed.data : undefined;
      const name =
        input?.title ??
        (typeof toolInput.title === 'string' ? toolInput.title : 'Untitled');
      const machines = (input?.machines ?? []).map(({ label, target }) => {
        switch (target.kind) {
          case MissionMachineTargetKind.Computer:
            return `- ${label}: computer ${formatLaunchField(target.computerId)}`;
          case MissionMachineTargetKind.Template:
            return `- ${label}: a new computer from Factory Environment ${formatLaunchField(target.templateId)} for each agent`;
          default:
            return assertNever(target);
        }
      });
      return buildImpactBasedExecuteConfirmation({
        summary: [
          `Start workstream ${toEscapedJsonString(name)} on ${describeStartPlace(input?.target ?? {})}`,
          ...(machines.length > 0 ? ['', 'Machines:', ...machines] : []),
          '',
          'Brief:',
          input?.brief ??
            (typeof toolInput.brief === 'string' ? toolInput.brief.trim() : ''),
        ].join('\n'),
        impactLevel: RiskLevel.HIGH,
        riskLevelReason:
          'Starts a workstream you own whose orchestrator runs agents of its own, possibly on other computers, and keeps running after this session stops.',
        sessionPolicy: options?.sessionPolicy,
      });
    }

    case TOOL_LLM_ID_WEB_SEARCH: {
      const query =
        getBuiltInNetworkToolInputPreview(TOOL_LLM_ID_WEB_SEARCH, toolInput) ??
        'web search';
      return buildImpactBasedExecuteConfirmation({
        summary: `Web Search: ${query}`,
        impactLevel: resolveBuiltInToolImpactLevel(TOOL_LLM_ID_WEB_SEARCH),
        riskLevelReason:
          'Performs an external network request to search the web.',
        sessionPolicy: options?.sessionPolicy,
      });
    }

    case TOOL_LLM_ID_FETCH_URL: {
      const url =
        getBuiltInNetworkToolInputPreview(TOOL_LLM_ID_FETCH_URL, toolInput) ??
        'unknown URL';
      return buildImpactBasedExecuteConfirmation({
        summary: `Fetch URL: ${url}`,
        impactLevel: resolveBuiltInToolImpactLevel(TOOL_LLM_ID_FETCH_URL),
        riskLevelReason:
          'Makes an external network request to fetch URL content.',
        sessionPolicy: options?.sessionPolicy,
      });
    }

    case sendInboxMessageCliTool.llmId: {
      // The user's own copy is the note they asked for. A copy for anyone
      // else leaves the conversation under the user's name, so they see who
      // gets it before it goes, unless their autonomy level runs high-impact
      // actions unprompted. Only a list of names can be shown to name the
      // user alone; anything else is asked about, whatever the executor
      // makes of it.
      const recipients: unknown[] = Array.isArray(toolInput.recipients)
        ? toolInput.recipients
        : [toolInput.recipients];
      const others = recipients
        .map((recipient) =>
          typeof recipient === 'string' ? recipient.trim() : String(recipient)
        )
        .filter(
          (recipient) =>
            recipient.length > 0 &&
            recipient.toLowerCase() !== INBOX_MESSAGE_SELF_RECIPIENT
        );
      if (others.length === 0) return false;
      const title = nonEmptyString(
        typeof toolInput.title === 'string' ? toolInput.title.trim() : undefined
      );
      return buildImpactBasedExecuteConfirmation({
        summary: `Send inbox message${title ? ` "${title}"` : ''} to ${others.join(', ')}`,
        impactLevel: RiskLevel.HIGH,
        riskLevelReason:
          "Delivers a message the agent composed to other people's inboxes, and by email under their preferences.",
        sessionPolicy: options?.sessionPolicy,
      });
    }

    // A native tool without a rule of its own runs without asking.
    default:
      return false;
  }
}

/**
 * The confirmation a call to a tool an MCP server, a connector, or an editor
 * serves takes, decided by the registration rather than the name it holds.
 */
async function confirmNonNativeTool(
  toolName: string,
  toolInput: Record<string, unknown>,
  tool: FactoryTool,
  options?: ShouldConfirmExecutionOptions
): Promise<ShownToolConfirmation | false> {
  const unkeyedImpactLevel = unkeyedToolImpactLevel(toolInput, tool);
  if (unkeyedImpactLevel) {
    if (isWithinAutonomyThreshold(unkeyedImpactLevel, options?.sessionPolicy)) {
      return false;
    }
    // McpTool confirmation type keeps these calls on the same render
    // canon as MCP: the batch prompt shows a tool approval (not a shell
    // command) and the id never enters the Execute permission set that
    // hides completed-call headers after approve. serverName /
    // actualToolName are omitted: they key MCP persistent permissions,
    // which these tools have no server identity for, so omitting them
    // withholds "Always allow" and makes every persistence path a no-op.
    return {
      type: ToolConfirmationType.McpTool,
      toolName,
      impactLevel: unkeyedImpactLevel,
    };
  }

  const parsedMcpToolName = mcpToolNameOf(tool);
  if (parsedMcpToolName) {
    // Determine impact level: named override > URL rule > curated mapping > annotations
    const autonomyOverride = resolveMcpAutonomyOverride(
      parsedMcpToolName.serverName,
      parsedMcpToolName.actualToolName
    );
    const impactLevel =
      autonomyOverride ??
      (await resolveMcpToolImpactLevel(
        parsedMcpToolName,
        options?.mcpInvocation
      ));

    // 1. Check persistent permissions first (cross-session approval)
    try {
      const { getMcpPermissionService } =
        await import('@/services/mcp/McpPermissionService');
      const mcpPermissionService = getMcpPermissionService();
      const currentServerIdentity = await resolveCurrentMcpServerIdentity(
        parsedMcpToolName.serverName
      );

      if (
        mcpPermissionService.isToolPersistentlyApproved(
          parsedMcpToolName.serverName,
          parsedMcpToolName.actualToolName,
          impactLevel,
          currentServerIdentity
        )
      ) {
        logInfo(
          '[shouldConfirmExecution] MCP tool auto-approved via persistent permission',
          {
            // eslint-disable-next-line factory/no-nested-log-metadata -- MCP permission-check context consumed as a unit
            value: {
              serverName: parsedMcpToolName.serverName,
              toolName: parsedMcpToolName.actualToolName,
              impactLevel,
            },
          }
        );
        return false; // Auto-approve based on persistent permission
      }
    } catch (error) {
      logWarn(
        '[shouldConfirmExecution] Error checking MCP persistent permissions',
        {
          error,
          toolName,
        }
      );
      // Fall through to autonomy-based check on error
    }

    // 2. Check autonomy-based approval (session-level)
    if (isWithinAutonomyThreshold(impactLevel, options?.sessionPolicy)) {
      return false;
    }

    // 3. Require confirmation - include server/tool names for "Allow always" option
    return {
      type: ToolConfirmationType.McpTool,
      toolName,
      impactLevel,
      serverName: parsedMcpToolName.serverName,
      actualToolName: parsedMcpToolName.actualToolName,
    };
  }

  // Unknown tools don't need confirmation by default
  return false;
}

/**
 * Check if a tool execution should require user confirmation. `tool` is the
 * registration dispatch resolved for `toolName`, so MCP policy reads the
 * server that will run the call and never re-resolves the name. Connector
 * tools are gated through the process-global registry
 * (`getRegisteredConnectorToolOf`), so their lookup does not depend on the
 * ambient current session.
 *
 * Native rules are keyed by name, so only a native registration reaches them.
 * Another source's tool can hold a native name the session never registered:
 * under airgap there is no native `CreateAutomation`, and an editor tool named
 * `CreateAutomation` would otherwise take that rule instead of the editor's.
 */
export async function shouldConfirmExecution(
  toolName: string,
  toolInput: Record<string, unknown>,
  tool: FactoryTool,
  options?: ShouldConfirmExecutionOptions
): Promise<ShownToolConfirmation | false> {
  if (getSessionService().skipsConfirmations()) {
    return false;
  }

  if (isDroidCommandTool(tool)) {
    // The runner rejects this same parse failure before any side effect.
    const parsed = tool.droidCommand.input.safeParse(toolInput);
    if (!parsed.success) return false;
    const confirmation = tool.droidCommand.confirmation?.(parsed.data);
    if (
      !confirmation ||
      isWithinAutonomyThreshold(
        confirmation.impactLevel,
        options?.sessionPolicy
      )
    ) {
      return false;
    }
    const { approved, ...prompt } = await confirmation.describe();
    const details = toExecuteConfirmation({
      impactLevel: confirmation.impactLevel,
      ...prompt,
    });
    if (approved !== undefined) shownCommandApprovals.set(details, approved);
    return details;
  }

  return tool.source === 'native'
    ? confirmNativeTool(toolName, toolInput, options)
    : confirmNonNativeTool(toolName, toolInput, tool, options);
}
