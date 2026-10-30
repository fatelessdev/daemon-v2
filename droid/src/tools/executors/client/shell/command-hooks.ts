import { DroidShieldAction } from '@factory/common/droid-shield';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  ToolConfirmationOutcome,
  ToolConfirmationType,
  type DroidShieldViolationConfirmationDetails,
  type ToolConfirmationInfo,
} from '@factory/droid-sdk-core/protocol/droid';
import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFlag } from '@factory/runtime/feature-flags';
import { scrubSecrets } from '@factory/utils/secretScrubber';

import { getDroidShieldConfirmationOptions } from '@/agent/tool-confirmation';
import { classifyDroidShieldContexts } from '@/api/droidShield';
import { submitBugReport } from '@/commands/bug/submitBugReport';
import { SECRET_SCANNER_MAX_BUFFER } from '@/tools/executors/client/shell/constants';
import { ScanUnavailableError } from '@/tools/executors/client/shell/errors';
import { scopeGitCommands } from '@/tools/executors/client/shell/git-scope-planner';
import {
  replayedIndexIdentity,
  scanGitCommandForSecretContexts,
} from '@/tools/executors/client/shell/secret-scanner';
import type { ScopedGitCommand } from '@/tools/executors/client/shell/types';
import type { CliClientSpecificToolDependencies } from '@/tools/types';

import type { DroidShieldClassifyResult } from '@factory/common/droid-shield';
import type {
  PreExecContext,
  SecretFinding,
  SecretScanContext,
  SecretScanWithContextsResult,
} from '@factory/utils/secretScrubber/types';

interface CliHookOptions {
  fullCommand: string;
  toolCallId: string;
  requestPermissionFn?: CliClientSpecificToolDependencies['requestPermissionFn'];
  isBackground?: boolean;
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
        'Retry when Git history reads are faster; the scanner has its own time limit, independent of the Execute command timeout',
      ];
    default: {
      const exhaustiveReason: never = error.reason;
      return exhaustiveReason;
    }
  }
}

/**
 * The one place a failed Git execution is reported: where the scan is
 * declared unavailable. Reads the scanner tolerates (staging replays, line
 * remaps, base-material probes) never reach it.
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
        reason: 'git_timeout',
        stage: exec.command === 'log' ? 'history_read' : 'git_read',
        durationMs: exec.durationMs,
        timeout: exec.timeoutMs,
      });
      return;
    case 'gitFailure':
      logWarn('Secret scanner git exec failed', {
        command: exec.command,
        reason: 'git_failure',
        code: exec.code,
        signal: exec.signal,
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

const STAGED_CONTENT_CHANGED_MESSAGE =
  'Files changed while Droid-Shield was reviewing this commit, so the command has been blocked. Retry the command so Droid-Shield scans the current content.';

const CANCELLED_INSTRUCTIONS = `Command cancelled by Droid-Shield. No command was run.
Tell the user that Droid-Shield could not verify this change is safe and show them the details above. The user can:
1. Approve the Droid-Shield confirmation prompt after reviewing the warning
2. Replace secrets with placeholder values (e.g. YOUR_API_KEY_HERE, changeme, xxxxxxxx)
3. Run the commit/push themselves outside of Droid
4. Disable Droid Shield via /settings (not recommended)`;

/**
 * Reuses the /bug pipeline so the report carries the session transcript and
 * logs alongside the findings. Runs detached: the user chose to proceed, and
 * the command must not wait on (or fail because of) the upload.
 *
 * The comment is re-posted verbatim to internal triage channels, so it must
 * stay content-free; the command and findings ride in the zip, where they are
 * secret-scrubbed and only reachable through the report itself.
 */
async function reportDroidShieldFalsePositive(
  command: string,
  message: string
): Promise<void> {
  try {
    const { bugReportId } = await submitBugReport(
      'Droid-Shield false positive report (see droid-shield-report.txt)',
      {
        attachments: [
          {
            name: 'droid-shield-report.txt',
            content: `Command: ${command}\n${message}`,
            trimmable: false,
          },
        ],
      }
    );
    logInfo('[DroidShield] Submitted false positive report', { bugReportId });
  } catch (error) {
    logException(error, '[DroidShield] Failed to submit false positive report');
  }
}

async function requestDroidShieldApproval({
  options,
  message,
}: {
  options: CliHookOptions;
  message: string;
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
    const response = await requestPermissionFn({
      toolUses: [toolUse],
      options: getDroidShieldConfirmationOptions(),
    });
    if (!response.approvedToolIds.includes(toolUseId)) {
      return false;
    }
    if (
      response.outcome === ToolConfirmationOutcome.ProceedReportFalsePositive
    ) {
      void reportDroidShieldFalsePositive(fullCommand, message);
      return true;
    }
    return response.outcome === ToolConfirmationOutcome.ProceedOnce;
  } catch (error) {
    throw new MetaError(
      'Droid-Shield approval could not be completed, so the command has been blocked.',
      { cause: error }
    );
  }
}

