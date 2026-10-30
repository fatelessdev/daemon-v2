/**
 * Canonical fuzzy file search for every Factory client surface.
 *
 * fff is the primary engine: one resident index per workspace serves repeated
 * queries with SIMD fuzzy matching and git-aware ranking. The ripgrep + Fuse
 * fallback exists only when the native engine cannot serve a
 * request (unsupported platform, broken binary, non-git cwd, or scan/search
 * failure).
 *
 * The native engine is deliberately optional:
 * - the native library is loaded via dynamic import so a missing/broken
 *   binary (unsupported platform, AV/EDR blocking, corrupted install)
 *   degrades to the ripgrep fallback instead of failing module load;
 * - any error, slow initial scan, or ineligible root (non-git directory,
 *   where fff skips dotfiles the ripgrep fallback surfaces) returns `undefined`,
 *   which the caller treats as "fall back to ripgrep + Fuse".
 *
 * Instances are cached per workspace and reused across sessions and
 * keystrokes. The registry is bounded (LRU) and idle entries are destroyed so
 * native memory and watcher fds cannot grow without limit.
 */

import * as fs from 'fs';
import * as path from 'path';

import { logInfo, logWarn } from '@factory/logging';
import { isErrnoException } from '@factory/utils/errors';
import { getFileSuggestionCandidates } from '@factory/utils/file-suggestions';

import {
  FILE_LISTING_EXCLUDED_DIRS,
  FILE_LISTING_EXCLUDED_FILE,
} from '../constants';
import { compileExcludedDirectoryMatcher } from '../file-listing-utils';

import type { FuseSearch } from '@factory/utils/fuzzy';

interface FileSearchParams {
  cwd: string;
  query: string;
  maxResults: number;
  showHidden: boolean;
  resolveRipgrepPath: () => Promise<string>;
}

interface FileSearchResult {
  files: string[];
  totalFiles: number;
}

type FffFileSearchParams = Omit<FileSearchParams, 'resolveRipgrepPath'>;

/**
 * `undefined` means "fff cannot serve this request; use the ripgrep fallback".
 * Errors never propagate: suggestion UIs re-query per keystroke and must not
 * see failures from an accelerator.
 */
type FffFileSearchResult = FileSearchResult | undefined;

/**
 * The slice of fff's FileFinder API this module consumes, typed structurally
 * so the loader stays agnostic to which binding produced the instance:
 * `@ff-labs/fff-node` (Node.js daemons) and `@ff-labs/fff-bun` (Bun,
 * including `bun build --compile` binaries) expose the same API over the
 * same libfff_c, but their class types are not mutually assignable (private
 * fields differ), and fff-bun@0.10.3 ships raw Bun-targeted TypeScript that
 * this repo's ES2017 tsc target cannot check (see
 * patches/@ff-labs+fff-bun+0.10.3.patch).
 */
interface FffSearchItem {
  item: { relativePath: string };
  type: string;
}

interface FffMixedSearchResult {
  items: FffSearchItem[];
  /** Items in the index that matched the query, before any paging. */
  totalMatched: number;
}

interface FffDirSearchItem {
  relativePath: string;
}

interface FffDirSearchResult {
  items: FffDirSearchItem[];
}

type FffResult<T> = { ok: true; value: T } | { ok: false; error: unknown };

interface FffSearchPageOptions {
  pageSize: number;
  /** In fff 0.10.3 this behaves as an item offset, not a page number. */
  pageIndex: number;
}

interface FffFinder {
  waitForScan(timeoutMs: number): Promise<FffResult<boolean>>;
  mixedSearch(
    query: string,
    options: FffSearchPageOptions
  ): FffResult<FffMixedSearchResult>;
  directorySearch(
    query: string,
    options: FffSearchPageOptions
  ): FffResult<FffDirSearchResult>;
  getScanProgress(): FffResult<{ isWatcherReady: boolean }>;
  /**
   * Subscribe to index changes for the whole tree. Batches are delivered on
   * the JS event loop and never include ignored paths. Fails until
   * `getScanProgress().isWatcherReady`; `destroy()` drops the subscription.
   */
  watch(callback: (events: unknown[]) => void): FffResult<() => void>;
  destroy(): void;
}

