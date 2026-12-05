import fs from 'fs';
import path from 'path';

import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  CheckoutRemovalInProgressError,
  claimCheckout,
} from '@factory/runtime/git';
import { PluginMarketplaceManager } from '@factory/runtime/settings';
import { expandTilde } from '@factory/runtime/shell';

import {
  getAgentProcessHost,
  getAgentRuntimeScope,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { getFolderTrustService } from '@/services/FolderTrustService';
import { getMcpServiceIfCreated } from '@/services/mcp/McpService';
import { refreshPrServiceIfStarted } from '@/services/PrService';
import { getSandboxService } from '@/services/SandboxService';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { DynamicContextDiscovery } from '@/utils/dynamicContextDiscovery';
import { restartSystemInfoPrefetch } from '@/utils/systemInfo';
import type { DirectoryPluginInstallPass } from '@/utils/types';

async function reinitializeSandboxForCwd(): Promise<void> {
  try {
    const resolved = await getSettingsService()
      .getManager()
      .getResolvedSettings();
    const newSandboxSettings = resolved.general?.sandbox;
    await getSandboxService().reinitialize(newSandboxSettings);
  } catch (error) {
    logWarn('[SessionCwd] Failed to reinitialize sandbox after CWD change', {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

async function runPluginInstallPass(
  workingDirectory: string,
  retryBackoff: boolean
): Promise<void> {
  try {
    const { getRuntimeAuthConfig } = await import('@/environment');
    if (getRuntimeAuthConfig().airgapEnabled) return;
    if (getFolderTrustService().needsTrustPromptForPath(workingDirectory)) {
      logWarn('[SessionCwd] Skipped plugin install for an untrusted folder');
      return;
    }
    await PluginMarketplaceManager.getInstance().ensureInstalledForDirectory(
      workingDirectory,
      { retryBackoff }
    );
  } catch (error) {
    logWarn('[SessionCwd] Failed to ensure plugins installed for directory', {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Start acquiring the marketplaces and plugins enabled for a working
 * directory and return the pass's true completion. Readers never wait on it:
 * they serve what is already installed, and completion invalidates settings
 * consumers (skills, commands, hooks, MCP) through `settings-changed`. Await
 * it only to act on newly installed content. Never rejects: failures are
 * logged and absorbed. The manager joins a pass already running for the same
 * directory, and its marketplace mutation lock acquires each marketplace once
 * across processes. A repository's settings can declare marketplaces and
 * plugins, and installing them persists their hooks and MCP servers in the
 * user's home, so in the interactive TUI a folder that still needs a trust
 * decision installs nothing: the TUI asks before entering a folder, and its
 * startup pass starts only once the launch folder is trusted.
 */
export async function startPluginInstallPass(
  workingDirectory = getAgentWorkingDirectory()
): Promise<void> {
  await runPluginInstallPass(workingDirectory, false);
}

/**
 * `startPluginInstallPass` for the agent's working directory, retrying the
 * marketplace installs a `backoff` stamp holds back. For a caller that knows
 * repository access changed, which the sync fingerprint cannot see. Never
 * rejects.
 */
export async function retryPluginInstallPass(): Promise<void> {
  await runPluginInstallPass(getAgentWorkingDirectory(), true);
}

/**
 * One plugin install pass for an entrypoint startup whose paths can converge
 * on the same final directory: the first call captures its directory, the
 * pass starts only after `startAfter` resolves, and every call returns its
 * completion. A rejected `startAfter` skips acquisition and is logged; the
 * completion never rejects. A pass that finished without a sync stamp (a
 * transient failure) is not retried within the same startup.
 */
export function createDirectoryPluginInstallPass(
  startAfter: Promise<unknown>
): DirectoryPluginInstallPass {
  let pass: Promise<void> | undefined;
  return (workingDirectory = getAgentWorkingDirectory()) => {
    pass ??= startAfter
      .then(() => startPluginInstallPass(workingDirectory))
      .catch((error: unknown) => {
        logWarn('[SessionCwd] Plugin install pass prerequisite failed', {
          cause: error instanceof Error ? error.message : String(error),
        });
      });
    return pass;
  };
}

/**
 * Moves the current agent, claiming the checkouts containing `cwd` first: a
 * checkout a removal has closed refuses with
 * `CheckoutRemovalInProgressError`, and a removal that starts afterwards is
 * refused by the claim, which the host holds from the move on.
 *
 * The agent enters the directory `cwd` resolves to now, which is the one
 * claimed: a path through a link names another directory once the link is
 * pointed elsewhere, and the claim would not follow it. Only links are
 * resolved, by Node's own walk: the operating system's resolution
 * (`fs.promises.realpath`) also respells what is no link, a Windows short
 * name into its long one, and whatever compares paths as text would stop
 * matching the directory the session was given.
 */
export async function setAgentWorkingDirectory(cwd: string): Promise<void> {
  const directory = fs.realpathSync(cwd);
  await getAgentProcessHost().chdir(directory, await claimCheckout(directory));
}

/**
 * Holds the directory the current agent already runs in. Entrypoints call it
 * once their working directory has settled; moves after that hold through
 * `setAgentWorkingDirectory`.
 */
export async function holdAgentWorkingDirectory(): Promise<void> {
  await setAgentWorkingDirectory(getAgentProcessHost().cwd());
}

/**
 * Make `targetPath` the agent's working directory once the session's queued
 * settings writes have landed; resolves to whether the directory changed.
 * The change retires a scoped agent's settings authority and rescopes the
 * process owner's root one in place, so a write still waiting for the
 * settings-file lock would otherwise land, and decide its cloud sync, under
 * the next directory's consent. Every mid-session directory change enters
 * through here.
 */
export async function enterWorkingDirectory(
  targetPath: string
): Promise<boolean> {
  if (targetPath === getAgentWorkingDirectory()) return false;
  await getSessionService().settleSessionSettingsWrites();
  await setAgentWorkingDirectory(targetPath);
  return true;
}

/**
 * Refresh settings, the PR indicator and the sandbox after `process.chdir()`.
 * cwd-anchored resolution is cached in process-global singletons, so skipping
 * this leaks the prior directory's settings into the new session.
 */
export async function rescopeSettingsAfterCwdChange(): Promise<void> {
  const settingsService = getSettingsService();
  if (getAgentRuntimeScope()) {
    // Scoped settings services are recreated per cwd; initialize this one.
    settingsService.getManager().refresh({ scope: 'paths' });
    await settingsService.initialize();
  } else {
    // A no-op after a successful bootstrap. After a failed one it initializes
    // first, so the refresh never fills an uninitialized service.
    await settingsService.initialize();
    await settingsService.refreshFromSettingsManager({ scope: 'paths' });
    refreshPrServiceIfStarted();
  }
  const pluginMarketplaceManager = PluginMarketplaceManager.getInstance();
  const scopedPluginMarketplaceManager = getAgentRuntimeScope()
    ? pluginMarketplaceManager.forWorkingDirectory(getAgentWorkingDirectory())
    : pluginMarketplaceManager;
  scopedPluginMarketplaceManager.refreshPaths();
  await reinitializeSandboxForCwd();
}

/**
 * A new session in the same directory must not discard warm policy and
 * discovery caches, but its settings must be initialized: hosted runtimes have
 * not run CLI bootstrap, and a process whose bootstrap pass failed retries it
 * here. Only hosted runtimes own a sandbox to initialize for the session.
 */
export async function prepareSettingsForSession(
  cwdChanged: boolean
): Promise<void> {
  if (cwdChanged) {
    await rescopeSettingsAfterCwdChange();
    return;
  }
  await getSettingsService().initialize();
  if (getAgentRuntimeScope()) {
    await reinitializeSandboxForCwd();
  }
}

/**
 * Apply a client-requested cwd override on session entry: chdir, re-scope
 * settings, and start plugin acquisition for the new directory.
 * Intentionally a subset of `changeSessionWorkingDirectory()`: override
 * paths run during session setup, before the command registry and dynamic
 * context for the session exist, so the slash-command reload and
 * `DynamicContextDiscovery` re-anchoring that mid-session cwd changes need
 * do not apply here.
 */
export async function applyCwdOverride(
  cwd: string,
  startPluginInstall: DirectoryPluginInstallPass = startPluginInstallPass
): Promise<void> {
  await enterWorkingDirectory(cwd);
  await rescopeSettingsAfterCwdChange();
  void startPluginInstall(cwd);
}

export function resolveWorkingDirectoryPath(
  inputPath: string,
  baseDirectory: string = getAgentWorkingDirectory()
): string {
  const expandedPath = expandTilde(inputPath);
  const resolvedPath = path.resolve(baseDirectory, expandedPath);

  let stats: fs.Stats;
  try {
    stats = fs.statSync(resolvedPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new MetaError('Working directory does not exist', {
        path: resolvedPath,
      });
    }

    throw new MetaError('Cannot access working directory', {
      path: resolvedPath,
      cause: error,
    });
  }

  if (!stats.isDirectory()) {
    throw new MetaError('Working directory is not a directory', {
      path: resolvedPath,
    });
  }

  // Folder trust judges a symlink by where it lands, so the session must run
  // there too. A lexical cwd would let settings discovery walk up to the
  // repository containing the link instead of the one that was authorized.
  return fs.realpathSync(resolvedPath);
}

async function reloadSlashCommandsForCwd(): Promise<void> {
  const { refreshSlashCommands } = await import('@/commands/commandCatalog');
  await refreshSlashCommands();
}

async function doChangeWorkingDirectory(targetPath: string): Promise<void> {
  try {
    await enterWorkingDirectory(targetPath);
  } catch (error) {
    if (error instanceof CheckoutRemovalInProgressError) throw error;
    throw new MetaError('Failed to change working directory', {
      path: targetPath,
      cause: error,
    });
  }
}

export async function changeSessionWorkingDirectory(
  inputPath?: string,
  startPluginInstall: DirectoryPluginInstallPass = startPluginInstallPass
): Promise<string | null> {
  const trimmedPath = inputPath?.trim();
  if (!trimmedPath) {
    return null;
  }

  const resolvedPath = resolveWorkingDirectoryPath(trimmedPath);
  await doChangeWorkingDirectory(resolvedPath);

  // Re-anchor discovery in place (not resetInstance): dedup state and
  // dynamically discovered skills must survive a cwd change, because the
  // already-injected context is still in the conversation.
  DynamicContextDiscovery.getInstance().updateWorkingDirectory(resolvedPath);
  await rescopeSettingsAfterCwdChange();
  // Not a duplicate: sandbox reinitialization above can chdir as a side
  // effect, so re-assert the requested directory (no-op when unchanged)
  // before the plugin install pass resolves against process.cwd().
  await doChangeWorkingDirectory(resolvedPath);
  // A scoped runtime disposed the old directory's MCP servers with its cwd
  // services. The process-global hub keeps serving the previous project's
  // servers until a settings reload replaces them, so a same-named MCP tool
  // called right after the move would still reach the old project.
  if (!getAgentRuntimeScope()) {
    await getMcpServiceIfCreated()?.reloadFromSettings();
  }

  void startPluginInstall(resolvedPath);
  await reloadSlashCommandsForCwd();
  void restartSystemInfoPrefetch();

  // Whether the environment block needs re-snapshotting is read off the
  // transcript at turn assembly (AgentLoop), not flagged here: the same
  // check covers forks and resumes into another directory.
  getSessionService().updateSessionLastCwd(resolvedPath);

  return resolvedPath;
}
