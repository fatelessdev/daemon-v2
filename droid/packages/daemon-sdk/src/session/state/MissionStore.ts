import {
  MissionState,
  type MissionFeature,
  type MissionSnapshot,
  type ProgressLogEntry,
  type WorkerStateInfo,
} from '@factory/droid-sdk-core/protocol/droid';

import { sumTokenUsage } from '../../deps';

import type { MissionStoreInterface } from '../types';
import type { TokenUsage } from '@factory/droid-sdk-core/protocol/session';

function sumSessionTokenUsage(
  tokenUsageBySessionId: Record<string, TokenUsage>
): TokenUsage | undefined {
  const usages = Object.values(tokenUsageBySessionId);
  if (usages.length === 0) {
    return undefined;
  }
  return sumTokenUsage(usages);
}

function deriveWorkerStateInfo(
  progressLog: ProgressLogEntry[],
  existingWorkerStates: Record<string, WorkerStateInfo>
): Record<string, WorkerStateInfo> {
  const nextWorkerStates = { ...existingWorkerStates };

  for (const entry of progressLog) {
    if (!('workerSessionId' in entry) || !entry.workerSessionId) {
      continue;
    }

    const workerSessionId = entry.workerSessionId;
    if (!nextWorkerStates[workerSessionId]) {
      nextWorkerStates[workerSessionId] = {
        startedAt: entry.timestamp,
      };
    }

    if (entry.type === 'worker_completed') {
      nextWorkerStates[workerSessionId] = {
        ...nextWorkerStates[workerSessionId],
        completedAt: entry.timestamp,
        exitCode: entry.exitCode,
      };
    }

    if (entry.type === 'worker_failed') {
      nextWorkerStates[workerSessionId] = {
        ...nextWorkerStates[workerSessionId],
        completedAt: entry.timestamp,
        exitCode: entry.exitCode ?? nextWorkerStates[workerSessionId]?.exitCode,
      };
    }
  }

  return nextWorkerStates;
}

export class MissionStore implements MissionStoreInterface {
  /**
   * Merge-tracked mission fields. Key presence doubles as "this store
   * actually received the field", so mergeFrom cannot desync a set-flag from
   * its value and a future field added here is merge-safe by construction.
   */
  private data: {
    title?: string | null;
    state?: MissionState;
    features?: MissionFeature[];
    progressLog?: ProgressLogEntry[];
  } = {};

  private workerSessionIds = new Set<string>();

  private workerStates: Record<string, WorkerStateInfo> = {};

  private tokenUsageBySessionId: Record<string, TokenUsage> = {};

  private listeners = new Set<() => void>();

  private cachedSnapshot: MissionSnapshot | null = null;

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    this.cachedSnapshot = null;
    for (const listener of this.listeners) {
      listener();
    }
  }

  /**
   * Carry data from a session's provisional store into this one when the
   * session gets re-associated with its mission. Only fields the source
   * actually received are taken; pristine fields never clobber data already
   * held here (a freshly self-associated store must not wipe a populated
   * mission store). Workers and token usage are unioned.
   */
  mergeFrom(other: MissionStore): void {
    // Pristine sources are the common re-association case; skip the merge so
    // listeners aren't notified (and the snapshot cache dropped) for nothing.
    const sourceIsPristine =
      Object.keys(other.data).length === 0 &&
      other.workerSessionIds.size === 0 &&
      Object.keys(other.workerStates).length === 0 &&
      Object.keys(other.tokenUsageBySessionId).length === 0;
    if (sourceIsPristine) {
      return;
    }

    this.data = { ...this.data, ...other.data };
    for (const workerSessionId of other.workerSessionIds) {
      this.workerSessionIds.add(workerSessionId);
    }
    this.workerStates = { ...this.workerStates, ...other.workerStates };
    this.tokenUsageBySessionId = {
      ...this.tokenUsageBySessionId,
      ...other.tokenUsageBySessionId,
    };
    this.notify();
  }

  getSnapshot(): MissionSnapshot {
    if (this.cachedSnapshot) {
      return this.cachedSnapshot;
    }

    this.cachedSnapshot = {
      state: this.data.state ?? MissionState.AwaitingInput,
      title: this.data.title ?? undefined,
      features: [...(this.data.features ?? [])],
      progressLog: [...(this.data.progressLog ?? [])],
      workerSessionIds: Array.from(this.workerSessionIds),
      workerStates:
        Object.keys(this.workerStates).length > 0
          ? { ...this.workerStates }
          : undefined,
      tokenUsageBySessionId:
        Object.keys(this.tokenUsageBySessionId).length > 0
          ? { ...this.tokenUsageBySessionId }
          : undefined,
      tokenUsage: sumSessionTokenUsage(this.tokenUsageBySessionId),
    };

    return this.cachedSnapshot;
  }

  setState(state: MissionState): void {
    this.data.state = state;
    this.notify();
  }

  setTitle(title: string | null): void {
    this.data.title = title;
    this.notify();
  }

  setFeatures(features: MissionFeature[]): void {
    this.data.features = [...features];
    for (const feature of features) {
      for (const workerSessionId of feature.workerSessionIds ?? []) {
        this.workerSessionIds.add(workerSessionId);
      }
    }
    this.notify();
  }

  setProgressLog(entries: ProgressLogEntry[]): void {
    this.data.progressLog = [...entries];
    this.workerStates = deriveWorkerStateInfo(entries, this.workerStates);
    for (const workerSessionId of Object.keys(this.workerStates)) {
      this.workerSessionIds.add(workerSessionId);
    }
    this.notify();
  }

  setTokenUsageBySessionId(
    tokenUsageBySessionId: Record<string, TokenUsage>
  ): void {
    this.tokenUsageBySessionId = { ...tokenUsageBySessionId };
    this.notify();
  }

  addWorker(workerSessionId: string): void {
    this.workerSessionIds.add(workerSessionId);
    this.workerStates[workerSessionId] ??= {
      startedAt: new Date().toISOString(),
    };
    this.notify();
  }

  addWorkerWithState(workerSessionId: string, state: WorkerStateInfo): void {
    this.workerSessionIds.add(workerSessionId);
    this.workerStates[workerSessionId] = state;
    this.notify();
  }

  completeWorker(workerSessionId: string, exitCode: number): void {
    this.workerSessionIds.add(workerSessionId);
    this.workerStates[workerSessionId] = {
      startedAt:
        this.workerStates[workerSessionId]?.startedAt ??
        new Date().toISOString(),
      completedAt: new Date().toISOString(),
      exitCode,
    };
    this.notify();
  }

  hasWorkerSession(workerSessionId: string): boolean {
    return this.workerSessionIds.has(workerSessionId);
  }

  setSessionTokenUsage(sessionId: string, tokenUsage: TokenUsage): void {
    this.tokenUsageBySessionId = {
      ...this.tokenUsageBySessionId,
      [sessionId]: tokenUsage,
    };
    this.notify();
  }
}