interface FffFinderCtor {
  create(options: { basePath: string; aiMode: boolean }): FffResult<FffFinder>;
  ensureLoaded(): void;
}

interface FinderEntry {
  finder: FffFinder;
  /** Resolves true once the initial scan has completed. */
  ready: Promise<boolean>;
  createdAt: number;
  lastUsedAt: number;
  /**
   * Whether the change subscription that clears `eligibleCounts` exists.
   * The native watcher comes up a second or two after the scan finishes, and
   * results are served in that window, so the subscription is established
   * lazily on the first request that finds the watcher ready.
   */
  watching: boolean;
  /**
   * Eligible-candidate counts keyed by `${cwdPrefix}\0${showHidden}`. The
   * count needs a full pass over the index, so it is computed once per key
   * and dropped whenever the watcher reports a change. Counts taken before
   * the subscription exists can miss changes from that window, so they are
   * dropped once more at the moment of subscribing.
   */
  eligibleCounts: Map<string, number>;
}

/**
 * How long a single request waits for a still-scanning index before falling
 * back for that request. Small on purpose: the ripgrep fallback answers in a few
 * hundred ms, so the first keystrokes against a cold workspace simply take
 * the ripgrep fallback while fff finishes scanning in the background.
 */
const READINESS_RACE_MS = 250;

/**
 * A workspace whose initial scan has not completed within this window is
 * treated as pathological (huge home-directory-style trees): the instance is
 * destroyed and the root is negative-cached so subsequent keystrokes fall
 * back immediately instead of each paying the readiness race.
 */
const SCAN_GIVE_UP_MS = 30_000;
const NEGATIVE_CACHE_TTL_MS = 10 * 60_000;

/** Bound on simultaneous resident indexes (native memory + watcher fds). */
const MAX_INSTANCES = 4;
/** Idle entries are destroyed lazily on access; no timers keep the process alive. */
const IDLE_EVICT_MS = 30 * 60_000;

/**
 * Results are paged out of fff and filtered incrementally: the parity filters
 * below (excluded directories, hidden segments, cwd scoping) can reject
 * arbitrarily many leading matches, so collection pages until enough valid
 * suggestions survive rather than hoping one over-fetched page does.
 * MAX_PAGES bounds the worst case (a query whose top ~4800 matches are all
 * filtered) so a pathological tree cannot turn one keystroke into a full
 * index drain.
 */
const PAGE_SIZE = 400;
const MAX_PAGES = 12;

/**
 * Path text safe to hand to fff verbatim. It parses both ranking hints and
 * filename queries for constraints; other characters stay literal by using
 * the ripgrep fallback rather than escaping an undocumented grammar.
 */
const PLAIN_PATH_PREFIX = /^[\w./-]+$/;

const isExcludedDirectory = compileExcludedDirectoryMatcher(
  FILE_LISTING_EXCLUDED_DIRS
);

/**
 * Mirrors the exclusion semantics of the ripgrep listing: an excluded
 * name matches when it appears as a *directory* segment at any depth, and
 * the excluded file is omitted at any depth.
 */
function isExcludedFromFileSuggestions(posixPath: string): boolean {
  const slash = posixPath.lastIndexOf('/');
  if (posixPath.slice(slash + 1) === FILE_LISTING_EXCLUDED_FILE) {
    return true;
  }
  // A trailing '/' cuts to the directory itself; top-level files have none.
  return slash !== -1 && isExcludedDirectory(posixPath.slice(0, slash));
}

/**
 * fff always indexes dotfiles in git repositories; the ripgrep fallback only
 * includes them under `showHidden`. Applied when `showHidden` is false.
 */
function hasHiddenSegment(posixPath: string): boolean {
  return posixPath
    .split('/')
    .some((segment) => segment.length > 1 && segment.startsWith('.'));
}

/** Keyed by git workspace root, not session cwd: nested cwds share one index. */
const instances = new Map<string, FinderEntry>();
/**
 * In-flight creations, registered synchronously before the first await so
 * concurrent cold requests coalesce onto one finder instead of racing
 * `instances` and leaking the loser's native watcher.
 */
const pendingCreations = new Map<string, Promise<FinderEntry | null>>();
/** Workspace root -> timestamp after which fff may be retried for that root. */
const negativeCache = new Map<string, number>();

