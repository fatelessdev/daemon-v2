import { getLocalReadinessReportPath } from '@factory/droid-core/api/readiness';
import { buildAgentReadinessPrompt } from '@factory/droid-core/prompts';
import { ReadinessReportNotUploadedReason } from '@factory/droid-core/tools/definitions/cli/enums';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { assertNever } from '@factory/utils/errors';
import { raceWithAbort } from '@factory/utils/function';

import {
  fetchCustomReadinessCriteria,
  fetchPreviousReadinessReportResult,
  getReadinessAppBaseUrl,
} from '@/api/readiness';
import { resolveGitRepoUrlOrNotify } from '@/commands/_helpers/resolveGitRepoUrl';
import { READINESS_REPORT_COMMAND_NAME } from '@/commands/constants';
import {
  loadReadinessToolsForCurrentSession,
  resolveReadinessReportUploadBehavior,
} from '@/commands/readinessTools';
import {
  SlashCommand,
  CommandResult,
  DeferredPromptResolveContext,
} from '@/commands/types';
import { isAirgapEnabled } from '@/environment';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';

/**
 * Upfront notice for readiness runs, describing the same upload policy the
 * readiness store command enforces (via `resolveReadinessReportUploadBehavior`). Shared
 * with /readiness-fix's report-generation path.
 */
export function getReadinessReportUploadNotice(): string {
  const t = getI18n().t;
  // Airgap short-circuits the policy: nothing leaves the machine, so there is
  // no upload to consent to, and the executor saves the report locally.
  if (isAirgapEnabled()) {
    return t('commands:readiness.uploadNoticeAirgap');
  }
  const behavior = resolveReadinessReportUploadBehavior();
  switch (behavior) {
    case ReadinessReportNotUploadedReason.DisabledBySetting:
      return t('commands:readiness.uploadNoticeNever');
    case ReadinessReportNotUploadedReason.ConsentUnavailable:
      return t('commands:readiness.uploadNoticeConsentUnavailable');
    case 'upload':
    case 'ask': {
      const appBaseUrl = getReadinessAppBaseUrl();
      const url = appBaseUrl ? `${appBaseUrl}/analytics/readiness` : undefined;
      if (!url) {
        return behavior === 'ask'
          ? t('commands:readiness.uploadNoticeAskPrem')
          : t('commands:readiness.uploadNoticeAlwaysPrem');
      }
      return behavior === 'ask'
        ? t('commands:readiness.uploadNoticeAsk', { url })
        : t('commands:readiness.uploadNoticeAlways', { url });
    }
    default:
      return assertNever(behavior);
  }
}

const resolveReadinessReportPrompt = async (
  args: string[],
  context: DeferredPromptResolveContext,
  rawArgs?: string
): Promise<CommandResult> => {
  const { addEphemeralSystemMessage, signal } = context;
  signal?.throwIfAborted();

  const repo = await resolveGitRepoUrlOrNotify(addEphemeralSystemMessage);
  if (!repo) {
    return { handled: true };
  }
  const { repoUrl, repoRoot } = repo;
  signal?.throwIfAborted();

  const airgapEnabled = isAirgapEnabled();
  const localReportPath = getLocalReadinessReportPath(repoRoot);
  const previous = await raceWithAbort(
    fetchPreviousReadinessReportResult(repoUrl, { localReportPath, signal }),
    signal
  );
  const customCriteria = await raceWithAbort(
    fetchCustomReadinessCriteria(signal),
    signal
  );
  signal?.throwIfAborted();
  const t = getI18n().t;

  addEphemeralSystemMessage(
    t('commands:readiness.startingEvaluation', { url: repoUrl }),
    {
      messageType: MessageType.SystemNotification,
      visibility: MessageVisibility.UserOnly,
    }
  );

  addEphemeralSystemMessage(getReadinessReportUploadNotice(), {
    messageType: MessageType.SystemNotification,
    visibility: MessageVisibility.UserOnly,
  });

  const customInstructions = escapeUserMessageSystemTags(
    (rawArgs ?? args.join(' ')).trim()
  );
  const prompt = await buildAgentReadinessPrompt({
    repoUrl,
    appBaseUrl: airgapEnabled ? undefined : getReadinessAppBaseUrl(),
    customInstructions: customInstructions || undefined,
    previousReport: previous.ok ? previous.report : null,
    customCriteria,
    airgapEnabled,
    localReportPath,
    ...(repo.isBelowWorkingDirectory ? { repoPath: repoRoot } : {}),
  });

  loadReadinessToolsForCurrentSession();
  return {
    handled: true,
    shouldRunAgent: true,
    messageText: prompt,
  };
};

// eslint-disable-next-line factory/constants-file-organization
export const readinessReportCommand: SlashCommand = {
  name: READINESS_REPORT_COMMAND_NAME,
  description:
    'Evaluate the current repository for agent readiness and generate a report',

  // Steer-or-queue (architecture §6): mid-run the dispatch gate resolves the raw
  // text through resolveDeferredPrompt, so execute and the resolver are one and
  // the same prompt builder.
  resolveDeferredPrompt: resolveReadinessReportPrompt,
  execute: resolveReadinessReportPrompt,
};
