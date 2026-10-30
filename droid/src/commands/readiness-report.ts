import { getLocalReadinessReportPath } from '@factory/droid-core/api/readiness';
import { buildAgentReadinessPrompt } from '@factory/droid-core/prompts';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { assertNever } from '@factory/utils/errors';

import { resolveGitRepoUrlOrNotify } from '@/commands/_helpers/resolveGitRepoUrl';
import { READINESS_REPORT_COMMAND_NAME } from '@/commands/constants';
import { enableAndLoadReadinessToolsForCurrentSession } from '@/commands/readinessTools';
import {
  SlashCommand,
  CommandResult,
  DeferredPromptResolveContext,
} from '@/commands/types';
import { getEnv, isAirgapEnabled } from '@/environment';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { resolveReadinessReportUploadBehavior } from '@/tools/executors/client/store-agent-readiness-report-cli';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';

/**
 * Upfront notice for readiness runs, describing the same upload policy the
 * executor enforces (via `resolveReadinessReportUploadBehavior`). Shared
 * with /readiness-fix's report-generation path.
 */
export function getReadinessReportUploadNotice(): string {
  const t = getI18n().t;
  const url = `${getEnv().appBaseUrl}/analytics/readiness`;
  // Airgap short-circuits the policy: nothing leaves the machine, so there is
  // no upload to consent to, and the executor saves the report locally.
  if (isAirgapEnabled()) {
    return t('commands:readiness.uploadNoticeAirgap');
  }
  const behavior = resolveReadinessReportUploadBehavior();
  switch (behavior) {
    case 'never':
      return t('commands:readiness.uploadNoticeNever');
    case 'upload':
      return t('commands:readiness.uploadNoticeAlways', { url });
    case 'ask':
      return t('commands:readiness.uploadNoticeAsk', { url });
    default:
      return assertNever(behavior);
  }
}

const resolveReadinessReportPrompt = async (
  args: string[],
  context: DeferredPromptResolveContext,
  rawArgs?: string
): Promise<CommandResult> => {
  const { addEphemeralSystemMessage } = context;

  const repo = await resolveGitRepoUrlOrNotify(addEphemeralSystemMessage);
  if (!repo) {
    return { handled: true };
  }
  const { repoUrl, repoRoot } = repo;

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

  enableAndLoadReadinessToolsForCurrentSession();

  const customInstructions = escapeUserMessageSystemTags(
    (rawArgs ?? args.join(' ')).trim()
  );
  const airgapEnabled = isAirgapEnabled();
  const prompt = await buildAgentReadinessPrompt({
    repoUrl,
    appBaseUrl: getEnv().appBaseUrl,
    customInstructions: customInstructions || undefined,
    airgapEnabled,
    localReportPath: getLocalReadinessReportPath(repoRoot),
    ...(repo.isBelowWorkingDirectory ? { repoPath: repoRoot } : {}),
  });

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
