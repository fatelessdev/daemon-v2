import { DroidInteractionMode } from '@factory/droid-sdk-core/protocol/shared';
import { logInfo } from '@factory/logging';
import { SKILL_CREATION_TITLE_MARKER } from '@factory/utils/skills';

import { getSkillCreatorMessage } from '@/commands/create-skill';
import type {
  CreateRemoteSkillSessionParams,
  CreateRemoteSkillSessionResult,
  CreateSkillSessionParams,
  CreateSkillSessionResult,
} from '@/hooks/skill-creation/types';
import { getI18n } from '@/i18n';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getSessionService } from '@/services/SessionService';

function buildSkillCreationTitle(
  originalTitle: string | null | undefined
): string {
  const translatedTitle = getI18n().t(
    'common:appMessages.skillCreationPrefix',
    {
      title: originalTitle || getI18n().t('common:appMessages.sessionFallback'),
    }
  );
  // Include a locale-independent marker so detection works in any language
  return `${SKILL_CREATION_TITLE_MARKER} ${translatedTitle}`;
}

/**
 * Creates a new session for skill creation by forking `sessionId`, or else
 * the current session, and enabling spec mode. Returns the skill creator
 * message to be sent via runAgent.
 */
export async function createSkillSession(
  params: CreateSkillSessionParams
): Promise<CreateSkillSessionResult> {
  const { description } = params;
  const sessionService = getSessionService();
  const currentSessionId =
    params.sessionId ?? sessionService.getCurrentSessionId();

  if (!currentSessionId) {
    throw new Error('No active session. Start a conversation first.');
  }

  logInfo('[SkillCreation] Starting skill creation session', {
    sessionId: currentSessionId,
  });

  // Fork the entire session
  const newTitle = buildSkillCreationTitle(
    sessionService.getSessionTitle(currentSessionId)
  );
  const newSessionId = await sessionService.forkSession(
    currentSessionId,
    { kind: 'wholeTranscript' },
    newTitle,
    currentSessionId,
    'create-skill'
  );

  logInfo('[SkillCreation] Session forked', {
    sessionId: newSessionId,
  });

  // Load the new session first, then enable spec mode.
  // setInteractionMode persists to disk, so the session must be loaded
  // before we modify its settings.
  const newSession = await sessionService.loadSession(newSessionId);

  getSessionService().setInteractionMode(DroidInteractionMode.Spec);

  logInfo('[SkillCreation] Skill creation session ready', {
    sessionId: newSessionId,
  });

  return {
    newSessionId,
    newSession,
    skillCreatorMessage: await getSkillCreatorMessage(description),
  };
}

/**
 * Skill creation for a droid on another machine. Its transcript and skills
 * live there, so that machine's daemon forks the whole transcript, and the
 * adapter routes the fork's later calls there too.
 */
export async function createRemoteSkillSession({
  description,
  sessionId,
  openSession,
}: CreateRemoteSkillSessionParams): Promise<CreateRemoteSkillSessionResult> {
  const adapter = getTuiDaemonAdapter();
  logInfo('[SkillCreation] Starting remote skill creation session', {
    sessionId,
  });

  const { newSessionId } = await adapter.forkSession(sessionId, {
    title: buildSkillCreationTitle(
      adapter
        .getSessionStateManager()
        .getSessionManager(sessionId)
        ?.getStore()
        .getTitle()
    ),
  });

  // Settings reach the fork through its droid process, which opening it
  // starts.
  await openSession(newSessionId);
  const [, skillCreatorMessage] = await Promise.all([
    adapter.updateSessionSettings({
      sessionId: newSessionId,
      interactionMode: DroidInteractionMode.Spec,
    }),
    getSkillCreatorMessage(description, newSessionId),
  ]);

  logInfo('[SkillCreation] Remote skill creation session ready', {
    sessionId: newSessionId,
  });

  return { newSessionId, skillCreatorMessage };
}