let fileFinderCtor: Promise<FffFinderCtor | null> | null = null;

/**
 * Resolve the FileFinder constructor once per process. The dynamic imports
 * keep a missing or broken native binary (AV/EDR-blocked extraction,
 * unsupported platform) from taking down module load; any failure
 * permanently disables the accelerator for this process.
 *
 * Two bindings over the same libfff_c shared library exist, and the runtime
 * picks which one can work:
 * - `@ff-labs/fff-node` (ffi-rs) serves plain Node.js daemons. It can never
 *   work inside `bun build --compile` binaries: it resolves the lib from
 *   node_modules via createRequire, and ffi-rs is itself a native addon that
 *   single-file binaries lack.
 * - `@ff-labs/fff-bun` (bun:ffi) serves Bun, including compiled droid
 *   binaries: its embedded.ts references the platform lib through
 *   `with: { type: "file" }` imports, so the SEA bundler embeds the lib into
 *   the executable and serves it from $bunfs at runtime.
 *
 * Both packages expose the identical FileFinder API over the same native
 * library, so the constructor is interchangeable once loaded.
 */
async function importFileFinderCtor(): Promise<FffFinderCtor | null> {
  // The import specifiers must stay string literals: `bun build --compile`
  // only bundles statically analyzable imports, and only then traces into
  // fff-bun's `type: "file"` imports to embed the native library.
  if (process.versions.bun) {
    try {
      const mod = await import('@ff-labs/fff-bun');
      mod.FileFinder.ensureLoaded();
      return mod.FileFinder;
    } catch (error) {
      logWarn('[Daemon] File search fff-bun unavailable, trying fff-node', {
        cause: error,
      });
    }
  }
  try {
    const mod = await import('@ff-labs/fff-node');
    mod.FileFinder.ensureLoaded();
    return mod.FileFinder;
  } catch (error) {
    logWarn(
      '[Daemon] File search native library unavailable, using ripgrep path',
      {
        cause: error,
      }
    );
    return null;
  }
}

function loadFileFinderCtor(): Promise<FffFinderCtor | null> {
  if (!fileFinderCtor) {
    fileFinderCtor = importFileFinderCtor();
  }
  return fileFinderCtor;
}

function destroyEntry(workspaceRoot: string, entry: FinderEntry): boolean {
  if (instances.get(workspaceRoot) !== entry) {
    return false;
  }
  instances.delete(workspaceRoot);
  try {
    entry.finder.destroy();
  } catch (error) {
    logWarn('[Daemon] File search failed to destroy file finder', {
      cause: error,
      cwd: workspaceRoot,
    });
  }
  return true;
}

/** Idle eviction + LRU cap, evaluated lazily on each access. */
function sweepInstances(): void {
  const now = Date.now();
  for (const [workspaceRoot, entry] of instances) {
    if (now - entry.lastUsedAt > IDLE_EVICT_MS) {
      destroyEntry(workspaceRoot, entry);
    }
  }
  while (instances.size > MAX_INSTANCES) {
    let oldestRoot: string | null = null;
    let oldest = Infinity;
    for (const [workspaceRoot, entry] of instances) {
      if (entry.lastUsedAt < oldest) {
        oldest = entry.lastUsedAt;
        oldestRoot = workspaceRoot;
      }
    }
    if (oldestRoot === null) break;
    destroyEntry(oldestRoot, instances.get(oldestRoot)!);
  }
}

// Only the host's own separator converts: on POSIX a backslash is a byte of
// a file name.
function toPosixPath(relativePath: string): string {
  return relativePath.split(path.sep).join('/');
}

interface FffWorkspace {
  /** Canonical path of the git workspace root the finder is anchored at. */
  root: string;
  /** cwd relative to `root` as a POSIX path; empty when cwd is the root. */
  cwdPrefix: string;
}

/**
 * Locate the git workspace serving `cwd`: the nearest ancestor (including
 * cwd itself) whose `.git` entry marks a workspace; the entry may be a file
 * (worktrees) or a directory.
 *
 * The finder is anchored at this root rather than at cwd: fff only honours
 * `.gitignore` files at and below its basePath, so indexing a subdirectory
 * would surface ignored noise the ripgrep listing excludes (verified against
 * the native lib). Non-git trees stay on the ripgrep fallback, whose
 * `--hidden` listing has different dotfile semantics than fff's non-git
 * walker.
 *
 * cwd is canonicalized first because fff reports paths relative to the real
 * root: a symlinked or differently cased cwd would otherwise produce a
 * lexical prefix no result starts with, and every search would succeed with
 * zero rows instead of falling back.
 */
