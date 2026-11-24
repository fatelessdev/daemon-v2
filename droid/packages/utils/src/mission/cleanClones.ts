/**
 * Daemon (Hackbot ADR-0003, factory-deviations row 235): where a workstream
 * agent's `clean-clone` checkout lives and when it is removed.
 *
 * On Linux `/tmp` is usually a RAM-backed tmpfs, and a run's clones of a large
 * target can fill it, so they live on disk under `~/.cache` there. A clone
 * belongs to one agent session: it goes when that session is archived, and a
 * daemon start removes the ones whose session is gone or archived.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const CLEAN_CLONES_DIR = 'droid-clean-clones';

/**
 * A clone younger than this is never swept: its session may still be
 * starting, made before the session exists.
 */
const SWEEP_GRACE_MS = 60 * 60 * 1000;

export function getCleanClonesRoot({
  platform = process.platform,
  home = os.homedir(),
  tmp = os.tmpdir(),
}: { platform?: NodeJS.Platform; home?: string; tmp?: string } = {}): string {
  return platform === 'linux'
    ? path.join(home, '.cache', CLEAN_CLONES_DIR)
    : path.join(tmp, CLEAN_CLONES_DIR);
}

/** A session id names a folder of the root only when it is one plain name. */
function isPlainName(sessionId: string): boolean {
  return (
    sessionId !== '' &&
    !sessionId.startsWith('.') &&
    path.basename(sessionId) === sessionId &&
    !sessionId.includes('/') &&
    !sessionId.includes('\\')
  );
}

export function getCleanClonePath(
  sessionId: string,
  root: string = getCleanClonesRoot()
): string {
  if (!isPlainName(sessionId)) {
    throw new Error(`Not a session id: ${JSON.stringify(sessionId)}`);
  }
  return path.join(root, sessionId);
}

/** Removes the session's clone, if it has one; true when one was removed. */
export async function removeCleanClone(
  sessionId: string,
  root: string = getCleanClonesRoot()
): Promise<boolean> {
  if (!isPlainName(sessionId)) return false;
  const clonePath = path.join(root, sessionId);
  try {
    await fs.promises.access(clonePath);
  } catch {
    return false;
  }
  await fs.promises.rm(clonePath, { recursive: true, force: true });
  return true;
}

/**
 * Removes every clone whose session `isLive` does not name, past the grace
 * period; returns the session ids removed. One clone that cannot be removed
 * never stops the rest.
 */
export async function sweepCleanClones(
  isLive: (sessionId: string) => boolean,
  {
    root = getCleanClonesRoot(),
    now = Date.now(),
  }: { root?: string; now?: number } = {}
): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isPlainName(entry.name)) continue;
    if (isLive(entry.name)) continue;
    const clonePath = path.join(root, entry.name);
    try {
      const { mtimeMs } = await fs.promises.stat(clonePath);
      if (now - mtimeMs < SWEEP_GRACE_MS) continue;
      await fs.promises.rm(clonePath, { recursive: true, force: true });
      removed.push(entry.name);
    } catch {
      // Left in place; the next daemon start tries again.
    }
  }
  return removed;
}
