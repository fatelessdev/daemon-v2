import { Text } from 'ink';
import { useTranslation } from 'react-i18next';

import { useSessionDisplayState } from '@factory/daemon-sdk/messages';
import {
  DroidIdleActivity,
  toTurnState,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  formatMissionElapsedTime,
  MISSION_WORKER_DELAYED_RESPONSE_THRESHOLD_MS,
} from '@factory/utils/mission';

import { MC_COLORS } from '@/components/mission-control/constants';
import { AgentStatusState } from '@/hooks/enums';
import {
  mapWorkingState,
  useSessionWorkingStateChangedAt,
} from '@/hooks/useSessionWorkingState';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { useAnimationTick } from '@/utils/animationClock';

interface MissionWorkerActivityStatusProps {
  hasCurrentOutput: boolean;
  isActive: boolean;
  sessionId: string;
}

export function MissionWorkerActivityStatus({
  hasCurrentOutput,
  isActive,
  sessionId,
}: MissionWorkerActivityStatusProps) {
  const { t } = useTranslation('common');
  const displayState = useSessionDisplayState(
    getTuiDaemonAdapter().getSessionStateManager(),
    sessionId
  );
  const workingState = mapWorkingState(toTurnState(displayState));
  const changedAtMs = useSessionWorkingStateChangedAt(sessionId);
  const awaitingBackgroundWork =
    displayState === DroidIdleActivity.AwaitingBackgroundWork;
  const shouldTick =
    isActive &&
    (workingState === AgentStatusState.Thinking ||
      (workingState === AgentStatusState.Streaming && !hasCurrentOutput));
  const nowMs = useAnimationTick(1000, shouldTick);
  const elapsedMs = changedAtMs > 0 ? Math.max(0, nowMs - changedAtMs) : 0;
  const elapsed = formatMissionElapsedTime(elapsedMs);

  if (!isActive) {
    return null;
  }

  switch (workingState) {
    case AgentStatusState.Idle:
      return (
        <Text color={MC_COLORS.tertiary}>
          {awaitingBackgroundWork
            ? t('common:missionControl.workerActivity.waitingOnBackgroundWork')
            : t('common:missionControl.workerActivity.starting')}
        </Text>
      );
    case AgentStatusState.Thinking:
      return hasCurrentOutput ? null : (
        <Text color={MC_COLORS.tertiary}>
          {elapsedMs >= MISSION_WORKER_DELAYED_RESPONSE_THRESHOLD_MS
            ? t('common:missionControl.workerActivity.delayed', { elapsed })
            : t('common:missionControl.workerActivity.waiting', { elapsed })}
        </Text>
      );
    case AgentStatusState.Streaming:
      return hasCurrentOutput ? null : (
        <Text color={MC_COLORS.tertiary}>
          {elapsedMs >= MISSION_WORKER_DELAYED_RESPONSE_THRESHOLD_MS
            ? t('common:missionControl.workerActivity.delayed', { elapsed })
            : t('common:missionControl.workerActivity.waiting', { elapsed })}
        </Text>
      );
    case AgentStatusState.PendingTool:
    case AgentStatusState.ExecutingTool:
      return (
        <Text color={MC_COLORS.tertiary}>
          {t('common:missionControl.workerActivity.runningTool')}
        </Text>
      );
    case AgentStatusState.ToolConfirmation:
      return (
        <Text color={MC_COLORS.tertiary}>
          {t('common:missionControl.workerActivity.waitingForApproval')}
        </Text>
      );
    case AgentStatusState.Compressing:
      return (
        <Text color={MC_COLORS.tertiary}>
          {t('common:missionControl.workerActivity.compacting')}
        </Text>
      );
    default: {
      const exhaustiveCheck: never = workingState;
      return exhaustiveCheck;
    }
  }
}
