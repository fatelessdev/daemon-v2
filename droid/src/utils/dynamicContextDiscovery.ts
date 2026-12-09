import * as fs from 'fs';
import * as path from 'path';

import { SESSION_TAG_REVIEW_GUIDELINES_CONTEXT } from '@factory/common/session';
import { type Skill } from '@factory/common/settings';
import {
  AGENTS_MD_FILE_NAMES,
  REVIEW_MD_FILE_NAMES,
} from '@factory/droid-core/core/constants';
import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  type FactoryDroidMessage,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';
import { getFactoryHome } from '@factory/runtime/cli';
import { getProcessEnvironment } from '@factory/runtime/environment';
import { loadSkillFile } from '@factory/runtime/frontmatter';
import { hasPluginDeclarationsInSettingsFolder } from '@factory/runtime/settings';
import {
  findChildGitReposAsync,
  findGitRoot,
  resolveWriteTarget,
} from '@factory/runtime/shell';
import {
  arePathsEqual,
  isPathEqualOrDescendant,
} from '@factory/runtime/shell/path-comparison';
import { isTimeoutError, withTimeout } from '@factory/utils/function';
import { scrubSecrets } from '@factory/utils/secretScrubber';
import { isStandaloneSystemReminderText } from '@factory/utils/session';

import { isHackbotAirgapSession } from '@/sandbox/hackbotAirgap';

