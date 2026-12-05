/**
 * Single owner of agents.md / agent-context guideline discovery: the
 * directory registry, search ordering, and filesystem probes live here.
 * `Header` (sync pre-render detection), `factoryPaths`, `systemInfo`, and
 * `dynamicContextDiscovery` all consume this module instead of re-deriving
 * any part of it.
 */
import * as fs from 'fs';
import * as path from 'path';

import { AGENTS_MD_FILE_NAMES } from '@factory/droid-core/core/constants';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli/home';
import { findGitRoot } from '@factory/runtime/shell';
import { MAX_SYMLINK_HOPS } from '@factory/runtime/shell/constants';
import { isPathEqualOrDescendant } from '@factory/runtime/shell/path-comparison';
import { getFactoryDirName } from '@factory/utils/environment/factory-dir-name';
import { getErrorCode, getErrorKind } from '@factory/utils/errors/errorCode';

import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { SKIPPED_GUIDELINE_NOTE_PREFIX } from '@/utils/constants';
import {
  AgentContextDirName,
  GuidelineReadStatus,
  GuidelineSkipReason,
  GuidelineSurface,
  GuidelineTag,
} from '@/utils/enums';
import { deferStartupWarning } from '@/utils/startupTrace';
import type {
  GuidelineDirectoryScope,
  GuidelineFileRead,
  GuidelineResolution,
  GuidelineSearchDir,
  GuidelineSearchOptions,
  GuidelineSymlinkRoot,
} from '@/utils/types';

/**
 * Agent context directory names supported by guideline, skill, and command
 * discovery. This is the single registry: the guideline search ordering in
 * this module and the public project/personal helpers below all derive from
 * it, so adding or reordering a supported directory cannot make synchronous
 * header detection disagree with skill/command consumers.
 */
const AGENT_CONTEXT_DIR_NAMES = [
  AgentContextDirName.Factory,
  AgentContextDirName.FactoryDev,
  AgentContextDirName.Agents,
  AgentContextDirName.Agent,
] as const satisfies readonly AgentContextDirName[];

const SECONDARY_AGENT_CONTEXT_DIR_NAMES = [
  AgentContextDirName.Agents,
  AgentContextDirName.Agent,
] as const satisfies readonly AgentContextDirName[];

const AGENT_CONTEXT_DIR_NAME_SET: ReadonlySet<string> = new Set(
  AGENT_CONTEXT_DIR_NAMES
);

function isAgentContextDirName(name: string): name is AgentContextDirName {
  return AGENT_CONTEXT_DIR_NAME_SET.has(name);
}

function getActiveFactoryDirName(): AgentContextDirName {
  const primaryContextDirName = getFactoryDirName();
  if (!isAgentContextDirName(primaryContextDirName)) {
    throw new MetaError('Unexpected Factory context directory name', {
      reason: 'unexpected_factory_context_directory_name',
      path: primaryContextDirName,
    });
  }
  return primaryContextDirName;
}

/**
 * Project-level agent context directory names in precedence order.
 *
 * Environment-independent: repos commit `.factory/`, so dev builds must read
 * it too. On dev builds `.factory-dev` is also accepted, ahead of `.factory`,
 * so a dev-only project override wins when both exist.
 */
export function getProjectAgentContextDirNames(): readonly AgentContextDirName[] {
  const activeFactoryDirName = getActiveFactoryDirName();
  const factoryDirNames =
    activeFactoryDirName === AgentContextDirName.Factory
      ? [AgentContextDirName.Factory]
      : [activeFactoryDirName, AgentContextDirName.Factory];

  return [...factoryDirNames, ...SECONDARY_AGENT_CONTEXT_DIR_NAMES];
}

/**
 * Personal (home-level) agent context directory names in precedence order.
 *
 * Environment-scoped: dev builds read `~/.factory-dev` and never `~/.factory`,
 * keeping personal dev state separated from prod personal state.
 */
