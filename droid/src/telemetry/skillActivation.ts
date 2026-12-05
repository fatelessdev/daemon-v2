import { randomUUID } from 'node:crypto';

import {
  FACTORY_SKILL_NAMES,
  SKILL_ACTIVATION_ATTRIBUTES as ATTRIBUTE,
} from '@factory/common/telemetry';
import { OtelTracing, SpanName } from '@factory/logging/tracing';
import { sanitizeSkillName } from '@factory/utils/skills';

import { getSessionService } from '@/services/SessionService';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import type { SkillActivationSource } from '@/telemetry/enums';
import { getAmbientMissionId } from '@/utils/cliTelemetryClient';

import type { Skill } from '@factory/common/settings';

/**
 * Records one successful activation: the customer counters, the session's
 * skill tag, and, for Factory's own skills only, a Factory-bound
 * `cli.skill_activation` span. Synchronous so it never delays the skill.
 * Callers read `sessionId` before skill discovery or resolution yields.
 */
export function recordSkillActivation(
  skill: Pick<Skill, 'metadata' | 'location' | 'pluginId'>,
  activationSource: SkillActivationSource,
  sessionId: string | null
): void {
  const sessionService = getSessionService();
  const skillName = sanitizeSkillName(skill.metadata.name);
  // Read before tagging: a tag change resets the cached mission id until an
  // asynchronous refresh lands.
  const missionId = getAmbientMissionId();
  const missionRole = sessionService.getDecompSessionType();
  CustomerMetrics.recordSkillInvocation({
    skillName,
    pluginId: skill.pluginId,
    activationSource,
    sessionId,
  });
  // The session may have switched while the skill resolved; tag only its own.
  if (sessionId && sessionId === sessionService.getCurrentSessionId()) {
    sessionService.tagSkillInvocation(skillName, skill.location);
  }
  if (
    !sessionId ||
    skill.pluginId !== undefined ||
    !FACTORY_SKILL_NAMES.has(skill.metadata.name)
  ) {
    return;
  }
  const activatedAt = Date.now();
  OtelTracing.recordCompletedSpan(SpanName.CLI_SKILL_ACTIVATION, {
    newTrace: true,
    startTime: activatedAt,
    endTime: activatedAt,
    attributes: {
      [ATTRIBUTE.activationId]: randomUUID(),
      [ATTRIBUTE.skillName]: skill.metadata.name,
      [ATTRIBUTE.skillLocation]: skill.location,
      [ATTRIBUTE.activationSource]: activationSource,
      [ATTRIBUTE.sessionId]: sessionId,
      [ATTRIBUTE.telemetryGranularity]:
        CustomerMetrics.getTelemetryGranularity(),
      ...(missionId &&
        missionRole && {
          [ATTRIBUTE.missionId]: missionId,
          [ATTRIBUTE.missionRole]: missionRole,
        }),
    },
  });
}
