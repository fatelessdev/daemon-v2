import fs from 'fs';
import path from 'path';

import {
  DecompSessionType,
  FeatureStatus,
  MissionState,
  ProgressLogEntryType,
} from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import { isErrnoException } from '@factory/utils/errors';
import {
  MISSION_ARTIFACT_METADATA_FILES,
  MISSION_RUNTIME_CUSTOM_MODELS_FILENAME,
  MissionArtifactReadOperation,
  extractMissionTitleFromMarkdown,
  getMissionActiveElapsedMs,
} from '@factory/utils/mission';

import { getFactoryHomeOperationalPath } from '../../cli/src/home';
import { arePathsEqual } from '../../shell/src/path-comparison';

import type { LocalMissionEntry, LocalMissionSession } from './types';
import type { FactoryMissionArtifactMetadata } from '@factory/common/session';
import type {
  MissionArtifactReadError,
  MissionElapsedProgressEntry,
  ReadMissionArtifactMetadataOptions,
} from '@factory/utils/mission';

function sanitizeDirName(name: string): string | null {
  const sanitized = path.basename(name);
  if (!sanitized || sanitized === '.' || sanitized === '..') {
    return null;
  }
  return sanitized;
}

/**
 * Checks the mission writer's overlay before fresh Generated authority is minted.
 * Noncanonical paths return false; filesystem errors reject the promise.
 * The configured missions root may relocate, but the mission/file may not redirect.
 */
export async function isCanonicalMissionRuntimeSettingsPath(
  missionId: string,
  requestedPath: string
): Promise<boolean> {
  const missionsDir = getFactoryHomeOperationalPath('missions');
  const overlay = path.join(missionId, MISSION_RUNTIME_CUSTOM_MODELS_FILENAME);
  if (
    sanitizeDirName(missionId) !== missionId ||
    missionId.includes('\\') ||
    !path.isAbsolute(requestedPath) ||
    !arePathsEqual(requestedPath, path.join(missionsDir, overlay))
  ) {
    return false;
  }
  const canonicalRoot = await fs.promises.realpath(missionsDir);
  const canonicalPath = await fs.promises.realpath(requestedPath);
  return arePathsEqual(canonicalPath, path.join(canonicalRoot, overlay));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function emitReadError(
  onReadError: ReadMissionArtifactMetadataOptions['onReadError'],
  error: MissionArtifactReadError
): void {
  onReadError?.(error);
}

function toMissionState(value: unknown): MissionState | null {
  for (const state of Object.values(MissionState)) {
    if (value === state) {
      return state;
    }
  }
  return null;
}

function toProgressLogEntryType(value: unknown): ProgressLogEntryType | null {
  for (const entryType of Object.values(ProgressLogEntryType)) {
    if (value === entryType) {
      return entryType;
    }
  }
  return null;
}

function readMissionJsonFile(
  missionDir: string,
  fileName: string,
  onReadError?: ReadMissionArtifactMetadataOptions['onReadError']
): Record<string, unknown> | null {
  const filePath = path.join(missionDir, fileName);
  if (!fs.existsSync(filePath)) {
    return null;
  }

  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) ? parsed : null;
  } catch (error) {
    emitReadError(onReadError, {
      operation: MissionArtifactReadOperation.MissionJson,
      error,
      fileName,
    });
    logWarn('Failed to read mission JSON artifact metadata', {
      name: fileName,
      cause: error,
      type: MissionArtifactReadOperation.MissionJson,
    });
  }
  return null;
}

function readMissionFeatureCounts(
  missionDir: string,
  onReadError?: ReadMissionArtifactMetadataOptions['onReadError']
): Pick<FactoryMissionArtifactMetadata, 'completedFeatures' | 'totalFeatures'> {
  const fileName = MISSION_ARTIFACT_METADATA_FILES.features;
  const filePath = path.join(missionDir, fileName);
  if (!fs.existsSync(filePath)) {
    return {};
  }

  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const parsed: unknown = JSON.parse(content);
    const features = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.features)
        ? parsed.features
        : null;

    if (!features) {
      return {};
    }

    return {
      completedFeatures: features.filter(
        (feature) =>
          isRecord(feature) && feature.status === FeatureStatus.Completed
      ).length,
      totalFeatures: features.length,
    };
  } catch (error) {
    emitReadError(onReadError, {
      operation: MissionArtifactReadOperation.MissionJson,
      error,
      fileName,
    });
    logWarn('Failed to read mission feature count metadata', {
      name: fileName,
      cause: error,
      type: MissionArtifactReadOperation.MissionJson,
    });
  }

  return {};
}

