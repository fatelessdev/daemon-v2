import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  buildAgentEffectivenessReportMetrics,
  buildDailyAgentEffectivenessTokenEfficiencyTrend,
  renderAgentEffectivenessHtmlReport,
} from '@factory/droid-core/agent-effectiveness-report';
import { fetch } from '@factory/droid-core/api/fetch';
import {
  createLocalReadinessReportWritePaths,
  persistLocalReadinessReport,
} from '@factory/droid-core/api/readiness';
import {
  analyticsCommandInputs,
  analyticsCommandNames,
  analyticsCommandResults,
  droidCommandToolNames,
} from '@factory/droid-core/tools/definitions/cli';
import { ReadinessReportNotUploadedReason } from '@factory/droid-core/tools/definitions/cli/enums';
import { SandboxSideEffect } from '@factory/droid-core/tools/enums';
import { SandboxOperationType } from '@factory/droid-sdk-core/protocol/droid';
import { logException, logInfo } from '@factory/logging';
import {
  MetaError,
  ToolAbortError,
  isFetchError,
} from '@factory/logging/errors';
import { findChildGitRepos, findGitRoot } from '@factory/runtime/shell';
import { normalizeRepoUrl } from '@factory/utils/agentReadiness';
import { toError } from '@factory/utils/errors';

import packageJson from '../../package.json';
import {
  getReadinessAppBaseUrl,
  sanitizeReadinessRepoUrl,
  uploadReadinessReport,
} from '@/api/readiness';
import { resolveReadinessReportUploadBehavior } from '@/commands/readinessTools';
import { DroidCommandFailureCode } from '@/droid-commands/enums';
import { DroidCommandError } from '@/droid-commands/errors';
import { backendRequest, noSessionFailure } from '@/droid-commands/runner';
import type { DroidCommand, DroidCommandContext } from '@/droid-commands/types';
import { isAirgapEnabled } from '@/environment';
import { getI18n } from '@/i18n';
import { enforceSandboxFileAccessForPaths } from '@/sandbox/sandboxGuard';
import { requestAskUserAnswers } from '@/services/AskUserAnswerStore';
import { emitNotificationHook } from '@/services/hook-utils';
import { withMissionAwaitingUserInput } from '@/services/mission/missionRunnerOperations';

import type { z } from 'zod';

type ReadinessStoreResult = z.output<
  typeof analyticsCommandResults.readinessStore
>;

const REQUIRED_HTML_MARKERS = [
  '<style>',
  '<script>',
  'metric-grid',
  'summary-grid',
  'distribution-grid',
  'distribution-plot',
  'chart-point',
  'chart-tooltip',
  'table-pagination',
  'repo-list',
  'gap-note',
  'Token spend / net LOC over time',
  'line-chart',
  'Breakdown by user',
];

/**
 * Gates each path a command writes through the sandbox, asking the person
 * when the tool surface can; throws permission_denied when one is refused.
 */
async function assertWritable(
  paths: readonly string[],
  commandName: string,
  context: DroidCommandContext,
  toolInput: Record<string, unknown>
): Promise<void> {
  const denial = await enforceSandboxFileAccessForPaths(
    paths,
    SandboxOperationType.Write,
    {
      toolCallId: context.toolCallId ?? commandName,
      toolName: droidCommandToolNames(commandName).llmId,
      toolInput,
      requestPermissionFn: context.requestPermission,
      abortSignal: context.signal,
    }
  );
  if (denial) {
    throw new DroidCommandError(
      DroidCommandFailureCode.PermissionDenied,
      denial
    );
  }
}

const effectivenessUsage: DroidCommand<
  typeof analyticsCommandInputs.effectivenessUsage,
  typeof analyticsCommandResults.effectivenessUsage
