/**
 * Daemon-side folder trust (SEC-702).
 *
 * The desktop app selects a session's initial working directory before any
 * session exists, and the daemon spawns a droid child in that directory —
 * which loads the folder's project-sourced hooks and MCP servers. This module
 * is the daemon's trust gate for that path:
 *
 * - `checkFolderTrust` tells clients whether a folder needs a trust
 *   confirmation before a session may start there.
 * - `trustFolder` persists a user's trust decision.
 * - `trustRepositoryRoots` trusts the repos provisioned onto a managed
 *   computer, for the `droid computer trust-repos` clone step.
 * - `trustCreatedCheckout` carries a trusted folder's trust to the managed
 *   checkout a new session is created in; `forgetRemovedCheckout` drops that
 *   entry once the worktree lifecycle has removed the checkout.
 *
 * SECURITY: trust comes from two inputs only, mirroring the CLI's
 * FolderTrustService (CLI-897). Persisted trust is read exclusively from
 * USER-level settings (~/.factory/settings.json), never from resolved/merged
 * settings, because project-level settings.json is attacker-controlled in
 * this threat model (a cloned repository must not be able to self-trust).
 * The process environment classifies the machine (`isAgentMachine`), and an
 * agent machine trusts every folder, so anything that can set the daemon's
 * environment can trust every folder.
 */
import { dirname } from 'path';

import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logInfo, logWarn } from '@factory/logging';
import { getProcessEnvironment } from '@factory/runtime/environment';
import { resolveRepoRoot } from '@factory/runtime/git';
import {
  isAgentMachine,
  isFolderTrustGranted,
  resolveSandboxPath,
  SettingsManager,
} from '@factory/runtime/settings';
import { discoverSettingsPathsSync } from '@factory/runtime/settings/paths';

import type {
  TrustedFolderEntry,
  TrustedFolders,
} from '@factory/common/settings';
import type {
  DaemonCheckFolderTrustResult,
  DaemonTrustFolderResult,
} from '@factory/droid-sdk-core/protocol/daemon';

interface UserTrustSettings {
  trustedFolders: TrustedFolders;
}

/** Entries to add, or (`undefined`) remove from, the user-level map. */
type TrustedFolderPatch = Record<string, TrustedFolderEntry | undefined>;

interface FolderTrustDeps {
  readUserTrustSettings: () => Promise<UserTrustSettings>;
  /**
   * Applies the patch `getPatch` returns to the trusted folders of the
   * user's shared settings.json, and returns it. Nothing is written when it
   * returns none. `authored` is that file's own map; `effective` is the
   * user level as resolved, with the settings.local.json overlay applied.
   */
  patchUserTrustedFolders: (
    getPatch: (
      authored: TrustedFolders,
      effective: TrustedFolders
    ) => TrustedFolderPatch
  ) => Promise<TrustedFolderPatch>;
  /** Main repository root for a linked worktree (or null when none). */
  resolveRepoRootForPath: (dir: string) => string | null;
  /** Whether the daemon runs on an agent machine, where every folder is trusted. */
  isAgentMachine: () => boolean;
}

/**
 * SECURITY: reads the USER hierarchy level only — never the merged settings.
 */
async function readUserTrustSettings(): Promise<UserTrustSettings> {
  const manager = SettingsManager.getInstance();
  manager.refresh();
  const hierarchy = await manager.getSettingsHierarchyWithAttribution();
  const userEntry = hierarchy.find(
    (entry) => entry.level === SettingsLevel.User
  );
  return {
    trustedFolders: userEntry?.settings.general?.trustedFolders ?? {},
  };
}

/**
 * Reads and writes only the user-level file, under the settings write lock:
 * a trust entry another process adds meanwhile is kept, and no other
 * settings level (org settings, dynamic config) is resolved.
 */
async function patchUserTrustedFolders(
  getPatch: (
    authored: TrustedFolders,
    effective: TrustedFolders
  ) => TrustedFolderPatch
): Promise<TrustedFolderPatch> {
  let patch: TrustedFolderPatch = {};
  await SettingsManager.getInstance().updateLevelSettings(
    SettingsLevel.User,
    (authored, effective) => {
      patch = getPatch(
        authored.general?.trustedFolders ?? {},
        effective.general?.trustedFolders ?? {}
      );
      return Object.keys(patch).length === 0
        ? authored
        : { general: { trustedFolders: patch } };
    }
  );
  return patch;
}

/**
 * Canonicalize (tilde expansion, symlink resolution) so trust roots compare
 * and persist stably.
 */
function canonicalizeTrustPath(dir: string): string {
  try {
    return resolveSandboxPath({ rawPath: dir });
  } catch (error) {
    logWarn('[DaemonFolderTrust] Failed to canonicalize trust root', {
      cause: error,
    });
    return dir;
  }
}

/**
 * The trust root the CLI's FolderTrustService resolves for `dir`: the parent
 * of the project settings folder settings discovery finds for it, else `dir`
 * itself. For a linked worktree that is the checkout, not the main
 * repository root the daemon resolves, so a checkout the CLI trusted is
 * recognized by the entry the CLI wrote.
 */
function cliTrustRootForPath(dir: string): string {
  const { projectPath } = discoverSettingsPathsSync(dir);
  return canonicalizeTrustPath(projectPath ? dirname(projectPath) : dir);
}

function defaultDeps(): FolderTrustDeps {
  return {
    readUserTrustSettings,
    patchUserTrustedFolders,
    resolveRepoRootForPath: (dir) => resolveRepoRoot(dir) ?? null,
    isAgentMachine: () => isAgentMachine(getProcessEnvironment()),
  };
}

export class DaemonFolderTrust {
  private readonly deps: FolderTrustDeps;

