import { DroidShieldAction } from '@factory/common/droid-shield';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  ToolConfirmationOutcome,
  ToolConfirmationType,
  type DroidShieldViolationConfirmationDetails,
  type ToolConfirmationInfo,
} from '@factory/droid-sdk-core/protocol/droid';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFlag } from '@factory/runtime/feature-flags';
import { scrubSecrets } from '@factory/utils/secretScrubber';

import { getDroidShieldConfirmationOptions } from '@/agent/tool-confirmation';
import { classifyDroidShieldContexts } from '@/api/droidShield';
import { untilAborted } from '@/sandbox/sandboxGuard';
import { SECRET_SCANNER_MAX_BUFFER } from '@/tools/executors/client/shell/constants';
import { ScanUnavailableError } from '@/tools/executors/client/shell/errors';
import { scanGitCommandForSecretContexts } from '@/tools/executors/client/shell/secret-scanner';
import type {
  FailedGitExec,
  HookVerdict,
  ScopedGitCommand,
} from '@/tools/executors/client/shell/types';
import type { CliClientSpecificToolDependencies } from '@/tools/types';

import type { DroidShieldClassifyResult } from '@factory/common/droid-shield';
import type {
  SecretFinding,
  SecretScanContext,
  SecretScanWithContextsResult,
} from '@factory/utils/secretScrubber/types';

interface CliHookOptions {
  fullCommand: string;
  toolCallId: string;
  sessionId?: string;
  requestPermissionFn?: CliClientSpecificToolDependencies['requestPermissionFn'];
}

// The deadline covers both waiting on Git and scanning what it returns. When
// Git took less than half of it, the amount of content is what ran it out.
function scanUsedDeadline(exec: FailedGitExec | undefined): boolean {
  return exec?.waitedMs !== undefined && exec.waitedMs < exec.timeoutMs / 2;
}

// The scanner counts decoded characters, which are not bytes for non-ASCII
// content, so the amount is reported in the unit it was measured in.
function millionCharacters(characters = 0): string {
  return `${Math.max(1, Math.round(characters / 1_000_000))} million characters`;
}

function scanUnavailableGuidance(
  error: ScanUnavailableError
): [headline: string, remedy: string] {
  switch (error.reason) {
    case 'maxBuffer':
      return [
        `Droid-Shield could not scan a diff this large: ${error.message}`,
        'Split the change into smaller commits so the diff fits the scanner',
      ];
    case 'gitFailure':
      return [
        `Droid-Shield could not read the Git content to scan: ${error.message}`,
        'Check that the repository, branch and remote exist and are readable',
      ];
    case 'gitTimeout':
      return [
        `Droid-Shield ran out of time while scanning Git content: ${error.message}`,
        scanUsedDeadline(error.exec)
          ? `Git was fast, but the ${millionCharacters(error.exec?.outputLength)} it returned were too much to scan in that time, so a retry will run out of time again. Split the change into smaller commits or pushes, or leave large generated files out of it`
          : 'Retry when Git history reads are faster; the scanner has its own time limit, independent of the Execute command timeout',
      ];
    default: {
      const exhaustiveReason: never = error.reason;
      return exhaustiveReason;
    }
  }
}

/**
 * The one place a failed Git execution is reported: where the scan is
 * declared unavailable. Reads the scanner tolerates (line remaps,
 * base-material probes) never reach it.
 */
function reportScanUnavailable({ reason, exec }: ScanUnavailableError): void {
  if (!exec) return;
  switch (reason) {
    case 'maxBuffer':
      logWarn('Secret scanner git exec exceeded maxBuffer; failing closed', {
        command: exec.command,
        size: SECRET_SCANNER_MAX_BUFFER,
      });
      return;
    case 'gitTimeout':
      logWarn('Secret scanner git exec timed out; failing closed', {
        command: exec.command,
        reason: 'git_timeout',
        stage: exec.command === 'log' ? 'history_read' : 'git_read',
        durationMs: exec.durationMs,
        timeout: exec.timeoutMs,
        // Shared fields, not new ones: Axiom caps dataset fields. A small
        // `delay` (time waiting on Git) means the scan used up the deadline.
        length: exec.outputLength,
        delay: exec.waitedMs,
        state: scanUsedDeadline(exec) ? 'scan_slow' : 'git_slow',
      });
      return;
    case 'gitFailure':
      logWarn('Secret scanner git exec failed', {
        command: exec.command,
        reason: 'git_failure',
        code: exec.code,
        signal: exec.signal,
        // The shared `state` field, not a new one: Axiom caps dataset fields.
        state: exec.failureClass,
      });
      return;
    default: {
      const exhaustiveReason: never = reason;
      return exhaustiveReason;
    }
  }
}