> = {
  name: analyticsCommandNames.effectivenessUsage,
  replaces: ['get_agent_effectiveness_usage'],
  description:
    "Fetch Factory usage metrics for the invoking user's current Factory organization: per-user credits, sessions, droid PRs and commits, tool calls, skill calls, and file operations (codingUsage), plus org-wide totals (totalUsage). Factory resolves the organization from the caller's auth; never pass org IDs, SQL, credentials, or tracker or pull request data. A custom dateRange needs startDate and endDate (YYYY-MM-DD).",
  input: analyticsCommandInputs.effectivenessUsage,
  result: analyticsCommandResults.effectivenessUsage,
  sideEffects: [],
  backendOnly: true,
  async run(request) {
    const response = await backendRequest(() =>
      fetch('/api/organization/agent-effectiveness/usage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      })
    );
    return analyticsCommandResults.effectivenessUsage.parse(
      await response.json()
    );
  },
};

/** A renderer defect, not a caller mistake, so it fails as unexpected. */
function validateHtml(html: string, expectedTrendPointCount: number): number {
  const trendPointCount =
    html.match(/\sdata-trend-point-date="\d{4}-\d{2}-\d{2}"/g)?.length ?? 0;
  if (trendPointCount !== expectedTrendPointCount) {
    throw new MetaError('Report HTML validation failed: trend point count', {
      count: expectedTrendPointCount,
      currentCount: trendPointCount,
    });
  }
  const missingMarkers = REQUIRED_HTML_MARKERS.filter(
    (marker) => !html.includes(marker)
  );
  if (!/<(?:polyline|path)\b/.test(html)) {
    missingMarkers.push('SVG polyline/path');
  }
  if (missingMarkers.length > 0) {
    throw new MetaError('Report HTML validation failed: missing markers', {
      value: missingMarkers.join(', '),
    });
  }
  return trendPointCount;
}

const effectivenessRender: DroidCommand<
  typeof analyticsCommandInputs.effectivenessRender,
  typeof analyticsCommandResults.effectivenessRender
> = {
  name: analyticsCommandNames.effectivenessRender,
  replaces: ['render_agent_effectiveness_report'],
  description:
    "Render and save the Agent Effectiveness HTML report with Droid's bundled renderer, from already-collected Factory usage (analytics effectiveness usage), daily usage rows, pull requests, work items, and checked repositories. It computes the metrics and the daily token-efficiency trend, validates the HTML, writes it to the temp report directory, and returns its path and file URL. Use it instead of importing @factory/droid-core from a script, which may not be installed.",
  input: analyticsCommandInputs.effectivenessRender,
  result: analyticsCommandResults.effectivenessRender,
  sideEffects: [SandboxSideEffect.FilesystemWrite],
  async run(input, context) {
    const { request, codingUsage, totalUsage, dailyUsageRows } = input;
    const html = renderAgentEffectivenessHtmlReport(
      buildAgentEffectivenessReportMetrics(request, codingUsage, totalUsage),
      {
        tokenEfficiencyTrend: buildDailyAgentEffectivenessTokenEfficiencyTrend({
          startDate: request.startDate,
          endDate: request.endDate,
          dailyUsageRows,
          pullRequests: request.pullRequests,
          workItems: request.workItems,
          identityAliases: request.identityAliases,
        }),
      }
    );
    // The input schema admits exactly one row per day of the range.
    const trendPointCount = validateHtml(html, dailyUsageRows.length);
    const filename = `agent-effectiveness-report-${request.startDate}-to-${request.endDate}.html`;
    const path = join(tmpdir(), 'agent-effectiveness-report', filename);
    // Gating the file itself scopes "allow always" to its directory, which
    // also covers the mkdir, and honors deny rules inside that directory.
    await assertWritable(
      [path],
      analyticsCommandNames.effectivenessRender,
      context,
      {
        startDate: request.startDate,
        endDate: request.endDate,
      }
    );
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, html, 'utf8');
    return {
      filename,
      path,
      fileUrl: pathToFileURL(path).href,
      trendPointCount,
    };
  },
};

