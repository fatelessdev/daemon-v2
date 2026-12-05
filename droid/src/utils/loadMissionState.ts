import {
  MissionState,
  type ProgressLogEntry,
} from '@factory/droid-sdk-core/protocol/droid';
import { createEmptyTokenUsage, sumTokenUsage } from '@factory/utils/session';

import { getMissionFileService } from '@/services/mission/MissionFileService';
import { getSessionService } from '@/services/SessionService';
import { MissionFileErrorType } from '@/utils/enums';
import type { MissionFileError, MissionStateResult } from '@/utils/types';

import type { TokenUsage } from '@factory/common/session/settings';

/**
 * Categorize a file operation error into a specific type
 */
function categorizeFileError(
  error: unknown,
  filePath: string
): MissionFileError {
  const err = error instanceof Error ? error : new Error(String(error));
  const code = (error as NodeJS.ErrnoException).code;

  if (code === 'ENOENT') {
    return {
      type: MissionFileErrorType.NotFound,
      message: `File not found: ${filePath}`,
      filePath,
      cause: err,
    };
  }

  if (code === 'EACCES' || code === 'EPERM') {
    return {
      type: MissionFileErrorType.PermissionError,
      message: `Permission denied: ${filePath}`,
      filePath,
      cause: err,
    };
  }

  if (err instanceof SyntaxError || err.name === 'SyntaxError') {
    return {
      type: MissionFileErrorType.ParseError,
      message: `Invalid JSON in ${filePath}: ${err.message}`,
      filePath,
      cause: err,
    };
  }

  return {
    type: MissionFileErrorType.ReadError,
    message: `Error reading ${filePath}: ${err.message}`,
    filePath,
    cause: err,
  };
}

/**
 * Load mission state with detailed error information
 */
export async function loadMissionStateWithDetails(
  sessionId: string
): Promise<MissionStateResult> {
  const missionFileService = getMissionFileService(sessionId);

  const exists = await missionFileService.missionExists();
  if (!exists) {
    return {
      success: false,
      error: {
        type: MissionFileErrorType.NotFound,
        message: 'Mission directory not found',
        filePath: missionFileService.getMissionDir(),
      },
    };
  }

  const filePaths = missionFileService.getFilePaths();
  const missionTitle = await missionFileService.readMissionTitle();

  // Try to read state.json
  let state;
  try {
    state = await missionFileService.readStateOrThrow();
  } catch (error) {
    const fileError = categorizeFileError(error, filePaths.state);
    // ENOENT for state.json is expected for planning missions.
    if (fileError.type !== MissionFileErrorType.NotFound) {
      return { success: false, error: fileError };
    }
    state = null;
  }
  const workingDirectory =
    state?.workingDirectory ??
    (await missionFileService.readWorkingDirectory());

  // Try to read features.json
  let featuresFile;
  try {
    featuresFile = await missionFileService.readFeaturesOrThrow();
  } catch (error) {
    const fileError = categorizeFileError(error, filePaths.features);
    // ENOENT for features.json is expected
    if (fileError.type !== MissionFileErrorType.NotFound) {
      return { success: false, error: fileError };
    }
    featuresFile = null;
  }

  // Try to read progress log
  let progressLog: ProgressLogEntry[];
  let derivedWorkerStates: Record<
    string,
    { startedAt: string; completedAt?: string; exitCode?: number }
  >;
  try {
    const result =
      await missionFileService.readProgressLogWithDerivedWorkerStatesOrThrow();
    progressLog = result.progressLog;
    derivedWorkerStates = result.derivedWorkerStates;
  } catch (error) {
    const fileError = categorizeFileError(error, filePaths.progressLog);
    if (fileError.type !== MissionFileErrorType.NotFound) {
      return { success: false, error: fileError };
    }
    progressLog = [];
    derivedWorkerStates = {};
  }

  // Aggregate worker session IDs from all features
  const allWorkerSessionIds = (featuresFile?.features ?? []).flatMap(
    (f) => f.workerSessionIds ?? []
  );

  const tokenUsageSessionIds = new Set([sessionId, ...allWorkerSessionIds]);
  let tokenUsageBySessionId: Record<string, TokenUsage> = {};
  try {
    const sessionService = getSessionService();
    const usage: Record<string, TokenUsage> = {};
    for (const id of tokenUsageSessionIds) {
      usage[id] =
        sessionService.readSessionInclusiveTokenUsage(id) ??
        createEmptyTokenUsage();
    }
    tokenUsageBySessionId = usage;
  } catch {
    // Token usage is optional - continue without it
  }

  const tokenUsage = sumTokenUsage(Object.values(tokenUsageBySessionId));

  // The mission can exist before state.json is created (e.g., after propose_mission
  // but before start_mission_run). In that case, treat it as planning.
  if (!state) {
    return {
      success: true,
      data: {
        state: MissionState.Planning,
        title: missionTitle ?? undefined,
        workingDirectory: workingDirectory ?? undefined,
        features: featuresFile?.features ?? [],
        progressLog,
        workerSessionIds: [],
        tokenUsage,
        tokenUsageBySessionId,
      },
    };
  }

  for (const workerSessionId of allWorkerSessionIds) {
    if (!derivedWorkerStates[workerSessionId]) {
      derivedWorkerStates[workerSessionId] = {
        startedAt: state.createdAt,
      };
    }
  }

  return {
    success: true,
    data: {
      state: state.state,
      title: missionTitle ?? undefined,
      workingDirectory: workingDirectory ?? undefined,
      features: featuresFile?.features ?? [],
      progressLog,
      workerSessionIds: allWorkerSessionIds,
      tokenUsageBySessionId,
      tokenUsage,
      workerStates:
        Object.keys(derivedWorkerStates).length > 0
          ? derivedWorkerStates
          : undefined,
    },
  };
}