function formatLocation(entry: { file?: string; line?: number }): string {
  return entry.file ? `${entry.file}:${entry.line ?? '?'}` : 'unknown';
}

type ClassifiedContext = SecretScanContext & {
  result: DroidShieldClassifyResult;
};

function withResults(
  contexts: SecretScanContext[],
  resultsById: ReadonlyMap<string, DroidShieldClassifyResult>
): ClassifiedContext[] {
  return contexts.flatMap((context) => {
    const result = resultsById.get(context.id);
    return result ? [{ ...context, result }] : [];
  });
}

/**
 * The scan outcome after classifier review. `blocking` findings are hard
 * blocks the user cannot override. `riskWarnings` and `downgradeReviews`
 * are learned-classifier outcomes; when nothing is blocking they are the
 * only thing standing in the way, and the user may proceed past them.
 */
interface ShieldVerdict {
  blocking: SecretFinding[];
  riskWarnings: ClassifiedContext[];
  downgradeReviews: ClassifiedContext[];
}

function judge(
  scan: SecretScanWithContextsResult,
  results: DroidShieldClassifyResult[]
): ShieldVerdict {
  const resultsById = new Map(results.map((result) => [result.id, result]));
  return {
    blocking: scan.findings.filter(
      (finding) =>
        resultsById.get(finding.contextId ?? '')?.action !==
        DroidShieldAction.Warn
    ),
    riskWarnings: withResults(scan.riskContexts, resultsById).filter(
      ({ result }) => result.action === DroidShieldAction.Warn
    ),
    downgradeReviews: withResults(scan.downgradeContexts, resultsById).filter(
      ({ result }) => result.reason
    ),
  };
}