function readMissionTextFile(
  missionDir: string,
  fileName: string,
  onReadError?: ReadMissionArtifactMetadataOptions['onReadError']
): string | null {
  const filePath = path.join(missionDir, fileName);
  if (!fs.existsSync(filePath)) {
    return null;
  }

  try {
    return fs.readFileSync(filePath, 'utf-8').trim();
  } catch (error) {
    emitReadError(onReadError, {
      operation: MissionArtifactReadOperation.MissionText,
      error,
      fileName,
    });
    logWarn('Failed to read mission text artifact metadata', {
      name: fileName,
      cause: error,
      type: MissionArtifactReadOperation.MissionText,
    });
  }
  return null;
}

function readMissionProgressLog(
  missionDir: string,
  onReadError?: ReadMissionArtifactMetadataOptions['onReadError']
): MissionElapsedProgressEntry[] {
  const fileName = MISSION_ARTIFACT_METADATA_FILES.progressLog;
  const progressLogPath = path.join(missionDir, fileName);
  if (!fs.existsSync(progressLogPath)) {
    return [];
  }

  try {
    const progressLogContent = fs.readFileSync(progressLogPath, 'utf-8');

    return progressLogContent
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .flatMap((line) => {
        try {
          const parsed: unknown = JSON.parse(line);
          if (!isRecord(parsed) || typeof parsed.timestamp !== 'string') {
            return [];
          }
          const entryType = toProgressLogEntryType(parsed.type);
          return entryType === null
            ? []
            : [{ type: entryType, timestamp: parsed.timestamp }];
        } catch (error) {
          emitReadError(onReadError, {
            operation: MissionArtifactReadOperation.MissionProgressLogEntry,
            error,
            fileName,
          });
          logWarn('Failed to read mission progress log entry metadata', {
            name: fileName,
            cause: error,
            type: MissionArtifactReadOperation.MissionProgressLogEntry,
          });
        }
        return [];
      });
  } catch (error) {
    emitReadError(onReadError, {
      operation: MissionArtifactReadOperation.MissionProgressLog,
      error,
      fileName,
    });
    logWarn('Failed to read mission progress log metadata', {
      name: fileName,
      cause: error,
      type: MissionArtifactReadOperation.MissionProgressLog,
    });
  }
  return [];
}

/**
 * Lists the session ids that have a mission artifact directory under
 * `missionsDir`. Returns an empty list when the directory does not exist.
 */
export function listMissionArtifactSessionIds(missionsDir: string): string[] {
  try {
    return fs
      .readdirSync(missionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return [];
    }
    logWarn('Failed to list mission artifact directories', {
      cause: error,
    });
    return [];
  }
}

/**
 * Merges artifact-sourced and session-tag-sourced mission entries into a
 * single list sorted by recency, deduplicated by session id. Sessions with a
 * known non-orchestrator role suppress stale artifacts for that session.
 */
