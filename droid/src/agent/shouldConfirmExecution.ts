import fs from 'fs/promises';
import path from 'path';

import picomatch from 'picomatch';

import {
  BUILT_IN_TOOL_AUTONOMY_DEFAULTS,
  type McpServerConfig,
} from '@factory/common/settings';
import { riskLevelToNumber as impactLevelToNumber } from '@factory/droid-core/messages/utils';
import { scriptCliSchema } from '@factory/droid-core/tools/definitions/cli/script';
import { parseRiskLevel } from '@factory/droid-core/tools/utils';
import {
  processApplyPatch,
  splitPatchHunks,
} from '@factory/droid-core/tools/utils/apply-patch';
import { FileOperation } from '@factory/droid-core/tools/utils/enums';
import {
  AutomationTriggerSchema,
  CURRENT_SESSION_REFERENCE,
  ToolConfirmationType,
  type ApplyPatchFileConfirmation,
  type AutomationTrigger,
  type DirectToolConfirmationDetails,
  type ExecuteToolConfirmationDetails,
  type ScriptToolConfirmationCall,
  type ScriptToolConfirmationDetails,
  type ToolConfirmationDetails,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  RiskLevel,
  TOOL_LLM_ID_ARCHIVE_AGENT,
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_INTERRUPT_AGENT,
  TOOL_LLM_ID_LIST_AGENTS,
  TOOL_LLM_ID_RENAME_AGENT,
  TOOL_LLM_ID_SCRIPT,
  TOOL_LLM_ID_SEND_MESSAGE,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';
import { logInfo, logWarn } from '@factory/logging';
import { autonomyLevelToNumber } from '@factory/utils';
import { assertNever } from '@factory/utils/errors';
import { stripShellWrapper } from '@factory/utils/shell';

import {
  resolveConfirmationAutonomyLevel,
  resolveExecuteConfirmationBasis,
} from '@/agent/autonomy';
import { prepareEdit } from '@/agent/file-edit/edit';
import { getDispatchableTool, isToolAllowedInSpecMode } from '@/agent/tools';
import type { ConfirmationSessionPolicy } from '@/agent/types';
import type { McpTool } from '@/mcp/schema';
import { getScriptPermissionBindings } from '@/repl/bindings';
import { findScriptToolCalls } from '@/repl/scriptPermissions';
import type { ScriptToolCallSite } from '@/repl/types';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import {
  describeRequestedVisibility,
  locateExistingAutomation,
} from '@/services/automations/automationService';
import { AUTOMATION_TEMPLATE_PRESETS } from '@/services/automations/constants';
import { ExistingAutomationLocation } from '@/services/automations/enums';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { getMcpService } from '@/services/mcp/McpService';
import { sessionConfigService } from '@/services/SessionConfigService';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getRegisteredConnectorTool } from '@/tools/executors/client/connectors/connector-tool-registry';
import { describeDatasetPublication } from '@/tools/executors/client/evaluations/create-dataset';
import { getContextSavingsPercentage } from '@/utils/contextPercentage';
import { computeLastCallCompactionTokens } from '@/utils/contextUsage';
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
};

