import { riskLevelToNumber } from '@factory/droid-core/messages/utils';
import { parseRiskLevel } from '@factory/droid-core/tools/utils';
import {
  ToolConfirmationOutcome,
  ToolConfirmationType,
  type ExecuteToolConfirmationDetails,
  type McpToolConfirmationDetails,
  type ScriptToolConfirmationDetails,
  type ToolConfirmationListItem,
  type ToolConfirmationInfo,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  AutonomyLevel,
  AutonomyMode,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';
import { logInfo, logWarn } from '@factory/logging';
import {
  autonomyLevelToModeForAutoApproval,
  autonomyModeToLevelForAutoApproval,
  isAutonomyLevelAllowed,
  isNewSessionOutcome,
} from '@factory/utils';

import { getRequiredAutonomyLevel } from '@/agent/autonomy';
import { shouldConfirmExecution } from '@/agent/shouldConfirmExecution';
import { getThemedColors } from '@/components/chat/themedColors';
import { getSessionController } from '@/controllers/SessionController';
import { isAirgapEnabled } from '@/environment';
import { getI18n } from '@/i18n';
import { getMcpPermissionService } from '@/services/mcp/McpPermissionService';
import { sessionConfigService } from '@/services/SessionConfigService';
import { getSettingsService } from '@/services/SettingsService';
import { parseConnectorToolName } from '@/tools/executors/client/connectors/connector-name';
import { formatAutonomyLevelName } from '@/utils/format';

import type { FactoryTool } from '@factory/droid-core/tools/types';

export function getSystemExitSpecModeMessage(): string {
  return `<system-reminder>\nThe user has approved your implementation plan. Spec mode has been exited and all tools are now enabled. You may proceed with the implementation using any necessary tools including file modifications, executions, and other system-modifying operations.\n</system-reminder>`;
}

export function getSystemExitSpecModeEditMessage(
  specSaveSucceeded = true
): string {
  if (!specSaveSucceeded) {
    return `<system-reminder>\nThe user has manually edited and approved the specification, but it could not be saved. Use the edited specification content from the ExitSpecMode result before proceeding.\n</system-reminder>`;
  }

  return `<system-reminder>\nThe user has manually edited and approved the specification. Make sure to read the updated version before proceeding.\n</system-reminder>`;
}

type ConfirmationOption = ToolConfirmationListItem & {
  selectedColor: string;
  selectedPrefix?: string;
};

function isMcpToolConfirmationInfo(
  tool: ToolConfirmationInfo
): tool is ToolConfirmationInfo & {
  details: Pick<
    McpToolConfirmationDetails,
    'actualToolName' | 'impactLevel' | 'serverName'
  >;
} {
  const details: unknown = tool.details;
  if (
    tool.confirmationType !== ToolConfirmationType.McpTool ||
    typeof details !== 'object' ||
    details === null
  ) {
    return false;
  }
  const record = details as Record<string, unknown>;
  return (
    typeof record.impactLevel === 'string' &&
    (record.actualToolName === undefined ||
      typeof record.actualToolName === 'string') &&
    (record.serverName === undefined || typeof record.serverName === 'string')
  );
}

/**
 * Push autonomy-tiered options into an options array, respecting maxAutonomyLevel.
 */
function pushAutonomyTierOptions(
  options: ConfirmationOption[],
  tiers: {
    level: AutonomyLevel;
    label: string;
    value: ToolConfirmationOutcome;
    dangerColor?: boolean;
  }[],
  maxAutonomyLevel: AutonomyLevel | undefined,
  colors: { highlight: string; highlightDanger: string }
): void {
  for (const tier of tiers) {
    if (isAutonomyLevelAllowed(tier.level, maxAutonomyLevel)) {
      options.push({
        label: tier.label,
        value: tier.value,
        selectedColor: tier.dangerColor
          ? colors.highlightDanger
          : colors.highlight,
      });
    }
  }
}

function getStandardConfirmationOptions({
  toolCount,
  rememberLabel,
  canRaiseAutonomy,
  colors,
}: {
  toolCount: number;
  rememberLabel: string;
  canRaiseAutonomy: boolean;
  colors: { highlight: string; highlightDanger: string };
}): ConfirmationOption[] {
  const t = getI18n().t;
  const options: ConfirmationOption[] = [
    {
      label:
        toolCount === 1
          ? t('common:confirmation.yesAllow')
          : t('common:confirmation.yesAllowAll'),
      value: ToolConfirmationOutcome.ProceedOnce,
      selectedColor: colors.highlight,
    },
  ];

  if (canRaiseAutonomy) {
    options.push({
      label: rememberLabel,
      value: ToolConfirmationOutcome.ProceedAlways,
      selectedColor: colors.highlight,
    });
  }

  options.push({
    label:
      toolCount === 1
        ? t('common:confirmation.noCancel')
        : t('common:confirmation.noCancelAll'),
    value: ToolConfirmationOutcome.Cancel,
    selectedColor: colors.highlightDanger,
    selectedPrefix: '✕ ',
  });

  return options;
}

/**
 * Droid Shield warnings are advisory, so the user may proceed past them. The
 * false-positive option also files a bug report, which needs the Factory
 * backend and is therefore withheld in Airgap Mode.
 */
export function getDroidShieldConfirmationOptions(): ConfirmationOption[] {
  const colors = getThemedColors();
  const t = getI18n().t;
  const options: ConfirmationOption[] = [
    {
      label: t('common:droidShield.proceedAnyway'),
      value: ToolConfirmationOutcome.ProceedOnce,
      selectedColor: colors.highlightDanger,
    },
  ];
  if (!isAirgapEnabled()) {
    options.push({
      label: t('common:droidShield.reportFalsePositive'),
      value: ToolConfirmationOutcome.ProceedReportFalsePositive,
      selectedColor: colors.highlightDanger,
    });
  }
  options.push({
    label: t('common:droidShield.cancel'),
    value: ToolConfirmationOutcome.Cancel,
    selectedColor: colors.highlightDanger,
    selectedPrefix: '✕ ',
  });
  return options;
}

function getManagedMaxAutonomyLevel(): AutonomyLevel | undefined {
  const settingsService = getSettingsService() as {
    getMaxAutonomyLevel?: () => AutonomyLevel | undefined;
  };
  if (typeof settingsService.getMaxAutonomyLevel !== 'function') {
    return undefined;
  }

  return settingsService.getMaxAutonomyLevel();
}

/**
 * Tool confirmation info without selectable options (used as input to generate options)
 */
type ToolConfirmationInfoInput = Omit<ToolConfirmationInfo, 'options'>;

/**
 * Narrow a confirmation to a Script confirmation. Checking `details.type`
 * cannot narrow `details` because `Omit` over the details union collapses it.
 */
export function isScriptConfirmation<T extends ToolConfirmationInfoInput>(
  tool: T
): tool is T & { details: Omit<ScriptToolConfirmationDetails, 'onConfirm'> } {
  return tool.confirmationType === ToolConfirmationType.Script;
}

/**
 * Replace each Script confirmation with the calls it covers, shaped like the
 * confirmations those calls would get if the model made them directly, so
 * approval UIs present both the same way.
 */
export function expandScriptConfirmations<T extends ToolConfirmationInfoInput>(
  tools: T[]
): T[] {
  return tools.flatMap((tool) => {
    if (!isScriptConfirmation(tool)) return [tool];
    return tool.details.calls.map((call, index) => ({
      ...tool,
      toolUseId: `${tool.toolUseId}:${index}`,
      toolName: call.toolName,
      toolInput: call.toolInput,
      confirmationType: call.confirmation.type,
      details: call.confirmation,
    }));
  });
}

export function hasDenylistedExecuteCommand(
  tools: ToolConfirmationInfoInput[]
): boolean {
  return tools.some((tool) => {
    if (isScriptConfirmation(tool)) {
      return tool.details.calls.some((call) => call.alwaysAsk === true);
    }
    if (
      tool.confirmationType !== ToolConfirmationType.Execute ||
      tool.toolName === TOOL_LLM_ID_WEB_SEARCH ||
      tool.toolName === TOOL_LLM_ID_FETCH_URL
    ) {
      return false;
    }
    const details = tool.details as ExecuteToolConfirmationDetails;
    return sessionConfigService.isCommandDenied(details.fullCommand);
  });
}

/**
 * Generate batch confirmation options for multiple tools
 *
 * This function matches the exact logic from getBatchConfirmationOptions
 * in BatchToolConfirmationMessage.tsx to ensure 1:1 parity.
 *
 * @param params - Batch confirmation parameters
 * @param params.hasExitSpecMode - Whether any tool is ExitSpecMode
 * @param params.toolCount - Number of tools requiring confirmation
 * @param params.toolConfirmationInfoInputs - Array of tool confirmation info
 * @returns Array of selectable list items for the confirmation prompt
 */
export function getBatchConfirmationOptions({
  hasExitSpecMode,
  hasDeniedCommands: precomputedHasDeniedCommands,
  toolCount,
  toolConfirmationInfoInputs: tools,
}: {
  hasExitSpecMode: boolean;
  hasDeniedCommands?: boolean;
  toolCount: number;
  toolConfirmationInfoInputs: ToolConfirmationInfoInput[];
}): (ToolConfirmationListItem & {
  selectedColor: string;
  selectedPrefix?: string;
})[] {
  const maxAutonomyLevel = getManagedMaxAutonomyLevel();
  const hasDeniedCommands =
    precomputedHasDeniedCommands ?? hasDenylistedExecuteCommand(tools);
  const colors = getThemedColors();

  if (hasExitSpecMode) {
    const t = getI18n().t;
    const options: ConfirmationOption[] = [
      {
        label: t('common:confirmation.proceedWithImplementation'),
        value: ToolConfirmationOutcome.ProceedOnce,
        selectedColor: colors.highlight,
      },
    ];

    pushAutonomyTierOptions(
      options,
      [
        {
          level: AutonomyLevel.Low,
          label: t('common:confirmation.proceedAllowLow'),
          value: ToolConfirmationOutcome.ProceedAutoRunLow,
        },
        {
          level: AutonomyLevel.Medium,
          label: t('common:confirmation.proceedAllowMedium'),
          value: ToolConfirmationOutcome.ProceedAutoRunMedium,
        },
        {
          level: AutonomyLevel.High,
          label: t('common:confirmation.proceedAllowHigh'),
          value: ToolConfirmationOutcome.ProceedAutoRunHigh,
          dangerColor: true,
        },
      ],
      maxAutonomyLevel,
      colors
    );

    options.push({
      label: t('common:confirmation.proceedInNewSession'),
      value: ToolConfirmationOutcome.ProceedNewSession,
      selectedColor: colors.highlight,
    });
    pushAutonomyTierOptions(
      options,
      [
        {
          level: AutonomyLevel.Low,
          label: t('common:confirmation.proceedInNewSessionLow'),
          value: ToolConfirmationOutcome.ProceedNewSessionLow,
        },
        {
          level: AutonomyLevel.Medium,
          label: t('common:confirmation.proceedInNewSessionMedium'),
          value: ToolConfirmationOutcome.ProceedNewSessionMedium,
        },
        {
          level: AutonomyLevel.High,
          label: t('common:confirmation.proceedInNewSessionHigh'),
          value: ToolConfirmationOutcome.ProceedNewSessionHigh,
          dangerColor: true,
        },
      ],
      maxAutonomyLevel,
      colors
    );

    options.push({
      label: t('common:confirmation.noKeepIterating'),
      value: ToolConfirmationOutcome.Cancel,
      selectedColor: colors.highlightDanger,
      selectedPrefix: '✕ ',
    });

    return options;
  }

  if (
    tools.some(
      (t) => t.confirmationType === ToolConfirmationType.DroidShieldViolation
    )
  ) {
    return getDroidShieldConfirmationOptions();
  }

  // Determine required autonomy level and build the label
  const requiredAutonomyMode = getRequiredAutonomyLevel(
    tools.map((t) => ({ ...t, options: [] }))
  );
  const requiredAutonomyLevel =
    autonomyModeToLevelForAutoApproval(requiredAutonomyMode);
  const isAboveManagedMax = !isAutonomyLevelAllowed(
    requiredAutonomyLevel,
    maxAutonomyLevel
  );
  const effectiveAutonomyMode =
    maxAutonomyLevel && maxAutonomyLevel !== AutonomyLevel.Off
      ? autonomyLevelToModeForAutoApproval(maxAutonomyLevel)
      : requiredAutonomyMode;
  const t = getI18n().t;
  const autonomyLevelName = formatAutonomyLevelName(
    isAboveManagedMax ? effectiveAutonomyMode : requiredAutonomyMode
  );
  const rememberLabel = t('common:confirmation.yesAndAlwaysAllow', {
    level: autonomyLevelName,
  });
  const canRaiseAutonomy =
    maxAutonomyLevel !== AutonomyLevel.Off && !isAboveManagedMax;

  if (hasDeniedCommands) {
    return getStandardConfirmationOptions({
      toolCount,
      rememberLabel,
      canRaiseAutonomy: false,
      colors,
    });
  }

  const mcpTools = tools.filter(isMcpToolConfirmationInfo);
  const singleMcpTool = toolCount === 1 ? mcpTools[0] : undefined;
  const options = getStandardConfirmationOptions({
    toolCount,
    rememberLabel,
    canRaiseAutonomy,
    colors,
  });

  if (singleMcpTool) {
    const isConnector = parseConnectorToolName(singleMcpTool.toolName) !== null;
    if (!isAboveManagedMax && !isConnector) {
      const { actualToolName, serverName } = singleMcpTool.details;
      const persistenceOptions: ConfirmationOption[] = [
        {
          label: `Always allow ${actualToolName ?? singleMcpTool.toolName}`,
          value: ToolConfirmationOutcome.ProceedAlwaysTools,
          selectedColor: colors.highlight,
        },
      ];

      if (serverName) {
        persistenceOptions.push({
          label: `Always allow all "${serverName}" tools`,
          value: ToolConfirmationOutcome.ProceedAlwaysServer,
          selectedColor: colors.highlight,
        });
      }

      options.splice(options.length - 1, 0, ...persistenceOptions);
    }
  }

  return options;
}

/**
 * Check which tools need confirmation for batch execution
 */
export async function getToolConfirmationInfo(
  toolUses: Array<{
    id: string;
    name: string;
    input: Record<string, unknown>;
    /** The registration dispatch resolved for `name`. */
    tool: FactoryTool;
  }>,
  confirmationOptions?: Parameters<typeof shouldConfirmExecution>[3]
): Promise<{
  toolUses: ToolConfirmationInfo[];
  options: ToolConfirmationListItem[];
}> {
  // First pass: collect all tools that need confirmation
  const confirmationInfos: ToolConfirmationInfo[] = [];

  for (const toolUse of toolUses) {
    const confirmationDetails = await shouldConfirmExecution(
      toolUse.name,
      toolUse.input,
      toolUse.tool,
      confirmationOptions
    );

    if (confirmationDetails) {
      confirmationInfos.push({
        toolUseId: toolUse.id,
        toolName: toolUse.name,
        toolInput: toolUse.input,
        confirmationType: confirmationDetails.type,
        details: confirmationDetails,
      });
    }
  }

  // Check if any tools have ExitSpecMode
  const hasExitSpecMode = confirmationInfos.some(
    (info) => info.confirmationType === ToolConfirmationType.ExitSpecMode
  );

  // Generate options once for the entire batch (not per tool)
  const options = getBatchConfirmationOptions({
    hasExitSpecMode,
    toolCount: expandScriptConfirmations(confirmationInfos).length,
    toolConfirmationInfoInputs: confirmationInfos,
  });

  return {
    toolUses: confirmationInfos,
    options,
  };
}

/**
 * Persist an MCP "always allow" decision for any confirmation surface.
 *
 * Connector tools intentionally do not participate: they share the MCP
 * confirmation type but are governed by connector permissions rather than
 * mcp.json.
 */
export async function persistMcpConfirmationOutcome(params: {
  outcome: ToolConfirmationOutcome;
  approvedToolIds: readonly string[];
  toolUses: readonly ToolConfirmationInfo[];
}): Promise<void> {
  if (
    params.outcome !== ToolConfirmationOutcome.ProceedAlwaysTools &&
    params.outcome !== ToolConfirmationOutcome.ProceedAlwaysServer
  ) {
    return;
  }

  try {
    const approvedMcpTools = params.toolUses
      .filter(isMcpToolConfirmationInfo)
      .filter(
        (tool) =>
          params.approvedToolIds.includes(tool.toolUseId) &&
          parseConnectorToolName(tool.toolName) === null
      );
    if (approvedMcpTools.length === 0) {
      return;
    }

    const mcpPermissionService = getMcpPermissionService();
    const { resolveCurrentMcpServerIdentity } =
      await import('@/services/mcp/mcpServerIdentity');

    if (params.outcome === ToolConfirmationOutcome.ProceedAlwaysServer) {
      const serverNames = new Set(
        approvedMcpTools
          .map((tool) => tool.details.serverName)
          .filter((name): name is string => name !== undefined)
      );
      if (serverNames.size !== 1) {
        return;
      }

      const serverName = [...serverNames][0];
      const maxImpactLevel = approvedMcpTools.reduce((max, tool) => {
        const current = tool.details.impactLevel;
        return riskLevelToNumber(parseRiskLevel(current)) >
          riskLevelToNumber(parseRiskLevel(max))
          ? current
          : max;
      }, approvedMcpTools[0].details.impactLevel);
      const serverIdentity = await resolveCurrentMcpServerIdentity(serverName);
      await mcpPermissionService.persistServerPermission(
        serverName,
        parseRiskLevel(maxImpactLevel),
        serverIdentity
      );
      logInfo('[ToolConfirmation] Persisted server-level MCP permission', {
        riskLevel: maxImpactLevel,
        count: approvedMcpTools.length,
      });
      return;
    }

    const identityCache = new Map<string, string | undefined>();
    for (const tool of approvedMcpTools) {
      const { serverName, actualToolName, impactLevel } = tool.details;
      if (!serverName || !actualToolName) {
        continue;
      }
      if (!identityCache.has(serverName)) {
        identityCache.set(
          serverName,
          await resolveCurrentMcpServerIdentity(serverName)
        );
      }
      await mcpPermissionService.persistToolPermission(
        serverName,
        actualToolName,
        parseRiskLevel(impactLevel),
        identityCache.get(serverName)
      );
      logInfo('[ToolConfirmation] Persisted tool-level MCP permission', {
        riskLevel: impactLevel,
      });
    }
  } catch (error) {
    logWarn('[ToolConfirmation] Failed to persist MCP permissions', {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

interface ProcessConfirmationOutcomeParams {
  outcome: ToolConfirmationOutcome;
  tools: ToolConfirmationInfo[];
  approvedToolIds?: string[];
}

/**
 * Process confirmation outcome and apply autonomy mode changes.
 * Pure business logic extracted from handleConfirmation for reuse.
 *
 * @param outcome - The confirmation outcome
 * @param tools - Array of tools being confirmed
 * @param approvedToolIds - Optional array of specific tool IDs approved (for ProceedOnce)
 * @returns Array of approved tool IDs
 */
export function processConfirmationOutcome({
  outcome,
  tools,
  approvedToolIds,
}: ProcessConfirmationOutcomeParams): string[] {
  if (outcome === ToolConfirmationOutcome.Cancel) {
    return [];
  }

  if (
    outcome === ToolConfirmationOutcome.ProceedAlways ||
    outcome === ToolConfirmationOutcome.ProceedAlwaysForExactPath
  ) {
    // Skip autonomy upgrade for sandbox violation prompts — "Allow always"
    // on a sandbox prompt adds the path/domain to the settings allow list
    // instead of upgrading the autonomy mode.
    const isSandboxOnly = tools.every(
      (t) => t.confirmationType === ToolConfirmationType.SandboxViolation
    );
    if (!isSandboxOnly) {
      // Determine the required autonomy level based on tools
      const requiredAutonomyMode = getRequiredAutonomyLevel(tools);
      getSessionController().setAutonomyLevel(
        autonomyModeToLevelForAutoApproval(requiredAutonomyMode)
      );
    }

    return tools.map((tool) => tool.toolUseId);
  }

  if (
    outcome === ToolConfirmationOutcome.ProceedAlwaysTools ||
    outcome === ToolConfirmationOutcome.ProceedAlwaysServer
  ) {
    // MCP persistent permissions - approve all tools
    // Actual persistence will be handled by ToolExecutor after execution
    return tools.map((tool) => tool.toolUseId);
  }

  if (outcome === ToolConfirmationOutcome.ProceedEdit) {
    // Handle edit action for ExitSpecMode
    tools.forEach((toolInfo) => {
      if (toolInfo.confirmationType === ToolConfirmationType.ExitSpecMode) {
        // Exit spec mode when user chooses to edit - default to normal mode
        getSessionController().setAutonomyMode(AutonomyMode.Normal);
      }
    });
    return tools.map((tool) => tool.toolUseId);
  }

  // For ProceedNewSession variants, approve all tools so ExitSpecMode runs and saves the spec.
  // The ToolExecutor will set shouldStopAfterTools so the AgentLoop breaks
  // and the caller (sharedAgentRunner / app.tsx) handles the session transition.
  // The planning session stays in spec mode: the new session is created with
  // its own settings, and a client-started handoff never switches this agent
  // away from the planning session, so leaving spec mode here would let a
  // later turn implement the handed-off plan.
  if (isNewSessionOutcome(outcome)) {
    return tools.map((tool) => tool.toolUseId);
  }

  if (
    [
      ToolConfirmationOutcome.ProceedAutoRunLow,
      ToolConfirmationOutcome.ProceedAutoRunMedium,
      ToolConfirmationOutcome.ProceedAutoRunHigh,
    ].includes(outcome)
  ) {
    let newMode: AutonomyMode = AutonomyMode.AutoLow;
    if (outcome === ToolConfirmationOutcome.ProceedAutoRunLow) {
      newMode = AutonomyMode.AutoLow;
    } else if (outcome === ToolConfirmationOutcome.ProceedAutoRunMedium) {
      newMode = AutonomyMode.AutoMedium;
    } else {
      newMode = AutonomyMode.AutoHigh;
    }

    tools.forEach((toolInfo) => {
      if (toolInfo.confirmationType === ToolConfirmationType.ExitSpecMode) {
        // Exit spec mode with specified mode
        getSessionController().setAutonomyMode(newMode);
      }
    });
    return tools.map((tool) => tool.toolUseId);
  }

  // ProceedOnce - proceed with selected tools (or all if no selection provided)
  const approvedIds = approvedToolIds || tools.map((tool) => tool.toolUseId);
  tools.forEach((toolInfo) => {
    if (
      approvedIds.includes(toolInfo.toolUseId) &&
      toolInfo.confirmationType === ToolConfirmationType.ExitSpecMode
    ) {
      // Exit spec mode when plan is approved - default to normal mode
      getSessionController().setAutonomyMode(AutonomyMode.Normal);
    }
  });
  return approvedIds;
}
