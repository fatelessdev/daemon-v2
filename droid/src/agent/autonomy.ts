/**
 * Shared autonomy and auto-approval logic used by both TUI and streaming exec runner
 */

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  ToolConfirmationType,
  type ToolConfirmationInfo,
  type ExecuteToolConfirmationDetails,
  type McpToolConfirmationDetails,
  type ScriptToolConfirmationDetails,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  AutonomyLevel,
  AutonomyMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { RiskLevel } from '@factory/droid-sdk-core/protocol/tools';
import { getFlag } from '@factory/runtime/feature-flags';
import { isReadOnlyShellSearchCommand } from '@factory/utils/shell';

import type {
  ConfirmationSessionPolicy,
  ExecuteConfirmationBasis,
} from '@/agent/types';
import {
  getExecRuntimeConfig,
  getExecuteShellSearchDialect,
} from '@/services/ExecRuntimeConfigService';
import { sessionConfigService } from '@/services/SessionConfigService';
import { getSessionService } from '@/services/SessionService';

/** The autonomy level confirmations are checked against. */
export function resolveConfirmationAutonomyLevel(
  sessionPolicy?: ConfirmationSessionPolicy
): AutonomyLevel {
  if (sessionPolicy) {
    return sessionPolicy.isMissionMode
      ? AutonomyLevel.High
      : sessionPolicy.autonomyLevel;
  }
  const sessionService = getSessionService();
  return sessionService.isLegacyMissionMode()
    ? AutonomyLevel.High
    : sessionService.getAutonomyLevel();
}

/**
 * Determine the required autonomy level for a batch of tools.
 * Used to determine what TuiMode is needed to auto-approve all tools in a batch.
 *
 * @param tools - Array of tool confirmation info
 * @returns The minimum TuiMode required to auto-approve all tools
 */
export function getRequiredAutonomyLevel(
  tools: ToolConfirmationInfo[]
): AutonomyMode {
  let maxRequiredLevel = AutonomyMode.AutoLow;

  for (const tool of tools) {
    if (
      tool.confirmationType === ToolConfirmationType.Execute ||
      tool.confirmationType === ToolConfirmationType.McpTool ||
      tool.confirmationType === ToolConfirmationType.Script
    ) {
      const executeDetails = tool.details as
        | ExecuteToolConfirmationDetails
        | McpToolConfirmationDetails
        | ScriptToolConfirmationDetails;
      const impactLevel = executeDetails.impactLevel;

      // Treat undefined/missing impactLevel as high for safety
      if (impactLevel === RiskLevel.HIGH || !impactLevel) {
        return AutonomyMode.AutoHigh; // High impact needs AutoHigh, return immediately
      }
      if (impactLevel === RiskLevel.MEDIUM) {
        maxRequiredLevel = AutonomyMode.AutoMedium; // Medium impact needs at least AutoMedium
      }
      // Only explicitly 'low' impact stays at AutoLow (no change needed)
    } else {
      // File operations (Create, Edit, ApplyPatch) are considered low impact
      // They stay at AutoLow level (no change needed)
    }
  }

  return maxRequiredLevel;
}

/**
 * Decide what Execute's confirmation of `command` turns on: skipped
 * confirmations, then command policy (block > ask > allow, ordered by the
 * evaluator), then a rolled-in read-only search, and only otherwise the
 * model's `riskLevel` against the autonomy level.
 */
export function resolveExecuteConfirmationBasis(
  command: string
): ExecuteConfirmationBasis {
  if (getExecRuntimeConfig().getSkipAllConfirmations()) {
    return { kind: 'skip-all' };
  }
  // One policy decision covers the block/deny/allow lists and, behind the
  // CliRulesEngine flag, the structured rules engine.
  const policyDecision = sessionConfigService.evaluateCommandPolicy(command);
  if (policyDecision.decision !== 'no-match') {
    return { kind: 'policy', policyDecision };
  }
  // Parse with the dialect Execute actually runs: on Windows PowerShell,
  // POSIX-safe spellings such as `\;` can start a new, mutating command.
  if (
    getFlag(FactoryFeatureFlags.RollSearchIntoExecute) &&
    isReadOnlyShellSearchCommand(command, getExecuteShellSearchDialect())
  ) {
    return { kind: 'read-only-search' };
  }
  return { kind: 'risk-level' };
}