function resolveFffWorkspace(cwd: string): FffWorkspace | null {
  let realCwd: string;
  try {
    realCwd = fs.realpathSync.native(cwd);
  } catch (error) {
    // A missing cwd is ordinary ineligibility; the ripgrep fallback reports
    // it. Anything else (EACCES, ELOOP) is worth a trace.
    if (!(isErrnoException(error) && error.code === 'ENOENT')) {
      logWarn('[Daemon] File search cannot resolve cwd, using ripgrep path', {
        cause: error,
        cwd,
      });
    }
    return null;
  }
  let dir = realCwd;
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) {
      return {
        root: dir,
        cwdPrefix:
          dir === realCwd ? '' : toPosixPath(path.relative(dir, realCwd)),
      };
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

async function createFinderEntry(
  workspaceRoot: string
): Promise<FinderEntry | null> {
  const ctor = await loadFileFinderCtor();
  if (!ctor) {
    return null;
  }

  const created = ctor.create({ basePath: workspaceRoot, aiMode: true });
  if (!created.ok) {
    logWarn(
      '[Daemon] File search failed to create file finder, using ripgrep path',
      {
        cwd: workspaceRoot,
        error: created.error,
      }
    );
    negativeCache.set(workspaceRoot, Date.now());
    return null;
  }

  const finder = created.value;
  const entry: FinderEntry = {
    finder,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    ready: finder
      .waitForScan(SCAN_GIVE_UP_MS)
      .then((result) => (result.ok ? result.value : false))
      .catch(() => false),
    watching: false,
    eligibleCounts: new Map(),
  };
  instances.set(workspaceRoot, entry);
  sweepInstances();
  return entry;
}

async function getOrCreateFinder(
  workspaceRoot: string
): Promise<FinderEntry | null> {
  // The sweep must run on the access path, not only on creation:
  // steady-state traffic that always hits an existing entry would otherwise
  // keep idle finders (native memory + watcher fds) alive forever.
  sweepInstances();

  const existing = instances.get(workspaceRoot);
  if (existing) {
    return existing;
  }

  const pending = pendingCreations.get(workspaceRoot);
  if (pending) {
    return pending;
  }

  const negativeAt = negativeCache.get(workspaceRoot);
  if (negativeAt !== undefined) {
    if (Date.now() - negativeAt < NEGATIVE_CACHE_TTL_MS) {
      return null;
    }
    negativeCache.delete(workspaceRoot);
  }

  const creation = createFinderEntry(workspaceRoot).finally(() => {
    pendingCreations.delete(workspaceRoot);
  });
  pendingCreations.set(workspaceRoot, creation);
  return creation;
}

/**
 * Scope a workspace-root-relative path to cwd and re-base it. Returns null
 * for paths outside cwd, for cwd itself, and for the empty root entry
 * mixedSearch emits.
 */
function rebaseToCwd(posixPath: string, cwdPrefix: string): string | null {
  if (!cwdPrefix) {
    return posixPath || null;
  }
  if (!posixPath.startsWith(`${cwdPrefix}/`)) {
    return null;
  }
  return posixPath.slice(cwdPrefix.length + 1) || null;
}

interface RawSuggestionItem {
  path: string;
  isDirectory: boolean;
}

/**
 * The parity rules that decide whether an indexed item can appear in a
 * response: scoped to cwd, excluded-directory filter, hidden-segment filter
 * under `showHidden: false`. Returns the cwd-relative suggestion (directories
 * carry a trailing slash) or null when the item is ineligible.
 */
function toEligibleSuggestion(
  raw: RawSuggestionItem,
  cwdPrefix: string,
  showHidden: boolean
): string | null {
  const rebased = rebaseToCwd(raw.path, cwdPrefix);
  if (rebased === null) {
    return null;
  }
  const suggestion =
    raw.isDirectory && !rebased.endsWith('/') ? `${rebased}/` : rebased;
  if (isExcludedFromFileSuggestions(suggestion)) {
    return null;
  }
  if (!showHidden && hasHiddenSegment(suggestion)) {
    return null;
  }
  return suggestion;
}

function mixedPageToSuggestionItems(
  result: FffMixedSearchResult
): RawSuggestionItem[] {
  return result.items.map((item) => ({
    path: toPosixPath(item.item.relativePath),
    isDirectory: item.type === 'directory',
  }));
}

interface CollectSuggestionsParams {
  fetchPage: (offset: number) => FffResult<RawSuggestionItem[]>;
  accept?: (item: RawSuggestionItem) => boolean;
  needed: number;
  cwdPrefix: string;
  showHidden: boolean;
  seen: Set<string>;
  out: string[];
}

/**
 * Page through an fff search, applying the parity filters per page, until
 * `needed` suggestions are collected, results are exhausted, or MAX_PAGES is
 * hit. The offset advances by items consumed (fff 0.10.3's `pageIndex` is an
 * item offset); the `seen` set additionally guards against page overlap if a
 * future release changes that semantic.
 */
function collectSuggestions(
  params: CollectSuggestionsParams
): FffResult<undefined> {
  const { fetchPage, accept, needed, cwdPrefix, showHidden, seen, out } =
    params;
  let offset = 0;
  for (let page = 0; page < MAX_PAGES && out.length < needed; page++) {
    const result = fetchPage(offset);
    if (!result.ok) {
      return result;
    }
    const items = result.value;
    if (items.length === 0) {
      break;
    }
    offset += items.length;
    for (const raw of items) {
      if (out.length >= needed) {
        break;
      }
      if (accept && !accept(raw)) {
        continue;
      }
      const suggestion = toEligibleSuggestion(raw, cwdPrefix, showHidden);
      if (suggestion === null || seen.has(suggestion)) {
        continue;
      }
      seen.add(suggestion);
      out.push(suggestion);
    }
    if (items.length < PAGE_SIZE) {
      break;
    }
  }
  return { ok: true, value: undefined };
}

/**
 * Establish the change subscription once the native watcher is up. Skips
 * silently while the watcher is still starting (subscribing would fail);
 * errors only for a real subscription failure.
 */
function ensureWatching(entry: FinderEntry): FffResult<undefined> {
  if (entry.watching) {
    return { ok: true, value: undefined };
  }
  const progress = entry.finder.getScanProgress();
  if (!progress.ok) {
    return progress;
  }
  if (!progress.value.isWatcherReady) {
    return { ok: true, value: undefined };
  }
  const subscribed = entry.finder.watch(() => {
    entry.eligibleCounts.clear();
  });
  if (!subscribed.ok) {
    return subscribed;
  }
  entry.watching = true;
  // Anything counted before this point could have missed a change.
  entry.eligibleCounts.clear();
  return { ok: true, value: undefined };
}

/**
 * Number of indexed items that could appear in a response for this
 * cwd/showHidden pair: the fff analogue of the ripgrep path's candidate
 * count. fff's constraint grammar cannot express the parity rules (dot
 * directories are not traversable by its globs, `dir/` is a ranking hint),
 * so the count is a full pass over the index through the same filter the
 * results go through. One page sized to the index keeps the pass to a
 * couple of native calls; the watcher-cleared cache keeps it off the
 * keystroke path. The subscription is attempted before consulting the cache
 * so no change can land between a pass and its cache write.
 */
function countEligibleSuggestions(
  entry: FinderEntry,
  cwdPrefix: string,
  showHidden: boolean
): FffResult<number> {
  const watching = ensureWatching(entry);
  if (!watching.ok) {
    return watching;
  }
  const key = `${cwdPrefix}\0${showHidden}`;
  const cached = entry.eligibleCounts.get(key);
  if (cached !== undefined) {
    return { ok: true, value: cached };
  }
  const probe = entry.finder.mixedSearch('', { pageSize: 1, pageIndex: 0 });
  if (!probe.ok) {
    return probe;
  }
  const pageSize = Math.max(probe.value.totalMatched, 1);
  let count = 0;
  let offset = 0;
  for (;;) {
    const page = entry.finder.mixedSearch('', { pageSize, pageIndex: offset });
    if (!page.ok) {
      return page;
    }
    for (const raw of mixedPageToSuggestionItems(page.value)) {
      if (toEligibleSuggestion(raw, cwdPrefix, showHidden) !== null) {
        count++;
      }
    }
    offset += page.value.items.length;
    if (
      page.value.items.length < pageSize ||
      offset >= page.value.totalMatched
    ) {
      break;
    }
  }
  entry.eligibleCounts.set(key, count);
  return { ok: true, value: count };
}

/**
 * Attempt to answer a SearchFiles request from a resident fff index.
 * Returns `undefined` (never throws) when the ripgrep + Fuse fallback
 * should serve the request instead.
 */
export async function searchFilesWithFff(
  params: FffFileSearchParams
): Promise<FffFileSearchResult> {
  const { cwd, query, maxResults, showHidden } = params;

  if (query && !PLAIN_PATH_PREFIX.test(query)) {
    return undefined;
  }

  try {
    const workspace = resolveFffWorkspace(cwd);
    if (!workspace) {
      return undefined;
    }
    const { root: workspaceRoot, cwdPrefix } = workspace;
    const entry = await getOrCreateFinder(workspaceRoot);
    if (!entry) {
      return undefined;
    }
    entry.lastUsedAt = Date.now();

    const ready = await Promise.race([
      entry.ready,
      new Promise<false>((resolve) => {
        setTimeout(resolve, READINESS_RACE_MS);
      }),
    ]);
    if (!ready) {
      // A scan that outlives the give-up window marks the root ineligible so
      // later keystrokes fall back immediately instead of paying the race.
      if (
        Date.now() - entry.createdAt > SCAN_GIVE_UP_MS &&
        destroyEntry(workspaceRoot, entry)
      ) {
        negativeCache.set(workspaceRoot, Date.now());
        logWarn(
          '[Daemon] File search initial scan exceeded budget, using ripgrep path',
          {
            cwd: workspaceRoot,
          }
        );
      }
      return undefined;
    }
    if (instances.get(workspaceRoot) !== entry) {
      return undefined;
    }

    // fff's `dir/ ` query syntax is a ranking preference, not a strict
    // filter (verified against the native lib), so it only steers results
    // toward cwd; correctness comes from rebaseToCwd. The same grammar
    // reserves whitespace, `!`, `:` and the glob metacharacters, and a cwd
    // such as `app/[id]` would parse as a glob that matches nothing while
    // the search still "succeeds". Only a plain path may become a hint;
    // every other prefix relies on rebaseToCwd and paging alone.
    const rankingHint = PLAIN_PATH_PREFIX.test(cwdPrefix)
      ? `${cwdPrefix}/ `
      : '';
    const fffQuery = `${rankingHint}${query}`;

    const { finder } = entry;
    const seen = new Set<string>();
    const files: string[] = [];

    const fetchMixedPage = (offset: number): FffResult<RawSuggestionItem[]> => {
      const result = finder.mixedSearch(fffQuery, {
        pageSize: PAGE_SIZE,
        pageIndex: offset,
      });
      return result.ok
        ? { ok: true, value: mixedPageToSuggestionItems(result.value) }
        : result;
    };

    let collected: FffResult<undefined>;
    if (query) {
      collected = collectSuggestions({
        fetchPage: fetchMixedPage,
        needed: maxResults,
        cwdPrefix,
        showHidden,
        seen,
        out: files,
      });
    } else {
      // Ripgrep bare-"@" candidates are [...allDirectories, ...files] sliced
      // to maxResults: directories are reserved by construction, never
      // crowded out by higher-ranked files. Source them from the dedicated
      // directory index first, then fill the remainder with files.
      collected = collectSuggestions({
        fetchPage: (offset) => {
          const result = finder.directorySearch(fffQuery, {
            pageSize: PAGE_SIZE,
            pageIndex: offset,
          });
          if (!result.ok) {
            return result;
          }
          return {
            ok: true,
            value: result.value.items.map((item) => ({
              path: toPosixPath(item.relativePath),
              isDirectory: true,
            })),
          };
        },
        needed: maxResults,
        cwdPrefix,
        showHidden,
        seen,
        out: files,
      });
      if (collected.ok && files.length < maxResults) {
        collected = collectSuggestions({
          fetchPage: fetchMixedPage,
          accept: (item) => !item.isDirectory,
          needed: maxResults,
          cwdPrefix,
          showHidden,
          seen,
          out: files,
        });
      }
    }

    const total = collected.ok
      ? countEligibleSuggestions(entry, cwdPrefix, showHidden)
      : collected;
    if (!total.ok) {
      // A finder whose native search fails would otherwise stay resident and
      // fail again on every debounced keystroke: quarantine the root for the
      // negative-cache TTL and start clean afterwards.
      if (destroyEntry(workspaceRoot, entry)) {
        negativeCache.set(workspaceRoot, Date.now());
        logWarn('[Daemon] File search failed, using ripgrep path', {
          cwd: workspaceRoot,
          error: total.error,
        });
      }
      return undefined;
    }

    return { files, totalFiles: total.value };
  } catch (error) {
    logWarn(
      '[Daemon] File search hit an unexpected failure, using ripgrep path',
      {
        cause: error,
        cwd,
      }
    );
    return undefined;
  }
}

interface RipgrepFileSearchIndex {
  cwd: string;
  showHidden: boolean;
  fetchedAt: number;
  fileSuggestions: string[];
  fuseByMaxResults: Map<number, FuseSearch>;
}

const RIPGREP_INDEX_TTL_MS = 15_000;
let ripgrepIndex: RipgrepFileSearchIndex | null = null;

async function searchFilesWithRipgrep(
  params: FileSearchParams
): Promise<FileSearchResult> {
  const { cwd, query, maxResults, showHidden, resolveRipgrepPath } = params;

  let index = ripgrepIndex;
  if (
    !index ||
    index.cwd !== cwd ||
    index.showHidden !== showHidden ||
    Date.now() - index.fetchedAt > RIPGREP_INDEX_TTL_MS
  ) {
    const { listFiles } = await import('../file-listing.js');
    // Resolve outside the scan catch so an unavailable executable fails the
    // request instead of being cached as an empty search index.
    const ripgrepPath = await resolveRipgrepPath();

    let files: string[];
    try {
      files = await listFiles(cwd, { showHidden, ripgrepPath });
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        throw error;
      }
      logWarn('[Daemon] File search ripgrep fallback failed to list files', {
        cwd,
        error: error instanceof Error ? error.message : String(error),
      });
      return { files: [], totalFiles: 0 };
    }

    index = {
      cwd,
      showHidden,
      fetchedAt: Date.now(),
      fileSuggestions: getFileSuggestionCandidates(files),
      fuseByMaxResults: new Map(),
    };
    ripgrepIndex = index;
  }

  if (!query) {
    return {
      files: index.fileSuggestions.slice(0, maxResults),
      totalFiles: index.fileSuggestions.length,
    };
  }

  const { FuseSearch: FuseSearchImpl } = await import('@factory/utils/fuzzy');
  let fuseSearch = index.fuseByMaxResults.get(maxResults);
  if (!fuseSearch) {
    fuseSearch = new FuseSearchImpl(index.fileSuggestions, {
      maxResults,
      threshold: 0.5,
    });
    index.fuseByMaxResults.set(maxResults, fuseSearch);
  }

  const files = fuseSearch.search(query).map((result) => result.item);
  logInfo('[Daemon] File search completed via ripgrep fallback', {
    cwd,
    length: query.length,
    count: files.length,
  });
  return { files, totalFiles: index.fileSuggestions.length };
}

/**
 * Search files through the resident fff index, using ripgrep only when the
 * native engine cannot serve the request.
 */
export async function searchFiles(
  params: FileSearchParams
): Promise<FileSearchResult> {
  const fffResult = await searchFilesWithFff(params);
  if (fffResult) {
    logInfo('[Daemon] File search completed via fff', {
      cwd: params.cwd,
      length: params.query.length,
      count: fffResult.files.length,
    });
    return fffResult;
  }
  return searchFilesWithRipgrep(params);
}

/**
 * Destroy every resident instance and reset process-level caches.
 * Exported for tests; production lifecycle is bounded by the LRU/idle sweep.
 */
export function _resetFileSearchForTesting(): void {
  for (const [workspaceRoot, entry] of instances) {
    destroyEntry(workspaceRoot, entry);
  }
  pendingCreations.clear();
  negativeCache.clear();
  fileFinderCtor = null;
  ripgrepIndex = null;
}