function shouldAutoApproveFileEdits(
  sessionPolicy?: ConfirmationSessionPolicy
): boolean {
  return (
    sessionPolicy?.autoApproveFileEdits ??
    getSessionService().shouldAutoApproveFileEdits()
  );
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

const MCP_SERVER_KIND_IMPACT_OVERRIDES: Readonly<
  Record<McpServerKind, Readonly<Record<string, RiskLevel>>>
> = {
  browserAutomation: {
    browser_navigate: RiskLevel.MEDIUM,
    browser_navigate_back: RiskLevel.LOW,
    browser_snapshot: RiskLevel.LOW,
    browser_tabs: RiskLevel.LOW,
    browser_take_screenshot: RiskLevel.LOW,
  },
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
 * The server and tool a resolved MCP registration names. Two servers whose
 * names sanitize alike share an llmId, so the name alone cannot say which
 * server's annotations, overrides and persistent approvals apply; only the
 * registration dispatch resolved can.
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

  return MCP_SERVER_KIND_IMPACT_OVERRIDES[serverKind][
    parsedToolName.actualToolName
  ];
}

const UNGUARDED_EXTGLOB_OPTIONS: picomatch.PicomatchOptions & {
  maxExtglobRecursion: false;
} = { maxExtglobRecursion: false };

// picomatch >= 4.0.4 rewrites ReDoS-prone nested extglobs such as
// `+(*(a)|*(b))`, sometimes into a literal that no longer matches what the
// rule's author meant. Such a rule would silently stop matching and let a
// later, more permissive rule apply, so it must fail closed instead.
function isRewrittenForExtglobSafety(pattern: string): boolean {
  return (
    picomatch.makeRe(pattern).source !==
    picomatch.makeRe(pattern, UNGUARDED_EXTGLOB_OPTIONS).source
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
      if (isRewrittenForExtglobSafety(urlPattern)) {
        logWarn(
          'MCP autonomy URL override pattern uses a nested extglob that cannot be matched safely; treating it as high impact'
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
  parsedToolName: ParsedMcpToolName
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
    const seeded = mcpService.isServerSeeded(serverName);
    const impact = annotatedMcpToolImpactLevel(
      await mcpService.getTool(serverName, actualToolName),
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
      toolName: `${parsedToolName.serverName}___${parsedToolName.actualToolName}`,
      error,
    });
  }

  return RiskLevel.HIGH;
}

function isWithinAutonomyThreshold(
  impactLevel: RiskLevel,
  sessionPolicy?: ConfirmationSessionPolicy
): boolean {
  try {
    const userThreshold = resolveConfirmationAutonomyLevel(sessionPolicy);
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
}): ExecuteToolConfirmationDetails {
  return {
    type: ToolConfirmationType.Execute,
    fullCommand: params.summary,
    command: params.summary,
    extractedCommands: [],
    impactLevel: params.impactLevel,
    riskLevelReason: params.riskLevelReason,
    onConfirm: async () => {},
  };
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
}): ExecuteToolConfirmationDetails | false {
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
}): Promise<ExecuteToolConfirmationDetails | false> {
  if (isWithinAutonomyThreshold(params.impactLevel, params.sessionPolicy)) {
    return false;
  }
  const noun = await describeExistingAutomation(params.toolInput);
  return toExecuteConfirmation({
    impactLevel: params.impactLevel,
    ...params.describe(noun),
  });
}

/** A Script call site that needs approval under the given session policy. */
type ScriptCallSiteConfirmation = {
  site: ScriptToolCallSite;
  input: Record<string, unknown>;
  confirmation: DirectToolConfirmationDetails;
  /** Literal command that matched an always-ask rule */
  alwaysAskCommand?: string;
};

/**
 * The input key naming what a call writes or runs. A call without a string
 * target is never approved upfront; runtime input validation rejects it.
 */
const SCRIPT_APPROVAL_TARGET_INPUT: Readonly<Record<string, string>> = {
  Create: 'file_path',
  Edit: 'file_path',
  ApplyPatch: 'input',
  [TOOL_LLM_ID_EXECUTE]: 'command',
};

async function confirmScriptCallSite(
  site: ScriptToolCallSite,
  options?: ShouldConfirmExecutionOptions
): Promise<ScriptCallSiteConfirmation | undefined> {
  // A call whose input is not fully static is left to its per-call prompt,
  // which shows and classifies the real input.
  if (site.input.opaque || site.input.dynamicKeys.length > 0) return undefined;
  const input = site.input.values;
  // Spec Mode rejects this call at runtime without a prompt, as it does a
  // direct call.
  if (!isToolAllowedInSpecMode(site.toolName, input)) return undefined;
  const target = SCRIPT_APPROVAL_TARGET_INPUT[site.toolName];
  if (target !== undefined && typeof input[target] !== 'string') {
    return undefined;
  }
  // A site whose name resolves to nothing needs no upfront approval: the
  // nested call's own admission refuses it when the program reaches it.
  const tool = getDispatchableTool(site.toolName, undefined);
  if (!tool) return undefined;
  const isExecute = site.toolName === TOOL_LLM_ID_EXECUTE;
  const command = typeof input.command === 'string' ? input.command : undefined;
  // eslint-disable-next-line no-use-before-define -- call sites reuse the direct-call policy, which routes Script back here
  const confirmation = await shouldConfirmExecution(
    site.toolName,
    input,
    tool,
    options
  );
  if (!confirmation || confirmation.type === ToolConfirmationType.Script) {
    return undefined;
  }
  const alwaysAsk =
    isExecute &&
    command !== undefined &&
    sessionConfigService.evaluateCommandPolicy(command).decision === 'ask';
  return {
    site,
    input,
    confirmation,
    ...(alwaysAsk ? { alwaysAskCommand: command } : {}),
  };
}

