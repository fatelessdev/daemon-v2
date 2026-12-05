import {
  MissionAgentAttentionKind,
  SessionPrivacyLevel,
} from '@factory/common/session';
import {
  AgentTurnCompletionReason,
  DroidWorkingState,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  buildMissionOrchestratorTags,
  ensureExecSessionTag,
  getAmbientModeSessionTags,
  sumTokenUsage,
} from '@factory/utils/session';
import { sleep } from '@factory/utils/time';

import type { ExecCommandOptions } from '@/commands/types';
import {
  countAssistantTurns,
  extractAssistantFinalText,
} from '@/exec/renderlessExecRunner';
import type { ExecRunResult } from '@/exec/types';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { DelegationCore } from '@/services/delegation/DelegationCore';
import { isMissionAgentWorking } from '@/services/mission-v2/agentActions';
import { listDaemonMissionV2Sessions } from '@/services/mission-v2/agents';
import { isListedMissionAgentActive } from '@/services/mission-v2/roster';
import type { ListedMissionV2Session } from '@/services/mission-v2/types';
import { getSessionService } from '@/services/SessionService';
import { isSuccessfulTurnCompletionReason } from '@/utils/agentTurnCompletion';

import type { TokenUsage } from '@factory/common/session/settings';
import type { DaemonOpenedSessionInfo } from '@factory/droid-sdk-core/protocol/daemon';

const WORKSTREAM_POLL_INTERVAL_MS = 2_000;

/**
 * How long the orchestrator and every agent stay idle before the run ends.
 * An agent's closing SendMessage wakes the orchestrator only after the agent
 * itself reads as idle, so a single idle listing does not mean the work is done.
 */
const WORKSTREAM_SETTLE_MS = 15_000;

const HEADLESS_ASK_USER_ANSWER =
  'Nobody can answer: this workstream runs headless. Choose the option that best fits the task and continue.';

/**
 * When the listings last showed the workstream with nothing working: unchanged
 * while it stays idle, reset to undefined while any of its sessions works,
 * runs background work or waits on a prompt. An archived record's prompts are
 * stale, but a worker archived with `force` still runs, so live state counts
 * for every member.
 */
export function nextWorkstreamIdleSince(
  idleSince: number | undefined,
  listing: readonly ListedMissionV2Session[],
  opened: readonly DaemonOpenedSessionInfo[],
  orchestratorId: string,
  now: number
): number | undefined {
  const working = listing.some(
    (session) =>
      session.identity?.missionId === orchestratorId &&
      (isMissionAgentWorking(opened, session.entry.sessionId) ||
        (session.archivedAt === null &&
          isListedMissionAgentActive(session.entry)))
  );
  return working ? undefined : (idleSince ?? now);
}

/** Every member session's inclusive usage, summed from disk. */
export async function sumWorkstreamUsage(
  memberIds: ReadonlySet<string>
): Promise<TokenUsage> {
  const sessionService = getSessionService();
  // Agents are not the orchestrator's children, so its inclusive usage leaves
  // them out; each member's own inclusive usage covers its Task subagents.
  return sumTokenUsage(
    await Promise.all(
      [...memberIds].map(
        async (id) => (await sessionService.getSessionUsageTotals(id)).inclusive
      )
    )
  );
}

/**
 * Runs `prompt` as a workstream on this computer. The orchestrator is a
 * session of exec's own daemon, as `StartWorkstream` starts one, so its agents
 * and their messages reach it the way they do in the app. The run ends once
 * the orchestrator has worked and it and every agent then stay idle for
 * {@link WORKSTREAM_SETTLE_MS}; the answer is the orchestrator's last reply,
 * and the run fails when the orchestrator's last turn did. Every member
 * session the run sees is added to `memberIds`, so the caller can sum their
 * usage whether or not the run succeeds.
 */
