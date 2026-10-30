import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { type Skill } from '@factory/common/settings';
import { AGENTS_MD_FILE_NAMES } from '@factory/droid-core/core/constants';
import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';
import { getProcessEnvironment } from '@factory/runtime/environment';
import { loadSkillFile } from '@factory/runtime/frontmatter';
import { hasPluginDeclarationsInSettingsFolder } from '@factory/runtime/settings';
import { findGitRoot } from '@factory/runtime/shell';
import { isPathEqualOrDescendant } from '@factory/runtime/shell/path-comparison';
import { scrubSecrets } from '@factory/utils/secretScrubber';

import {
  getAgentScopedService,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { getFolderTrustService } from '@/services/FolderTrustService';
import { getSandboxService } from '@/services/SandboxService';
import { SkillBucket, SkillStatus } from '@/skills/enums';
import { renderSkillEntriesWithinBudget } from '@/skills/skillListingRenderer';
import {
  formatSkippedGuidelineNote,
  getGuidelineDirectoryScope,
  getGuidelineProjectBoundary,
  getSkippedGuidelineIdentity,
  normalizeGuidelinePath,
  readGuidelineFile,
  resolveGuidelineFile,
  getProjectAgentContextDirNames,
} from '@/utils/agentsMdGuidelines';
import {
  AGENT_CONFIG_DIR_ENV_VARS,
  AGENT_HOME_CONFIG_DIRS,
  DYNAMIC_GUIDELINES_HEADER,
  DYNAMIC_SKILLS_HEADER,
  PLUGIN_SETUP_REMINDER,
} from '@/utils/constants';
import { GuidelineReadStatus, GuidelineSkipReason } from '@/utils/enums';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';

const MAX_DYNAMIC_GUIDELINES_SIZE = 40_000;
const SKILL_PROMPT_FILE = 'SKILL.md';

// Bound the intermediate-parent walk each tool call seeds for discovery.
const MAX_DISCOVERY_DIRS_PER_CALL = 24;

// Cap memoized git-root lookups.
const MAX_BOUNDARY_CACHE_ENTRIES = 1024;
const MAX_PLUGIN_ROOT_CACHE_ENTRIES = 1024;
const NEGATIVE_CACHE_TTL_MS = 30_000;

/** True when `child` equals `parent` or lives inside it. */
function isPathWithin(parent: string, child: string): boolean {
  return isPathEqualOrDescendant(child, parent);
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
  | { filePath: string; content: string }
  | { filePath: string; skipReason: GuidelineSkipReason };

function formatSkippedDiscoveredGuideline(
  filePath: string,
  skipReason: GuidelineSkipReason
): string {
  return `## ${filePath}\n${formatSkippedGuidelineNote(skipReason, path.basename(filePath))}`;
}

/** Characters a guideline adds to the reminder, for the discovery budget. */
function getDiscoveredGuidelineSize(guideline: DiscoveredGuideline): number {
  return 'content' in guideline
    ? guideline.content.length
    : formatSkippedDiscoveredGuideline(guideline.filePath, guideline.skipReason)
        .length;
}

/** Distinct for a refusal and a later load of the same path. */
function getDiscoveredGuidelineKey(guideline: DiscoveredGuideline): string {
  return 'content' in guideline
    ? `loaded:${normalizeGuidelinePath(guideline.filePath)}`
    : `skipped:${getSkippedGuidelineIdentity(guideline.filePath)}`;
}

interface DynamicDiscoveryResult {
  guidelines: DiscoveredGuideline[];
  skills: Skill[];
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

  private dynamicSkills: Skill[] = [];

  private pendingGuidelines: DiscoveredGuideline[] = [];

  private pendingSkills: Skill[] = [];

  private pendingPluginSetupReminder = false;

  private advertisedSkillsBySession = new Map<string, Map<string, Skill>>();

  private graduatedSkillPathsBySession = new Map<string, Set<string>>();

  private checkedPluginRoots = new Set<string>();

  private failedPluginRoots = new Map<string, number>();

  private pluginDiscoveryChain: Promise<void> = Promise.resolve();

  private lastSkillScanCompactionIdBySession = new Map<string, string>();

  private gitRoot: string | null;

  private cwd: string;

  private homeDir: string;

  /** Absolute config dirs of other agents (see `AGENT_HOME_CONFIG_DIRS`). */
  private agentConfigDirs: string[];

  // Serialize discovery so concurrent tools cannot bypass shared dedup sets.
  private discoveryChain: Promise<unknown> = Promise.resolve();

  constructor({
    cwd = getAgentWorkingDirectory(),
    homeDir = os.homedir(),
    env = getProcessEnvironment(),
  }: DynamicContextDiscoveryOptions = {}) {
    this.cwd = cwd;
    this.gitRoot = findGitRoot(this.cwd);
    this.homeDir = path.resolve(homeDir);
    this.agentConfigDirs = [
      ...AGENT_HOME_CONFIG_DIRS.map((dir) => path.join(this.homeDir, dir)),
      ...AGENT_CONFIG_DIR_ENV_VARS.flatMap((name) => {
        const dir = env[name];
        return dir && path.isAbsolute(dir) ? [path.resolve(dir)] : [];
      }),
    ];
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
    this.gitRoot = findGitRoot(this.cwd);
    this.boundaryCache.clear();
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
    this.pendingPluginSetupReminder = false;
    this.checkedPluginRoots.clear();
    this.failedPluginRoots.clear();
    this.advertisedSkillsBySession.clear();
    this.graduatedSkillPathsBySession.clear();
    this.lastSkillScanCompactionIdBySession.clear();
  }

  /**
   * Marks guidelines the session-start prompt already covers, including
   * refused ones it already named, so discovery does not report them again.
   */
  seedLoadedGuidelines(
    filePaths: string[],
    skippedFilePaths: string[] = []
  ): void {
    for (const identity of filePaths.map(normalizeGuidelinePath)) {
      this.seededGuidelinePaths.add(identity);
      this.loadedGuidelinePaths.add(identity);
    }
    for (const identity of skippedFilePaths.map(getSkippedGuidelineIdentity)) {
      this.seededSkippedGuidelinePaths.add(identity);
      this.reportedSkippedGuidelinePaths.add(identity);
    }
  }

  seedLoadedSkillDirs(dirPaths: string[]): void {
    for (const dp of dirPaths) {
      this.seededSkillDirPaths.add(path.resolve(dp));
    }
  }

  getDynamicSkills(): Skill[] {
    return this.dynamicSkills;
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

  private addDynamicSkills(skills: Skill[]): Skill[] {
    const loadedPaths = new Set(
      this.dynamicSkills.map((skill) => skill.filePath)
    );
    const added = skills.filter((skill) => !loadedPaths.has(skill.filePath));
    this.dynamicSkills.push(...added);
    return added;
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

  registerAdvertisedSkills(sessionId: string, skills: Skill[]): void {
    const advertised =
      this.advertisedSkillsBySession.get(sessionId) ?? new Map<string, Skill>();
    for (const skill of skills) {
      advertised.set(skill.filePath, skill);
    }
    this.advertisedSkillsBySession.set(sessionId, advertised);
  }

  getGraduatedDynamicSkills(sessionId: string): Skill[] {
    const graduatedPaths = this.graduatedSkillPathsBySession.get(sessionId);
    if (!graduatedPaths) return [];
    const advertised = this.advertisedSkillsBySession.get(sessionId);
    if (!advertised) return [];
    return [...advertised.values()].filter((skill) =>
      graduatedPaths.has(skill.filePath)
    );
  }

  /** Start a fresh guideline and dynamic-skill discovery epoch. */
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
    this.graduatedSkillPathsBySession.set(
      sessionId,
      new Set(this.advertisedSkillsBySession.get(sessionId)?.keys() ?? [])
    );
    this.skillScanEpoch += 1;
    this.checkedAbsentSkillDirs.clear();
    this.loadedGuidelinePaths = new Set(this.seededGuidelinePaths);
    this.reportedSkippedGuidelinePaths = new Set(
      this.seededSkippedGuidelinePaths
    );
    this.guidelineScannedDirs.clear();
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
        : { guidelines: [], skills: [] };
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
    const seen = new Set<string>();
    const pluginDiscoveryStarts: Promise<void>[] = [];
    for (const targetDir of targetDirs.slice(0, MAX_DISCOVERY_DIRS_PER_CALL)) {
      const resolvedTarget = path.resolve(this.cwd, targetDir);
      for (const dir of this.getIntermediateDirectories(resolvedTarget)) {
        if (!seen.has(dir)) {
          seen.add(dir);
          dirsToCheck.push(dir);
        }
      }
      pluginDiscoveryStarts.push(
        this.maybeQueuePluginDiscovery(
          resolvedTarget,
          options.scopedAllowReadPaths ?? []
        )
      );
    }

    if (dirsToCheck.length === 0) {
      await Promise.all(pluginDiscoveryStarts);
      return { guidelines: [], skills: [] };
    }

    const scopedAllowReadPaths = options.scopedAllowReadPaths ?? [];
    const [guidelines, skills] = await Promise.all([
      this.discoverGuidelines(dirsToCheck, scopedAllowReadPaths, generation),
      this.discoverSkills(dirsToCheck, scopedAllowReadPaths, generation),
      Promise.all(pluginDiscoveryStarts),
    ]);

    return generation === this.generation
      ? { guidelines, skills }
      : { guidelines: [], skills: [] };
  }

  /**
   * Per-user agent configuration that never counts as project context, so
   * paths inside it are not scanned for guidelines, skills, or plugins.
   */
  private isAgentHomeConfigPath(targetDir: string): boolean {
    // Droid's personal context dirs (~/.factory, ~/.agents, ~/.agent) are
    // loaded at session start and never rescanned.
    if (
      getProjectAgentContextDirNames().some((name) =>
        isPathWithin(path.join(this.homeDir, name), targetDir)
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

  /** Resolve a sibling git root or a non-project home-directory ceiling. */
  private resolveTargetBoundary(
    targetDir: string
  ): { boundary: string; includeBoundary: boolean } | null {
    const cached = this.boundaryCache.get(targetDir);
    if (cached !== undefined) return cached;

    let result: { boundary: string; includeBoundary: boolean } | null = null;
    const targetGitRoot = findGitRoot(targetDir);
    if (targetGitRoot && !isPathWithin(targetGitRoot, this.homeDir)) {
      result = { boundary: targetGitRoot, includeBoundary: true };
    } else if (isPathWithin(this.homeDir, targetDir)) {
      result = { boundary: this.homeDir, includeBoundary: false };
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
    generation: number
  ): Promise<DiscoveredGuideline[]> {
    const results: DiscoveredGuideline[] = [];
    let totalSize = 0;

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

      let skippedForBudget = false;
      let permissionDenied = false;
      for (const candidateDir of candidateDirs) {
        const scan = await this.checkDirForGuidelines(
          candidateDir,
          dir,
          projectRoot,
          realpaths,
          scopedAllowReadPaths
        );
        if (generation !== this.generation) return [];
        permissionDenied ||= scan.permissionDenied;
        for (const g of scan.guidelines) {
          const size = getDiscoveredGuidelineSize(g);
          if (totalSize + size > MAX_DYNAMIC_GUIDELINES_SIZE) {
            skippedForBudget = true;
            continue;
          }
          results.push(g);
          totalSize += size;
          // Only mark loaded on actual inclusion: a budget-skipped guideline
          // must stay eligible for a later call with fresh budget.
          if ('content' in g) {
            this.loadedGuidelinePaths.add(normalizeGuidelinePath(g.filePath));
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
    scopedAllowReadPaths: string[]
  ): Promise<GuidelineDirectoryScan> {
    const found: DiscoveredGuideline[] = [];
    const seenPaths = new Set<string>();
    let permissionDenied = false;
    // Dynamic discovery never scans personal dirs, so the project symlink
    // policy always applies.
    const scope = getGuidelineDirectoryScope(
      { dir, isPersonal: false, levelDir, projectRoot },
      realpaths
    );
    if (!scope) return { guidelines: found, permissionDenied };

    for (const fileName of AGENTS_MD_FILE_NAMES) {
      const candidate = path.join(dir, fileName);
      // Resolve once under the symlink policy, then check and read that same
      // real path: a link out of the project is refused before its target is
      // touched, and the sandbox checks exactly the file that is read.
      const resolution = resolveGuidelineFile(candidate, scope);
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
      if (this.loadedGuidelinePaths.has(canonicalCandidate)) continue;
      if (!isSandboxReadAllowed(canonicalCandidate, scopedAllowReadPaths)) {
        permissionDenied = true;
        continue;
      }

      const read = await readGuidelineFile(candidate, scope, resolution);
      if (read.status !== GuidelineReadStatus.Loaded) continue;

      found.push({ filePath: candidate, content: read.content });
    }

    return { guidelines: found, permissionDenied };
  }

  private async discoverSkills(
    dirs: string[],
    scopedAllowReadPaths: string[],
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
              !isSandboxReadAllowed(canonicalPromptFile, scopedAllowReadPaths)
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
    if (isPathWithin(this.gitRoot ?? this.cwd, targetDir)) {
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
        if (await hasPluginDeclarationsInSettingsFolder(folder, allowedFiles)) {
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
  }: {
    repoRoot: string;
    resolveDecision: () => void;
    waitForInstallTurn: () => Promise<void>;
    generation: number;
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
      this.registerPluginSkills(result.skills);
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

  registerPluginSkills(skills: Skill[]): void {
    const added = this.addDynamicSkills(skills);
    if (added.length === 0) return;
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
    for (const g of result.guidelines) {
      parts.push(
        'content' in g
          ? `## ${g.filePath}\n<coding_guidelines>\n${g.content.trimEnd()}\n</coding_guidelines>`
          : formatSkippedDiscoveredGuideline(g.filePath, g.skipReason)
      );
    }
  }

  if (result.skills.length > 0) {
    parts.push(
      DYNAMIC_SKILLS_HEADER,
      renderSkillEntriesWithinBudget(result.skills)
    );
  }

  if (parts.length === 0) return '';

  // Guideline paths and file contents are repository-supplied bytes; a
  // literal delimiter in them would close this reminder early.
  return scrubSecrets(
    `${SYSTEM_REMINDER_START}\n${escapeUserMessageSystemTags(parts.join('\n\n'))}\n${SYSTEM_REMINDER_END}`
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
  } catch {
    // Discovery must never block or fail a tool call.
  }
}

/** Prepare queued context without acknowledging it before persistence. */
export async function prepareDynamicDiscoveryReminder(): Promise<PreparedDynamicDiscoveryReminder | null> {
  const discovery = DynamicContextDiscovery.getInstance();
  const generation = discovery.generation;
  const guidelines = discovery.peekPendingGuidelines();
  const pending = discovery.peekPendingSkills();
  if (guidelines.length === 0 && pending.length === 0) return null;

  let skills: Skill[] = [];
  try {
    skills = await filterAdvertisableDynamicSkills(pending);
  } catch {
    // Keep the pending skills so a later tool batch can retry resolution.
  }

  if (generation !== discovery.generation) return null;
  const text = formatDynamicDiscoveryReminder({ guidelines, skills });
  return text ? { text, guidelines, skills, generation } : null;
}

/** Acknowledge only context whose standalone reminder persisted. */
export function acknowledgeDynamicDiscoveryReminder(
  sessionId: string,
  prepared: PreparedDynamicDiscoveryReminder
): void {
  const discovery = DynamicContextDiscovery.getInstance();
  if (prepared.generation !== discovery.generation) return;
  discovery.removePendingGuidelines(prepared.guidelines);
  discovery.removePendingSkills(prepared.skills);
  discovery.registerAdvertisedSkills(sessionId, prepared.skills);
}

/** Prepare transient setup status after the triggering tool batch. */
export function preparePluginSetupReminder(): string {
  return DynamicContextDiscovery.getInstance().preparePluginSetupReminder();
}

export function acknowledgePluginSetupReminder(): void {
  DynamicContextDiscovery.getInstance().acknowledgePluginSetupReminder();
}
