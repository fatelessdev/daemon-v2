import { ReadinessReportUploadMode } from '@factory/common/settings';
import { ReadinessReportNotUploadedReason } from '@factory/droid-core/tools/definitions/cli/enums';
import { SessionPlatform } from '@factory/droid-sdk-core/protocol/session/sources/enums';

import { READINESS_TOOLS } from '@/commands/constants';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { canSessionAnswerAskUser } from '@/utils/toolAvailability';

type ReadinessReportUploadBehavior =
  | 'upload'
  | 'ask'
  | ReadinessReportNotUploadedReason.DisabledBySetting
  | ReadinessReportNotUploadedReason.ConsentUnavailable;

export function markReadinessToolsLoaded(
  sessionId: string | null | undefined
): void {
  if (!sessionId) {
    return;
  }
  getSessionService().preloadDeferredTools(sessionId, READINESS_TOOLS);
}

export function loadReadinessToolsForCurrentSession(): void {
  markReadinessToolsLoaded(getSessionService().getCurrentSessionId());
}

/**
 * The effective Agent Readiness upload policy: upload, ask, or why the report
 * stays local. The /readiness-report and /readiness-fix notices and the
 * upload gate all resolve through this, so they cannot disagree.
 */
export function resolveReadinessReportUploadBehavior(): ReadinessReportUploadBehavior {
  const mode = getSettingsService().getReadinessReportUploadMode();
  if (mode === ReadinessReportUploadMode.Never) {
    return ReadinessReportNotUploadedReason.DisabledBySetting;
  }
  // A refresh the user started from the analytics page has consent built
  // in: uploading the report is the only reason that session exists.
  if (
    getSessionService().getSessionSource()?.platform ===
    SessionPlatform.ReadinessEvaluation
  ) {
    return 'upload';
  }
  if (mode === ReadinessReportUploadMode.Always) return 'upload';
  // Nobody to ask is not consent: `droid exec`, subagents, mission workers,
  // remote delegations and AskUser-disabled sessions keep the report local
  // unless the setting is always.
  return canSessionAnswerAskUser()
    ? 'ask'
    : ReadinessReportNotUploadedReason.ConsentUnavailable;
}