interface ScopeScanOutcome {
  warning?: { message: string; count: number };
  indexIdentity?: string;
}

/**
 * Scan one resolved operation. Deterministic findings block immediately;
 * learned-classifier warnings and scans that could not complete are returned
 * so the caller can raise a single approval covering every operation in the
 * command.
 */
async function scanScopedGitCommand(
  scope: ScopedGitCommand,
  ctx: PreExecContext,
  droidShield20Enabled: boolean
): Promise<ScopeScanOutcome> {
  try {
    const scanResult = await scanGitCommandForSecretContexts(scope);
    const toApiInput = ({ id, input }: SecretScanContext) => ({ id, input });
    const { results } = droidShield20Enabled
      ? await classifyDroidShieldContexts(
          {
            risk: scanResult.riskContexts.map(toApiInput),
            downgrade: scanResult.downgradeContexts.map(toApiInput),
          },
          { sessionId: ctx.sessionId }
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
      indexIdentity: scanResult.indexIdentity,
    };
  } catch (error) {
    if (error instanceof MetaError) {
      throw error; // bubble up to block execution
    }
    if (error instanceof ScanUnavailableError) {
      // Unreadable content, including a diff larger than the scanner buffer,
      // is never treated as secret-free: it needs the user's explicit approval.
      reportScanUnavailable(error);
      const [headline, remedy] = scanUnavailableGuidance(error);
      const message = `\n${headline}\nDroid-Shield cannot verify that this change is secret-free; review it yourself before proceeding. ${remedy}.\n`;
      return { warning: { message, count: 1 } };
    }
    // Non-fatal issue while scanning; warn and allow
    logWarn('Secret scanning failed; allowing command to proceed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

interface ReviewedStage {
  scope: ScopedGitCommand;
  indexIdentity: string;
}

// The replayed `git add` runs for real only after the scan; the classifier
// and the approval prompt can wait long enough for selected files to change.
async function assertStagedContentUnchanged(
  reviewed: ReviewedStage[]
): Promise<void> {
  for (const { scope, indexIdentity } of reviewed) {
    if (scope.operation.kind !== 'commit') continue;
    const current = await replayedIndexIdentity(scope, scope.operation).catch(
      (error: unknown) => {
        if (!(error instanceof ScanUnavailableError)) return undefined;
        reportScanUnavailable(error);
        const [headline, remedy] = scanUnavailableGuidance(error);
        throw new MetaError(
          `${headline}\nDroid-Shield could not confirm that the staged content is unchanged since it was scanned, so the command has been blocked. ${remedy}.`,
          { reason: error.reason }
        );
      }
    );
    if (current !== indexIdentity) {
      throw new MetaError(STAGED_CONTENT_CHANGED_MESSAGE);
    }
  }
}

/**
 * Scan every protected Git operation the command reaches, in the repository
 * it actually targets.
 */
export async function runPreExecutionHooks(
  _extractedCommands: string[],
  ctx: PreExecContext,
  options: CliHookOptions
): Promise<void> {
  if (!ctx.droidShieldEnabled) {
    return;
  }
  const droidShield20Enabled = await getFlag(FactoryFeatureFlags.DroidShield20);
  // Background execution is scanned only when Shield 2.0 is enabled.
  if (options.isBackground && !droidShield20Enabled) {
    return;
  }
  const scopes = await scopeGitCommands(options.fullCommand, ctx.cwd);
  if (scopes.length === 0) return;
  // The operation count is safe to log; command text remains local.
  logInfo('Pre-execution hook matched command(s)', {
    count: scopes.length,
    droidShieldEnabled: ctx.droidShieldEnabled,
  });
  const warnings: string[] = [];
  let warningCount = 0;
  const reviewed: ReviewedStage[] = [];
  for (const scope of scopes) {
    const { warning, indexIdentity } = await scanScopedGitCommand(
      scope,
      ctx,
      droidShield20Enabled
    );
    if (indexIdentity !== undefined) reviewed.push({ scope, indexIdentity });
    if (!warning) continue;
    warningCount += warning.count;
    warnings.push(
      (scopes.length > 1 ? `\nRepository: ${scope.cwd}` : '') + warning.message
    );
  }
  if (warnings.length > 0) {
    // Nothing deterministic is left standing: every finding was cleared as
    // a false positive, the risk model raised a warning, and/or a scan could
    // not complete. The user may proceed past these with one approval
    // covering every operation.
    const message = warnings.join('');
    if (!(await requestDroidShieldApproval({ options, message }))) {
      throw new MetaError(`${message}\n${CANCELLED_INSTRUCTIONS}`, {
        count: warningCount,
      });
    }
  }
  if (droidShield20Enabled) await assertStagedContentUnchanged(reviewed);
}