export function getPersonalAgentContextDirNames(): readonly AgentContextDirName[] {
  return [getActiveFactoryDirName(), ...SECONDARY_AGENT_CONTEXT_DIR_NAMES];
}

const EXPECTED_GUIDELINE_PATH_ERRORS = new Set(['ENOENT', 'ENOTDIR']);
const BROKEN_SYMLINK_TARGET_ERRORS = new Set([
  ...EXPECTED_GUIDELINE_PATH_ERRORS,
  'ELOOP',
]);

type GuidelinePathOperation =
  | 'inspect guideline directory'
  | 'inspect guideline candidate'
  | 'read guideline file';

function handleGuidelinePathError(
  error: unknown,
  operation: GuidelinePathOperation
): void {
  if (EXPECTED_GUIDELINE_PATH_ERRORS.has(getErrorCode(error) ?? '')) return;
  deferStartupWarning((warn) =>
    warn('[agentsMdGuidelines] Failed to inspect guideline path', {
      reason: getErrorKind(error),
      operation,
    })
  );
}

/** Resolve existing files to their filesystem identity for deduplication. */
export function normalizeGuidelinePath(filePath: string): string {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

/**
 * Identity of a refused guideline path for deduplication. Only the containing
 * directory is canonicalized: following the refused link itself could touch
 * the outside target the policy refused to read.
 */
export function getSkippedGuidelineIdentity(filePath: string): string {
  return path.join(
    normalizeGuidelinePath(path.dirname(filePath)),
    path.basename(filePath)
  );
}

// Dynamic discovery rescans a directory once its negative cache expires, so
// a refused file would otherwise warn on every rescan for the whole process.
const warnedSkippedGuidelinePaths = new Set<string>();

function warnSkippedGuidelineOnce(
  filePath: string,
  reason: GuidelineSkipReason,
  surface: GuidelineSurface
): void {
  const key = getSkippedGuidelineIdentity(filePath);
  if (warnedSkippedGuidelinePaths.has(key)) return;
  warnedSkippedGuidelinePaths.add(key);
  deferStartupWarning((warn) =>
    warn('[agentsMdGuidelines] Skipped guideline file', {
      reason,
      surface,
      name: path.basename(filePath),
    })
  );
}

const MISSING_GUIDELINE: { status: GuidelineReadStatus.Missing } = {
  status: GuidelineReadStatus.Missing,
};

function skipGuideline(
  reason: GuidelineSkipReason
): Extract<GuidelineResolution, { status: GuidelineReadStatus.Skipped }> {
  return { status: GuidelineReadStatus.Skipped, reason };
}

function isMarkdownPath(filePath: string): boolean {
  return path.extname(filePath).toLowerCase() === '.md';
}

function getCachedRealpath(
  filePath: string,
  realpaths: Map<string, string>
): string {
  const cached = realpaths.get(filePath);
  if (cached !== undefined) return cached;
  const realPath = fs.realpathSync(filePath);
  realpaths.set(filePath, realPath);
  return realPath;
}

type ContainedPath = Exclude<
  GuidelineResolution,
  { status: GuidelineReadStatus.Missing }
>;

function splitPathSegments(relativePath: string): string[] {
  return relativePath
    .split(path.sep === '\\' ? /[\\/]+/ : '/')
    .filter((segment) => segment !== '' && segment !== '.');
}

function splitAbsolutePath(absolutePath: string): {
  fsRoot: string;
  segments: string[];
} {
  const fsRoot = path.parse(absolutePath).root;
  return {
    fsRoot,
    segments: splitPathSegments(absolutePath.slice(fsRoot.length)),
  };
}

/**
 * Where the walk of an absolute link target starts. A target written through
 * the project root's own path (`ln -s "$PWD/RULES.md" AGENTS.md` in a
 * symlinked checkout) starts at the root's real path; anything else starts at
 * the filesystem root. Raw segments are kept, so `..` is resolved one step at
 * a time against real directories, as the OS does.
 */
function getAbsoluteTargetStart(
  target: string,
  symlinkRoot: GuidelineSymlinkRoot
): { base: string; segments: string[] } {
  const parsedTarget = splitAbsolutePath(target);
  const parsedRoot = splitAbsolutePath(symlinkRoot.path);
  if (
    parsedTarget.fsRoot === parsedRoot.fsRoot &&
    parsedRoot.segments.every(
      (segment, index) => parsedTarget.segments[index] === segment
    )
  ) {
    return {
      base: symlinkRoot.realPath,
      segments: parsedTarget.segments.slice(parsedRoot.segments.length),
    };
  }
  return { base: parsedTarget.fsRoot, segments: parsedTarget.segments };
}

/**
 * On a case-insensitive volume, a target may spell one of the canonical
 * root's own path components in another case (`/Users/a/repo` for
 * `/Users/a/Repo`). Returns the canonical component when `next` is that
 * same directory entry, else null. Only that one case-variant name is
 * lstat'ed, and never followed, so no other outside path is touched.
 */
function getRootComponentCaseAlias(
  next: string,
  realRoot: string
): string | null {
  const parent = path.dirname(next);
  const [component] = splitPathSegments(path.relative(parent, realRoot));
  if (component === undefined || component === '..') return null;
  if (path.basename(next).toLowerCase() !== component.toLowerCase()) {
    return null;
  }
  const canonical = path.join(parent, component);
  try {
    const aliasStat = fs.lstatSync(next);
    const canonicalStat = fs.lstatSync(canonical);
    return aliasStat.dev === canonicalStat.dev &&
      aliasStat.ino === canonicalStat.ino
      ? canonical
      : null;
  } catch {
    return null;
  }
}

/**
 * Resolves `relativePath` beneath the canonical `realBase` one component at a
 * time, like `realpath`, but never touches a path outside the symlink root: a
 * repository link to `/mnt/share/x.md` or to a missing outside file is refused
 * without any filesystem access there, so it cannot probe for files or
 * trigger network-share I/O. Throws the underlying error when an in-root
 * component is missing or unreadable.
 */
function resolvePathWithinRoot(
  realBase: string,
  relativePath: string,
  symlinkRoot: GuidelineSymlinkRoot
): ContainedPath {
  const realRoot = symlinkRoot.realPath;
  const pending = splitPathSegments(relativePath);
  let resolved = realBase;
  let hops = 0;
  for (
    let segment = pending.shift();
    segment !== undefined;
    segment = pending.shift()
  ) {
    const next =
      segment === '..' ? path.dirname(resolved) : path.join(resolved, segment);
    if (!isPathEqualOrDescendant(next, realRoot)) {
      // Ancestors of the canonical root are real directories, so passing
      // through one (`../repo/docs/x.md`, or an absolute target) is safe and
      // needs no filesystem access.
      if (!isPathEqualOrDescendant(realRoot, next)) {
        const alias = getRootComponentCaseAlias(next, realRoot);
        if (alias === null) {
          return skipGuideline(GuidelineSkipReason.SymlinkOutsideProject);
        }
        resolved = alias;
        continue;
      }
      resolved = next;
      continue;
    }
    if (segment === '..') {
      resolved = next;
      continue;
    }
    const stat = fs.lstatSync(next);
    if (!stat.isSymbolicLink()) {
      // The OS fails `file.md/../x.md` with ENOTDIR rather than reading x.md.
      if (pending.length > 0 && !stat.isDirectory()) {
        return skipGuideline(GuidelineSkipReason.BrokenSymlink);
      }
      resolved = next;
      continue;
    }
    hops += 1;
    if (hops > MAX_SYMLINK_HOPS) {
      return skipGuideline(GuidelineSkipReason.BrokenSymlink);
    }
    const target = fs.readlinkSync(next);
    if (path.isAbsolute(target)) {
      const start = getAbsoluteTargetStart(target, symlinkRoot);
      resolved = start.base;
      pending.unshift(...start.segments);
    } else {
      pending.unshift(...splitPathSegments(target));
    }
  }
  return isPathEqualOrDescendant(resolved, realRoot)
    ? { status: GuidelineReadStatus.Loaded, realPath: resolved }
    : skipGuideline(GuidelineSkipReason.SymlinkOutsideProject);
}

/**
 * Resolves a search dir, or returns `undefined` when it does not exist or a
 * project context dir links outside its project (e.g. a committed
 * `.agents -> /`). Walk levels (the working directory and its ancestors, or
 * the directories on a path the agent opened) are on the user's own path, so
 * symlinks there are followed; a level outside the project bounds its own
 * links. Pass one `realpaths` map per scan to resolve each level once.
 */
export function getGuidelineDirectoryScope(
  searchDir: GuidelineSearchDir,
  realpaths: Map<string, string> = new Map()
): GuidelineDirectoryScope | undefined {
  try {
    if (searchDir.isPersonal) {
      if (!fs.statSync(searchDir.dir).isDirectory()) return undefined;
      return {
        dir: searchDir.dir,
        realDir: fs.realpathSync(searchDir.dir),
        isPersonal: true,
        symlinkRoot: null,
      };
    }
    const realLevelDir = getCachedRealpath(searchDir.levelDir, realpaths);
    const realProjectRoot = getCachedRealpath(searchDir.projectRoot, realpaths);
    const symlinkRoot: GuidelineSymlinkRoot = isPathEqualOrDescendant(
      realLevelDir,
      realProjectRoot
    )
      ? { path: searchDir.projectRoot, realPath: realProjectRoot }
      : { path: searchDir.levelDir, realPath: realLevelDir };
    let realDir = realLevelDir;
    if (searchDir.dir !== searchDir.levelDir) {
      const contained = resolvePathWithinRoot(
        realLevelDir,
        path.relative(searchDir.levelDir, searchDir.dir),
        symlinkRoot
      );
      if (contained.status !== GuidelineReadStatus.Loaded) {
        warnSkippedGuidelineOnce(
          searchDir.dir,
          contained.reason,
          GuidelineSurface.Project
        );
        return undefined;
      }
      realDir = contained.realPath;
    }
    if (!fs.statSync(realDir).isDirectory()) return undefined;
    return { dir: searchDir.dir, realDir, isPersonal: false, symlinkRoot };
  } catch (error) {
    handleGuidelinePathError(error, 'inspect guideline directory');
    return undefined;
  }
}

function resolveSymlinkTargetError(
  error: unknown,
  linkStat: fs.Stats
): GuidelineResolution {
  if (
    linkStat.isSymbolicLink() &&
    BROKEN_SYMLINK_TARGET_ERRORS.has(getErrorCode(error) ?? '')
  ) {
    return skipGuideline(GuidelineSkipReason.BrokenSymlink);
  }
  handleGuidelinePathError(error, 'inspect guideline candidate');
  return MISSING_GUIDELINE;
}

/**
 * Follows a guideline symlink to its real path. Project links are walked
 * hop by hop so a target outside the project is refused before it is
 * touched; personal links may point anywhere and are resolved directly.
 */
function resolveGuidelineSymlink(
  filePath: string,
  scope: GuidelineDirectoryScope
): ContainedPath {
  if (scope.isPersonal) {
    return {
      status: GuidelineReadStatus.Loaded,
      realPath: fs.realpathSync(filePath),
    };
  }
  return resolvePathWithinRoot(
    scope.realDir,
    path.basename(filePath),
    scope.symlinkRoot
  );
}

/**
 * The single resolver behind both the synchronous header probe and
 * {@link readGuidelineFile}, so they always agree on what loads. Symlink
 * policy for guideline files:
 *
 * - Every followed symlink must point to a Markdown (`.md`) file, so a
 *   planted `AGENTS.md -> <secret>` cannot pull a credential such as
 *   `~/.ssh/id_rsa`, `.env`, or `~/.aws/credentials` into a model-bound
 *   reminder. This applies to personal dirs too, because one can be a cloned
 *   repository. The gate does not protect private Markdown notes; the
 *   project boundary below is what keeps a repository away from those.
 * - Project symlinks must also stay inside the project, so a repository
 *   cannot point Droid at files elsewhere on the machine. In-repo links such
 *   as `CLAUDE.md -> AGENTS.md` are followed.
 * - Personal symlinks may point anywhere, because one rules file shared
 *   across agents (`~/.factory/AGENTS.md -> ~/AGENTS.md`) is the common setup.
 */
function resolveGuidelineCandidate(
  filePath: string,
  scope: GuidelineDirectoryScope
): GuidelineResolution {
  let linkStat: fs.Stats;
  try {
    linkStat = fs.lstatSync(filePath);
  } catch (error) {
    handleGuidelinePathError(error, 'inspect guideline candidate');
    return MISSING_GUIDELINE;
  }
  if (!linkStat.isSymbolicLink()) {
    if (!linkStat.isFile()) {
      return skipGuideline(GuidelineSkipReason.NotRegularFile);
    }
    let realPath: string;
    try {
      realPath = fs.realpathSync(filePath);
    } catch (error) {
      return resolveSymlinkTargetError(error, linkStat);
    }
    // `realDir` is already canonical, so a regular file can only escape it
    // through a race with a concurrent rename; refuse rather than follow.
    return realPath !== scope.realDir &&
      isPathEqualOrDescendant(realPath, scope.realDir)
      ? { status: GuidelineReadStatus.Loaded, realPath }
      : skipGuideline(GuidelineSkipReason.OutsideDirectory);
  }
  let realPath: string;
  try {
    const resolved = resolveGuidelineSymlink(filePath, scope);
    if (resolved.status !== GuidelineReadStatus.Loaded) return resolved;
    if (!fs.statSync(resolved.realPath).isFile()) {
      return skipGuideline(GuidelineSkipReason.NotRegularFile);
    }
    realPath = resolved.realPath;
  } catch (error) {
    return resolveSymlinkTargetError(error, linkStat);
  }
  return isMarkdownPath(realPath)
    ? { status: GuidelineReadStatus.Loaded, realPath }
    : skipGuideline(GuidelineSkipReason.SymlinkNotMarkdown);
}
/**
 * Applies the symlink policy without reading content, for callers that must
 * check the real path (e.g. against sandbox read rules) before reading.
 */
export function resolveGuidelineFile(
  filePath: string,
  scope: GuidelineDirectoryScope
): GuidelineResolution {
  const resolution = resolveGuidelineCandidate(filePath, scope);
  if (resolution.status === GuidelineReadStatus.Skipped) {
    warnSkippedGuidelineOnce(
      filePath,
      resolution.reason,
      scope.isPersonal ? GuidelineSurface.Personal : GuidelineSurface.Project
    );
  }
  return resolution;
}

/**
 * Reads a guideline candidate under the symlink policy of its directory (see
 * {@link GuidelineDirectoryScope}). A candidate that exists but is refused
 * comes back as `Skipped` with a reason so callers can tell the model and the
 * user instead of dropping it silently. Pass the result of
 * {@link resolveGuidelineFile} when it was already checked, so the file that
 * is read is exactly the one that was checked.
 */
export async function readGuidelineFile(
  filePath: string,
  scope: GuidelineDirectoryScope,
  resolution: GuidelineResolution = resolveGuidelineFile(filePath, scope)
): Promise<GuidelineFileRead> {
  if (resolution.status !== GuidelineReadStatus.Loaded) return resolution;
  try {
    return {
      status: GuidelineReadStatus.Loaded,
      content: await fs.promises.readFile(resolution.realPath, 'utf8'),
      realPath: resolution.realPath,
    };
  } catch (error) {
    handleGuidelinePathError(error, 'read guideline file');
    return MISSING_GUIDELINE;
  }
}

const GUIDELINE_SKIP_DESCRIPTIONS: Record<
  Exclude<GuidelineSkipReason, GuidelineSkipReason.SymlinkOutsideProject>,
  string
> = {
  [GuidelineSkipReason.SymlinkNotMarkdown]:
    'the file is a symlink to a file that is not Markdown (.md). Symlinked instruction files must point to a .md file, so a symlink cannot pull credentials or other files into the prompt.',
  [GuidelineSkipReason.OutsideDirectory]:
    'the file resolves outside the directory it was found in.',
  [GuidelineSkipReason.BrokenSymlink]:
    'the file is a symlink whose target does not exist.',
  [GuidelineSkipReason.NotRegularFile]: 'the path is not a regular file.',
};

function describeGuidelineSkipReason(
  reason: GuidelineSkipReason,
  fileName: string
): string {
  if (reason === GuidelineSkipReason.SymlinkOutsideProject) {
    return `the file is a symlink to a file outside this project. Project instruction symlinks are only followed within the project, so a repository cannot point Droid at other files. Replace the symlink with a regular file, or keep personal rules in ~/${getActiveFactoryDirName()}/${fileName}, where symlinks to any Markdown file are followed.`;
  }
  return GUIDELINE_SKIP_DESCRIPTIONS[reason];
}

/** Model-facing note shown in place of a guideline file that was refused. */
export function formatSkippedGuidelineNote(
  reason: GuidelineSkipReason,
  fileName: string
): string {
  return `${SKIPPED_GUIDELINE_NOTE_PREFIX}${describeGuidelineSkipReason(reason, fileName)}]`;
}

const GUIDELINE_TAG_PATTERN = new RegExp(
  `</?(?:${Object.values(GuidelineTag).join('|')})>`,
  'g'
);

/**
 * A guideline file's content with every guideline tag it spells escaped, as
 * {@link wrapGuidelineContent} emits it.
 */
export function escapeGuidelineTags(content: string): string {
  return content.replace(
    GUIDELINE_TAG_PATTERN,
    (match) => `&lt;${match.slice(1, -1)}&gt;`
  );
}

/**
 * A guideline file's content as the model sees it: inside its `tag`, with
 * every guideline tag the content itself spells escaped. The wrapper is then
 * the only such tag pair in the span, so file text can neither end the file
 * early nor open a forged one, for the model or for the context map.
 *
 * `truncate` cuts the escaped content, never the raw file, so a budget
 * measured on this output holds for what is emitted.
 */
export function wrapGuidelineContent(
  tag: GuidelineTag,
  content: string,
  truncate?: { maxContentChars: number; note: string }
): string {
  const escaped = escapeGuidelineTags(content);
  const body = truncate
    ? `${escaped.slice(0, truncate.maxContentChars).trimEnd()}\n${truncate.note}`
    : escaped;
  return `<${tag}>\n${body}\n</${tag}>`;
}

/** Home as given and at its real location, which differ when home is a symlink. */
export function getHomeDirSpellings(homeDir: string): string[] {
  try {
    return [...new Set([homeDir, fs.realpathSync(homeDir)])];
  } catch (error) {
    handleGuidelinePathError(error, 'inspect guideline directory');
    return [homeDir];
  }
}

/**
 * The project root that bounds symlinks, or `null` when symlinks found at a
 * directory are bounded by that directory alone. A root at or above the home
 * directory (a dotfiles repository in home) is not a project boundary,
 * because a downloaded folder without its own `.git` could then link to any
 * Markdown file in home. Compared canonically too, so a symlinked home
 * cannot hide that the root contains it.
 */
export function getGuidelineProjectBoundary(
  projectRoot: string | null,
  homeDir: string
): string | null {
  if (projectRoot === null) return null;
  const containsHome =
    isPathEqualOrDescendant(homeDir, projectRoot) ||
    isPathEqualOrDescendant(
      normalizeGuidelinePath(homeDir),
      normalizeGuidelinePath(projectRoot)
    );
  return containsHome ? null : projectRoot;
}

export function getGuidelineSearchDirs({
  startPath,
  homeDir: homeDirInput,
  gitRoot: gitRootInput,
  surface,
}: GuidelineSearchOptions): GuidelineSearchDir[] {
  const homeDir = path.resolve(homeDirInput ?? getFactoryHome());
  const personalContextDirs = getPersonalAgentContextDirNames().map((name) =>
    path.join(homeDir, name)
  );
  if (surface === GuidelineSurface.Personal) {
    return personalContextDirs.map((dir) => ({ dir, isPersonal: true }));
  }
  const startDir = path.resolve(startPath ?? getAgentWorkingDirectory());
  const homeDirs = new Set(getHomeDirSpellings(homeDir));
  const projectContextDirNames = getProjectAgentContextDirNames();
  const homeContextDirs = new Set(
    [...homeDirs].flatMap((dir) =>
      AGENT_CONTEXT_DIR_NAMES.map((name) => path.join(dir, name))
    )
  );
  const directories: GuidelineSearchDir[] = [];
  const visited = new Set<string>();
  const discoveredGitRoot =
    gitRootInput === undefined ? findGitRoot(startDir) : gitRootInput;
  const gitRoot =
    discoveredGitRoot !== null &&
    isPathEqualOrDescendant(startDir, discoveredGitRoot)
      ? path.resolve(discoveredGitRoot)
      : null;

  const projectBoundary = getGuidelineProjectBoundary(gitRoot, homeDir);

  let currentDir = startDir;
  for (;;) {
    const projectRoot = projectBoundary ?? currentDir;
    if (!homeDirs.has(currentDir) && !visited.has(currentDir)) {
      visited.add(currentDir);
      directories.push(
        personalContextDirs.includes(currentDir)
          ? { dir: currentDir, isPersonal: true }
          : {
              dir: currentDir,
              isPersonal: false,
              levelDir: currentDir,
              projectRoot,
            }
      );
    }
    for (const contextDirName of projectContextDirNames) {
      const candidate = path.join(currentDir, contextDirName);
      if (!homeContextDirs.has(candidate) && !visited.has(candidate)) {
        visited.add(candidate);
        directories.push({
          dir: candidate,
          isPersonal: false,
          levelDir: currentDir,
          projectRoot,
        });
      }
    }
    if (!gitRoot || currentDir === gitRoot) break;
    const parent = path.dirname(currentDir);
    if (parent === currentDir) break;
    currentDir = parent;
  }

  if (surface === GuidelineSurface.Project) {
    return directories.filter((directory) => !directory.isPersonal);
  }
  for (const personalContextDir of personalContextDirs) {
    if (!visited.has(personalContextDir)) {
      directories.push({ dir: personalContextDir, isPersonal: true });
    }
  }
  return directories;
}

export function hasAgentsMdGuidelines(
  options: GuidelineSearchOptions = {}
): boolean {
  try {
    const realpaths = new Map<string, string>();
    return getGuidelineSearchDirs(options).some((searchDir) => {
      const scope = getGuidelineDirectoryScope(searchDir, realpaths);
      if (!scope) return false;
      return AGENTS_MD_FILE_NAMES.some(
        (fileName) =>
          resolveGuidelineCandidate(path.join(scope.dir, fileName), scope)
            .status === GuidelineReadStatus.Loaded
      );
    });
  } catch (error) {
    deferStartupWarning((warn) =>
      warn('[agentsMdGuidelines] Failed to check for guidelines', {
        reason: getErrorKind(error),
      })
    );
    return false;
  }
}
