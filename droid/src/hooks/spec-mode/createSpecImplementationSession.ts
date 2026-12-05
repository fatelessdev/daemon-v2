import { buildSpecHandoffPrompt } from '@factory/droid-sdk-core/protocol/droid';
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
import type { ToolRestrictions } from '@/services/types';
import { generateUUID } from '@/utils/uuid';

function buildSpecHandoffSessionSettings(
  autonomyLevel: AutonomyLevel
): Partial<SessionSettings> {
  const sessionService = getSessionService();
  return {
    interactionMode: DroidInteractionMode.Auto,
    autonomyLevel,
    modelId: sessionService.getModel(),
    reasoningEffort: sessionService.getRequestedReasoningEffort(),
    ...(sessionService.hasSpecModeModel()
      ? {
          specModeModelId: sessionService.getSpecModeModel(),
          specModeReasoningEffort:
            sessionService.getRequestedSpecModeReasoningEffort(),
        }
      : {}),
    // Fusion is dormant while planning in Spec mode; the implementation
    // session leaves Spec, so the stored selection comes back there.
    ...(sessionService.getFusion() && { fusion: true }),
  };
}

function buildApprovedSpecImplementationPrompt(params: {
  payload: ApprovedSpecNewSessionPayload;
  sourceTranscriptPath?: string;
}): SpecHandoffPrompt {
  const { payload, sourceTranscriptPath } = params;

  return {
    openingLine: `✓ New session created\n\nSpec approved: ${payload.filePath}`,
    title: payload.title,
    userMessage: buildSpecHandoffPrompt({
      plan: payload.plan,
      userComment: payload.userComment,
      sourceTranscriptPath,
      specFilePath: payload.filePath,
    }),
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
 * `toolRestrictions` is required in both creators because only the process
 * that owns the planning session holds its lists current: that worker passes
 * them so a tool the planning session could not call stays off, and a process
 * holding only a copy of the session passes `{}`.
 */
export async function createSpecHandoffSession(
  payload: ApprovedSpecNewSessionPayload,
  toolRestrictions: ToolRestrictions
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
    ...toolRestrictions,
    startCause: { source: 'startup' },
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
 * this agent emits to the session it was opened for. `beforePersist` throws to
 * refuse the handoff before anything is written.
 */
export async function createDetachedSpecHandoffSession(
  payload: ApprovedSpecNewSessionPayload,
  toolRestrictions: ToolRestrictions,
  beforePersist: () => void
): Promise<{ newSessionId: string; handoff: SpecHandoffPrompt }> {
  const { handoff, settings, cwd, parentSessionId } =
    buildSpecHandoffSessionInputs(payload);

  const newSessionId = await getSessionService().createInactiveSessionWithId({
    sessionId: generateUUID(),
    parentSessionId,
    cwd,
    // Explicit, as the title createSpecHandoffSession creates its session with.
    title: handoff.title,
    initialSettings: toSessionServiceInitialSettings(settings),
    ...toolRestrictions,
    beforePersist,
  });

  return { newSessionId, handoff };
}
