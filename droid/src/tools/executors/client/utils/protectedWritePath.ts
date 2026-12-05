import {
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_SKILLS_DIR,
} from '@factory/common/automations';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { getFlag } from '@factory/runtime/feature-flags';
import { resolveWriteTarget } from '@factory/runtime/shell';
import { getAutomationRunContext } from '@factory/utils/session';

import { getSessionService } from '@/services/SessionService';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import type { ProtectedWriteError } from '@/tools/executors/client/utils/types';
import type { CliClientToolDependencies } from '@/tools/types';
import { isPathInArtifactsDir } from '@/utils/artifactsProtection';
import {
  automationDirsOfSectionPath,
  isAutomationSectionPath,
  isAutomationStateFile,
  isScaffoldHostedOnExecutionTemplate,
  isWriteInsideAutomationSectionDir,
  resolveToolAutomationRunDirs,
} from '@/utils/automationFileProtection';
import {
  AUTOMATION_FILES_CLOUD_OWNED_RUN_WRITE_LLM_ERROR,
  AUTOMATION_FILES_CLOUD_OWNED_RUN_WRITE_USER_ERROR,
  AUTOMATION_FILES_RUN_WRITE_LLM_ERROR,
  AUTOMATION_FILES_RUN_WRITE_USER_ERROR,
  AUTOMATION_STATE_FILE_LLM_ERROR,
  AUTOMATION_STATE_FILE_USER_ERROR,
} from '@/utils/constants';
import {
  isMissionSystemFile,
  isMissionWorkerExecution,
  isMissionWorkerProtectedFile,
} from '@/utils/missionFileProtection';

import type { AutomationContentSection } from '@factory/common/automations';
import type { AutomationRunContextTagMetadata } from '@factory/common/session';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/**
 * The session tags a tool call runs under. A captured execution context is
 * authoritative even when it carries no tags (a Script-launched tool must not
 * read a later ambient session); ambient tags are the fallback for direct
 * callers.
 */
export function getToolSessionTags(
  dependencies: Pick<CliClientToolDependencies, 'sessionExecutionContext'>
): SessionTag[] | undefined {
  const context = dependencies.sessionExecutionContext;
  return context
    ? context.sessionTags
    : getSessionService().getCurrentSessionTags();
}

/**
 * The automation run a tool call runs for, if any: the run session itself or
 * a subagent or Mission agent it spawned. Tags only, no I/O: this runs on
 * every write.
 */
export function getToolAutomationRunContext(
  dependencies: Pick<
    CliClientToolDependencies,
    'sessionId' | 'sessionExecutionContext'
  >
): AutomationRunContextTagMetadata | undefined {
  return getAutomationRunContext(
    getToolSessionTags(dependencies),
    dependencies.sessionId
  );
}

/**
 * The scaffold sections a run changes only through EditAutomationFiles:
 * the one write path that never overwrites a user's edit unseen, and for
 * skills also keeps every SKILL.md loadable. Both are guarded while the
 * tool's flag is on, and also while the dispatch marked the scaffold as
 * hosted on an execution-template Computer (`isScaffoldOwnedByCloud`),
 * whose upload drops a write made here.
 */
const RUN_GUARDED_SECTIONS: readonly AutomationContentSection[] = [
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_SKILLS_DIR,
];

/** The refusal for a run's write into a guarded section while the edit tool's flag is on; it points to the tool. */
const FLAGGED_RUN_WRITE_ERROR: ProtectedWriteError = {
  llmError: AUTOMATION_FILES_RUN_WRITE_LLM_ERROR,
  userError: AUTOMATION_FILES_RUN_WRITE_USER_ERROR,
};

/**
 * The refusal for a write held by the dispatch's mark alone, with this
 * droid's flag off. EditAutomationFiles is registered with that flag as its
 * live availability, so the flagged refusal would point to a tool the model
 * cannot call; this one names none.
 */