  constructor(deps: FolderTrustDeps = defaultDeps()) {
    this.deps = deps;
  }

  /** The folder a trust decision applies to: the main repository root, canonicalized. */
  getTrustRootForPath(dir: string): string {
    return canonicalizeTrustPath(this.deps.resolveRepoRootForPath(dir) ?? dir);
  }

  async checkFolderTrust(dir: string): Promise<DaemonCheckFolderTrustResult> {
    const trustRootPath = this.getTrustRootForPath(dir);
    const { trustedFolders } = await this.deps.readUserTrustSettings();
    const isTrusted =
      this.deps.isAgentMachine() ||
      isFolderTrustGranted({ trustRoot: trustRootPath, trustedFolders });
    return {
      isTrusted,
      trustRootPath,
      promptRequired: !isTrusted,
    };
  }

  /** Persist trust for the trust root of `dir` at user level. */
  async trustFolder(dir: string): Promise<DaemonTrustFolderResult> {
    const trustRootPath = this.getTrustRootForPath(dir);
    await this.deps.patchUserTrustedFolders(() => ({
      [trustRootPath]: { trustedAt: new Date().toISOString() },
    }));
    logInfo('[FolderTrust] Folder trusted via daemon');
    return { trustRootPath };
  }

  /**
   * Persist trust for each of `dirs` that is itself the root of a git
   * checkout (in one write). Anything else is skipped: missing paths, plain
   * folders, subdirectories of a repo, and linked worktrees, so a caller can
   * never widen trust beyond the exact repositories it names. A root that
   * already has an entry, directly or through a trusted parent folder, is
   * left as it is. The entries are written on agent machines too, where
   * every folder passes the gate anyway, so a CLI rolled back to one without
   * the agent-machine rule still trusts the provisioned repos.
   *
   * Returns the trust roots that are trusted after the call.
   */
  async trustRepositoryRoots(dirs: readonly string[]): Promise<string[]> {
    const repoRoots = new Set<string>();
    for (const dir of dirs) {
      const repoRoot = this.deps.resolveRepoRootForPath(dir);
      if (!repoRoot) continue;
      const trustRoot = canonicalizeTrustPath(repoRoot);
      if (trustRoot !== canonicalizeTrustPath(dir)) continue;
      repoRoots.add(trustRoot);
    }
    if (repoRoots.size === 0) return [];

    const additions = await this.deps.patchUserTrustedFolders(
      (trustedFolders) => {
        const trustedAt = new Date().toISOString();
        const entries: TrustedFolders = {};
        for (const root of repoRoots) {
          if (!isFolderTrustGranted({ trustRoot: root, trustedFolders })) {
            entries[root] = { trustedAt };
          }
        }
        return entries;
      }
    );
    const count = Object.keys(additions).length;
    if (count > 0) {
      logInfo('[FolderTrust] Repositories trusted', { count });
    }
    return [...repoRoots];
  }

  /**
   * The entry `trustCreatedCheckout` persists for a managed checkout: the
   * checkout itself, canonicalized, which is the root the session's own
   * settings and the CLI's trust gate resolve inside it. Resolve it while
   * the checkout exists: realpath has nothing to follow once it is removed.
   */
  checkoutTrustRoot(checkoutPath: string): string {
    return canonicalizeTrustPath(checkoutPath);
  }

  /**
   * Persist trust for the managed checkout at `checkoutPath`, which a new
   * session was just created in from `sourceCwd`, when that source is
   * trusted: through its main repository root (the daemon's convention) or
   * through its own checkout root (the CLI's). A trusted subdirectory of an
   * untrusted checkout is neither, so it grants nothing, like any untrusted
   * source. The source is judged by the effective user level, the view
   * `checkFolderTrust` admitted it on; the grant is written to the shared
   * file alone. Only an explicit trust entry counts: on an agent machine
   * every folder passes `checkFolderTrust`, and a grant derived from that
   * would outlive the agent session for a plain local CLI on a BYOM host.
   */
  async trustCreatedCheckout({
    sourceCwd,
    checkoutPath,
  }: {
    sourceCwd: string;
    checkoutPath: string;
  }): Promise<void> {
    const sourceRoots = [
      this.getTrustRootForPath(sourceCwd),
      cliTrustRootForPath(sourceCwd),
    ];
    const checkoutRoot = this.checkoutTrustRoot(checkoutPath);
    const patch = await this.deps.patchUserTrustedFolders((_, effective) =>
      sourceRoots.some((root) =>
        isFolderTrustGranted({ trustRoot: root, trustedFolders: effective })
      )
        ? { [checkoutRoot]: { trustedAt: new Date().toISOString() } }
        : {}
    );
    if (Object.hasOwn(patch, checkoutRoot)) {
      logInfo('[FolderTrust] Created checkout trusted via daemon');
    }
  }

  /**
   * Drop the entry of a managed checkout the worktree lifecycle has removed,
   * given its `checkoutTrustRoot` resolved before the removal. Exactly that
   * key goes: an ancestor the user trusted stays, and nothing is written
   * when there is no entry.
   */
  async forgetRemovedCheckout(checkoutRoot: string): Promise<void> {
    const patch = await this.deps.patchUserTrustedFolders((current) =>
      Object.hasOwn(current, checkoutRoot) ? { [checkoutRoot]: undefined } : {}
    );
    if (Object.hasOwn(patch, checkoutRoot)) {
      logInfo('[FolderTrust] Removed checkout forgotten');
    }
  }
}

let instance: DaemonFolderTrust | undefined;

export function getDaemonFolderTrust(): DaemonFolderTrust {
  if (!instance) {
    instance = new DaemonFolderTrust();
  }
  return instance;
}
