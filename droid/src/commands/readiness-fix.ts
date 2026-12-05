import { getLocalReadinessReportPath } from '@factory/droid-core/api/readiness';
import { buildReadinessFixPrompt } from '@factory/droid-core/prompts';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { raceWithAbort } from '@factory/utils/function';

import {
  fetchCustomReadinessCriteria,
  fetchPreviousReadinessReportResult,
  getReadinessAppBaseUrl,
} from '@/api/readiness';
import { resolveGitRepoUrlOrNotify } from '@/commands/_helpers/resolveGitRepoUrl';
import { READINESS_FIX_COMMAND_NAME } from '@/commands/constants';
import { getReadinessReportUploadNotice } from '@/commands/readiness-report';
import { loadReadinessToolsForCurrentSession } from '@/commands/readinessTools';
import {
  SlashCommand,
  CommandResult,
  DeferredPromptResolveContext,
} from '@/commands/types';
import { isAirgapEnabled } from '@/environment';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';

const resolveReadinessFixPrompt = async (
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

  const t = getI18n().t;

  addEphemeralSystemMessage(
    t('commands:slashMessages.fetchingReadinessReport'),
    {
      messageType: MessageType.SystemNotification,
      visibility: MessageVisibility.UserOnly,
    }
  );

  const localReportPath = getLocalReadinessReportPath(repoRoot);
  const airgapEnabled = isAirgapEnabled();
  const previous = await raceWithAbort(
    fetchPreviousReadinessReportResult(repoUrl, { localReportPath, signal }),
    signal
  );
  const report = previous.ok ? previous.report : null;
  const customCriteria = report
    ? []
    : await raceWithAbort(fetchCustomReadinessCriteria(signal), signal);
  signal?.throwIfAborted();

  if (report) {
    addEphemeralSystemMessage(
      t('commands:slashMessages.readinessReportFetched'),
      {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      }
    );
    addEphemeralSystemMessage(
      t('commands:readiness.startingFix', { url: repoUrl }),
      {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      }
    );
  } else {
    addEphemeralSystemMessage(t('commands:readiness.noReportFound'), {
      messageType: MessageType.SystemNotification,
      visibility: MessageVisibility.UserOnly,
    });
    // The no-report branch embeds the full report-generation prompt, which
    // ends in the same analytics readiness store upload decision, so the
    // user gets the same upfront upload notice as /readiness-report.
    addEphemeralSystemMessage(getReadinessReportUploadNotice(), {
      messageType: MessageType.SystemNotification,
      visibility: MessageVisibility.UserOnly,
    });
  }

  const prompt = await buildReadinessFixPrompt({
    repoUrl,
    appBaseUrl: airgapEnabled ? undefined : getReadinessAppBaseUrl(),
    report,
    userArgs: escapeUserMessageSystemTags(rawArgs ?? args.join(' ')),
    airgapEnabled,
    localReportPath,
    customCriteria,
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
export const readinessFixCommand: SlashCommand = {
  name: READINESS_FIX_COMMAND_NAME,
  description: 'Fix failing agent readiness signals from the latest report',

  // Steer-or-queue (architecture §6): mid-run the dispatch gate resolves the raw
  // text through resolveDeferredPrompt, so execute and the resolver are one and
  // the same prompt builder.
  resolveDeferredPrompt: resolveReadinessFixPrompt,
  execute: resolveReadinessFixPrompt,
};