/**
 * Classify every direct nested call in a Script with the same policy as a
 * direct call, and return the ones that need approval. Returns `undefined`
 * when the Script cannot be analyzed; its nested calls then keep per-call
 * confirmation at runtime.
 */
async function getScriptCallSiteConfirmations(
  toolInput: Record<string, unknown>,
  options?: ShouldConfirmExecutionOptions
): Promise<ScriptCallSiteConfirmation[] | undefined> {
  const parsed = scriptCliSchema.safeParse(toolInput);
  const sessionId = getSessionService().getCurrentSessionId();
  if (!parsed.success || !sessionId) return undefined;
  const sites = findScriptToolCalls(
    parsed.data.script,
    await getScriptPermissionBindings(sessionId),
    parsed.data.inputs
  );
  if (!sites) return undefined;
  const confirmations: ScriptCallSiteConfirmation[] = [];
  for (const site of sites) {
    const confirmation = await confirmScriptCallSite(site, options);
    if (confirmation) confirmations.push(confirmation);
  }
  return confirmations;
}

function scriptCallImpactLevel(
  details: ToolConfirmationDetails
): string | undefined {
  return details.type === ToolConfirmationType.Execute ||
    details.type === ToolConfirmationType.McpTool
    ? details.impactLevel
    : undefined;
}