export function mergeLocalMissionEntries<TSession extends LocalMissionSession>({
  artifactSessionIds,
  readMissionMetadata,
  sessions,
}: {
  artifactSessionIds: string[];
  readMissionMetadata: (
    sessionId: string
  ) => FactoryMissionArtifactMetadata | undefined;
  sessions: TSession[];
}): LocalMissionEntry<TSession>[] {
  const sessionsById = new Map(
    sessions.map((session) => [session.sessionId, session])
  );
  const entriesBySessionId = new Map<string, LocalMissionEntry<TSession>>();

  for (const sessionId of artifactSessionIds) {
    const session = sessionsById.get(sessionId);
    if (
      session?.role.known &&
      session.role.role !== DecompSessionType.Orchestrator
    ) {
      continue;
    }

    const mission = readMissionMetadata(sessionId) ?? {
      state: MissionState.Planning,
    };
    const missionTimestampMs =
      Date.parse(mission.updatedAt ?? mission.createdAt ?? '') || 0;
    entriesBySessionId.set(sessionId, {
      mission,
      ...(session ? { session } : {}),
      sessionId,
      source: 'artifact',
      updatedAtMs: Math.max(session?.updatedAtMs ?? 0, missionTimestampMs),
    });
  }

  for (const session of sessions) {
    const role = session.role.known ? session.role.role : undefined;
    if (
      entriesBySessionId.has(session.sessionId) ||
      role !== DecompSessionType.Orchestrator
    ) {
      continue;
    }

    entriesBySessionId.set(session.sessionId, {
      mission: {
        state: MissionState.Planning,
        ...(session.title ? { title: session.title } : {}),
        ...(session.cwd ? { workingDirectory: session.cwd } : {}),
      },
      session,
      sessionId: session.sessionId,
      source: 'session-tag',
      updatedAtMs: session.updatedAtMs,
    });
  }

  return Array.from(entriesBySessionId.values()).sort(
    (a, b) => b.updatedAtMs - a.updatedAtMs
  );
}

export function readMissionArtifactMetadataForSession({
  missionsDir,
  sessionId,
  onReadError,
  fallbackStateToPlanning,
}: ReadMissionArtifactMetadataOptions):
  | FactoryMissionArtifactMetadata
  | undefined {
  const safeSessionDirName = sanitizeDirName(sessionId);
  if (safeSessionDirName === null) {
    return undefined;
  }

  const missionDir = path.join(missionsDir, safeSessionDirName);
  if (!fs.existsSync(missionDir)) {
    return undefined;
  }

  const stateFileName = MISSION_ARTIFACT_METADATA_FILES.state;
  const stateFilePath = path.join(missionDir, stateFileName);
  const hasStateFile = fs.existsSync(stateFilePath);
  const stateFile = readMissionJsonFile(missionDir, stateFileName, onReadError);
  const parsedState =
    stateFile === null && !hasStateFile
      ? MissionState.Planning
      : toMissionState(stateFile?.state);
  const state =
    parsedState ?? (fallbackStateToPlanning ? MissionState.Planning : null);
  if (state === null) {
    return undefined;
  }
  const workingDirectory =
    typeof stateFile?.workingDirectory === 'string'
      ? stateFile.workingDirectory
      : readMissionTextFile(
          missionDir,
          MISSION_ARTIFACT_METADATA_FILES.workingDirectory,
          onReadError
        );
  const missionMd = readMissionTextFile(
    missionDir,
    MISSION_ARTIFACT_METADATA_FILES.mission,
    onReadError
  );
  const progressLog = readMissionProgressLog(missionDir, onReadError);
  const stateCompletedFeatures =
    typeof stateFile?.completedFeatures === 'number'
      ? stateFile.completedFeatures
      : undefined;
  const stateTotalFeatures =
    typeof stateFile?.totalFeatures === 'number'
      ? stateFile.totalFeatures
      : undefined;
  const artifactFeatureCounts =
    stateCompletedFeatures === undefined || stateTotalFeatures === undefined
      ? readMissionFeatureCounts(missionDir, onReadError)
      : {};
  const completedFeatures =
    stateCompletedFeatures ?? artifactFeatureCounts.completedFeatures;
  const totalFeatures =
    stateTotalFeatures ?? artifactFeatureCounts.totalFeatures;
  const title = extractMissionTitleFromMarkdown(missionMd);
  const createdAt =
    typeof stateFile?.createdAt === 'string' ? stateFile.createdAt : undefined;
  const updatedAt =
    typeof stateFile?.updatedAt === 'string' ? stateFile.updatedAt : undefined;
  const elapsedMs = getMissionActiveElapsedMs({ state, progressLog });

  return {
    state,
    ...(title ? { title } : {}),
    ...(workingDirectory ? { workingDirectory } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(elapsedMs !== null ? { elapsedMs } : {}),
    ...(completedFeatures !== undefined ? { completedFeatures } : {}),
    ...(totalFeatures !== undefined ? { totalFeatures } : {}),
  };
}
