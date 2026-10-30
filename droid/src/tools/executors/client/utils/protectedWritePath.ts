import { resolveWriteTarget } from '@factory/runtime/shell';

import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import type { ProtectedWriteError } from '@/tools/executors/client/utils/types';
import type { CliClientToolDependencies } from '@/tools/types';
import { isPathInArtifactsDir } from '@/utils/artifactsProtection';
import { isAutomationStateFile } from '@/utils/automationFileProtection';
import {
  AUTOMATION_STATE_FILE_LLM_ERROR,
  AUTOMATION_STATE_FILE_USER_ERROR,
} from '@/utils/constants';
import {
  isMissionSystemFile,
  isMissionWorkerExecution,
  isMissionWorkerProtectedFile,
} from '@/utils/missionFileProtection';

function checkPath(
  filePath: string,
  dependencies: CliClientToolDependencies,
  verb: string
): ProtectedWriteError | undefined {
  if (isPathInArtifactsDir(filePath)) {
    return {
      llmError: `Cannot ${verb} files in artifacts directory. This directory is reserved for system-generated outputs.`,
      userError: `Cannot ${verb} files in artifacts directory`,
    };
  }
  if (isMissionSystemFile(filePath)) {
    return {
      llmError: `Cannot ${verb} mission system files (state.json, progress_log.jsonl, model-settings.json). These files are managed by the system.`,
      userError: `Cannot ${verb} mission system files`,
    };
  }
  // The daemon owns the automation identity file.
  if (isAutomationStateFile(filePath)) {
    return {
      llmError: AUTOMATION_STATE_FILE_LLM_ERROR,
      userError: AUTOMATION_STATE_FILE_USER_ERROR,
    };
  }
  if (
    isMissionWorkerExecution(dependencies) &&
    isMissionWorkerProtectedFile(filePath)
  ) {
    return {
      llmError: `Cannot ${verb} features.json from a mission worker or validator session. features.json is managed by the orchestrator; report results with EndFeatureRun or return control to the orchestrator.`,
      userError: `Cannot ${verb} features.json from a worker session`,
    };
  }
  const spaceWriteError = getSpaceSyncService().checkToolWrite(filePath);
  if (spaceWriteError) {
    return {
      llmError: spaceWriteError,
      userError: `Cannot ${verb} this shared space file`,
    };
  }
  return undefined;
}

/**
 * The error for a path that file tools must never create, change, or remove,
 * checked at the path as given and at the file a write would actually touch
 * through symlinks. A path whose symlinks cannot be resolved is refused, so a
 * guard never passes a write it could not locate. `verb` completes "Cannot
 * <verb> ..." in the messages.
 */
export function checkProtectedWritePath(
  absPath: string,
  dependencies: CliClientToolDependencies,
  verb: string
): ProtectedWriteError | undefined {
  const resolved = resolveWriteTarget(absPath);
  if (resolved === undefined) {
    return {
      llmError: `Cannot ${verb} ${absPath}: its symlinks could not be resolved (a symlink loop or too many links), so the file it would change is unknown. Write to the real path instead.`,
      userError: `Cannot ${verb} a path whose symlinks could not be resolved`,
    };
  }
  for (const candidate of new Set([absPath, resolved])) {
    const error = checkPath(candidate, dependencies, verb);
    if (error) return error;
  }
  return undefined;
}
