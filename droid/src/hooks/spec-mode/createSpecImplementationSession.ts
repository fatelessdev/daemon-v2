import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';

import type {
  ApprovedSpecNewSessionPayload,
  SpecHandoffPrompt,
} from '@/agent/types';
import {
  getSessionController,
  toSessionServiceInitialSettings,
  type SessionSettings,
} from '@/controllers/SessionController';
import { getSessionService } from '@/services/SessionService';
import { generateUUID } from '@/utils/uuid';

function buildSpecHandoffSessionSettings(
  autonomyLevel: AutonomyLevel
): Partial<SessionSettings> {
  const sessionService = getSessionService();
  return {
    interactionMode: DroidInteractionMode.Auto,
    autonomyLevel,
    modelId: sessionService.getModel(),
    reasoningEffort: sessionService.getReasoningEffort(),
    ...(sessionService.hasSpecModeModel()
      ? {
          specModeModelId: sessionService.getSpecModeModel(),
          specModeReasoningEffort: sessionService.getSpecModeReasoningEffort(),
        }
      : {}),
  };
}

function buildApprovedSpecImplementationPrompt(params: {
  payload: ApprovedSpecNewSessionPayload;
  sourceTranscriptPath?: string;
}): SpecHandoffPrompt {
  const { payload, sourceTranscriptPath } = params;

  const sections = [
    `Implement the following plan:`,
    payload.userComment ? `User note: ${payload.userComment}` : undefined,
    payload.plan,
    sourceTranscriptPath
      ? `If you need specific details from the planning session (like exact code snippets, error messages, or content generated), read the full transcript at: ${sourceTranscriptPath}`
      : `If you need specific details from the planning session, read the full spec at: ${payload.filePath}`,
  ].filter(Boolean);

  return {
    openingLine: `✓ New session created\n\nSpec approved: ${payload.filePath}`,
    title: payload.title,
    userMessage: sections.join('\n\n'),
  };
}

/**
 * Inputs shared by every spec handoff path, so the new session is the same
 * child of the planning session whether or not this agent switches to it.
 * It carries none of the planning session's tags: they tie a session to the
 * Task, mission, or delegation that launched it and decide when its host
 * closes it, which a chat the user starts must not inherit.
 */
function buildSpecHandoffSessionInputs(payload: ApprovedSpecNewSessionPayload) {
  const sessionService = getSessionService();
  const autonomyLevel = payload.autonomyLevel ?? AutonomyLevel.Off;
  return {
    handoff: buildApprovedSpecImplementationPrompt({
      payload,
      sourceTranscriptPath:
        sessionService.getSessionTranscriptPath() || undefined,
    }),
    autonomyLevel,
    settings: buildSpecHandoffSessionSettings(autonomyLevel),
    cwd: sessionService.getCurrentSessionCwd(),
    parentSessionId: sessionService.getCurrentSessionId() ?? undefined,
  };
}

/**
 * Create a new session for spec handoff, configure autonomy/interaction mode,
 * and return the handoff prompt info. Shared by TUI (app.tsx) and non-TUI (sharedAgentRunner) paths.
 */
export async function createSpecHandoffSession(
  payload: ApprovedSpecNewSessionPayload
): Promise<{ newSessionId: string; handoff: SpecHandoffPrompt }> {
  const sessionService = getSessionService();
  const { handoff, autonomyLevel, settings, cwd, parentSessionId } =
    buildSpecHandoffSessionInputs(payload);
  const controller = getSessionController();

  const newSessionId = await controller.createSession({
    cwd,
    title: handoff.title,
    initialSettings: settings,
    parentSessionId,
  });

  await controller.loadSession({ sessionId: newSessionId });

  sessionService.setInteractionMode(DroidInteractionMode.Auto);
  sessionService.setAutonomyLevel(autonomyLevel);

  return { newSessionId, handoff };
}

/**
 * Create the spec handoff session without switching this agent to it, for a
 * client that starts the session itself. Running it in place would leave the
 * client attached to the planning session, since a daemon routes everything
 * this agent emits to the session it was opened for.
 */
export async function createDetachedSpecHandoffSession(
  payload: ApprovedSpecNewSessionPayload
): Promise<{ newSessionId: string; handoff: SpecHandoffPrompt }> {
  const sessionService = getSessionService();
  const { handoff, settings, cwd, parentSessionId } =
    buildSpecHandoffSessionInputs(payload);

  const newSessionId = await sessionService.createInactiveSessionWithId({
    sessionId: generateUUID(),
    parentSessionId,
    cwd,
    initialSettings: toSessionServiceInitialSettings(settings),
  });
  // Explicit, as the title createSpecHandoffSession creates its session with.
  if (handoff.title) {
    await sessionService.updateSessionTitle(newSessionId, handoff.title, {
      manual: true,
    });
  }

  return { newSessionId, handoff };
}
