/**
 * Shared autonomy and auto-approval logic used by both TUI and streaming exec runner
 */

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { riskLevelToNumber as impactLevelToNumber } from '@factory/droid-core/messages/utils';
import { parseRiskLevel } from '@factory/droid-core/tools/utils';
import {
  ToolConfirmationType,
  type ToolConfirmationInfo,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  AutonomyLevel,
  AutonomyMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { RiskLevel } from '@factory/droid-sdk-core/protocol/tools';
import { logInfo } from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';
import { autonomyLevelToNumber } from '@factory/utils';
import { assertNever } from '@factory/utils/errors';
import { isReadOnlyShellSearchCommand } from '@factory/utils/shell';

import { ExecuteAuthorizationKind } from '@/agent/enums';
import type {
  ConfirmationSessionPolicy,
  ExecuteAuthorization,
  ExecuteConfirmationBasis,
} from '@/agent/types';
import {
  getExecRuntimeConfig,
  getExecuteShellSearchDialect,
  resolveAutonomyLevelInForce,
} from '@/services/ExecRuntimeConfigService';
import { sessionConfigService } from '@/services/SessionConfigService';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';

function readSessionConfirmationPolicy(): ConfirmationSessionPolicy {
  const sessionService = getSessionService();
  return {
    autonomyLevel: sessionService.getAutonomyLevel(),
    autoApproveFileEdits: sessionService.shouldAutoApproveFileEdits(),
  };
}

/**
 * The session settings a call is judged by: the settings a program captured
 * when it launched, for its calls, otherwise the session's own. The level
 * goes through `resolveAutonomyLevelInForce` and the file-edit approval
 * follows the result, while a launch-time refusal of file-edit approval
 * stays. Captured settings are the session's own
 * (`SessionService.getSessionAutonomyLevel`); a direct call's level has been
 * through the same rule, so for it this changes nothing.
 */
export function resolveConfirmationSessionPolicy(
  captured?: Readonly<ConfirmationSessionPolicy>
): ConfirmationSessionPolicy {
  const source = captured ?? readSessionConfirmationPolicy();
  const autonomyLevel = resolveAutonomyLevelInForce(source.autonomyLevel, {
    bypassesConfirmations: getExecRuntimeConfig().getSkipAllConfirmations(),
    maxAutonomyLevel: getSettingsService().getMaxAutonomyLevel(),
  });
  return {
    autonomyLevel,
    autoApproveFileEdits:
      source.autoApproveFileEdits && autonomyLevel !== AutonomyLevel.Off,
  };
}

/**
 * The impact an approval that outlives its prompt must fit under the autonomy
 * level or managed cap for: a command's, MCP call's or Script's own, with a
 * missing or unrecognized one counted as high; low for anything else, such as
 * a file operation. Keyed by the outer `confirmationType`, which the wire
 * schema does not tie to `details.type`.
 */
export function getConfirmationImpactLevel({
  confirmationType,
  details,
}: Pick<ToolConfirmationInfo, 'confirmationType' | 'details'>): RiskLevel {
  switch (confirmationType) {
    case ToolConfirmationType.Execute:
    case ToolConfirmationType.McpTool:
    case ToolConfirmationType.Script:
      return parseRiskLevel(
        'impactLevel' in details ? details.impactLevel : undefined
      );
    default:
      return RiskLevel.LOW;
  }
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
    const impactLevel = getConfirmationImpactLevel(tool);
    if (impactLevel === RiskLevel.HIGH) return AutonomyMode.AutoHigh;
    if (impactLevel === RiskLevel.MEDIUM) {
      maxRequiredLevel = AutonomyMode.AutoMedium;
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
  if (getSessionService().skipsConfirmations()) {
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
    // The search classifier unwraps `cmd /c` too, and reads its payload
    // as POSIX shell.
    sessionConfigService.isShellWrapperProven(command) &&
    isReadOnlyShellSearchCommand(command, getExecuteShellSearchDialect())
  ) {
    return { kind: 'read-only-search' };
  }
  return { kind: 'risk-level' };
}

/**
 * The session's permission decision for an Execute call, without the
 * confirmation UI: the confirmation basis, with a risk-level basis settled
 * by comparing the call's risk level with the session's autonomy threshold.
 */
export function authorizeExecuteCall(
  command: string,
  riskLevel: unknown,
  sessionPolicy?: Readonly<ConfirmationSessionPolicy>
): ExecuteAuthorization {
  const basis = resolveExecuteConfirmationBasis(command);
  switch (basis.kind) {
    case 'skip-all':
    case 'read-only-search':
      return { kind: ExecuteAuthorizationKind.Run };
    case 'policy': {
      const { policyDecision } = basis;
      switch (policyDecision.decision) {
        case 'block':
          return { kind: ExecuteAuthorizationKind.Block };
        case 'allow':
          return { kind: ExecuteAuthorizationKind.Run };
        case 'ask':
          return { kind: ExecuteAuthorizationKind.PolicyAsk, policyDecision };
        default:
          return assertNever(policyDecision);
      }
    }
    case 'risk-level':
      break;
    default:
      return assertNever(basis);
  }

  // Invalid or missing risk levels count as high.
  const impactLevel = parseRiskLevel(riskLevel);
  try {
    const userThreshold =
      resolveConfirmationSessionPolicy(sessionPolicy).autonomyLevel;
    // Impact levels: none=0, low=1, medium=2, high=3
    // Autonomy levels: Off=0, Low=1, Medium=2, High=3
    if (
      impactLevelToNumber(impactLevel) <= autonomyLevelToNumber(userThreshold)
    ) {
      return { kind: ExecuteAuthorizationKind.Run };
    }
  } catch (error) {
    // On any error, fall through to confirmation. The tool's own input is
    // user-generated content and must not reach telemetry.
    logInfo('[Tool] Execute impact parsing error', { error });
  }
  return { kind: ExecuteAuthorizationKind.OverThreshold, impactLevel };
}
