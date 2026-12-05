import * as fs from 'fs';
import * as path from 'path';

import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode, isMissingPathError } from '@factory/utils/errors';

import type { LinkedEntry, TreeCoverage } from '../../frontmatter/src';
import type { TreeEventListener, TreeWatch, TreeWatchOptions } from './types';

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

/**
 * Whether one native recursive `fs.watch` covers a tree at bounded cost.
 * Not on Linux: recursion takes an inotify watch per descendant directory, and
 * Bun can return a partially registered watcher at the limit instead of
 * throwing. Linux also has nothing to collapse, since each per-path `fs.watch`
 * there is a cheap syscall with no shared lock.
 */
export function hasBoundedRecursiveWatch(
  platform: NodeJS.Platform = process.platform
): boolean {
  return platform !== 'linux';
}

const DEBOUNCE_MS = 300;

interface LinkWatcherOptions {
  root: string;
  /**
   * One native recursive watcher on the root plus a member per followed
   * symlink, which recursion does not cross; otherwise a non-recursive member
   * per covered directory and file. Use it wherever `hasBoundedRecursiveWatch()`
   * holds: on macOS, Bun registers every `fs.watch` and `close()` by rebuilding
   * its one FSEventStream under a lock the JS thread waits on, a synchronous
   * fseventsd round trip that takes seconds when fseventsd is busy.
   */
  recursive?: boolean;
  /** Discovery's current coverage; at most one call runs at a time. */
  collect: () => Promise<TreeCoverage>;
  /**
   * Receives events under the path relative to `root`, and a null path once
   * newly opened members cover their targets.
   */
  onMemberEvent: TreeEventListener;
  /**
   * Called instead of reconciling when `root` names another directory than
   * at the last snapshot, or than when this watcher opened if no snapshot was
   * taken yet; a root that did not exist then counts. The owner closes this
   * watcher and opens a new one.
   */
  onRootReplaced?: () => void;
  /** Called once, after the watcher closed itself over an unrecoverable failure. */
  onError?: (error: Error) => void;
}

/**
 * A path watched at `realPath`. A sentinel (`awaits` set) watches a directory
 * for the named entries only and forwards nothing: every path a link chain
 * passes through is observed at its parent, so a retarget, removal, or return
 * there refreshes coverage.
 */
interface MemberEntry extends LinkedEntry {
  awaits?: string[];
}

interface Member {
  entry: MemberEntry;
  watcher: fs.FSWatcher;
  identity: string;
}

const memberKey = (entry: MemberEntry): string =>
  (entry.awaits ? '>' : '') + entry.path;

const ownEntry = (entryPath: string, isDirectory: boolean): MemberEntry => ({
  path: entryPath,
  realPath: entryPath,
  isDirectory,
  via: [],
});

/**
 * Identity of the file behind a path; empty once it is gone. tmpfs hands a
 * recreated entry its predecessor's inode number, so the birth time is part
 * of it.
 */
export function fileIdentity(filePath: string): string {
  try {
    const stats = fs.statSync(filePath, { throwIfNoEntry: false });
    return stats ? `${stats.dev}:${stats.ino}:${stats.birthtimeMs}` : '';
  } catch (error) {
    logWarn('Cannot stat watched path', { cause: error });
    return '';
  }
}

/** Whether `filePath` exists and can be read, which a watch requires. */
function isReadable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
    return true;
  } catch (error) {
    // Discovery reports an unreadable or looping path itself.
    if (
      !isMissingPathError(error) &&
      !['EACCES', 'ELOOP'].includes(getErrorCode(error) ?? '')
    ) {
      logWarn('Cannot check access to watched path', { cause: error });
    }
    return false;
  }
}

/**
 * `fs.watch` refused for want of a budget every path shares: inotify watches,
 * or the process's or the host's descriptors.
 */
function isWatchBudgetError(error: unknown): boolean {
  const code = getErrorCode(error);
  return code === 'ENOSPC' || code === 'EMFILE' || code === 'ENFILE';
}