async function buildScriptConfirmation(
  toolInput: Record<string, unknown>,
  options?: ShouldConfirmExecutionOptions
): Promise<ScriptToolConfirmationDetails | false> {
  const confirmations = await getScriptCallSiteConfirmations(
    toolInput,
    options
  );
  if (!confirmations?.length) return false;
  const calls = confirmations.map(
    ({
      alwaysAskCommand,
      confirmation,
      input,
      site,
    }): ScriptToolConfirmationCall => ({
      toolName: site.toolName,
      line: site.line,
      column: site.column,
      toolInput: input,
      confirmation,
      ...(alwaysAskCommand ? { alwaysAsk: true } : {}),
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
    onConfirm: async () => {},
  };
}

/**
 * Check if a tool execution should require user confirmation. `tool` is the
 * registration dispatch resolved for `toolName`, so MCP policy reads the
 * server that will run the call and never re-resolves the name. Connector
 * tools are gated through the process-global registry
 * (`getRegisteredConnectorTool`), so their lookup does not depend on the
 * ambient current session.
 */
export async function shouldConfirmExecution(
  toolName: string,
  toolInput: Record<string, unknown>,
  tool: FactoryTool,
  options?: ShouldConfirmExecutionOptions
): Promise<ToolConfirmationDetails | false> {
  // Global bypass for exec-mode unsafe flag
  if (getExecRuntimeConfig().getSkipAllConfirmations()) {
    return false;
  }

  switch (toolName) {
    case 'Read':
    case 'LS':
      // Reading operations don't need confirmation
      return false;

    case 'Create': {
      const filePath =
        typeof toolInput.file_path === 'string' ? toolInput.file_path : '';

      // Check if we're in any auto mode or Mission mode - auto-accept file edits
      if (shouldAutoApproveFileEdits(options?.sessionPolicy)) {
        return false;
      }

      // For create operations, we know the old content is empty and new content is provided
      const newContent =
        typeof toolInput.content === 'string' ? toolInput.content : '';
      const fileName = filePath.split('/').pop() || 'file';

      logInfo('Returning create confirmation details', {
        path: filePath,
      });

      return {
        type: ToolConfirmationType.Create,
        filePath,
        fileName,
        content: newContent,
        onConfirm: async () => {}, // Will be set by the hook
      };
    }

    case 'Edit': {
      const filePath =
        typeof toolInput.file_path === 'string' ? toolInput.file_path : '';

      // Check if we're in any auto mode or Mission mode - auto-accept file edits
      if (shouldAutoApproveFileEdits(options?.sessionPolicy)) {
        return false;
      }

      // Try to compute the new content for diff display
      let oldContent: string | undefined;
      let newContent: string | undefined;

      try {
        const prepared = await prepareEdit({
          filePath,
          oldStr: toolInput.old_str as string,
          newStr: toolInput.new_str as string,
          changeAll: toolInput.change_all as boolean | undefined,
        });
        oldContent = prepared.oldContent;

        // If validation failed, still show confirmation (without diff preview)
        if (prepared.success) {
          newContent = prepared.newContent;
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

      return {
        type: ToolConfirmationType.Edit,
        filePath,
        fileName: filePath ? path.basename(filePath) : 'file',
        oldContent,
        newContent,
        onConfirm: async () => {}, // Will be set by the hook
      };
    }

    case 'Execute': {
      const command = toolInput.command as string;
      const strippedCommand = stripShellWrapper(command);

      const basis = resolveExecuteConfirmationBasis(command);
      switch (basis.kind) {
        case 'skip-all':
        case 'read-only-search':
          return false;
        case 'policy': {
          const { policyDecision } = basis;
          // Blocked (hard-denylisted) commands can never run and can never be
          // approved, so skip the prompt; the execution layer hard-blocks the
          // command and returns an error to the agent. Explicitly allowed
          // commands (allowlist or an allow rule) run without confirmation.
          if (policyDecision.decision !== 'ask') {
            return false;
          }
          const extractedCommands =
            sessionConfigService.getExtractedCommands(strippedCommand);
          return {
            type: ToolConfirmationType.Execute,
            fullCommand: strippedCommand,
            command: extractedCommands.join(', '),
            extractedCommands,
            impactLevel: RiskLevel.HIGH, // Denylisted commands are always high impact
            riskLevelReason:
              policyDecision.source === 'legacy-denylist'
                ? `Matched deny-list entry "${policyDecision.pattern}". Deny-listed commands always require manual approval.`
                : policyDecision.source === 'runtime-safeguard'
                  ? `Built-in safety: ${policyDecision.safeguardId}`
                  : `Rule: ${policyDecision.ruleId}`,
            onConfirm: async () => {},
          };
        }
        case 'risk-level':
          break;
        default:
          return assertNever(basis);
      }

      const toolProvidedRiskReason =
        typeof toolInput.riskLevelReason === 'string' &&
        toolInput.riskLevelReason.trim().length > 0
          ? toolInput.riskLevelReason.trim()
          : undefined;

      const extractedCommands =
        sessionConfigService.getExtractedCommands(strippedCommand);

      // Impact-based confirmation: compare tool-provided impact vs global threshold
      // Parse riskLevel - defaults to HIGH for invalid/missing values
      const effectiveImpact = parseRiskLevel(toolInput.riskLevel);

      try {
        // Mission mode uses High autonomy level for command permissions
        const userThreshold = resolveConfirmationAutonomyLevel(
          options?.sessionPolicy
        );

        const impactNumber = impactLevelToNumber(effectiveImpact);
        const thresholdNumber = autonomyLevelToNumber(userThreshold);
        // Command should auto-accept when impact is LESS THAN OR EQUAL to threshold
        // Impact levels: none=0, low=1, medium=2, high=3
        // Autonomy levels: Off=0, Low=1, Medium=2, High=3
        // If impact <= threshold, we auto-accept
        const shouldAutoAccept = impactNumber <= thresholdNumber;

        if (shouldAutoAccept) {
          // Impact is within acceptable threshold → auto-run, no confirmation
          return false;
        }
      } catch (error) {
        // On any error, fall through to confirmation. The tool's own input is
        // user-generated content and must not reach telemetry.
        logInfo('Impact parsing error', { error });
      }

      return {
        type: ToolConfirmationType.Execute,
        fullCommand: strippedCommand,
        command: extractedCommands.join(', '),
        extractedCommands,
        impactLevel: effectiveImpact,
        riskLevelReason: toolProvidedRiskReason,
        onConfirm: async () => {},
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
      const lastCallTokenUsage = getSessionService().getLastCallTokenUsage();
      const contextSavingsPercent = await getContextSavingsPercentage(
        lastCallTokenUsage
          ? computeLastCallCompactionTokens(lastCallTokenUsage)
          : null,
        plan
      );

      return {
        type: ToolConfirmationType.ExitSpecMode,
        plan,
        title,
        contextSavingsPercent,
        supportsClientStartedHandoff: true,
        onConfirm: async () => {}, // Will be set by the hook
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
        onConfirm: async () => {}, // Will be set by the hook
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
    case 'ProposeWorkstream':
      // AskUser and ProposeWorkstream execute directly - the executor waits for user input via requestAskUserAnswers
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
          onConfirm: async () => {},
        };
      }

      const resolvePatchPath = (patchPath: string): string =>
        path.resolve(getAgentWorkingDirectory(), patchPath);

      const files: ApplyPatchFileConfirmation[] = hunks.map((hunk) => ({
        filePath: resolvePatchPath(hunk.filePath),
        fileName: path.basename(hunk.filePath),
        operation: hunk.operation,
        ...(hunk.moveTo ? { moveTo: resolvePatchPath(hunk.moveTo) } : {}),
      }));

      // Compute per-file old/new content for diff display by chaining hunks
      // through an in-memory view, mirroring the executor's sequential
      // semantics: each hunk previews against the content its predecessors
      // produced. Preview is best-effort; a hunk that fails to compute just
      // renders without a diff.
      const simulatedContent = new Map<string, string>();
      const simulatedDeleted = new Set<string>();
      for (const [index, hunk] of hunks.entries()) {
        try {
          const file = files[index]!;
          const sourceKey = file.filePath;

          let originalContent: string | undefined;
          if (hunk.operation !== FileOperation.Create) {
            if (simulatedDeleted.has(sourceKey)) {
              continue;
            }
            originalContent =
              simulatedContent.get(sourceKey) ??
              (await fs.readFile(sourceKey, 'utf-8'));
          }

          const patchResult = processApplyPatch({
            patchText: hunk.hunkText,
            fileContentRecord:
              originalContent !== undefined
                ? { [hunk.filePath]: originalContent }
                : {},
            includeDiff: false,
          });
          if (!patchResult.success) {
            continue;
          }
          const fileResult = patchResult.files[0]!;

          file.oldContent = originalContent ?? '';
          if (fileResult.operation === FileOperation.Delete) {
            file.newContent = '';
            simulatedContent.delete(sourceKey);
            simulatedDeleted.add(sourceKey);
            continue;
          }
          file.newContent = fileResult.content;
          const targetKey = file.moveTo ?? sourceKey;
          if (targetKey !== sourceKey) {
            simulatedContent.delete(sourceKey);
            simulatedDeleted.add(sourceKey);
          }
          simulatedContent.set(targetKey, fileResult.content ?? '');
          simulatedDeleted.delete(targetKey);
        } catch (error) {
          logInfo('Error computing diff for ApplyPatch confirmation', {
            error,
          });
          // If we can't compute this file's diff, continue without it
        }
      }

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
        onConfirm: async () => {},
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
      const runAsLabel = runAsServiceAccountName
        ? `"${runAsServiceAccountName}"`
        : runAsServiceAccountId;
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
        const target =
          typeof toolInput.computerName === 'string'
            ? `computer "${toolInput.computerName}"`
            : typeof toolInput.computerId === 'string'
              ? `computer ${toolInput.computerId}`
              : typeof toolInput.executionTemplateName === 'string'
                ? `a fresh computer from environment "${toolInput.executionTemplateName}"`
                : typeof toolInput.executionTemplateId === 'string'
                  ? `a fresh computer from environment ${toolInput.executionTemplateId}`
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
          summary: `Create ${kind} "${name}" running as service account ${runAsLabel} on ${target}${slackTrigger}${startsNext}${runsNow}. ${visibility}`,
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

    case 'CreateDataset': {
      if (
        toolInput.phase !== 'publish' ||
        typeof toolInput.reviewId !== 'string'
      )
        return false;
      return buildImpactBasedExecuteConfirmation({
        summary: await describeDatasetPublication(toolInput.reviewId),
        impactLevel: RiskLevel.HIGH,
        riskLevelReason: 'Uploads and publishes an immutable dataset version.',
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

    case 'CreateEvalRun': {
      const field = (key: string) => {
        const value = toolInput[key];
        return typeof value === 'string' ? value : undefined;
      };
      const tasks = Array.isArray(toolInput.tasks)
        ? `${toolInput.tasks.length} tasks`
        : 'all tasks';
      const effort = field('reasoningEffort');
      const flags =
        Array.isArray(toolInput.droidCliFlags) && toolInput.droidCliFlags.length
          ? ` · flags: ${toolInput.droidCliFlags.join(' ')}`
          : '';
      const recording =
        toolInput.recordRequests === false ? ' · request recording off' : '';
      return buildImpactBasedExecuteConfirmation({
        summary: `Submit paid evaluation run: ${field('dataset') ?? 'dataset'} · ${field('model') ?? 'model'}${effort ? ` (${effort})` : ''} · ${tasks}${flags}${recording}`,
        impactLevel: RiskLevel.HIGH,
        riskLevelReason:
          'Starts a paid evaluation run that executes the agent on every selected task.',
        sessionPolicy: options?.sessionPolicy,
      });
    }

    case 'SaveEvalPreset': {
      const name =
        typeof toolInput.name === 'string' ? `"${toolInput.name}"` : 'preset';
      const dataset =
        typeof toolInput.dataset === 'string' ? toolInput.dataset : 'dataset';
      const tasks = Array.isArray(toolInput.taskNames)
        ? `${toolInput.taskNames.length} tasks`
        : 'all tasks';
      // A replace stores exactly these, so empty lists and absent notes are
      // named to show that the call clears them.
      const list = (value: unknown, separator: string) =>
        Array.isArray(value) && value.length ? value.join(separator) : 'none';
      // The TUI shortens a long summary from the middle, so notes are sized
      // rather than excerpted to keep name, dataset, tasks, skills and flags
      // readable. Approval text has no i18n; en-US fixes the thousands
      // separator to match the editor's "10,000-character limit" copy.
      const notes =
        typeof toolInput.notes === 'string'
          ? `${toolInput.notes.trim().length.toLocaleString('en-US')} chars`
          : 'none';
      const action =
        typeof toolInput.presetId === 'string'
          ? `Replace organization evaluation preset ${toolInput.presetId} with`
          : 'Create organization evaluation preset';
      return buildImpactBasedExecuteConfirmation({
        summary: `${action} ${name}: ${dataset} · ${tasks} · skills: ${list(toolInput.skills, ', ')} · flags: ${list(toolInput.droidCliFlags, ' ')} · notes: ${notes}`,
        impactLevel: RiskLevel.MEDIUM,
        riskLevelReason:
          'Writes an evaluation preset that everyone in the organization can see and run.',
        sessionPolicy: options?.sessionPolicy,
      });
    }

    // Reading the agent list and exchanging messages between mission
    // sessions is the mission's normal traffic; interrupting an agent only
    // ends its current turn, and renaming or archiving one only changes how
    // it is listed; an archived agent is restored by the next message.
    case TOOL_LLM_ID_LIST_AGENTS:
    case TOOL_LLM_ID_SEND_MESSAGE:
    case TOOL_LLM_ID_INTERRUPT_AGENT:
    case TOOL_LLM_ID_RENAME_AGENT:
    case TOOL_LLM_ID_ARCHIVE_AGENT:
      return false;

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

    default: {
      const connectorTool = getRegisteredConnectorTool(toolName);
      if (connectorTool) {
        const impactLevel =
          connectorTool.readOnly === true ? RiskLevel.LOW : RiskLevel.HIGH;

        try {
          const userThreshold = resolveConfirmationAutonomyLevel(
            options?.sessionPolicy
          );
          if (
            impactLevelToNumber(impactLevel) <=
            autonomyLevelToNumber(userThreshold)
          ) {
            return false;
          }
        } catch (error) {
          logInfo('Connector tool autonomy check error', { error, toolName });
        }

        // McpTool confirmation type keeps connector calls on the same render
        // canon as MCP: the batch prompt shows a tool approval (not a shell
        // command) and the id never enters the Execute permission set that
        // hides completed-call headers after approve. serverName /
        // actualToolName are intentionally omitted: they exist to key MCP
        // persistent permissions, and connectors have no permission store, so
        // omitting them makes every persistence path a natural no-op.
        return {
          type: ToolConfirmationType.McpTool,
          toolName,
          impactLevel,
          onConfirm: async () => {},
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
          (await resolveMcpToolImpactLevel(parsedMcpToolName));

        // 1. Check persistent permissions first (cross-session approval)
        try {
          const { getMcpPermissionService } =
            await import('@/services/mcp/McpPermissionService');
          const { resolveCurrentMcpServerIdentity } =
            await import('@/services/mcp/mcpServerIdentity');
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
        try {
          const impactNumber = impactLevelToNumber(impactLevel);
          // Mission mode uses High autonomy level for MCP tool permissions
          const userThreshold = resolveConfirmationAutonomyLevel(
            options?.sessionPolicy
          );
          const thresholdNumber = autonomyLevelToNumber(userThreshold);
          // If impact <= threshold, we auto-accept
          if (impactNumber <= thresholdNumber) {
            return false;
          }
        } catch (error) {
          logInfo('MCP tool autonomy check error', { error, toolName });
        }

        // 3. Require confirmation - include server/tool names for "Allow always" option
        return {
          type: ToolConfirmationType.McpTool,
          toolName,
          impactLevel,
          serverName: parsedMcpToolName.serverName,
          actualToolName: parsedMcpToolName.actualToolName,
          onConfirm: async () => {},
        };
      }

      // Unknown tools don't need confirmation by default
      return false;
    }
  }
}