/**
 * Whether to upload: the policy, then the person's answer when it asks.
 * Consent stays an AskUser question rather than an input field, so the
 * caller cannot answer it for the person.
 */
async function resolveUploadReason(
  repoUrl: string,
  sessionId: string,
  context: DroidCommandContext
): Promise<ReadinessReportNotUploadedReason | undefined> {
  const behavior = resolveReadinessReportUploadBehavior();
  if (behavior === 'upload') return undefined;
  if (behavior !== 'ask') return behavior;

  const appBaseUrl = getReadinessAppBaseUrl();
  const url = appBaseUrl ? `${appBaseUrl}/analytics/readiness` : undefined;
  const t = getI18n().t;
  const uploadOption = t(
    url
      ? 'commands:readiness.uploadOptionUpload'
      : 'commands:readiness.uploadOptionUploadPrem'
  );
  await emitNotificationHook({
    message: 'Factory CLI is asking the user 1 question(s)',
    notificationType: 'elicitation_dialog',
    sessionId,
    abortSignal: context.signal,
  });
  if (context.signal?.aborted) throw new ToolAbortError();
  try {
    const answers = await withMissionAwaitingUserInput(() =>
      requestAskUserAnswers(
        context.toolCallId ?? randomUUID(),
        [
          {
            index: 1,
            topic: t('commands:readiness.uploadQuestionTopic'),
            question: url
              ? t('commands:readiness.uploadQuestion', { repoUrl, url })
              : t('commands:readiness.uploadQuestionPrem', { repoUrl }),
            options: [
              uploadOption,
              t('commands:readiness.uploadOptionDecline'),
            ],
          },
        ],
        context.signal,
        sessionId
      )
    );
    if (context.signal?.aborted) throw new ToolAbortError();
    return answers[0]?.answer === uploadOption
      ? undefined
      : ReadinessReportNotUploadedReason.Declined;
  } catch (error) {
    if (error instanceof ToolAbortError) {
      throw error;
    }
    logException(
      new MetaError('Readiness upload consent unavailable.', {
        errorName: error instanceof Error ? error.name : typeof error,
      }),
      '[Tool] Failed to ask for readiness report upload consent'
    );
    return ReadinessReportNotUploadedReason.ConsentUnavailable;
  }
}

const readinessStore: DroidCommand<
  typeof analyticsCommandInputs.readinessStore,
  typeof analyticsCommandResults.readinessStore
