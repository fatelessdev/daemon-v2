/** Anything holding kernel file watches until closed. */
interface FileWatcher {
  close(): unknown;
}

const openWatchers = new Set<FileWatcher>();

let watchersClosed = false;

/**
 * Registers `watcher` for `closeFileWatchers`. Once those have run, closes
 * `watcher` instead and returns false, so a late caller drops it.
 */
export function trackFileWatcher(watcher: FileWatcher): boolean {
  if (watchersClosed) {
    watcher.close();
    return false;
  }
  openWatchers.add(watcher);
  return true;
}

/** Forgets a watcher its owner closed. */
export function untrackFileWatcher(watcher: FileWatcher): void {
  openWatchers.delete(watcher);
}

/**
 * Closes every tracked watcher for the rest of the process. The kernel
 * releases an inotify instance only after an RCU grace period whenever
 * watches are still registered on it (tens of ms), so an exiting process
 * removes them while it still has work to overlap that wait with.
 */
export function closeFileWatchers(): void {
  watchersClosed = true;
  for (const watcher of openWatchers) watcher.close();
  openWatchers.clear();
}