/**
 * Keeps watch coverage equal to discovery coverage under a tree. Recursive
 * coverage fails and closes as one, as does any coverage once the watch
 * budget is exhausted; a scoped watch refused for its own path is awaited at
 * its parent.
 */
export class LinkWatcher {
  /** Settles once a snapshot's watchers are open; rejects on failure. */
  readonly ready: Promise<void>;

  private settleReady!: { resolve: () => void; reject: (e: Error) => void };

  private readonly members = new Map<string, Member>();

  /** The root and followed links last published, with their identities. */
  private tracked: Map<string, string> | null = null;

  /** The root's identity when this watcher opened. */
  private readonly openedRoot: string;

  private closed = false;

  private dirty = false;

  private drain: Promise<void> | null = null;

  private settle: NodeJS.Timeout | null = null;

  constructor(private readonly options: LinkWatcherOptions) {
    this.openedRoot = fileIdentity(options.root);
    this.ready = new Promise((resolve, reject) => {
      this.settleReady = { resolve, reject };
    });
    // Failures reach `onError`; an owner that never awaits `ready` must not
    // see them again as an unhandled rejection, and holds the instance only
    // after this returns.
    void this.ready.catch(() => undefined);
    queueMicrotask(() => {
      if (this.closed) return;
      this.reconcile([ownEntry(options.root, true)]);
      void this.collect();
    });
  }