// Rule ids and verdicts are fixed vocabularies, never content.
function countFindingsByRule(
  findings: SecretFinding[],
  blocking: SecretFinding[]
): Record<string, number> {
  const blocked = new Set(blocking);
  const counts: Record<string, number> = {};
  for (const finding of findings) {
    const key = `${finding.ruleId}:${blocked.has(finding) ? 'block' : 'warn'}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function formatWarnings({ riskWarnings, downgradeReviews }: ShieldVerdict) {
  let message = '';
  if (downgradeReviews.length > 0) {
    const lines = downgradeReviews.slice(0, 5).map(({ result, ...context }) => {
      const outcome =
        result.action === DroidShieldAction.Warn
          ? 'downgraded to warning'
          : 'kept blocking';
      return `  - ${formatLocation(context)} (${outcome}): ${result.reason}`;
    });
    message += `\nDroid-Shield reviewed deterministic finding(s):\n${lines.join('\n')}\n`;
  }
  if (riskWarnings.length > 0) {
    const lines = riskWarnings
      .slice(0, 5)
      .map(
        ({ result, ...context }) =>
          `  - ${formatLocation(context)}: ${result.reason ?? 'learned classifier flagged a possible missed secret'}`
      );
    message += `\nDroid-Shield learned classifier warning(s):\n${lines.join('\n')}\n`;
  }
  return message;
}

// Every location the warning sections reference must appear here too, so the
// user reviews all of them.
function getAffectedFiles(verdict: ShieldVerdict): string[] {
  return [
    ...new Set(
      [
        ...verdict.blocking,
        ...verdict.downgradeReviews,
        ...verdict.riskWarnings,
      ]
        .map((entry) => entry.file)
        .filter((file): file is string => Boolean(file))
    ),
  ];
}

function formatBlockMessage(verdict: ShieldVerdict, affectedFiles: string[]) {
  const fileList =
    affectedFiles.length > 0
      ? affectedFiles.map((f) => `  - ${f}`).join('\n')
      : '  - uncommitted changes';
  const detectedPatterns = verdict.blocking
    .slice(0, 3)
    .map((f) => {
      const snippet =
        f.snippet.length > 50 ? `${f.snippet.substring(0, 50)}...` : f.snippet;
      return `  - ${formatLocation(f)}: ${scrubSecrets(snippet)}`;
    })
    .join('\n');
  return `Droid-Shield detected potential secrets in ${verdict.blocking.length} location(s):

Files affected:
${fileList}

Detected patterns:
${detectedPatterns}
${formatWarnings(verdict)}
`;
}

const HARD_BLOCK_INSTRUCTIONS = `STOP: Do NOT retry this command against the same changes or attempt to work around this check.
Tell the user that Droid-Shield detected potential secrets and show them the affected files listed above.
If the user explicitly asks you to fix the flagged files, edit them as instructed (for example, replace test or example secrets with placeholder values), then retry the command so Droid-Shield scans the updated changes.
The user can also:
1. Replace secrets with placeholder values themselves (e.g. YOUR_API_KEY_HERE, changeme, xxxxxxxx)
2. Run the commit/push themselves outside of Droid if these are false positives
3. Disable Droid Shield via /settings (not recommended)`;

const CANCELLED_INSTRUCTIONS = `Droid-Shield stopped this commit or push, so Git did not complete it.
Tell the user that Droid-Shield could not verify this change is safe and show them the details above. The user can:
1. Approve the Droid-Shield confirmation prompt after reviewing the warning
2. Replace secrets with placeholder values (e.g. YOUR_API_KEY_HERE, changeme, xxxxxxxx)
3. Run the commit/push themselves outside of Droid
4. Disable Droid Shield via /settings (not recommended)`;

async function requestDroidShieldApproval({
  options,
  message,
  warningCount,
  signal,
}: {
  options: CliHookOptions;
  message: string;
  warningCount: number;
  signal: AbortSignal;
}): Promise<boolean> {
  const { requestPermissionFn, fullCommand, toolCallId } = options;
  if (!requestPermissionFn) {
    return false;
  }

  const toolUseId = toolCallId
    ? `droid-shield-${toolCallId}`
    : 'droid-shield-git-secret-scan';
  const details: Omit<DroidShieldViolationConfirmationDetails, 'onConfirm'> = {
    type: ToolConfirmationType.DroidShieldViolation,
    command: fullCommand,
    reason: message,
  };
  const toolUse: ToolConfirmationInfo = {
    toolUseId,
    toolName: 'Execute',
    toolInput: { command: fullCommand },
    confirmationType: ToolConfirmationType.DroidShieldViolation,
    details,
  };

  try {
    // The signal withdraws the prompt where the transport supports it; the
    // race ends the wait where it does not, so an answer that arrives after
    // the hook stopped waiting neither lets Git continue nor logs an approval.
    const response = await untilAborted(
      requestPermissionFn(
        { toolUses: [toolUse], options: getDroidShieldConfirmationOptions() },
        signal
      ),
      signal
    );
    signal.throwIfAborted();
    const approved =
      response.approvedToolIds.includes(toolUseId) &&
      response.outcome === ToolConfirmationOutcome.ProceedOnce;
    logInfo('Droid Shield approval resolved', {
      outcome: approved
        ? ToolConfirmationOutcome.ProceedOnce
        : ToolConfirmationOutcome.Cancel,
      totalCount: warningCount,
    });
    return approved;
  } catch (error) {
    throw new MetaError(
      'Droid-Shield approval could not be completed, so Git did not complete this commit or push.',
      { cause: error }
    );
  }
}

interface ScopeScanOutcome {
  warning?: { message: string; count: number };
}

/**
 * Scan one resolved operation. Deterministic findings block immediately;
 * learned-classifier warnings and scans that could not complete are returned
 * so the caller can raise a single approval covering every operation in the
 * command.
 */
async function scanScopedGitCommand(
  scope: ScopedGitCommand,
  sessionId: string | undefined,
  droidShield20Enabled: boolean,
  signal: AbortSignal
): Promise<ScopeScanOutcome> {
  try {
    const scanResult = await scanGitCommandForSecretContexts(scope, signal);
    const toApiInput = ({ id, input }: SecretScanContext) => ({ id, input });
    const { results } = droidShield20Enabled
      ? await classifyDroidShieldContexts(
          {
            risk: scanResult.riskContexts.map(toApiInput),
            downgrade: scanResult.downgradeContexts.map(toApiInput),
          },
          { sessionId, signal }
        )
      : { results: [] };
    const verdict = judge(scanResult, results);
    const warningCount =
      verdict.riskWarnings.length + verdict.downgradeReviews.length;
    // The operation and cwd derive from the tool's own input, which is
    // user-generated content that must not reach telemetry.
    logInfo('Secret scan completed', {
      length: scanResult.findings.length,
      count: verdict.blocking.length,
      findingsByRule: countFindingsByRule(
        scanResult.findings,
        verdict.blocking
      ),
    });
    if (warningCount > 0) {
      logWarn('Droid Shield learned classifier warning', {
        totalCount: warningCount,
      });
    }

    if (verdict.blocking.length > 0) {
      const affectedFiles = getAffectedFiles(verdict);
      throw new MetaError(
        `${formatBlockMessage(verdict, affectedFiles)}\n${HARD_BLOCK_INSTRUCTIONS}`,
        { count: verdict.blocking.length, filesWithSecrets: affectedFiles }
      );
    }
    return {
      warning:
        warningCount > 0
          ? { message: formatWarnings(verdict), count: warningCount }
          : undefined,
    };
  } catch (error) {
    if (!(error instanceof ScanUnavailableError) || signal.aborted) {
      throw error;
    }
    // Unreadable content, including a diff larger than the scanner buffer,
    // is never treated as secret-free: it needs the user's explicit approval.
    reportScanUnavailable(error);
    const [headline, remedy] = scanUnavailableGuidance(error);
    const message = `\n${headline}\nDroid-Shield cannot verify that this change is secret-free; review it yourself before proceeding. ${remedy}.\n`;
    return { warning: { message, count: 1 } };
  }
}

/**
 * Review the commit or push a Droid-Shield hook is holding: scan every
 * operation, block on a deterministic finding, and ask the user once about
 * any warning while Git waits.
 */
export async function reviewGitOperations(
  scopes: ScopedGitCommand[],
  options: CliHookOptions,
  signal: AbortSignal
): Promise<HookVerdict> {
  if (scopes.length === 0) return { allow: true };
  const droidShield20Enabled = await getFlag(FactoryFeatureFlags.DroidShield20);
  // The operation count is safe to log; command text remains local.
  logInfo('Droid Shield hook review started', { count: scopes.length });
  const warnings: string[] = [];
  let warningCount = 0;
  try {
    for (const scope of scopes) {
      const { warning } = await scanScopedGitCommand(
        scope,
        options.sessionId,
        droidShield20Enabled,
        signal
      );
      if (!warning) continue;
      warningCount += warning.count;
      warnings.push(warning.message);
    }
  } catch (error) {
    if (error instanceof MetaError) {
      return { allow: false, message: error.message };
    }
    throw error;
  }
  if (warnings.length === 0) return { allow: true };
  // Nothing deterministic is left standing: every finding was cleared as a
  // false positive, the risk model raised a warning, and/or a scan could not
  // complete. One approval covers every operation the hook holds.
  const message = warnings.join('');
  signal.throwIfAborted();
  try {
    if (
      await requestDroidShieldApproval({
        options,
        message,
        warningCount,
        signal,
      })
    ) {
      return { allow: true };
    }
  } catch (error) {
    if (error instanceof MetaError && !signal.aborted) {
      return { allow: false, message: error.message };
    }
    throw error;
  }
  return { allow: false, message: `${message}\n${CANCELLED_INSTRUCTIONS}` };
}
