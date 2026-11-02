/**
 * Shared in-memory skeleton state for automation control-plane.
 *
 * This module holds the singleton state and accessor functions used
 * across control-plane action modules (runAutomation, getHistory, etc.).
 */

import { AutomationStatus } from '@factory/common/api/v0/automations';
import {
  AutomationErrorCode,
  AutomationPrivacyLevel,
  type AutomationError,
  type AutomationRunRecord,
  type AutomationRuntimeState,
  type AutomationTemplateId,
} from '@factory/common/automations';
import { toSessionPrivacy } from '@factory/utils/automations';

import { computeNextRunISO } from './computeNextRunISO';

import type { PendingRetryInfo } from './types';

interface SkeletonState {
  statuses: Map<string, AutomationStatus>;
  runHistory: Map<string, AutomationRunRecord[]>;
  currentRuns: Map<string, string>;
  degradedReasons: Map<string, string>;
  pendingRetries: Map<string, PendingRetryInfo>;
}

export function getRetryDelayMs(): number {
  return 5 * 60 * 1000;
}

export function getMaxRunHistory(): number {
  return 100;
}

function createSkeletonState(): SkeletonState {
  return {
    statuses: new Map(),
    runHistory: new Map(),
    currentRuns: new Map(),
    degradedReasons: new Map(),
    pendingRetries: new Map(),
  };
}

export const skeletonState = createSkeletonState();

export function getAutomationStatus(automationId: string): AutomationStatus {
  return skeletonState.statuses.get(automationId) ?? AutomationStatus.Active;
}

export function setAutomationStatus(
  automationId: string,
  status: AutomationStatus
): void {
  skeletonState.statuses.set(automationId, status);
}

/**
 * Pauses held in memory because writing them to HEARTBEAT.md failed
 * (AUT-2752). Only these may stay ahead of the file.
 */
const unwrittenPauses = new Set<string>();

export function setPauseUnwritten(automationId: string, unwritten: boolean): void {
  if (unwritten) {
    unwrittenPauses.add(automationId);
  } else {
    unwrittenPauses.delete(automationId);
  }
}

/**
 * Takes the pause from HEARTBEAT.md. Other processes (`droid automation
 * pause|resume`, a TUI's own daemon core) change it there, so a listing
 * follows the file both ways, not only into a pause; a degraded status and a
 * pause whose write failed are kept.
 */
function followHeartbeatPause(automationId: string, paused: boolean): void {
  const held = skeletonState.statuses.get(automationId);
  if (held === AutomationStatus.Degraded || unwrittenPauses.has(automationId)) {
    return;
  }
  skeletonState.statuses.set(
    automationId,
    paused ? AutomationStatus.Paused : AutomationStatus.Active
  );
}

export function notFoundError(id: string): AutomationError {
  return {
    code: AutomationErrorCode.NotFound,
    message: `Automation '${id}' not found`,
  };
}

function toPrivacyLevel(
  value: string | undefined
): AutomationPrivacyLevel | undefined {
  if (value === AutomationPrivacyLevel.Private) {
    return AutomationPrivacyLevel.Private;
  }
  if (value === AutomationPrivacyLevel.Organization) {
    return AutomationPrivacyLevel.Organization;
  }
  return undefined;
}

export function descriptorToRuntimeState(
  descriptor: {
    id: string;
    path: string;
    config: {
      id?: string;
      name: string;
      description?: string;
      schedule: { cadence: string };
      model?: string;
      reasoningEffort?: string;
      tags?: string[];
      paused?: boolean;
      privacyLevel?: string;
      sessionPrivacy?: string;
      createdBy?: {
        name: string;
        email?: string;
        avatarUrl?: string;
      };
      templateId?: AutomationTemplateId;
      forkedFrom?: string;
      workstreamId?: string;
      targetSessionId?: string;
    };
    structure: {
      hasHeartbeat: boolean;
      hasVisual: boolean;
      hasMemoryDir: boolean;
      hasReportsDir: boolean;
    };
  },
  status?: AutomationStatus
): AutomationRuntimeState {
  // A caller passing `status` just wrote it, from a descriptor read before.
  if (status === undefined) {
    followHeartbeatPause(descriptor.id, descriptor.config.paused === true);
  }
  const automationStatus = status ?? getAutomationStatus(descriptor.id);
  const runs = skeletonState.runHistory.get(descriptor.id) ?? [];
  const lastRun = runs[0];
  const currentRunId = skeletonState.currentRuns.get(descriptor.id);

  const isPaused = automationStatus === AutomationStatus.Paused;
  const nextRunAt = computeNextRunISO(descriptor.config.schedule, isPaused);

  return {
    id: descriptor.id,
    path: descriptor.path,
    config: {
      id: descriptor.config.id,
      name: descriptor.config.name,
      description: descriptor.config.description,
      schedule: descriptor.config.schedule,
      model: descriptor.config.model,
      reasoningEffort: descriptor.config.reasoningEffort,
      tags: descriptor.config.tags,
      privacyLevel: toPrivacyLevel(descriptor.config.privacyLevel),
      sessionPrivacy: toSessionPrivacy(descriptor.config.sessionPrivacy),
      createdBy: descriptor.config.createdBy,
      templateId: descriptor.config.templateId,
      forkedFrom: descriptor.config.forkedFrom,
      workstreamId: descriptor.config.workstreamId,
      targetSessionId: descriptor.config.targetSessionId,
    },
    status: automationStatus,
    lastRunAt: lastRun?.startedAt,
    nextRunAt,
    lastRunId: lastRun?.runId,
    lastRunStatus: lastRun?.status,
    isRunning: currentRunId !== undefined,
    currentRunId,
    structure: {
      hasHeartbeat: descriptor.structure.hasHeartbeat,
      hasVisual: descriptor.structure.hasVisual,
      hasMemoryDir: descriptor.structure.hasMemoryDir,
      hasReportsDir: descriptor.structure.hasReportsDir,
    },
    ...(automationStatus === AutomationStatus.Degraded && {
      degradedReason: skeletonState.degradedReasons.get(descriptor.id),
    }),
  };
}
