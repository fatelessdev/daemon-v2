import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logException } from '@factory/logging';
import { deriveAutonomyMode } from '@factory/utils/autonomy';

import type { CommandSession } from '@/commands/_helpers/types';
import type { CommandContext } from '@/commands/types';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import {
  getDecompSessionTypeFromTags,
  getMissionSessionTagMetadata,
} from '@/services/mission/sessionTags';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import {
  getConversationHistoryForCopy,
  loadConversationHistoryForCopy,
} from '@/utils/conversationCopy';
import { getSessionTokenUsage } from '@/utils/getSessionTokenUsage';
import { changeSessionWorkingDirectory } from '@/utils/sessionCwd';

type CommandSessionContext = Pick<
  CommandContext,
  'session' | 'onWorkingDirectoryChanged'
>;

/** The session a command acts on: its host's, or else the main chat's. */
export function getCommandSessionId(
  context: Pick<CommandContext, 'session'>
): string | null {
  return (
    context.session?.sessionId ?? getSessionService().getCurrentSessionId()
  );
}

type CommandSessionStore = ReturnType<
  NonNullable<
    ReturnType<
      ReturnType<
        ReturnType<typeof getTuiDaemonAdapter>['getSessionStateManager']
      >['getSessionManager']
    >
  >['getStore']
>;

/** The store the daemon keeps for the session a command acts on, once loaded. */
export function getCommandSessionStore(
  context: Pick<CommandContext, 'session'>
): CommandSessionStore | undefined {
  const sessionId = getCommandSessionId(context);
  return sessionId
    ? getTuiDaemonAdapter()
        .getSessionStateManager()
        .getSessionManager(sessionId)
        ?.getStore()
    : undefined;
}

function getMainChatSession(
  sessionId: string | null,
  context: CommandSessionContext
): CommandSession {
  const sessionService = getSessionService();
  return {
    sessionId,
    getModelId: () => sessionService.getModel(),
    getDisplayModelId: () => sessionService.getDisplayModel(),
    getCwd: () => getAgentWorkingDirectory(),
    getResumeCwd: () =>
      sessionService.getCurrentSessionCwd() ?? getAgentWorkingDirectory(),
    getTags: () => sessionService.getCurrentSessionTags(),
    isMissionMode: () => sessionService.isMissionMode(),
    getAutonomyMode: () => sessionService.getCurrentAutonomyMode(),
    getOrchestratedMissionId: () =>
      sessionService.getDecompSessionType() === DecompSessionType.Orchestrator
        ? (sessionService.getDecompMissionId() ?? sessionId)
        : null,
    getArchivedAt: () => sessionService.getCurrentSessionArchivedAt(),
    getTranscriptPath: () => sessionService.getSessionTranscriptPath(),
    getMessageEvents: () => sessionService.getAllMessageEvents(),
    getTokenUsage: () => getSessionTokenUsage(),
    loadHistoryForCopy: () =>
      Promise.resolve(getConversationHistoryForCopy(sessionId)),
    changeWorkingDirectory: async (resolvedPath) => {
      const changedPath =
        (await changeSessionWorkingDirectory(resolvedPath)) ?? resolvedPath;
      try {
        await Promise.resolve(context.onWorkingDirectoryChanged?.(changedPath));
      } catch (error) {
        logException(
          error,
          'Error refreshing UI after working directory change'
        );
      }
      return changedPath;
    },
    enableTools: (toolIds) => {
      if (!sessionId) return;
      const enabled = sessionService.getEnabledToolIds();
      if (toolIds.every((id) => enabled.includes(id))) return;
      sessionService.setEnabledToolIds([...new Set([...enabled, ...toolIds])]);
    },
  };
}

function getOtherSession(sessionId: string): CommandSession {
  const getStore = () =>
    getTuiDaemonAdapter()
      .getSessionStateManager()
      .getSessionManager(sessionId)
      ?.getStore();
  const getModelId = () =>
    getStore()?.getModelId() ?? getSettingsService().getModel();
  const getCwd = () => getStore()?.getCwd() ?? undefined;
  const getTags = () => getStore()?.getTags() ?? undefined;
  const getInteractionMode = () =>
    getStore()?.getInteractionMode() ?? DroidInteractionMode.Auto;
  return {
    sessionId,
    getModelId,
    getDisplayModelId: getModelId,
    getCwd,
    getResumeCwd: getCwd,
    getTags,
    isMissionMode: () => getInteractionMode() === DroidInteractionMode.Mission,
    getAutonomyMode: () =>
      deriveAutonomyMode(
        getInteractionMode(),
        getStore()?.getAutonomyLevel() ?? AutonomyLevel.Off
      ),
    getOrchestratedMissionId: () => {
      const tags = getTags();
      return getDecompSessionTypeFromTags(tags) ===
        DecompSessionType.Orchestrator
        ? (getMissionSessionTagMetadata(tags)?.missionId ?? sessionId)
        : null;
    },
    // This client keeps archive state, transcript files and tool selection
    // only for the main chat's session; another's live in its daemon.
    getArchivedAt: () => undefined,
    getTranscriptPath: () => undefined,
    getMessageEvents: () => undefined,
    getTokenUsage: () => getSessionTokenUsage(sessionId),
    loadHistoryForCopy: () => loadConversationHistoryForCopy(sessionId),
    changeWorkingDirectory: (resolvedPath) =>
      getTuiDaemonAdapter().changeWorkingDirectory(sessionId, resolvedPath),
    enableTools: () => {},
  };
}

export function getCommandSession(
  context: CommandSessionContext
): CommandSession {
  const mainSessionId = getSessionService().getCurrentSessionId();
  const sessionId = context.session?.sessionId;
  return sessionId === undefined || sessionId === mainSessionId
    ? getMainChatSession(mainSessionId, context)
    : getOtherSession(sessionId);
}