export async function runWorkstreamExec({
  sessionId,
  memberIds,
  prompt,
  options,
}: {
  sessionId: string;
  memberIds: Set<string>;
  prompt: string;
  options: ExecCommandOptions;
}): Promise<ExecRunResult> {
  const adapter = getTuiDaemonAdapter();
  const core = new DelegationCore();
  await core.connect();
  // The opening turn can start and end between two listings, so the
  // orchestrator's own notifications say it has started, and when it last
  // changed state.
  let started = false;
  let lastActivityAt = 0;
  let lastTurnReason: AgentTurnCompletionReason | undefined;
  const unsubscribes = [
    core.subscribeToSessionNotifications(sessionId, (notification) => {
      if (
        notification.type ===
        SessionNotificationType.DROID_WORKING_STATE_CHANGED
      ) {
        lastActivityAt = Date.now();
        if (notification.newState !== DroidWorkingState.Idle) started = true;
      } else if (
        notification.type === SessionNotificationType.AGENT_TURN_COMPLETED
      ) {
        // A prompt a hook rejects ends its turn without leaving Idle.
        started = true;
        lastActivityAt = Date.now();
        lastTurnReason = notification.reason;
      }
    }),
  ];
  // Questions from a Workstreams session wait for its own surface, which a
  // headless run does not have, so exec answers each blocking one. A
  // cancelled questionnaire would stop the asker's turn, so the answer tells
  // it to decide for itself instead.
  const answeredSessions = new Set<string>();
  const answerQuestionsFrom = (id: string): void => {
    answeredSessions.add(id);
    unsubscribes.push(
      adapter.subscribeToAskUserRequests(id, async (request) => {
        if (request.blocking === false) return;
        await adapter.respondToAskUser({
          requestId: request.requestId,
          sessionId: request.sessionId,
          result: {
            answers: request.questions.map((question) => ({
              index: question.index,
              question: question.question,
              answer: HEADLESS_ASK_USER_ANSWER,
            })),
          },
        });
      })
    );
  };
  answerQuestionsFrom(sessionId);
  try {
    await core.initializeSession({
      sessionId,
      cwd: getAgentWorkingDirectory(),
      tags: [
        ...buildMissionOrchestratorTags({ sessionId }),
        // Ambient mode off keeps the wake gate's model from holding agent
        // messages back, so a run does not depend on its verdicts.
        ...getAmbientModeSessionTags(false),
        ...ensureExecSessionTag(options.tag),
      ],
      privacyLevel: SessionPrivacyLevel.Private,
      interactionMode: DroidInteractionMode.Mission,
      autonomyLevel: AutonomyLevel.High,
      autoRejectPermissionRequests: true,
      // The prompt is submitted right away with nobody to retry it, so its
      // first turn waits for MCP servers as automation runs do.
      blockOnStartupLoad: true,
      sessionOriginHint: SessionOrigin.CliExec,
      skipPermissionsUnsafe: options.skipPermissionsUnsafe,
      ...(options.model !== undefined && { modelId: options.model }),
      ...(options.reasoningEffort !== undefined && {
        reasoningEffort: options.reasoningEffort,
      }),
      ...(options.disableBuiltinSkills && { disableBuiltinSkills: true }),
      ...(options.allowSubagentsInScripts !== undefined && {
        allowSubagentsInScripts: options.allowSubagentsInScripts,
      }),
    });
    await core.addUserMessage({
      sessionId,
      messageId: sessionId,
      text: prompt,
    });

    const controller = await adapter.ensureConnectedAndGetController();
    let idleSince: number | undefined;
    for (;;) {
      await sleep(WORKSTREAM_POLL_INTERVAL_MS);
      if (!started) continue;
      const now = Date.now();
      const [listing, opened] = await Promise.all([
        listDaemonMissionV2Sessions(controller),
        controller.listOpenedSessions({ includeArchived: true }),
      ]);
      for (const session of listing) {
        if (session.identity?.missionId !== sessionId) continue;
        const id = session.entry.sessionId;
        memberIds.add(id);
        // Attaching to an agent makes the daemon dispatch its questions here.
        // Only an open agent is attached, so a closed one is never resumed.
        if (
          !answeredSessions.has(id) &&
          session.open &&
          session.entry.waitingOn === MissionAgentAttentionKind.AskUser
        ) {
          answerQuestionsFrom(id);
          await adapter.loadSession({
            sessionId: id,
            autoRejectPermissionRequests: true,
            sessionOriginHint: undefined,
          });
        }
      }
      idleSince = nextWorkstreamIdleSince(
        idleSince,
        listing,
        opened,
        sessionId,
        now
      );
      // A turn that started and ended between two listings restarts the wait.
      const quietSince =
        idleSince === undefined
          ? undefined
          : Math.max(idleSince, lastActivityAt);
      if (
        quietSince !== undefined &&
        now - quietSince >= WORKSTREAM_SETTLE_MS
      ) {
        break;
      }
    }
  } finally {
    for (const unsubscribe of unsubscribes) unsubscribe();
  }

  const events = await getSessionService().getAllMessageEvents(sessionId);
  const lastPrompt = events.findLast((event) => event.message.role === 'user');
  const completionReason =
    lastTurnReason ?? AgentTurnCompletionReason.Completed;
  return {
    finalText: lastPrompt
      ? extractAssistantFinalText(events, lastPrompt.id)
      : '',
    numTurns: countAssistantTurns(events),
    isError: !isSuccessfulTurnCompletionReason(completionReason),
    completionReason,
    sessionId,
  };
}
