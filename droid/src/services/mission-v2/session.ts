import {
  MISSION_V2_SESSION_TAG,
  MissionAgentAttentionKind,
  MissionV2SessionKind,
  SessionPrivacyLevel,
} from '@factory/common/session';
import { MetaError } from '@factory/logging/errors';
import { readValidatedSessionSummary } from '@factory/runtime/session-paths';
import {
  getMissionV2SessionTagMetadata,
  hasMissionV2SessionTag,
  sanitizeSessionTitle,
} from '@factory/utils/session';

import { registerMissionSessionMetadata } from '@/api/missions';
import { isAirgapEnabled } from '@/environment';
import { getCloudSyncService } from '@/services/CloudSyncService';
import { MissionStorageMode } from '@/services/mission-v2/enums';
import { getMissionLocalComputerId } from '@/services/mission-v2/machines';
import {
  canListMissionSessionsElsewhere,
  getMissionStorageMode,
  resolveMissionStorageMode,
} from '@/services/mission-v2/mode';
import type { MissionSessionMetadata } from '@/services/mission-v2/types';
import { getSettingsService } from '@/services/SettingsService';

import type {
  MissionAgentAttention,
  MissionV2SessionTagMetadata,
} from '@factory/common/session';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/**
 * The session's Missions 2.0 identity, or undefined outside a mission. A
 * bare tag is how a client asks for a lead before the session exists, so it
 * names a lead whose mission id is the session's own id.
 */
export function resolveMissionV2Identity(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined,
  sessionId: string
): MissionV2SessionTagMetadata | undefined {
  if (!hasMissionV2SessionTag(tags)) return undefined;
  return (
    getMissionV2SessionTagMetadata(tags) ?? {
      kind: MissionV2SessionKind.Orchestrator,
      missionId: sessionId,
    }
  );
}

/**
 * Sends a renamed mission session's title to the backend, where other
 * machines list mission sessions from: through Prem, or with Cloud Sync on,
 * under the user's Cloud Sync consent. Returns whether it was sent; with
 * neither, the title lives only on the session's machine. A failed write is
 * logged by Cloud Sync.
 */
export async function syncMissionSessionTitle(
  sessionId: string,
  title: string
): Promise<boolean> {
  if (!canListMissionSessionsElsewhere()) return false;
  await getCloudSyncService().syncSessionTitle(
    sessionId,
    sanitizeSessionTitle(title),
    {
      consent: getSettingsService().getCloudSessionSyncConsent(),
      isManuallySet: true,
    }
  );
  return true;
}

/** Reads the session's durable privacy field, including after a daemon restart. */
export async function readMissionSessionPrivacyLevel(
  transcriptPath: string | null
): Promise<SessionPrivacyLevel> {
  if (!transcriptPath) {
    throw new MetaError('The orchestrator session metadata is unavailable', {
      reason: 'missing_orchestrator_transcript',
    });
  }
  const summary = await readValidatedSessionSummary(transcriptPath);
  if (
    summary.privacyLevel === SessionPrivacyLevel.Organization ||
    summary.privacyLevel === SessionPrivacyLevel.Private
  ) {
    return summary.privacyLevel;
  }
  if (summary.privacyLevel === undefined) return SessionPrivacyLevel.Private;
  throw new MetaError('The orchestrator session has an invalid privacy level', {
    reason: 'invalid_session_privacy',
  });
}

/**
 * What an agent waits on given its pending prompts. A permission outranks a
 * question, as the roster contract says, so every storage mode reads a session
 * holding both the same way.
 */
export function missionAgentAttentionKind(pending: {
  permissionRequests: number;
  askUserRequests: number;
}): MissionAgentAttentionKind | null {
  if (pending.permissionRequests > 0) {
    return MissionAgentAttentionKind.Permission;
  }
  if (pending.askUserRequests > 0) {
    return MissionAgentAttentionKind.AskUser;
  }
  return null;
}

/**
 * The attention to publish once the pending prompts change, or undefined when
 * `current` already says the same; `since` is when the wait began.
 */
export function nextMissionAgentAttention({
  current,
  kind,
  now,
}: {
  current: MissionAgentAttention | null;
  kind: MissionAgentAttentionKind | null;
  now: number;
}): MissionAgentAttention | null | undefined {
  if (kind === (current?.kind ?? null)) return undefined;
  return kind === null ? null : { kind, since: now };
}

/** A routing pointer on an agent is emitted only for multi-machine missions. */
export function isMultiMachineMission(
  identity: MissionV2SessionTagMetadata
): boolean {
  return (
    resolveMissionStorageMode({
      premRouted: false,
      cloudSessionSync: false,
      machines:
        identity.kind === MissionV2SessionKind.Orchestrator
          ? identity.machines
          : undefined,
      orchestratorComputerId:
        identity.kind === MissionV2SessionKind.Agent
          ? identity.orchestratorComputerId
          : undefined,
    }) === MissionStorageMode.SyncOffMultiMachine
  );
}

/**
 * SessionService-owned registration barrier. A failed attempt is retried on the
 * next lifecycle event; this holds no message outbox or durable delivery state.
 */
export class MissionSessionRegistration {
  private registration?: { sessionId: string; promise: Promise<void> };

  async register({
    identity,
    metadata,
  }: {
    identity: MissionV2SessionTagMetadata;
    metadata: MissionSessionMetadata;
  }): Promise<void> {
    if (
      isAirgapEnabled() ||
      getMissionStorageMode(identity) !== MissionStorageMode.SyncOffMultiMachine
    ) {
      return;
    }
    if (this.registration?.sessionId === metadata.id) {
      return await this.registration.promise;
    }
    const promise = this.registerMetadata(identity, metadata);
    this.registration = { sessionId: metadata.id, promise };
    try {
      await promise;
    } catch (error) {
      if (this.registration?.promise === promise) this.registration = undefined;
      throw error;
    }
  }

  private async registerMetadata(
    identity: MissionV2SessionTagMetadata,
    metadata: MissionSessionMetadata
  ): Promise<void> {
    await registerMissionSessionMetadata({
      ...metadata,
      computerId: metadata.computerId ?? (await getMissionLocalComputerId()),
      callingSessionId:
        identity.kind === MissionV2SessionKind.Agent
          ? identity.missionId
          : undefined,
      tags: [
        {
          name: MISSION_V2_SESSION_TAG,
          metadata: {
            kind: identity.kind,
            missionId: identity.missionId,
            ...(identity.kind === MissionV2SessionKind.Agent &&
            identity.listenerId
              ? { listenerId: identity.listenerId }
              : {}),
          },
        },
      ],
    });
  }
}