const CLOUD_OWNED_RUN_WRITE_ERROR: ProtectedWriteError = {
  llmError: AUTOMATION_FILES_CLOUD_OWNED_RUN_WRITE_LLM_ERROR,
  userError: AUTOMATION_FILES_CLOUD_OWNED_RUN_WRITE_USER_ERROR,
};
/**
 * Whether a run's write lands in the `section` of its own automation. Only
 * its own: the edit tool covers the run's automation alone, and the file
 * service treats a run's edit of another automation as the user's, so
 * those files have no other write path. When the run's section directory
 * cannot be located the check falls back to every automation's section by
 * spelling, refusing more rather than less.
 */
function isRunWriteIntoOwnSection(
  filePath: string,
  section: AutomationContentSection,
  runContext: AutomationRunContextTagMetadata,
  dependencies: CliClientToolDependencies
): boolean {
  const dirs = resolveToolAutomationRunDirs(runContext, section, dependencies);
  return dirs === undefined
    ? isAutomationSectionPath(filePath, section)
    : dirs.scaffolds.some(({ sectionDir }) =>
        isWriteInsideAutomationSectionDir(filePath, sectionDir)
      );
}

/**
 * Whether the dispatch marked the scaffold this write lands in as hosted on
 * an execution-template Computer (`hostedOnExecutionTemplate` in its state
 * file): the mark drops the run's `memory/` and `skills/` writes from the
 * upload, so a write there would be lost whatever this droid's own flag
 * says. The mark is read from every scaffold that may be the run's (their
 * directories as discovered, not the parent of a section directory, which
 * a section that is a link leads away from): the one told to be it, or the
 * several copies of one scaffold it cannot choose between, which carry the
 * same state, so any one marked refuses the write rather than let it be
 * lost. Without a scaffold tied to the run, every one the path's spelling
 * names is read (a scaffold nested under another's `skills/` makes the
 * file both automations' business). A state file is read bounded and
 * without following a link, as every sibling automation's is when the
 * run's own is looked for.
 */
function isScaffoldOwnedByCloud(
  filePath: string,
  section: AutomationContentSection,
  runContext: AutomationRunContextTagMetadata,
  dependencies: CliClientToolDependencies
): boolean {
  const dirs = resolveToolAutomationRunDirs(runContext, section, dependencies);
  const candidates =
    dirs?.scaffolds.map(({ automationDir }) => automationDir) ??
    automationDirsOfSectionPath(filePath, section);
  return candidates.some(isScaffoldHostedOnExecutionTemplate);
}

/**
 * The refusal for a run's write into a guarded section, when its guard
 * applies: the tool's flag is on (the refusal points to the edit tool), or
 * the dispatch marked the scaffold as hosted on an execution-template
 * Computer, which holds whatever this droid's flag says since the upload
 * drops the write either way; that refusal names no tool, the flag being
 * the edit tool's availability. The mark is read only for a write that
 * lands in a section of the run's own scaffold.
 */
function findRunGuardedWriteError(
  filePath: string,
  runContext: AutomationRunContextTagMetadata,
  dependencies: CliClientToolDependencies
): ProtectedWriteError | undefined {
  const flagged = getFlag(FactoryFeatureFlags.AutomationMemoryTools);
  for (const section of RUN_GUARDED_SECTIONS) {
    if (
      !isRunWriteIntoOwnSection(filePath, section, runContext, dependencies)
    ) {
      continue;
    }
    if (flagged) return FLAGGED_RUN_WRITE_ERROR;
    if (isScaffoldOwnedByCloud(filePath, section, runContext, dependencies)) {
      return CLOUD_OWNED_RUN_WRITE_ERROR;
    }
  }
  return undefined;
}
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
  // A run changes the rest of its memory/, and its skills/, through the
  // edit tool. Cheapest check first: the tag-only run check, so the
  // directory lookup and the path check's symlink walk run only for
  // run-context sessions; both sections are checked for a run whatever the
  // flag says, since the dispatch's mark guards them too.
  const runContext = getToolAutomationRunContext(dependencies);
  if (runContext !== undefined) {
    const refusal = findRunGuardedWriteError(
      filePath,
      runContext,
      dependencies
    );
    if (refusal !== undefined) {
      return {
        llmError: `Cannot ${verb} ${refusal.llmError}`,
        userError: `Cannot ${verb} ${refusal.userError}`,
      };
    }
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
      userError: `Cannot ${verb} this Shared File Space file`,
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