import { getCurrentSessionTagsFromSource } from '@/agent/turnContext';
import { getI18n } from '@/i18n';
import {
  getAgentScopedService,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { getFolderTrustService } from '@/services/FolderTrustService';
import { getSandboxService } from '@/services/SandboxService';
import { SkillBucket, SkillStatus } from '@/skills/enums';
import {
  isDeniedReviewGuidelineDir,
  resolveReviewGuidelineRoot,
} from '@/skills/review/reviewMdSource';
import { renderSkillEntriesWithinBudget } from '@/skills/skillListingRenderer';
import {
  formatSkippedGuidelineNote,
  getGuidelineDirectoryScope,
  getGuidelineProjectBoundary,
  getHomeDirSpellings,
  getSkippedGuidelineIdentity,
  normalizeGuidelinePath,
  readGuidelineFile,
  resolveGuidelineFile,
  getProjectAgentContextDirNames,
  escapeGuidelineTags,
  wrapGuidelineContent,
} from '@/utils/agentsMdGuidelines';
import {
  AGENT_CONFIG_DIR_ENV_VARS,
  AGENT_HOME_CONFIG_DIRS,
  DYNAMIC_GUIDELINES_HEADER,
  DYNAMIC_SKILLS_HEADER,
  PLUGIN_SETUP_REMINDER,
  UNTRUSTED_DISCOVERY_HEADER,
} from '@/utils/constants';
import {
  GuidelineReadStatus,
  GuidelineSkipReason,
  GuidelineTag,
  NestedRepositoryDiscoveryStatus,
} from '@/utils/enums';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import {
  isReminderScopedMessage,
  isReminderWithSentinel,
} from '@/utils/systemReminderUtils';

const MAX_DYNAMIC_GUIDELINES_SIZE = 40_000;
const SKILL_PROMPT_FILE = 'SKILL.md';

// Bound the intermediate-parent walk each tool call seeds for discovery.
const MAX_DISCOVERY_DIRS_PER_CALL = 24;

// Under home each folder is its own trust root, so one deep listing can skip
// hundreds; folders past this budget are counted, then named on a later touch.
const MAX_UNTRUSTED_NOTICE_CHARS = 4_000;
const MAX_UNTRUSTED_NOTICE_FOLDER_NAMES = 3;

// Cap memoized git-root lookups.
const MAX_BOUNDARY_CACHE_ENTRIES = 1024;
const MAX_PLUGIN_ROOT_CACHE_ENTRIES = 1024;
const NEGATIVE_CACHE_TTL_MS = 30_000;

// How long a skill listing waits for the repositories below a non-git session
// folder. A first plugin install can take longer; it registers its skills when
// it finishes.
const NESTED_REPOSITORY_DISCOVERY_WAIT_MS = 10_000;

interface TimedCacheEntry<V> {
  value: V;
  cachedAt: number;
}

/** True when `child` equals `parent` or lives inside it. */
function isPathWithin(parent: string, child: string): boolean {
  return isPathEqualOrDescendant(child, parent);
}

function getLoadedGuidelineKey(tag: GuidelineTag, filePath: string): string {
  return `${tag}:${normalizeGuidelinePath(filePath)}`;
}

/**
 * Folder names come from untrusted directories; a newline in one could
 * otherwise forge a separate section of the reminder. Backslashes are escaped
 * too, so a literal `\u000a` in a name stays distinct from a newline; text
 * only a person reads keeps them literal so Windows paths read as typed.
 */
function escapeControlCharacters(
  value: string,
  { escapeBackslashes = true }: { escapeBackslashes?: boolean } = {}
): string {
  let escaped = '';
  for (const char of value) {
    const code = char.charCodeAt(0);
    const isControl =
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029;
    if (isControl) {
      escaped += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      escaped += escapeBackslashes && char === '\\' ? '\\\\' : char;
    }
  }
  return escaped;
}

function formatUntrustedFolderLine(folder: string): string {
  return `- ${escapeControlCharacters(folder)}`;
}

/**
 * A folder needs no new notice while one the model can still see names it.
 * The line is matched as persisted, after reminder escaping and scrubbing.
 * Only a whole reminder block counts, and the matcher must scan only
 * CLI-authored rows: input outside the TUI is not escaped, so a user message
 * can quote a notice verbatim.
 */
function isUntrustedFolderNoticeVisible(
  folder: string,
  visibleHistoryTextMatches: (predicate: (text: string) => boolean) => boolean
): boolean {
  const line = scrubSecrets(
    escapeUserMessageSystemTags(formatUntrustedFolderLine(folder))
  );
  return visibleHistoryTextMatches(
    (text) =>
      isStandaloneSystemReminderText(text) &&
      text.includes(UNTRUSTED_DISCOVERY_HEADER) &&
      text.split('\n').includes(line)
  );
}

/** Check sandbox read policy without recording an access. */
function isSandboxReadAllowed(
  filePath: string,
  scopedAllowReadPaths: string[]
): boolean {
  try {
    const { deniedEntries } = getSandboxService().checkDirectoryReadPolicy(
      path.dirname(filePath),
      [path.basename(filePath)],
      scopedAllowReadPaths
    );
    return deniedEntries.size === 0;
  } catch {
    return false;
  }
}

/**
 * Whether a refused link's target is sandbox-denied cannot be known without
 * resolving it outside the project, so refusals are not named while a sandbox
 * read policy applies (fails closed).
 */
function isSandboxReadPolicyActive(): boolean {
  try {
    return getSandboxService().isEnabled();
  } catch {
    return true;
  }
}

/** A guideline to report to the model: its content, or why it was refused. */
type DiscoveredGuideline =
  | { filePath: string; content: string; tag?: GuidelineTag }
  | { filePath: string; skipReason: GuidelineSkipReason };

/** A guideline's section of the discovery reminder. */
function formatDiscoveredGuideline(guideline: DiscoveredGuideline): string {
  const body =
    'content' in guideline
      ? wrapGuidelineContent(
          guideline.tag ?? GuidelineTag.Coding,
          guideline.content.trimEnd()
        )
      : formatSkippedGuidelineNote(
          guideline.skipReason,
          path.basename(guideline.filePath)
        );
  return `## ${guideline.filePath}\n${body}`;
}

/**
 * Characters a guideline counts against the discovery budget: a loaded file's
 * content as read, untrimmed, with its guideline tags escaped, or a refusal's
 * whole section.
 */
function getDiscoveredGuidelineSize(guideline: DiscoveredGuideline): number {
  return 'content' in guideline
    ? escapeGuidelineTags(guideline.content).length
    : formatDiscoveredGuideline(guideline).length;
}

/** Distinct for a refusal and a later load of the same path, and per guideline tag. */
function getDiscoveredGuidelineKey(guideline: DiscoveredGuideline): string {
  return 'content' in guideline
    ? `loaded:${getLoadedGuidelineKey(guideline.tag ?? GuidelineTag.Coding, guideline.filePath)}`
    : `skipped:${getSkippedGuidelineIdentity(guideline.filePath)}`;
}

interface DynamicDiscoveryResult {
  guidelines: DiscoveredGuideline[];
  skills: Skill[];
  /** Trust roots whose project context was skipped because they are untrusted. */
  untrustedFolders: string[];
}

/** Per-run inputs and findings for trust checks during one discovery pass. */
interface DiscoveryTrustScope {
  realSessionBoundary: string | undefined;
  untrustedFolders: Set<string>;
}

interface DynamicContextDiscoveryOptions {
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

interface PreparedDynamicDiscoveryReminder {
  text: string;
  guidelines: DiscoveredGuideline[];
  skills: Skill[];
  untrustedFolders: string[];
  generation: number;
}

interface DiscoveryReadOptions {
  scopedAllowReadPaths?: string[];
}

interface GuidelineDirectoryScan {
  guidelines: DiscoveredGuideline[];
  permissionDenied: boolean;
}

interface QueueDynamicContextOptions extends DiscoveryReadOptions {
  touchedDirs: string[];
}

let dynamicContextDiscoveryInstance: object | undefined;

async function fileExistsAsync(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function realPathWithin(
  parentRealPath: string,
  candidatePath: string
): Promise<boolean> {
  try {
    return isPathWithin(
      parentRealPath,
      await fs.promises.realpath(candidatePath)
    );
  } catch {
    return false;
  }
}

async function findSkillDirectoriesLocal(baseDir: string): Promise<string[]> {
  const baseRealPath = await fs.promises.realpath(baseDir);

  async function search(dir: string, visited: Set<string>): Promise<string[]> {
    let realPath: string;
    try {
      realPath = await fs.promises.realpath(dir);
    } catch {
      return [];
    }
    if (!isPathWithin(baseRealPath, realPath)) return [];
    if (visited.has(realPath)) return [];
    visited.add(realPath);

    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    const subdirs = entries.filter(
      (e) => e.isDirectory() || e.isSymbolicLink()
    );
    const nested = await Promise.all(
      subdirs.map(async (d) => {
        const dirPath = path.join(dir, d.name);
        const promptFile = path.join(dirPath, SKILL_PROMPT_FILE);
        if (
          (await fileExistsAsync(promptFile)) &&
          (await realPathWithin(baseRealPath, promptFile))
        ) {
          return [dirPath];
        }
        return search(dirPath, visited);
      })
    );

    return nested.flat();
  }

  return search(baseDir, new Set());
}

/** Discovers project instructions and skills along paths touched by tools. */
export class DynamicContextDiscovery {
  private static readonly descriptor = createAgentServiceDescriptor({
    name: 'DynamicContextDiscovery',
    lifecycle: 'agent',
    create: (): DynamicContextDiscovery => new DynamicContextDiscovery(),
  });

  private cwdGeneration = 0;

  get generation(): number {
    return this.cwdGeneration;
  }

  // Previous review-discovery state, used only to clear negative dir cache on false -> true.
  private wasReviewGuidelineDiscoveryEnabled = false;

  private loadedGuidelinePaths = new Set<string>();

  private seededGuidelinePaths = new Set<string>();

  // Kept apart from loaded paths so a refused file that is repaired in place
  // (the refusal note asks for that) still loads.
  private reportedSkippedGuidelinePaths = new Set<string>();

  private seededSkippedGuidelinePaths = new Set<string>();

  private seededSkillDirPaths = new Set<string>();

  // Keys remain registered for the session; values limit each dynamic root
  // to one scan per compaction epoch.
  private dynamicSkillDirScanEpochs = new Map<string, number>();

  private skillScanEpoch = 0;

  private loadedDynamicSkillPaths = new Set<string>();

  private guidelineScannedDirs = new Map<string, number>();

  private checkedAbsentSkillDirs = new Map<string, number>();

  // Memoized per-target boundary resolution (null = no boundary, skip).
  private boundaryCache = new Map<
    string,
    { boundary: string; includeBoundary: boolean } | null
  >();

  // Path facts used only to choose folders to scan. Each discovered file is
  // still resolved and trust-checked fresh when it is read. Entries expire
  // like the negative caches, so a retargeted symlink or a new nested
  // repository is seen again without a cwd change.
  private realFolderCache = new Map<
    string,
    TimedCacheEntry<string | undefined>
  >();

  private nestedGitRootCache = new Map<
    string,
    TimedCacheEntry<string | null>
  >();

  private contextFolderHits = new Map<string, TimedCacheEntry<string>>();

  private dynamicSkills: Skill[] = [];

  private pendingGuidelines: DiscoveredGuideline[] = [];

  private pendingSkills: Skill[] = [];

  private pendingUntrustedFolders: string[] = [];

  private pendingPluginSetupReminder = false;

  private checkedPluginRoots = new Set<string>();

  private failedPluginRoots = new Map<string, number>();

  private pluginDiscoveryChain: Promise<void> = Promise.resolve();

  private nestedRepositoryDiscovery: {
    generation: number;
    ready: Promise<NestedRepositoryDiscoveryStatus>;
  } | null = null;

  private dynamicSkillsAddedListeners = new Set<() => void>();

  private lastSkillScanCompactionIdBySession = new Map<string, string>();

  private gitRoot: string | null;

  private cwd: string;

  private homeDir: string;

  private homeDirs: string[];

  /** Absolute config dirs of other agents (see `AGENT_HOME_CONFIG_DIRS`). */
  private agentConfigDirs: string[];

  // Serialize discovery so concurrent tools cannot bypass shared dedup sets.
  private discoveryChain: Promise<unknown> = Promise.resolve();

  constructor({
    cwd = getAgentWorkingDirectory(),
    homeDir = getFactoryHome(),
    env = getProcessEnvironment(),
  }: DynamicContextDiscoveryOptions = {}) {
    this.cwd = cwd;
    this.homeDir = path.resolve(homeDir);
    this.homeDirs = getHomeDirSpellings(this.homeDir);
    this.agentConfigDirs = [
      ...this.homeDirs.flatMap((home) =>
        AGENT_HOME_CONFIG_DIRS.map((dir) => path.join(home, dir))
      ),
      ...AGENT_CONFIG_DIR_ENV_VARS.flatMap((name) => {
        const dir = env[name];
        return dir && path.isAbsolute(dir) ? [path.resolve(dir)] : [];
      }),
    ];
    this.gitRoot = this.findSessionGitRoot();
  }

  /**
   * A git root at home is a dotfiles repository, not the session's project.
   * The startup cwd is physical while home may pass through a symlink, so
   * the git root is compared at its real location.
   */
  private findSessionGitRoot(): string | null {
    const gitRoot = findGitRoot(this.cwd);
    if (gitRoot === null) return null;
    const realGitRoot = resolveWriteTarget(gitRoot);
    const isHome = this.homeDirs.some((home) =>
      arePathsEqual(realGitRoot, home)
    );
    return isHome ? null : gitRoot;
  }

  static getInstance(): DynamicContextDiscovery {
    const scoped = getAgentScopedService(DynamicContextDiscovery.descriptor);
    if (scoped) {
      return scoped;
    }
    if (dynamicContextDiscoveryInstance instanceof DynamicContextDiscovery) {
      return dynamicContextDiscoveryInstance;
    }
    const instance = new DynamicContextDiscovery();
    dynamicContextDiscoveryInstance = instance;
    return instance;
  }

  static resetInstance(): void {
    dynamicContextDiscoveryInstance = undefined;
  }

  /** Re-anchor path resolution while preserving already-injected context. */
  updateWorkingDirectory(cwd: string): void {
    const resolved = path.resolve(cwd);
    if (resolved === this.cwd) return;
    this.cwdGeneration += 1;
    this.cwd = resolved;
    this.gitRoot = this.findSessionGitRoot();
    this.wasReviewGuidelineDiscoveryEnabled = false;
    this.boundaryCache.clear();
    this.clearPathFacts();
    this.guidelineScannedDirs.clear();
    this.checkedAbsentSkillDirs.clear();
    this.dynamicSkills = [];
    this.loadedDynamicSkillPaths.clear();
    this.dynamicSkillDirScanEpochs.clear();
    this.seededSkillDirPaths.clear();
    this.seededGuidelinePaths.clear();
    this.seededSkippedGuidelinePaths.clear();
    this.pendingGuidelines = [];
    this.pendingSkills = [];
    this.pendingUntrustedFolders = [];
    this.pendingPluginSetupReminder = false;
    this.checkedPluginRoots.clear();
    this.failedPluginRoots.clear();
    this.lastSkillScanCompactionIdBySession.clear();
  }

  /**
   * Marks guidelines the session-start prompt already covers, including
   * refused ones it already named, so discovery does not report them again.
   */
  seedLoadedGuidelines(
    filePaths: string[],
    skippedFilePaths: string[] = [],
    tag: GuidelineTag = GuidelineTag.Coding
  ): void {
    for (const filePath of filePaths) {
      const identity = getLoadedGuidelineKey(tag, filePath);
      this.seededGuidelinePaths.add(identity);
      this.loadedGuidelinePaths.add(identity);
    }
    for (const identity of skippedFilePaths.map(getSkippedGuidelineIdentity)) {
      this.seededSkippedGuidelinePaths.add(identity);
      this.reportedSkippedGuidelinePaths.add(identity);
    }
  }

  /** Derived per call from the current session's tags. */
  private isReviewGuidelineDiscoveryEnabled(): boolean {
    const tags = getCurrentSessionTagsFromSource();
    return (
      tags?.some((tag) => tag.name === SESSION_TAG_REVIEW_GUIDELINES_CONTEXT) ??
      false
    );
  }

  seedLoadedSkillDirs(dirPaths: string[]): void {
    for (const dp of dirPaths) {
      this.seededSkillDirPaths.add(path.resolve(dp));
    }
  }

  getDynamicSkills(): Skill[] {
    return this.dynamicSkills;
  }

  /**
   * Runs `listener` whenever skills join the dynamic registry, including
   * plugin skills whose install finishes after a caller stopped waiting.
   * Returns a function that removes the listener.
   */
  onDynamicSkillsAdded(listener: () => void): () => void {
    this.dynamicSkillsAddedListeners.add(listener);
    return () => {
      this.dynamicSkillsAddedListeners.delete(listener);
    };
  }

  enqueuePendingGuidelines(guidelines: DiscoveredGuideline[]): void {
    const pendingPaths = new Set(
      this.pendingGuidelines.map(getDiscoveredGuidelineKey)
    );
    for (const guideline of guidelines) {
      const normalized = getDiscoveredGuidelineKey(guideline);
      if (!pendingPaths.has(normalized)) {
        pendingPaths.add(normalized);
        this.pendingGuidelines.push(guideline);
      }
    }
  }

  peekPendingGuidelines(): DiscoveredGuideline[] {
    return [...this.pendingGuidelines];
  }

  removePendingGuidelines(guidelines: DiscoveredGuideline[]): void {
    const filePaths = new Set(guidelines.map(getDiscoveredGuidelineKey));
    this.pendingGuidelines = this.pendingGuidelines.filter(
      (guideline) => !filePaths.has(getDiscoveredGuidelineKey(guideline))
    );
  }

  enqueuePendingSkills(skills: Skill[]): void {
    this.pendingSkills.push(...skills);
  }

  /**
   * Registers skills first read in this epoch, each replacing the read of
   * its file an earlier epoch registered.
   */
  private addDynamicSkills(skills: Skill[]): Skill[] {
    const read = new Map(skills.map((skill) => [skill.filePath, skill]));
    const registered = new Set(
      this.dynamicSkills.map((skill) => skill.filePath)
    );
    this.dynamicSkills = [
      ...this.dynamicSkills.map((skill) => read.get(skill.filePath) ?? skill),
      ...skills.filter((skill) => !registered.has(skill.filePath)),
    ];
    if (skills.length > 0) {
      for (const listener of this.dynamicSkillsAddedListeners) {
        try {
          listener();
        } catch (error) {
          logWarn(
            '[DynamicContextDiscovery] A dynamic skills listener failed',
            {
              error,
            }
          );
        }
      }
    }
    return skills;
  }

  enqueuePendingUntrustedFolders(folders: string[]): void {
    for (const folder of folders) {
      if (!this.pendingUntrustedFolders.includes(folder)) {
        this.pendingUntrustedFolders.push(folder);
      }
    }
  }

  peekPendingUntrustedFolders(): string[] {
    return [...this.pendingUntrustedFolders];
  }

  removePendingUntrustedFolders(folders: string[]): void {
    const removed = new Set(folders);
    this.pendingUntrustedFolders = this.pendingUntrustedFolders.filter(
      (folder) => !removed.has(folder)
    );
  }

  peekPendingSkills(): Skill[] {
    return [...this.pendingSkills];
  }

  removePendingSkills(skills: Skill[]): void {
    const filePaths = new Set(skills.map((skill) => skill.filePath));
    this.pendingSkills = this.pendingSkills.filter(
      (skill) => !filePaths.has(skill.filePath)
    );
  }

  /**
   * Start a fresh guideline and dynamic-skill discovery epoch. The summary
   * replaces the history that announced what discovery found, and its
   * listing names no discovered skill, so the next touch of a folder or
   * repository announces its guidelines and skills again, as it does in a
   * restarted process. Discovered skills stay registered, so one a retained
   * message still shows keeps resolving.
   */
  startPostCompactionDiscoveryEpoch(
    sessionId: string,
    compactionId: string
  ): void {
    if (
      this.lastSkillScanCompactionIdBySession.get(sessionId) === compactionId
    ) {
      return;
    }
    this.lastSkillScanCompactionIdBySession.set(sessionId, compactionId);
    this.skillScanEpoch += 1;
    this.loadedDynamicSkillPaths.clear();
    this.checkedPluginRoots.clear();
    this.pendingSkills = [];
    this.checkedAbsentSkillDirs.clear();
    this.loadedGuidelinePaths = new Set(this.seededGuidelinePaths);
    this.reportedSkippedGuidelinePaths = new Set(
      this.seededSkippedGuidelinePaths
    );
    this.guidelineScannedDirs.clear();
    this.clearPathFacts();
    this.pendingGuidelines = [];
    this.pendingPluginSetupReminder = false;
  }

  async discoverAlongPath(
    filePath: string,
    options: DiscoveryReadOptions = {}
  ): Promise<DynamicDiscoveryResult> {
    return this.discoverForDirectories(
      [path.dirname(path.resolve(this.cwd, filePath))],
      options
    );
  }

  /**
   * Batch entry point: one call per tool result, covering every directory the
   * tool worked in, so a tool batch produces at most one injection. Search
   * tools seed only their search root: a directory's rules load when the
   * model works in it, not when a search lists its files.
   */
  async discoverForDirectories(
    dirs: string[],
    options: DiscoveryReadOptions = {}
  ): Promise<DynamicDiscoveryResult> {
    const generation = this.generation;
    const discover = () =>
      generation === this.generation
        ? this.doDiscoverForDirectories(dirs, options, generation)
        : { guidelines: [], skills: [], untrustedFolders: [] };
    const run = this.discoveryChain.then(discover, discover);
    this.discoveryChain = run.catch(() => {});
    return run;
  }

  private async doDiscoverForDirectories(
    targetDirs: string[],
    options: DiscoveryReadOptions,
    generation: number
  ): Promise<DynamicDiscoveryResult> {
    const dirsToCheck: string[] = [];
    const skippedDirs: string[] = [];
    const seen = new Set<string>();
    const pluginDiscoveryStarts: Promise<void>[] = [];
    const scope: DiscoveryTrustScope = {
      realSessionBoundary: this.resolveFolderCached(this.gitRoot ?? this.cwd),
      untrustedFolders: new Set(),
    };
    for (const targetDir of targetDirs.slice(0, MAX_DISCOVERY_DIRS_PER_CALL)) {
      const resolvedTarget = path.resolve(this.cwd, targetDir);
      for (const dir of this.getIntermediateDirectories(resolvedTarget)) {
        if (seen.has(dir)) continue;
        seen.add(dir);
        // Each folder is checked on its own and where it really is: trusting
        // a folder under home does not trust its parents, and a symlink can
        // lead out of the session tree and another can lead back into it.
        // The verdict is not cached, so trusting a folder later enables it.
        if (
          this.isRealLocationAllowed(
            this.resolveFolderCached(dir),
            scope,
            (p) => this.findGitRootCached(p)
          )
        ) {
          dirsToCheck.push(dir);
        } else {
          skippedDirs.push(dir);
        }
      }
      pluginDiscoveryStarts.push(
        this.maybeQueuePluginDiscovery(
          resolvedTarget,
          options.scopedAllowReadPaths ?? []
        )
      );
    }

    const scopedAllowReadPaths = options.scopedAllowReadPaths ?? [];
    const [guidelines, skills] = await Promise.all([
      this.discoverGuidelines(
        dirsToCheck,
        scopedAllowReadPaths,
        scope,
        generation
      ),
      this.discoverSkills(dirsToCheck, scopedAllowReadPaths, scope, generation),
      this.recordSkippedContextFolders(
        skippedDirs,
        scopedAllowReadPaths,
        scope,
        generation
      ),
      Promise.all(pluginDiscoveryStarts),
    ]);

    return generation === this.generation
      ? { guidelines, skills, untrustedFolders: [...scope.untrustedFolders] }
      : { guidelines: [], skills: [], untrustedFolders: [] };
  }

  /**
   * Name the trust root of each skipped folder that holds project context.
   * Only file existence is checked; nothing in the folder is read. Paths the
   * sandbox denies are never probed, so the notice reveals nothing it hides.
   */
  private async recordSkippedContextFolders(
    dirs: string[],
    scopedAllowReadPaths: string[],
    scope: DiscoveryTrustScope,
    generation: number
  ): Promise<void> {
    const folderTrust = getFolderTrustService();
    for (const dir of dirs) {
      const knownHit = this.readFresh(this.contextFolderHits, dir);
      if (
        knownHit !== undefined &&
        isSandboxReadAllowed(knownHit.value, scopedAllowReadPaths)
      ) {
        scope.untrustedFolders.add(folderTrust.getTrustRootForPath(dir));
        continue;
      }
      const contextDirs = getProjectAgentContextDirNames().map((name) =>
        path.join(dir, name)
      );
      const candidates = [dir, ...contextDirs].flatMap((candidateDir) =>
        AGENTS_MD_FILE_NAMES.map((name) => path.join(candidateDir, name))
      );
      candidates.push(
        ...contextDirs.map((contextDir) => path.join(contextDir, 'skills'))
      );
      for (const candidate of candidates) {
        if (
          isSandboxReadAllowed(candidate, scopedAllowReadPaths) &&
          (await fileExistsAsync(candidate))
        ) {
          if (generation !== this.generation) return;
          this.rememberBounded(this.contextFolderHits, dir, candidate);
          scope.untrustedFolders.add(folderTrust.getTrustRootForPath(dir));
          break;
        }
      }
    }
  }

  /**
   * Per-user agent configuration that never counts as project context, so
   * paths inside it are not scanned for guidelines, skills, or plugins.
   */
  private isAgentHomeConfigPath(targetDir: string): boolean {
    // Droid's personal context dirs (~/.factory, ~/.agents, ~/.agent) are
    // loaded at session start and never rescanned.
    if (
      this.homeDirs.some((home) =>
        getProjectAgentContextDirNames().some((name) =>
          isPathWithin(path.join(home, name), targetDir)
        )
      )
    ) {
      return true;
    }
    // Other agents' config dirs (~/.claude, ~/.codex, ...) hold their
    // personal rules. They are project context only when the session runs
    // inside one. Checks cwd, not the git root: when home itself is a git
    // repo, a session in ~/.claude has its git root at home.
    return this.agentConfigDirs.some(
      (configDir) =>
        isPathWithin(configDir, targetDir) && !isPathWithin(configDir, this.cwd)
    );
  }

  private getIntermediateDirectories(targetDir: string): string[] {
    if (this.isAgentHomeConfigPath(targetDir)) return [];

    const sessionBoundary = this.gitRoot ?? this.cwd;
    let boundary: string;
    let includeBoundary = false;

    if (isPathWithin(sessionBoundary, targetDir)) {
      // Inside the session's own tree the boundary dir itself is excluded:
      // its guidelines and skills are ingested at session start.
      boundary = sessionBoundary;
    } else {
      const resolved = this.resolveTargetBoundary(targetDir);
      if (!resolved) return [];
      boundary = resolved.boundary;
      includeBoundary = resolved.includeBoundary;
    }

    const relative = path.relative(boundary, targetDir);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      return [];
    }

    const dirs: string[] = includeBoundary ? [boundary] : [];
    let current = boundary;
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      dirs.push(current);
    }

    return dirs;
  }

  /**
   * Whether context at `realPath` may load: it must be in the session tree or
   * in a trusted folder. A path whose symlinks could not be resolved is
   * refused. A repository nested below the session root is judged by its own
   * trust, since the session root may be a home folder or dotfiles repository.
   */
  private isRealLocationAllowed(
    realPath: string | undefined,
    scope: DiscoveryTrustScope,
    lookupGitRoot: (location: string) => string | null
  ): boolean {
    if (realPath === undefined) return false;
    if (
      scope.realSessionBoundary !== undefined &&
      isPathWithin(scope.realSessionBoundary, realPath)
    ) {
      const nestedGitRoot = lookupGitRoot(realPath);
      if (
        nestedGitRoot === null ||
        isPathWithin(nestedGitRoot, scope.realSessionBoundary)
      ) {
        return true;
      }
    }
    return !getFolderTrustService().needsTrustDecisionForPath(realPath);
  }

  private resolveFolderCached(dir: string): string | undefined {
    const cached = this.readFresh(this.realFolderCache, dir);
    if (cached !== undefined) return cached.value;
    const realPath = resolveWriteTarget(dir);
    this.rememberBounded(this.realFolderCache, dir, realPath);
    return realPath;
  }

  private findGitRootCached(realPath: string): string | null {
    const cached = this.readFresh(this.nestedGitRootCache, realPath);
    if (cached !== undefined) return cached.value;
    const gitRoot = findGitRoot(realPath);
    this.rememberBounded(this.nestedGitRootCache, realPath, gitRoot);
    return gitRoot;
  }

  private readFresh<V>(
    cache: Map<string, TimedCacheEntry<V>>,
    key: string
  ): TimedCacheEntry<V> | undefined {
    const entry = cache.get(key);
    if (entry === undefined) return undefined;
    if (Date.now() - entry.cachedAt < NEGATIVE_CACHE_TTL_MS) return entry;
    cache.delete(key);
    return undefined;
  }

  private rememberBounded<V>(
    cache: Map<string, TimedCacheEntry<V>>,
    key: string,
    value: V
  ) {
    if (cache.size >= MAX_BOUNDARY_CACHE_ENTRIES) cache.clear();
    cache.set(key, { value, cachedAt: Date.now() });
  }

  private clearPathFacts(): void {
    this.realFolderCache.clear();
    this.nestedGitRootCache.clear();
    this.contextFolderHits.clear();
  }

  /** Check a discovered file's real location and record a refusal. */
  private isContextFileAllowed(
    canonicalFile: string,
    scope: DiscoveryTrustScope
  ): boolean {
    if (
      this.isRealLocationAllowed(
        resolveWriteTarget(canonicalFile),
        scope,
        findGitRoot
      )
    ) {
      return true;
    }
    scope.untrustedFolders.add(
      getFolderTrustService().getTrustRootForPath(path.dirname(canonicalFile))
    );
    return false;
  }

  /** Resolve a sibling git root or a non-project home-directory ceiling. */
  private resolveTargetBoundary(
    targetDir: string
  ): { boundary: string; includeBoundary: boolean } | null {
    const cached = this.boundaryCache.get(targetDir);
    if (cached !== undefined) return cached;

    let result: { boundary: string; includeBoundary: boolean } | null = null;
    const targetGitRoot = findGitRoot(targetDir);
    const home = this.homeDirs.find((dir) => isPathWithin(dir, targetDir));
    if (
      targetGitRoot &&
      !this.homeDirs.some((dir) => isPathWithin(targetGitRoot, dir))
    ) {
      result = { boundary: targetGitRoot, includeBoundary: true };
    } else if (home) {
      result = { boundary: home, includeBoundary: false };
    }

    if (this.boundaryCache.size >= MAX_BOUNDARY_CACHE_ENTRIES) {
      this.boundaryCache.clear();
    }
    this.boundaryCache.set(targetDir, result);
    return result;
  }

  private async discoverGuidelines(
    dirs: string[],
    scopedAllowReadPaths: string[],
    scope: DiscoveryTrustScope,
    generation: number
  ): Promise<DiscoveredGuideline[]> {
    if (isHackbotAirgapSession()) return [];
    const results: DiscoveredGuideline[] = [];
    // Track coding (AGENTS.md) and review (REVIEW.md) budgets separately so
    // large parent REVIEW.md files never crowd out deeper AGENTS.md rules.
    const tagTotals: Record<GuidelineTag, number> = {
      [GuidelineTag.Coding]: 0,
      [GuidelineTag.Design]: 0,
      [GuidelineTag.Review]: 0,
    };

    const reviewDiscoveryEnabled = this.isReviewGuidelineDiscoveryEnabled();
    if (reviewDiscoveryEnabled && !this.wasReviewGuidelineDiscoveryEnabled) {
      this.guidelineScannedDirs.clear();
    }
    this.wasReviewGuidelineDiscoveryEnabled = reviewDiscoveryEnabled;
    const reviewRepoRoot = reviewDiscoveryEnabled
      ? resolveReviewGuidelineRoot(this.cwd, {
          gitRoot: this.gitRoot,
          homeDir: this.homeDir,
        })
      : null;

    for (const dir of dirs) {
      if (this.hasFreshNegativeCacheEntry(this.guidelineScannedDirs, dir)) {
        continue;
      }

      const candidateDirs = [
        dir,
        ...getProjectAgentContextDirNames().map((name) => path.join(dir, name)),
      ];
      const projectRoot =
        getGuidelineProjectBoundary(
          findGitRoot(dir) ?? (isPathWithin(this.cwd, dir) ? this.cwd : null),
          this.homeDir
        ) ?? dir;

      const realpaths = new Map<string, string>();
      const scans: Array<{
        dir: string;
        fileNames: readonly string[];
        tag: GuidelineTag;
      }> = candidateDirs.map((candidateDir) => ({
        dir: candidateDir,
        fileNames: AGENTS_MD_FILE_NAMES,
        tag: GuidelineTag.Coding,
      }));
      if (reviewRepoRoot && isPathWithin(reviewRepoRoot, dir)) {
        const relativeDir = path.relative(reviewRepoRoot, dir);
        // Root REVIEW.md is injected eagerly at review activation; skip root & denied dirs.
        if (
          relativeDir &&
          relativeDir !== '.' &&
          !isDeniedReviewGuidelineDir(relativeDir)
        ) {
          scans.push({
            dir,
            fileNames: REVIEW_MD_FILE_NAMES,
            tag: GuidelineTag.Review,
          });
        }
      }

      let skippedForBudget = false;
      let permissionDenied = false;
      for (const entry of scans) {
        const scan = await this.checkDirForGuidelines(
          entry.dir,
          dir,
          projectRoot,
          realpaths,
          scopedAllowReadPaths,
          scope,
          entry.fileNames,
          entry.tag
        );
        if (generation !== this.generation) return [];
        permissionDenied ||= scan.permissionDenied;
        for (const g of scan.guidelines) {
          const size = getDiscoveredGuidelineSize(g);
          if (tagTotals[entry.tag] + size > MAX_DYNAMIC_GUIDELINES_SIZE) {
            skippedForBudget = true;
            continue;
          }
          results.push(g);
          tagTotals[entry.tag] += size;
          // Only mark loaded on actual inclusion: a budget-skipped guideline
          // must stay eligible for a later call with fresh budget.
          if ('content' in g) {
            this.loadedGuidelinePaths.add(
              getLoadedGuidelineKey(entry.tag, g.filePath)
            );
          } else {
            this.reportedSkippedGuidelinePaths.add(
              getSkippedGuidelineIdentity(g.filePath)
            );
          }
        }
      }

      if (!skippedForBudget && !permissionDenied) {
        this.guidelineScannedDirs.set(dir, Date.now());
      }
    }

    return results;
  }

  private async checkDirForGuidelines(
    dir: string,
    levelDir: string,
    projectRoot: string,
    realpaths: Map<string, string>,
    scopedAllowReadPaths: string[],
    scope: DiscoveryTrustScope,
    fileNames: readonly string[],
    tag: GuidelineTag
  ): Promise<GuidelineDirectoryScan> {
    const found: DiscoveredGuideline[] = [];
    const seenPaths = new Set<string>();
    let permissionDenied = false;
    // Dynamic discovery never scans personal dirs, so the project symlink
    // policy always applies.
    const guidelineScope = getGuidelineDirectoryScope(
      { dir, isPersonal: false, levelDir, projectRoot },
      realpaths
    );
    if (!guidelineScope) return { guidelines: found, permissionDenied };

    for (const fileName of fileNames) {
      const candidate = path.join(dir, fileName);
      // Resolve once under the symlink policy, then check and read that same
      // real path: a link out of the project is refused before its target is
      // touched, and the sandbox checks exactly the file that is read.
      const resolution = resolveGuidelineFile(candidate, guidelineScope);
      if (resolution.status === GuidelineReadStatus.Missing) continue;
      if (resolution.status === GuidelineReadStatus.Skipped) {
        // Named in the reminder, like at session start, so a refused nested
        // file does not vanish silently.
        const identity = getSkippedGuidelineIdentity(candidate);
        if (seenPaths.has(identity)) continue;
        seenPaths.add(identity);
        if (this.reportedSkippedGuidelinePaths.has(identity)) continue;
        if (isSandboxReadPolicyActive()) continue;
        found.push({ filePath: candidate, skipReason: resolution.reason });
        continue;
      }
      const canonicalCandidate = normalizeGuidelinePath(resolution.realPath);

      if (seenPaths.has(canonicalCandidate)) continue;
      seenPaths.add(canonicalCandidate);
      if (this.loadedGuidelinePaths.has(`${tag}:${canonicalCandidate}`))
        continue;
      // Both refusals leave the folder uncached, so granting access or
      // trust later loads the file.
      if (
        !isSandboxReadAllowed(canonicalCandidate, scopedAllowReadPaths) ||
        !this.isContextFileAllowed(canonicalCandidate, scope)
      ) {
        permissionDenied = true;
        continue;
      }

      const read = await readGuidelineFile(
        candidate,
        guidelineScope,
        resolution
      );
      if (read.status !== GuidelineReadStatus.Loaded) continue;

      found.push({ filePath: candidate, content: read.content, tag });
    }

    return { guidelines: found, permissionDenied };
  }

  private async discoverSkills(
    dirs: string[],
    scopedAllowReadPaths: string[],
    scope: DiscoveryTrustScope,
    generation: number
  ): Promise<Skill[]> {
    const newSkills: Skill[] = [];

    for (const dir of dirs) {
      for (const dotDir of getProjectAgentContextDirNames()) {
        const skillsDir = path.join(dir, dotDir, 'skills');

        if (this.seededSkillDirPaths.has(skillsDir)) continue;
        if (
          this.dynamicSkillDirScanEpochs.get(skillsDir) === this.skillScanEpoch
        ) {
          continue;
        }
        if (
          this.hasFreshNegativeCacheEntry(
            this.checkedAbsentSkillDirs,
            skillsDir
          )
        ) {
          continue;
        }

        try {
          const stat = await fs.promises.lstat(skillsDir);
          if (generation !== this.generation) return [];
          if (!stat.isDirectory()) {
            this.checkedAbsentSkillDirs.set(skillsDir, Date.now());
            continue;
          }
        } catch {
          if (generation !== this.generation) return [];
          this.checkedAbsentSkillDirs.set(skillsDir, Date.now());
          continue;
        }

        try {
          const skillDirPaths = await findSkillDirectoriesLocal(skillsDir);
          if (generation !== this.generation) return [];
          let permissionDenied = false;
          for (const skillDirPath of skillDirPaths) {
            const promptFile = path.join(skillDirPath, SKILL_PROMPT_FILE);
            let canonicalPromptFile: string;
            try {
              canonicalPromptFile = await fs.promises.realpath(promptFile);
            } catch {
              if (generation !== this.generation) return [];
              continue;
            }
            if (generation !== this.generation) return [];
            if (this.loadedDynamicSkillPaths.has(canonicalPromptFile)) continue;
            if (
              !isSandboxReadAllowed(
                canonicalPromptFile,
                scopedAllowReadPaths
              ) ||
              !this.isContextFileAllowed(canonicalPromptFile, scope)
            ) {
              permissionDenied = true;
              continue;
            }
            const loadedSkill = await loadSkillFile(
              canonicalPromptFile,
              SkillLocation.Project
            );
            if (generation !== this.generation) return [];
            if (loadedSkill) {
              const skill =
                loadedSkill.metadata.name === 'unknown' &&
                loadedSkill.metadata.enabled === false
                  ? {
                      ...loadedSkill,
                      metadata: {
                        ...loadedSkill.metadata,
                        name: path.basename(skillDirPath),
                      },
                    }
                  : loadedSkill;
              this.loadedDynamicSkillPaths.add(canonicalPromptFile);
              newSkills.push(skill);
            }
          }
          if (!permissionDenied) {
            this.dynamicSkillDirScanEpochs.set(skillsDir, this.skillScanEpoch);
          }
        } catch (error) {
          if (generation !== this.generation) return [];
          logWarn('[DynamicContextDiscovery] Failed to load skills', {
            path: skillsDir,
            error,
          });
        }
      }
    }

    return this.addDynamicSkills(newSkills);
  }

  private hasFreshNegativeCacheEntry(
    cache: Map<string, number>,
    key: string
  ): boolean {
    const cachedAt = cache.get(key);
    if (cachedAt === undefined) return false;
    if (Date.now() - cachedAt < NEGATIVE_CACHE_TTL_MS) return true;
    cache.delete(key);
    return false;
  }

  private async maybeQueuePluginDiscovery(
    targetDir: string,
    scopedAllowReadPaths: string[]
  ): Promise<void> {
    if (this.isAgentHomeConfigPath(targetDir)) return Promise.resolve();
    // The session repository's plugins load with its settings at startup. A
    // session folder that is not a repository loads no project settings, so
    // the repositories below it are discovered here like siblings.
    if (this.gitRoot !== null && isPathWithin(this.gitRoot, targetDir)) {
      return Promise.resolve();
    }
    const resolved = this.resolveTargetBoundary(targetDir);
    if (!resolved?.includeBoundary) return Promise.resolve();

    const repoRoot = resolved.boundary;
    // Reading a file does not grant permission to install code from its repository.
    if (getFolderTrustService().needsTrustDecisionForPath(repoRoot)) return;
    if (
      !getProjectAgentContextDirNames().some((name) =>
        ['settings.json', 'settings.local.json'].some((file) =>
          isSandboxReadAllowed(
            path.join(repoRoot, name, file),
            scopedAllowReadPaths
          )
        )
      )
    ) {
      return Promise.resolve();
    }
    if (this.checkedPluginRoots.has(repoRoot)) return Promise.resolve();
    if (this.hasFreshNegativeCacheEntry(this.failedPluginRoots, repoRoot))
      return;
    if (this.checkedPluginRoots.size >= MAX_PLUGIN_ROOT_CACHE_ENTRIES) {
      this.checkedPluginRoots.clear();
    }
    const generation = this.generation;
    this.checkedPluginRoots.add(repoRoot);
    const configured = await this.hasPluginConfiguration(
      repoRoot,
      scopedAllowReadPaths
    );
    if (generation !== this.generation || !configured) {
      return;
    }

    let resolveDecision: () => void = () => {};
    const decision = new Promise<void>((resolve) => {
      resolveDecision = resolve;
    });
    const predecessor = this.pluginDiscoveryChain;
    let releaseInstallTurn: () => void = () => {};
    const installTurn = new Promise<void>((resolve) => {
      releaseInstallTurn = resolve;
    });
    this.pluginDiscoveryChain = predecessor.then(() => installTurn);
    void this.discoverPluginsInBackground({
      repoRoot,
      resolveDecision,
      waitForInstallTurn: () => predecessor,
      generation,
      scopedAllowReadPaths,
    }).finally(releaseInstallTurn);
    return decision;
  }

  private async hasPluginConfiguration(
    repoRoot: string,
    scopedAllowReadPaths: string[]
  ): Promise<boolean> {
    for (const name of getProjectAgentContextDirNames()) {
      try {
        const folder = path.join(repoRoot, name);
        const allowedFiles = ['settings.json', 'settings.local.json']
          .map((file) => path.join(folder, file))
          .filter((file) => isSandboxReadAllowed(file, scopedAllowReadPaths));
        if (hasPluginDeclarationsInSettingsFolder(folder, allowedFiles)) {
          return true;
        }
      } catch {
        // Missing and invalid settings do not declare plugin work.
      }
    }
    return false;
  }

  private async discoverPluginsInBackground({
    repoRoot,
    resolveDecision,
    waitForInstallTurn,
    generation,
    scopedAllowReadPaths,
  }: {
    repoRoot: string;
    resolveDecision: () => void;
    waitForInstallTurn: () => Promise<void>;
    generation: number;
    scopedAllowReadPaths: string[];
  }): Promise<void> {
    try {
      const { discoverPluginsForRepository } =
        await import('@/utils/dynamicPluginDiscovery');
      const result = await discoverPluginsForRepository(repoRoot, {
        onSetupDecision: (setupNeeded) => {
          if (generation === this.generation && setupNeeded)
            this.pendingPluginSetupReminder = true;
          resolveDecision();
        },
        waitForInstallTurn,
      });
      if (generation !== this.generation) return;
      await this.registerPluginSkills(result.skills, scopedAllowReadPaths);
      if (generation !== this.generation) return;
      if (!result.setupComplete) {
        this.checkedPluginRoots.delete(repoRoot);
        this.failedPluginRoots.set(repoRoot, Date.now());
      }
    } catch {
      if (generation !== this.generation) return;
      this.checkedPluginRoots.delete(repoRoot);
      this.failedPluginRoots.set(repoRoot, Date.now());
      logWarn('[DynamicContextDiscovery] Plugin discovery failed');
    } finally {
      resolveDecision();
    }
  }

  /**
   * Discover the skills and plugins of the repositories below a session folder
   * that is not itself a repository, such as a cloud computer's home with its
   * clones under `repos/`. Startup reads project settings only from the
   * session repository, so without this their skills appear only after a tool
   * touches each repository. Runs once per working directory, and every caller
   * shares one wait of at most {@link NESTED_REPOSITORY_DISCOVERY_WAIT_MS}:
   * once it lapses, callers read what has registered so far at once, and
   * skills found later register when their discovery finishes.
   */
  waitForNestedRepositoryDiscovery(): Promise<NestedRepositoryDiscoveryStatus> {
    if (this.gitRoot !== null) {
      return Promise.resolve(NestedRepositoryDiscoveryStatus.NotApplicable);
    }
    if (this.nestedRepositoryDiscovery?.generation !== this.generation) {
      const generation = this.generation;
      this.nestedRepositoryDiscovery = {
        generation,
        ready: this.boundNestedRepositoryDiscovery(
          this.discoverNestedRepositories(generation)
        ),
      };
    }
    return this.nestedRepositoryDiscovery.ready;
  }

  private async boundNestedRepositoryDiscovery(
    discovery: Promise<void>
  ): Promise<NestedRepositoryDiscoveryStatus> {
    try {
      await withTimeout(discovery, NESTED_REPOSITORY_DISCOVERY_WAIT_MS);
      return NestedRepositoryDiscoveryStatus.Complete;
    } catch (error) {
      if (!isTimeoutError(error)) throw error;
      logWarn(
        '[DynamicContextDiscovery] Nested repository discovery passed its deadline; skills it finds later register when it finishes',
        { timeout: NESTED_REPOSITORY_DISCOVERY_WAIT_MS }
      );
      return NestedRepositoryDiscoveryStatus.DeadlineExceeded;
    }
  }

  private async discoverNestedRepositories(generation: number): Promise<void> {
    try {
      // Enumerated before joining the discovery chain, so a stalled child
      // mount holds only this scan and not tool-triggered discovery.
      const childRepoRoots = await findChildGitReposAsync(this.cwd);
      const discover = async (): Promise<void> => {
        if (generation !== this.generation) return;
        const scope: DiscoveryTrustScope = {
          realSessionBoundary: this.resolveFolderCached(this.cwd),
          untrustedFolders: new Set(),
        };
        const repoRoots = childRepoRoots.filter(
          (repoRoot) =>
            !this.isAgentHomeConfigPath(repoRoot) &&
            this.isRealLocationAllowed(
              this.resolveFolderCached(repoRoot),
              scope,
              (p) => this.findGitRootCached(p)
            )
        );
        const skills = await this.discoverSkills(
          repoRoots,
          [],
          scope,
          generation
        );
        if (generation !== this.generation) return;
        if (skills.length > 0) this.enqueuePendingSkills(skills);
        await Promise.all(
          repoRoots.map((repoRoot) =>
            this.maybeQueuePluginDiscovery(repoRoot, [])
          )
        );
      };
      const run = this.discoveryChain.then(discover, discover);
      this.discoveryChain = run.catch(() => {});
      await run;
      await this.pluginDiscoveryChain;
    } catch (error) {
      logWarn('[DynamicContextDiscovery] Nested repository discovery failed', {
        error,
      });
    }
  }

  /**
   * Registers a plugin's skills, except one whose prompt file the session's
   * sandbox read policy denies: the plugin loader reads prompts itself, so
   * the policy file tools enforce is applied here, at its real location.
   */
  async registerPluginSkills(
    skills: Skill[],
    scopedAllowReadPaths: string[] = []
  ): Promise<void> {
    const generation = this.generation;
    const readable = await Promise.all(
      skills.map(async (skill) => {
        if (this.loadedDynamicSkillPaths.has(skill.filePath)) return false;
        try {
          const canonical = await fs.promises.realpath(skill.filePath);
          return isSandboxReadAllowed(canonical, scopedAllowReadPaths);
        } catch {
          return false;
        }
      })
    );
    if (generation !== this.generation) return;
    const added = this.addDynamicSkills(
      skills.filter(
        (skill, index) =>
          readable[index] && !this.loadedDynamicSkillPaths.has(skill.filePath)
      )
    );
    if (added.length === 0) return;
    for (const skill of added) this.loadedDynamicSkillPaths.add(skill.filePath);
    this.enqueuePendingSkills(added);
  }

  preparePluginSetupReminder(): string {
    if (!this.pendingPluginSetupReminder) return '';
    return `${SYSTEM_REMINDER_START}\n${PLUGIN_SETUP_REMINDER}\n${SYSTEM_REMINDER_END}`;
  }

  acknowledgePluginSetupReminder(): void {
    this.pendingPluginSetupReminder = false;
  }
}

/**
 * Format discovered guidelines and skills into a system reminder string.
 */
export function formatDynamicDiscoveryReminder(
  result: DynamicDiscoveryResult
): string {
  const parts: string[] = [];

  if (result.guidelines.length > 0) {
    parts.push(DYNAMIC_GUIDELINES_HEADER);
    parts.push(...result.guidelines.map(formatDiscoveredGuideline));
  }

  if (result.skills.length > 0) {
    parts.push(
      DYNAMIC_SKILLS_HEADER,
      renderSkillEntriesWithinBudget(result.skills)
    );
  }

  const { untrustedFolders } = result;
  if (untrustedFolders.length > 0) {
    const lines = [UNTRUSTED_DISCOVERY_HEADER];
    let size = 0;
    for (const folder of untrustedFolders) {
      const line = formatUntrustedFolderLine(folder);
      // The first folder is named at any length, so a notice names at least one.
      if (lines.length > 1 && size + line.length > MAX_UNTRUSTED_NOTICE_CHARS) {
        break;
      }
      lines.push(line);
      size += line.length + 1;
    }
    const unnamed = untrustedFolders.length - (lines.length - 1);
    if (unnamed > 0) lines.push(`- and ${unnamed} more`);
    parts.push(lines.join('\n'));
  }

  if (parts.length === 0) return '';

  // Guideline paths and file contents are repository-supplied bytes; a
  // literal delimiter in them would close this reminder early.
  return scrubSecrets(
    `${SYSTEM_REMINDER_START}\n${escapeUserMessageSystemTags(parts.join('\n\n'))}\n${SYSTEM_REMINDER_END}`
  );
}

/**
 * Whether a text block of `message` is a reminder
 * {@link formatDynamicDiscoveryReminder} wrote: a block of an LLM-only row
 * that opens with one of the three headers such a reminder opens with.
 */
export function isDynamicDiscoveryReminder(
  message: Pick<FactoryDroidMessage, 'role' | 'visibility'>,
  text: string
): boolean {
  return (
    isReminderScopedMessage(message) &&
    message.visibility === MessageVisibility.LLMOnly &&
    (isReminderWithSentinel(text, DYNAMIC_GUIDELINES_HEADER) ||
      isReminderWithSentinel(text, DYNAMIC_SKILLS_HEADER) ||
      isReminderWithSentinel(text, UNTRUSTED_DISCOVERY_HEADER))
  );
}

/** Keep newly discovered skills that became effective. */
async function filterAdvertisableDynamicSkills(
  discovered: Skill[]
): Promise<Skill[]> {
  if (discovered.length === 0) return discovered;

  // Avoid a static cycle and keep services out of executor module graphs.
  const { getEffectiveSkillsResolution } = await import('@/skills/builtin');
  const resolution = await getEffectiveSkillsResolution();
  const enabledDynamicPaths = new Set(
    resolution.records
      .filter(
        (record) =>
          record.bucket === SkillBucket.Dynamic &&
          record.status === SkillStatus.Enabled
      )
      .map((record) => record.skill.filePath)
  );
  return discovered.filter((skill) => enabledDynamicPaths.has(skill.filePath));
}

/** Discover and queue context to inject after the triggering tool batch. */
export async function queueDynamicContext({
  touchedDirs,
  scopedAllowReadPaths = [],
}: QueueDynamicContextOptions): Promise<void> {
  try {
    if (touchedDirs.length === 0) return;
    const discovery = DynamicContextDiscovery.getInstance();
    const generation = discovery.generation;
    const discovered = await discovery.discoverForDirectories(touchedDirs, {
      scopedAllowReadPaths,
    });
    if (generation !== discovery.generation) return;
    if (discovered.guidelines.length > 0) {
      discovery.enqueuePendingGuidelines(discovered.guidelines);
    }
    if (discovered.skills.length > 0) {
      discovery.enqueuePendingSkills(discovered.skills);
    }
    if (discovered.untrustedFolders.length > 0) {
      discovery.enqueuePendingUntrustedFolders(discovered.untrustedFolders);
    }
  } catch {
    // Discovery must never block or fail a tool call.
  }
}

/** Prepare queued context without acknowledging it before persistence. */
export async function prepareDynamicDiscoveryReminder(
  visibleHistoryTextMatches: (predicate: (text: string) => boolean) => boolean
): Promise<PreparedDynamicDiscoveryReminder | null> {
  const discovery = DynamicContextDiscovery.getInstance();
  // Nothing may have queued the skills of the repositories below a non-git
  // session folder yet, as on a session's first plain-text prompt.
  await discovery.waitForNestedRepositoryDiscovery();
  const generation = discovery.generation;
  const guidelines = discovery.peekPendingGuidelines();
  const pending = discovery.peekPendingSkills();
  const alreadyVisible: string[] = [];
  const untrustedFolders: string[] = [];
  for (const folder of discovery.peekPendingUntrustedFolders()) {
    if (isUntrustedFolderNoticeVisible(folder, visibleHistoryTextMatches)) {
      alreadyVisible.push(folder);
    } else {
      untrustedFolders.push(folder);
    }
  }
  discovery.removePendingUntrustedFolders(alreadyVisible);
  if (
    guidelines.length === 0 &&
    pending.length === 0 &&
    untrustedFolders.length === 0
  ) {
    return null;
  }

  let skills: Skill[] = [];
  try {
    skills = await filterAdvertisableDynamicSkills(pending);
  } catch {
    // Keep the pending skills so a later tool batch can retry resolution.
  }

  if (generation !== discovery.generation) return null;
  const text = formatDynamicDiscoveryReminder({
    guidelines,
    skills,
    untrustedFolders,
  });
  return text
    ? { text, guidelines, skills, untrustedFolders, generation }
    : null;
}

/**
 * Acknowledge only context whose standalone reminder persisted. Returns the
 * skipped folders the reminder named, or none when the cwd moved since.
 */
export function acknowledgeDynamicDiscoveryReminder(
  prepared: PreparedDynamicDiscoveryReminder
): readonly string[] {
  const discovery = DynamicContextDiscovery.getInstance();
  if (prepared.generation !== discovery.generation) return [];
  discovery.removePendingGuidelines(prepared.guidelines);
  discovery.removePendingSkills(prepared.skills);
  discovery.removePendingUntrustedFolders(prepared.untrustedFolders);
  return prepared.untrustedFolders;
}

/** The user-facing notice naming skipped `folders`, if there are any. */
export function formatUntrustedFolderNotice(
  folders: readonly string[]
): string | undefined {
  if (folders.length === 0) return undefined;
  const shown = folders
    .slice(0, MAX_UNTRUSTED_NOTICE_FOLDER_NAMES)
    .map((folder) =>
      scrubSecrets(
        escapeControlCharacters(folder, { escapeBackslashes: false })
      )
    )
    .join(', ');
  const unnamed = folders.length - MAX_UNTRUSTED_NOTICE_FOLDER_NAMES;
  const i18n = getI18n();
  return i18n.t('common:appMessages.untrustedContextSkipped', {
    count: folders.length,
    folders:
      unnamed > 0
        ? i18n.t('common:appMessages.untrustedContextSkippedMore', {
            folders: shown,
            count: unnamed,
          })
        : shown,
  });
}

/** Prepare transient setup status after the triggering tool batch. */
export function preparePluginSetupReminder(): string {
  return DynamicContextDiscovery.getInstance().preparePluginSetupReminder();
}

export function acknowledgePluginSetupReminder(): void {
  DynamicContextDiscovery.getInstance().acknowledgePluginSetupReminder();
}
