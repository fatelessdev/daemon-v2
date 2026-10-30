import { z } from 'zod';

import { MISSION_V2_SESSION_TAG } from './constants';
import { MissionV2SessionKind } from './enums';

import type { DecompSessionType } from '../../droid/enums';
import type { ZodType, ZodTypeDef } from 'zod';

export const SessionTagSchema = z.object({
  name: z.string().min(1),
  metadata: z.record(z.string()).optional(),
});

export type SessionTag = z.infer<typeof SessionTagSchema>;

/**
 * The subset of the `mission-v2` tag every mission participant carries in
 * every storage mode: its role and the orchestrator's session id. Session
 * records created through the metadata-only register route carry exactly
 * this, so grouping and roster reads parse the pointer and never depend on
 * the full identity.
 */
export const MissionV2SessionTagPointerSchema = z.object({
  kind: z.nativeEnum(MissionV2SessionKind),
  missionId: z.string().min(1),
  /**
   * The listener an agent belongs to: the listener's session id, so a
   * listener's own tag carries its own id. Absent on the orchestrator and on
   * agents outside any listener.
   */
  listenerId: z.string().min(1).optional(),
});
export type MissionV2SessionTagPointer = z.infer<
  typeof MissionV2SessionTagPointerSchema
>;

/**
 * The first `mission-v2` tag whose metadata satisfies `schema`. A session can
 * carry the bare tag a client created it with next to the identity its daemon
 * filled in later, so the bare one must not shadow the identity.
 */
export function parseMissionV2SessionTag<T>(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined,
  schema: ZodType<T, ZodTypeDef, unknown>
): T | undefined {
  for (const tag of tags ?? []) {
    if (tag.name !== MISSION_V2_SESSION_TAG || !tag.metadata) {
      continue;
    }
    const parsed = schema.safeParse(tag.metadata);
    if (parsed.success) {
      return parsed.data;
    }
  }
  return undefined;
}

/**
 * The role and mission id on the session's `mission-v2` tag, accepting both
 * the full identity and the subset that metadata-only registrations carry.
 */
export function getMissionV2SessionTagPointer(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): MissionV2SessionTagPointer | undefined {
  return parseMissionV2SessionTag(tags, MissionV2SessionTagPointerSchema);
}

/**
 * Whether a mission pointer describes the session it is attached to: an agent
 * points at its orchestrator, which is also its caller, and an orchestrator
 * points at itself and has no caller.
 */
export function isMissionPointerConsistentWithSession({
  id,
  callingSessionId,
  pointer,
}: {
  id: string;
  callingSessionId: string | undefined;
  pointer: MissionV2SessionTagPointer | undefined;
}): boolean {
  return pointer?.kind === MissionV2SessionKind.Agent
    ? callingSessionId === pointer.missionId
    : callingSessionId === undefined && pointer?.missionId === id;
}

/** Whether the tags mark a mission agent (as opposed to the orchestrator). */
export function isMissionV2AgentSession(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): boolean {
  return (
    getMissionV2SessionTagPointer(tags)?.kind === MissionV2SessionKind.Agent
  );
}

/** Whether the tags mark a mission's orchestrator, its lead. */
export function isMissionV2OrchestratorSession(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): boolean {
  return (
    getMissionV2SessionTagPointer(tags)?.kind ===
    MissionV2SessionKind.Orchestrator
  );
}

export interface MissionSessionTagMetadata {
  role: DecompSessionType;
  missionId: string;
}
