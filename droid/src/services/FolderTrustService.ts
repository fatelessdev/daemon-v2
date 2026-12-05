/**
 * FolderTrustService
 *
 * Decides whether the folder Droid was opened in is trusted, and persists
 * trust decisions (CLI-897). Untrusted folders must not get their
 * project-sourced hooks executed; the interactive TUI shows a trust prompt
 * before any project config is allowed to run.
 *
 * SECURITY: trust comes from two inputs only. Persisted trust is read
 * exclusively from USER-level settings (~/.factory/settings.json), never from
 * resolved/merged settings, because project-level settings.json is
 * attacker-controlled in the threat model this service exists for (a cloned
 * repository must not be able to self-trust). The agent's environment
 * classifies the machine (`isAgentMachine`), and an agent machine trusts
 * every folder, so anything that can set that environment can trust every
 * folder.
 */
import * as path from 'path';

import { logInfo, logWarn } from '@factory/logging';
import {
  isAgentMachine,
  isFolderTrustGranted,
  resolveSandboxPath,
} from '@factory/runtime/settings';
import { discoverSettingsPathsSync } from '@factory/runtime/settings/paths';

import {
  getAgentProcessHost,
  getAgentScopedService,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import {
  getSettingsService,
  subscribeToEffectiveSettings,
} from '@/services/SettingsService';

import type {
  TrustedFolderEntry,
  TrustedFolders,
} from '@factory/common/settings';

interface FolderTrustDeps {
  getUserTrustedFolders: () => TrustedFolders | undefined;
  /** Merges the given entries into the persisted user-level map. */
  patchUserTrustedFolders: (
    patch: Record<string, TrustedFolderEntry | undefined>
  ) => Promise<void>;
  /** The discovered project .factory path (or null when none, e.g. home dir) */
  getProjectPath: () => string | null;
  /**
   * The project .factory path settings discovery would find were the cwd
   * `dir` (or null when none).
   */
  getProjectPathForDir: (dir: string) => string | null;
  getCwd: () => string;
  /**
   * Calls the listener after every effective settings change; returns the
   * unsubscribe.
   */
  subscribeToSettings: (listener: () => void) => () => void;
  /** Whether the agent runs on an agent machine, where every folder is trusted. */
  isAgentMachine: () => boolean;
}

function defaultDeps(): FolderTrustDeps {
  return {
    getUserTrustedFolders: () => getSettingsService().getUserTrustedFolders(),
    patchUserTrustedFolders: (patch) =>
      getSettingsService().patchUserTrustedFolders(patch),
    getProjectPath: () => getSettingsService().getManager().getProjectPath(),
    getProjectPathForDir: (dir) => discoverSettingsPathsSync(dir).projectPath,
    getCwd: () => getAgentWorkingDirectory(),
    subscribeToSettings: subscribeToEffectiveSettings,
    isAgentMachine: () => isAgentMachine(getAgentProcessHost().env()),
  };
}

export class FolderTrustService {
  private readonly deps: FolderTrustDeps;

  /**
   * Set by the interactive TUI entrypoint. The trust gate only applies to
   * interactive runs: non-interactive modes (exec, ACP, daemon-spawned
   * runners) cannot prompt and keep their existing behavior, and the droid
   * child the TUI spawns is only created after trust has been resolved.
   */
  private interactiveTui = false;

  constructor(deps: FolderTrustDeps = defaultDeps()) {
    this.deps = deps;
  }

  setInteractiveTuiContext(interactive: boolean): void {
    this.interactiveTui = interactive;
  }

  /**
   * The folder a trust decision applies to: the parent of the discovered
   * project .factory directory (git root, or cwd outside git), falling back
   * to cwd when there is no project path at all (home dir, or a folder whose
   * git root is the home dir). The home dir loads no project-level config,
   * but its contents are still untrusted input, so it gets prompted like any
   * other folder. This is the root SettingsManager checks trust against.
   * Canonicalized through realpath so symlinked paths (e.g. macOS /tmp)
   * compare and persist stably.
   */
  getTrustRoot(): string {
    const projectPath = this.deps.getProjectPath();
    return this.canonicalize(
      projectPath ? path.dirname(projectPath) : this.deps.getCwd()
    );
  }

  /**
   * The trust root a folder WOULD have if the cwd were `dir`, found the way
   * getTrustRoot() finds the current one. Used to evaluate trust for a
   * target directory before chdir (e.g. /cwd), without mutating
   * SettingsManager path discovery. `dir` is canonicalized first so a
   * symlink is judged where it lands, in the same form the trust store
   * holds, rather than by the repository that contains the link.
   */
  getTrustRootForPath(dir: string): string {
    const canonicalDir = this.canonicalize(dir);
    const projectPath = this.deps.getProjectPathForDir(canonicalDir);
    return this.canonicalize(
      projectPath ? path.dirname(projectPath) : canonicalDir
    );
  }

  private canonicalize(root: string): string {
    try {
      return resolveSandboxPath({
        rawPath: root,
        cwd: getAgentWorkingDirectory(),
      });
    } catch (error) {
      logWarn('[FolderTrust] Failed to canonicalize trust root', {
        cause: error,
      });
      return root;
    }
  }

  /**
   * A folder is trusted on an agent machine, or when the trust root equals,
   * or is a descendant of, any persisted trusted folder.
   */
  isCurrentFolderTrusted(): boolean {
    return this.isTrustedRoot(this.getTrustRoot());
  }

  private isTrustedRoot(trustRoot: string): boolean {
    return (
      this.deps.isAgentMachine() ||
      isFolderTrustGranted({
        trustRoot,
        trustedFolders: this.deps.getUserTrustedFolders(),
      })
    );
  }

  /**
   * Whether the interactive TUI must show the trust prompt before letting
   * project-sourced config execute.
   */
  needsTrustPrompt(): boolean {
    if (!this.interactiveTui) return false;
    return !this.isTrustedRoot(this.getTrustRoot());
  }

  /**
   * Whether changing the session cwd to `dir` requires a trust confirmation
   * first. Mirrors needsTrustPrompt() but evaluates the target directory
   * instead of the current one, so /cwd can prompt BEFORE chdir and the
   * daemon child respawn pick up the untrusted folder's project config.
   */
  needsTrustPromptForPath(dir: string): boolean {
    if (!this.interactiveTui) return false;
    return !this.isTrustedRoot(this.getTrustRootForPath(dir));
  }

  /**
   * Resolves at once when needsTrustPrompt() is false, otherwise once a
   * settings change leaves the folder trusted.
   */
  waitForTrust(): Promise<void> {
    return new Promise((resolve) => {
      // Checked and subscribed in one synchronous step, so no write lands
      // between them unseen.
      if (!this.needsTrustPrompt()) {
        resolve();
        return;
      }
      const unsubscribe = this.deps.subscribeToSettings(() => {
        if (this.needsTrustPrompt()) return;
        unsubscribe();
        resolve();
      });
    });
  }

  /**
   * Whether a cwd change to `dir` requires a trust decision, independent of
   * whether an interactive prompt surface exists. Non-interactive runners
   * (e.g. the daemon-hosted Desktop RPC path) cannot prompt, so they must
   * fail closed on an untrusted target instead of loading its project
   * config.
   */
  needsTrustDecisionForPath(dir: string): boolean {
    return !this.isTrustedRoot(this.getTrustRootForPath(dir));
  }

  /**
   * The current-folder counterpart of needsTrustDecisionForPath. One-shot
   * subcommands (e.g. statusline-probe) run outside the TUI, so
   * isTrustGateActive() is inert for them: it requires an interactive prompt
   * surface that will never exist. They must fail closed instead of running
   * project-sourced configuration from an untrusted folder.
   */
  needsTrustDecision(): boolean {
    return !this.isTrustedRoot(this.getTrustRoot());
  }

  /**
   * Whether hook execution must be suppressed right now. Used as a
   * defense-in-depth guard at the HookService choke point: resume/fork
   * flows load sessions (and would run SessionStart hooks) before the
   * trust prompt can render.
   */
  isTrustGateActive(): boolean {
    return this.needsTrustPrompt();
  }

  /**
   * Persist trust for the current trust root via the serialized user-level
   * settings write path.
   */
  async trustCurrentFolder(): Promise<void> {
    await this.trustRoot(this.getTrustRoot());
  }

  /**
   * Persist trust for the trust root of a target directory (see
   * getTrustRootForPath). Used by /cwd after the user confirms.
   */
  async trustFolderForPath(dir: string): Promise<void> {
    await this.trustRoot(this.getTrustRootForPath(dir));
  }

  private async trustRoot(trustRoot: string): Promise<void> {
    const entry: TrustedFolderEntry = {
      trustedAt: new Date().toISOString(),
    };
    // Patch only the new entry. Persisting the full in-memory map would
    // clobber entries trusted by concurrent CLI processes since this
    // process's settings snapshot was taken.
    await this.deps.patchUserTrustedFolders({ [trustRoot]: entry });

    logInfo('[FolderTrust] Folder trusted');
  }
}

// =============================================================================
// Singleton instance getter
// =============================================================================

let instance: FolderTrustService | undefined;
const folderTrustServiceDescriptor = createAgentServiceDescriptor({
  name: 'FolderTrustService',
  lifecycle: 'cwd',
  create: () => new FolderTrustService(),
});

export function getFolderTrustService(): FolderTrustService {
  const scoped = getAgentScopedService(folderTrustServiceDescriptor);
  if (scoped) {
    return scoped;
  }
  if (!instance) {
    instance = new FolderTrustService();
  }
  return instance;
}