  /**
   * Re-collects coverage and reconciles the watchers; a request made while a
   * collection runs discards that snapshot and collects again.
   */
  refreshLinks(): Promise<void> {
    if (this.closed) return Promise.resolve();
    return this.collect();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.settle) clearTimeout(this.settle);
    for (const member of this.members.values()) member.watcher.close();
    this.members.clear();
    this.settleReady.resolve();
  }

  private collect(): Promise<void> {
    this.dirty = true;
    this.drain ??= this.runDrain();
    return this.drain;
  }

  private async runDrain(): Promise<void> {
    while (this.dirty && !this.closed) {
      this.dirty = false;
      let coverage: TreeCoverage;
      try {
        coverage = await this.options.collect();
      } catch (error) {
        // Open members keep their coverage; the next structural event
        // collects again.
        logWarn('Link coverage collection failed', {
          path: this.options.root,
          cause: error,
        });
        continue;
      }
      if (this.closed) break;
      if (this.dirty) continue;
      this.publish(coverage);
    }
    this.drain = null;
    this.settleReady.resolve();
  }

  private publish(coverage: TreeCoverage): void {
    const tracked = new Map(
      [ownEntry(this.options.root, true), ...coverage.links].map((e) => [
        e.path,
        fileIdentity(e.realPath),
      ])
    );
    const previous = this.tracked;
    this.tracked = tracked;
    // The root and the links retargeted, replaced, removed, or new since the
    // last snapshot; at the first, the root since this watcher opened.
    const replaced = previous
      ? [...new Set([...previous.keys(), ...tracked.keys()])].filter(
          (key) => previous.get(key) !== tracked.get(key)
        )
      : tracked.get(this.options.root) === this.openedRoot
        ? []
        : [this.options.root];
    if (this.options.onRootReplaced && replaced.includes(this.options.root)) {
      this.options.onMemberEvent('change', null);
      this.options.onRootReplaced();
      return;
    }
    const changed = this.reconcile(this.memberEntries(coverage));
    if (this.closed) return;
    // Bun can coalesce the removal and re-creation of one name into a single
    // event, so a snapshot that changed may hold only the removal: collect
    // once more after DEBOUNCE_MS, until a snapshot changes nothing.
    if (previous && (changed || replaced.length > 0)) {
      if (this.settle) clearTimeout(this.settle);
      this.settle = setTimeout(() => {
        this.settle = null;
        void this.collect();
      }, DEBOUNCE_MS);
      this.settle.unref();
    }
    // New members missed earlier edits; a lost target may have said nothing.
    if (changed || replaced.length > 0) {
      this.options.onMemberEvent('change', null);
    }
  }

  private memberEntries(coverage: TreeCoverage): MemberEntry[] {
    const sentinels = new Map<string, Set<string>>();
    // Awaits `target` at its first missing or unreadable component, or
    // itself when present; a watch needs a readable directory.
    const awaitPath = (target: string): void => {
      let first = target;
      while (
        path.dirname(first) !== first &&
        !isReadable(path.dirname(first))
      ) {
        first = path.dirname(first);
      }
      const dir = path.dirname(first);
      // A link through a top-level directory is not what gets retargeted.
      if (dir === path.parse(dir).root) return;
      sentinels.set(
        dir,
        (sentinels.get(dir) ?? new Set()).add(path.basename(first))
      );
    };
    for (const link of coverage.links) {
      for (const hop of [...link.via, link.realPath]) awaitPath(hop);
    }
    for (const link of coverage.dangling) {
      for (const hop of link.via) awaitPath(hop);
      awaitPath(link.target);
      // A missing piece created while discovery ran gets no event. Only a
      // chain that resolves now counts: one that cannot resolve at all would
      // collect again forever.
      if (fs.existsSync(link.path)) this.dirty = true;
    }
    awaitPath(this.options.root);
    return [
      ...[...sentinels].map(([dir, names]) => ({
        ...ownEntry(dir, true),
        awaits: [...names].sort(),
      })),
      ownEntry(this.options.root, true),
      ...(this.options.recursive
        ? coverage.links
        : [
            ...coverage.directories.map((dir) => ownEntry(dir, true)),
            ...coverage.files.map((file) => ownEntry(file, false)),
          ]),
    ];
  }

  /**
   * Returns whether this pass opened a member covering a target, or lost one:
   * a target that turned unreadable keeps its identity and may send no event.
   */
  private reconcile(entries: MemberEntry[]): boolean {
    const covering = [...this.members]
      .filter(([, member]) => !member.entry.awaits)
      .map(([key]) => key);
    const wanted = new Map(entries.map((entry) => [memberKey(entry), entry]));
    for (const [key, member] of this.members) {
      const entry = wanted.get(key);
      // A watcher stays on the inode it opened, so a path replaced or
      // retargeted underneath it must be reopened.
      if (
        entry &&
        entry.realPath === member.entry.realPath &&
        String(entry.awaits) === String(member.entry.awaits) &&
        fileIdentity(entry.realPath) === member.identity
      ) {
        continue;
      }
      member.watcher.close();
      this.members.delete(key);
    }
    let opened = false;
    for (const entry of entries) {
      if (this.closed) break;
      if (this.members.has(memberKey(entry))) continue;
      const member = this.open(entry);
      opened ||= member !== null && !member.entry.awaits;
    }
    return opened || covering.some((key) => !this.members.has(key));
  }

  private open(entry: MemberEntry): Member | null {
    try {
      const member: Member = {
        entry,
        // Only a recursive watcher's directories recurse; scoped coverage
        // lists every directory itself.
        watcher: fs.watch(
          entry.realPath,
          {
            recursive:
              this.options.recursive === true &&
              entry.isDirectory &&
              !entry.awaits,
          },
          (eventType, filename) =>
            this.onMemberEvent(member, eventType, filename)
        ),
        identity: fileIdentity(entry.realPath),
      };
      this.own(member);
      this.members.set(memberKey(entry), member);
      return member;
    } catch (error) {
      const missing = isMissingPathError(error);
      if (!missing) {
        logWarn('Cannot watch covered path', {
          path: entry.realPath,
          cause: error,
        });
        // Recursive coverage fails as one so its owner can hand off, and an
        // exhausted budget refuses every path alike. A scoped watch refused
        // for its own path is awaited at its parent, which discovery just
        // read; a parent refused too has nowhere left to go.
        if (this.options.recursive || isWatchBudgetError(error)) {
          this.fail(error);
          return null;
        }
        if (entry.awaits) return null;
      }
      // Gone or unwatchable since discovery saw it: await it where it will
      // reappear or change, so the next pass needs a filesystem event rather
      // than a retry.
      const parent = path.dirname(entry.realPath);
      const name = path.basename(entry.realPath);
      const sentinel = this.members.get(`>${parent}`);
      if (missing && fs.existsSync(entry.realPath)) this.dirty = true;
      if (!sentinel)
        return this.open({ ...ownEntry(parent, true), awaits: [name] });
      if (!sentinel.entry.awaits?.includes(name))
        sentinel.entry.awaits?.push(name);
      return null;
    }
  }

  private onMemberEvent(
    member: Member,
    eventType: fs.WatchEventType,
    filename: string | Buffer | null
  ): void {
    if (this.members.get(memberKey(member.entry)) !== member) return;
    const { entry } = member;
    const name = filename ? String(filename).replace(/\\/g, '/') : null;
    if (entry.awaits) {
      if (
        name === null ||
        entry.awaits.includes(name) ||
        name === path.basename(entry.realPath)
      ) {
        void this.refreshLinks();
      }
      return;
    }
    // An event at the member's top level may be the target itself being
    // removed or replaced, which leaves this watcher dead; a descendant
    // event never changes the target's identity.
    const replaced =
      (name === null || !name.includes('/')) &&
      fileIdentity(entry.realPath) !== member.identity;
    if (replaced) this.drop(member);
    const memberPath = path
      .relative(this.options.root, entry.path)
      .replace(/\\/g, '/');
    if (replaced || name === null) {
      this.options.onMemberEvent('rename', memberPath || null);
    } else {
      this.options.onMemberEvent(
        eventType,
        entry.isDirectory ? path.posix.join(memberPath, name) : memberPath
      );
    }
  }

  private own(member: Member): void {
    member.watcher.on('error', (error) => {
      logWarn('Watcher error', { path: member.entry.realPath, error });
      if (this.options.recursive || isWatchBudgetError(error)) {
        this.fail(error);
      } else {
        this.drop(member);
      }
    });
    member.watcher.unref();
  }

  /** Closes a member whose watch is no longer trusted and collects again. */
  private drop(member: Member): void {
    member.watcher.close();
    if (this.members.get(memberKey(member.entry)) === member) {
      this.members.delete(memberKey(member.entry));
    }
    void this.refreshLinks();
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    const failure =
      error instanceof Error ? error : new MetaError(String(error));
    this.settleReady.reject(failure);
    this.close();
    this.options.onError?.(failure);
  }
}
/**
 * Watches a settings tree natively where `hasBoundedRecursiveWatch()` holds
 * and with scoped watchers elsewhere, or once the native watcher fails.
 * Relevant events are debounced into `onChange`; a structural one (a rename,
 * or an event without a path) also refreshes link coverage.
 */
export function watchTree(options: TreeWatchOptions): TreeWatch {
  const { root, collect, isRelevant, onChange } = options;
  let debounce: NodeJS.Timeout | null = null;
  let links: LinkWatcher;
  const schedule = (refreshLinks: boolean): void => {
    if (refreshLinks) void links.refreshLinks();
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = null;
      onChange();
    }, DEBOUNCE_MS);
  };
  const onEvent: TreeEventListener = (eventType, relativePath) => {
    if (relativePath === null || isRelevant(eventType, relativePath)) {
      schedule(eventType === 'rename');
    }
  };
  const open = (recursive: boolean): LinkWatcher =>
    new LinkWatcher({
      root,
      recursive,
      collect,
      onMemberEvent: onEvent,
      onError: recursive
        ? () => {
            links = open(false);
            schedule(false);
          }
        : undefined,
    });
  links = open(hasBoundedRecursiveWatch());
  return {
    get ready() {
      return links.ready.catch(() => links.ready);
    },
    close() {
      if (debounce) clearTimeout(debounce);
      links.close();
    },
  };
}