> = {
  name: analyticsCommandNames.readinessStore,
  replaces: ['store_agent_readiness_report'],
  description:
    "Store an Agent Readiness evaluation of a repository. report holds every readiness criterion's numerator (null when skipped), denominator, and rationale. It uploads the report to Factory when the readinessReportUpload setting allows it, asking the user first when the setting is ask; otherwise, and in Airgap Mode or when the upload fails, it saves the report in the repository's .factory directory. uploaded false says why in reason and where the report was saved in localPath. Credentials in repoUrl are stripped.",
  input: analyticsCommandInputs.readinessStore,
  result: analyticsCommandResults.readinessStore,
  sideEffects: [
    SandboxSideEffect.ExternalService,
    SandboxSideEffect.FilesystemWrite,
  ],
  sessionOnly: true,
  async run(input, context) {
    const { sessionId } = context;
    if (!sessionId) throw noSessionFailure();
    if (context.signal?.aborted) throw new ToolAbortError();
    const repoUrl = sanitizeReadinessRepoUrl(input.repoUrl);
    const droidVersion = packageJson.version;

    /** The saved report's path; a refusal throws DroidCommandError. */
    const saveLocally = async (): Promise<string> => {
      let repoRoot = findGitRoot(context.workingDirectory);
      if (!repoRoot) {
        // Match /readiness-report when the working directory contains one repo.
        const childRepos = findChildGitRepos(context.workingDirectory);
        repoRoot = childRepos.length === 1 ? (childRepos[0] ?? null) : null;
      }
      if (!repoRoot) {
        throw new DroidCommandError(
          DroidCommandFailureCode.UnexpectedError,
          `No git repository at ${context.workingDirectory} to save the report in.`
        );
      }
      const paths = createLocalReadinessReportWritePaths(repoRoot);
      await assertWritable(
        [paths.temporaryPath, paths.reportPath],
        analyticsCommandNames.readinessStore,
        context,
        { repoUrl }
      );
      if (context.signal?.aborted) throw new ToolAbortError();
      const localReport = {
        ...input,
        reportId: randomUUID(),
        createdAt: Date.now(),
        sourceSessionId: sessionId,
        repoUrl: normalizeRepoUrl(repoUrl),
        droidVersion,
      };
      await persistLocalReadinessReport(paths, localReport);
      return paths.reportPath;
    };

    /** What a failed save means depends on why the report stayed local. */
    const keepLocal = async (
      reason: ReadinessReportNotUploadedReason,
      onSaveFailure: (failure: DroidCommandError) => ReadinessStoreResult
    ): Promise<ReadinessStoreResult> => {
      let localPath: string;
      try {
        localPath = await saveLocally();
      } catch (error) {
        if (context.signal?.aborted) {
          throw new ToolAbortError();
        }
        if (error instanceof ToolAbortError) {
          throw error;
        }
        if (error instanceof DroidCommandError) return onSaveFailure(error);
        logException(
          new MetaError('Local readiness report persistence failed.', {
            errorName: error instanceof Error ? error.name : typeof error,
          }),
          '[Tool] Failed to persist local Agent Readiness report'
        );
        return onSaveFailure(
          new DroidCommandError(
            DroidCommandFailureCode.UnexpectedError,
            toError(error).message
          )
        );
      }
      return { uploaded: false, reason, localPath };
    };

    if (isAirgapEnabled()) {
      return await keepLocal(
        ReadinessReportNotUploadedReason.Airgap,
        (failure) => {
          throw failure;
        }
      );
    }

    const resolvedReason = await resolveUploadReason(
      repoUrl,
      sessionId,
      context
    );
    if (context.signal?.aborted) throw new ToolAbortError();
    // The setting can tighten while the person answers the consent question.
    const notUploaded =
      !resolvedReason &&
      resolveReadinessReportUploadBehavior() ===
        ReadinessReportNotUploadedReason.DisabledBySetting
        ? ReadinessReportNotUploadedReason.DisabledBySetting
        : resolvedReason;
    logInfo('[Tool] Agent readiness report upload decision', {
      outcome: notUploaded ?? 'upload',
    });
    if (notUploaded) {
      return await keepLocal(notUploaded, ({ message }) => ({
        uploaded: false,
        reason: notUploaded,
        localPath: null,
        localError: message,
      }));
    }

    let uploadError: unknown;
    try {
      const { reportId } = await uploadReadinessReport(
        { ...input, repoUrl, sessionId, droidVersion },
        context.signal
      );
      return { uploaded: true, reportId };
    } catch (error) {
      if (error instanceof ToolAbortError) {
        throw error;
      }
      if (context.signal?.aborted) {
        throw new ToolAbortError();
      }
      logException(
        new MetaError('Readiness report upload failed.', {
          errorName: error instanceof Error ? error.name : typeof error,
        }),
        '[Tool] Failed to store agent readiness report',
        { sessionId }
      );
      uploadError = error;
    }
    return await keepLocal(
      ReadinessReportNotUploadedReason.UploadFailed,
      (failure) => {
        throw new DroidCommandError(
          DroidCommandFailureCode.RequestFailed,
          `${toError(uploadError).message}; saving the report locally also failed: ${failure.message}`,
          {
            status: isFetchError(uploadError)
              ? uploadError.response.status
              : undefined,
          }
        );
      }
    );
  },
};

export const ANALYTICS_COMMANDS: readonly DroidCommand[] = Object.freeze([
  effectivenessUsage,
  effectivenessRender,
  readinessStore,
]);
