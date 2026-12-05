import { randomUUID } from 'crypto';

import { logException } from '@factory/logging';
import {
  isWorktreeBranchUnavailableError,
  isWorktreeDirDeprecatedError,
  resolveCliWorktreesRoot,
  setupCliWorktree,
} from '@factory/runtime/git';

import type { TuiOptions } from '@/entrypoints/tui/types';
import {
  getWorktreeBranchUnavailableMessage,
  getWorktreeDirDeprecationMessage,
} from '@/i18n';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { getFolderTrustService } from '@/services/FolderTrustService';
import { settingsService } from '@/services/SettingsService';
import { exitWithCode } from '@/utils/exitWithCode';
import {
  rescopeSettingsAfterCwdChange,
  setAgentWorkingDirectory,
} from '@/utils/sessionCwd';

export async function setupTuiWorktree(
  options: TuiOptions,
  ensureFlagsWarm: () => Promise<unknown>
): Promise<boolean> {
  if (options.worktree === undefined) {
    return true;
  }

  try {
    await ensureFlagsWarm();
    const worktreesRoot = resolveCliWorktreesRoot({
      worktreeDirFlag: options.worktreeDir,
      worktreeDirectorySetting: settingsService.getWorktreeDirectory(),
    });
    // The TUI creates its session later in the interactive app, so the
    // checkout's group directory uses a random token in place of the session
    // id ending the daemon would use.
    const { worktreeInfo, reservation } = await setupCliWorktree({
      worktreeOption: options.worktree,
      worktreeName: randomUUID().slice(-8),
      worktreesRoot,
      seedWorktreeIncludes: true,
      print: (message: string) => {
        process.stderr.write(`${message}\n`);
      },
    });
    // This launch just created the checkout from the trusted repository (on
    // the branch it asked for); a reused checkout has no such provenance.
    // Read before the chdir: settings are still scoped to the launch folder.
    const inheritsTrust =
      worktreeInfo.isNewlyCreated &&
      !getFolderTrustService().needsTrustDecision();
    // The process's own hold on the checkout replaces setup's reservation.
    try {
      await setAgentWorkingDirectory(worktreeInfo.path);
    } finally {
      reservation.release();
    }
    // The bootstrap cached the launch checkout's cwd-anchored settings; the
    // trust gate and project config must read the checkout entered here.
    await rescopeSettingsAfterCwdChange();
    // Persisted, not held in memory: the session's settings are resolved by
    // its own SettingsManager (per agent, in-process or in a subprocess),
    // which reads trust only from user settings.
    if (inheritsTrust) {
      await getFolderTrustService().trustCurrentFolder();
    }
    getExecRuntimeConfig().setWorktreeInfo(worktreeInfo);
    process.stderr.write(
      worktreeInfo.isNewlyCreated
        ? `Created worktree at ${worktreeInfo.path} (branch: ${worktreeInfo.branch})\n`
        : `Using existing worktree at ${worktreeInfo.path} (branch: ${worktreeInfo.branch})\n`
    );
    return true;
  } catch (error) {
    const rawErrorMessage =
      error instanceof Error ? error.message : String(error);
    const errorMessage = isWorktreeDirDeprecatedError(error)
      ? getWorktreeDirDeprecationMessage()
      : isWorktreeBranchUnavailableError(error)
        ? getWorktreeBranchUnavailableMessage(rawErrorMessage)
        : rawErrorMessage;
    process.stderr.write(`Error: ${errorMessage}\n`);
    logException(error, 'Worktree setup failed');
    await exitWithCode(1);
    return false;
  }
}
