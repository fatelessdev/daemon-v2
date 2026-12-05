import { readFileSync } from 'fs';
import fs from 'fs/promises';
import path from 'path';

import { writeFileSync as writeFileAtomicSync } from 'atomically';
import { v4 as uuidv4 } from 'uuid';

import {
  FeatureStatus,
  ProgressLogEntryType,
  MissionState,
  SessionNotificationType,
  Handoff,
  ProgressLogEntry,
  WorkerCompletedEntry,
  WorkerFailedEntry,
  WorkerPausedEntry,
  WorkerStartedEntry,
} from '@factory/droid-sdk-core/protocol/droid';
import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';
import { logInfo, logWarn, Metric, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { loadSkillFile } from '@factory/runtime/frontmatter';
import { readMissionArtifactMetadataForSession } from '@factory/runtime/mission';
import { toRuntimeCustomModelsSnapshot } from '@factory/runtime/settings';
import {
  MISSION_RUNTIME_CUSTOM_MODELS_FILENAME,
  extractMissionTitleFromMarkdown,
} from '@factory/utils/mission';
import { sanitizeSkillName } from '@factory/utils/skills';

import { isInSideChat } from '@/agent/turnContext';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { runOutsideAgentRuntimeScope } from '@/runtime/agent/AgentRuntimeScope';
import { getCloudSyncService } from '@/services/CloudSyncService';
import { MAX_FEATURE_ATTEMPTS } from '@/services/mission/constants';
import { isMissionValidationFeature } from '@/services/mission/missionProgressCounts';
import {
  getEffectiveMaxFeatureAttempts,
  getFeatureAttemptCount,
} from '@/services/mission/retryBudget';
import {
  HandoffEntrySchema,
  MissionStandardModelsToRestoreSchema,
} from '@/services/mission/schemas';
import { getWorkerSessionIdForFeature } from '@/services/mission/startMissionRunProgress';
import {
  ArtifactLayoutMarker,
  Feature,
  FeaturesFile,
  HandoffEntry,
  MissionStandardModelsToRestore,
  MissionStateFile,
} from '@/services/mission/types';
import { getSettingsService } from '@/services/SettingsService';
import {
  getMissionFailureCategoryFromReasonCode,
  getMissionFailureReasonCode,
} from '@/telemetry/customer/missionMetrics';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { getUserFactoryDir } from '@/utils/factoryPaths';
import { setSecureFilePermissions } from '@/utils/filePermissions';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

import type {
  CustomModel,
  MissionModelSettings,
} from '@factory/common/settings';

function sanitizeFilenameSegment(value: string): string {
  return value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120);
}

function isoToFilename(iso: string): string {
  return iso.replace(/[:.]/g, '-');
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

const SKILL_PROMPT_FILE = 'SKILL.md';
const CANONICAL_MISSION_ARTIFACT_LAYOUT_VERSION = 2;
// The first mission-file write schedules a single metadata read+sync this many
// ms later; further writes during that window fold into it. This caps the
// synchronous artifact read (which re-parses the whole progress log) to roughly
// once per window instead of running it on the daemon event loop for every write.
const MISSION_METADATA_SYNC_COALESCE_MS = 1000;
const MISSION_METADATA_SYNC_SHUTDOWN_HOOK_NAME = 'mission-metadata-sync-flush';
const MISSION_ARTIFACT_MARKER_FILES = [
  'mission.md',
  'features.json',
  'progress_log.jsonl',
  'AGENTS.md',
] as const;
const LEGACY_FACTORY_DIR_NAME = '.factory';
const LEGACY_RUNTIME_ARTIFACT_PATHS = [
  'services.yaml',
  'init.sh',
  'library',
  'validation',
] as const;

type SkillMatch = {
  skillDirPath: string;
  relativeDir: string;
};

type CanonicalArtifactLayoutResult =
  | {
      status: 'canonical' | 'skipped';
      importedPaths: string[];
      ambiguousSkillNames: string[];
    }
  | {
      status: 'hydrated';
      importedPaths: string[];
      ambiguousSkillNames: string[];
      markedCanonical: boolean;
    };

type PendingMissionMetadataSync = {
  baseSessionId: string;
  mission: NonNullable<
    ReturnType<typeof readMissionArtifactMetadataForSession>
  >;
  consent: Readonly<{ enabled: boolean }>;
};

function syncPendingMissionMetadata({
  baseSessionId,
  mission,
  consent,
}: PendingMissionMetadataSync): Promise<void> {
  if (!consent.enabled) {
    return Promise.resolve();
  }
  return getCloudSyncService()
    .syncMissionMetadata(baseSessionId, mission, { consent })
    .then(() => undefined);
}

const MAX_CONCURRENT_MISSION_METADATA_SYNCS = 8;
type MissionMetadataSyncEntry = {
  pendingSync: PendingMissionMetadataSync;
  completion: ReturnType<typeof Promise.withResolvers<void>>;
};
// One pending snapshot per session, shared by timer, direct, and retirement
// flushes. Delete entries at admission so completed payloads cannot accumulate.
const missionMetadataSyncQueue = new Map<string, MissionMetadataSyncEntry>();
const activeMissionMetadataSyncs = new Map<string, Promise<void>>();

async function uploadMissionMetadata({
  pendingSync,
  completion,
}: MissionMetadataSyncEntry): Promise<void> {
  try {
    await syncPendingMissionMetadata(pendingSync);
    completion.resolve();
  } catch (error) {
    completion.reject(error);
  }
}

function pumpMissionMetadataSyncQueue(): void {
  // Promise continuations must not inherit any scheduling writer's scope.
  runOutsideAgentRuntimeScope(() => {
    for (const [baseSessionId, entry] of missionMetadataSyncQueue) {
      if (
        activeMissionMetadataSyncs.size >= MAX_CONCURRENT_MISSION_METADATA_SYNCS
      ) {
        break;
      }
      // Newer snapshots wait for the admitted upload for their own session,
      // without preventing other sessions from using the remaining slots.
      if (activeMissionMetadataSyncs.has(baseSessionId)) continue;
      missionMetadataSyncQueue.delete(baseSessionId);
      activeMissionMetadataSyncs.set(baseSessionId, entry.completion.promise);
      void uploadMissionMetadata(entry).finally(() => {
        activeMissionMetadataSyncs.delete(baseSessionId);
        pumpMissionMetadataSyncQueue();
      });
    }
  });
}

function enqueuePendingMissionMetadata(
  pendingSync: PendingMissionMetadataSync
): Promise<void> {
  const queued = missionMetadataSyncQueue.get(pendingSync.baseSessionId);
  if (queued) {
    queued.pendingSync = pendingSync;
    return queued.completion.promise;
  }
  const entry: MissionMetadataSyncEntry = {
    pendingSync,
    completion: Promise.withResolvers<void>(),
  };
  missionMetadataSyncQueue.set(pendingSync.baseSessionId, entry);
  pumpMissionMetadataSyncQueue();
  return entry.completion.promise;
}

async function findSkillDirectories(
  baseDir: string,
  visited: Set<string> = new Set()
): Promise<string[]> {
  let realPath: string;
  try {
    realPath = await fs.realpath(baseDir);
  } catch {
    return [];
  }

  if (visited.has(realPath)) {
    return [];
  }
  visited.add(realPath);

  let entries: Array<{
    name: string;
    isDirectory: () => boolean;
    isSymbolicLink: () => boolean;
  }>;
  try {
    entries = await fs.readdir(baseDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const nested = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map(async (entry) => {
        const dirPath = path.join(baseDir, entry.name);
        if (await fileExists(path.join(dirPath, SKILL_PROMPT_FILE))) {
          return [dirPath];
        }
        return findSkillDirectories(dirPath, visited);
      })
  );

  return nested.flat();
}

/**
 * Service for managing mission files in ~/.factory(-dev)/missions/{baseSessionId}/
 *
 * File layout:
 * - state.json       - Mission state (system-managed)
 * - features.json    - Feature list (orchestrator-authored)
 * - progress_log.jsonl - Append-only structured log (JSONL)
 * - AGENTS.md        - Mission-specific guidance
 */
export class MissionFileService {
  private baseSessionId: string;

  private missionDir: string;

  private progressLogCache: {
    size: number;
    mtimeMs: number;
    offset: number;
    remainder: string;
    entries: ProgressLogEntry[];
    derivedWorkerStates: Record<
      string,
      { startedAt: string; completedAt?: string; exitCode?: number }
    >;
    activeWorkerSessionId?: string;
  } | null = null;

  private missionMetadataSyncTimer: NodeJS.Timeout | null = null;

  private missionMetadataSyncConsent: Readonly<{ enabled: boolean }> | null =
    null;

  constructor(baseSessionId: string) {
    this.baseSessionId = baseSessionId;
    this.missionDir = path.join(
      getUserFactoryDir(),
      'missions',
      this.baseSessionId
    );
  }

  /**
   * A /btw side chat carries its main session's mission tags so it can read
   * the mission, but the mission belongs to main.
   */
  private assertMayWrite(): void {
    if (isInSideChat()) {
      throw new MetaError('A side chat cannot change mission state', {
        baseSessionId: this.baseSessionId,
      });
    }
  }

  /**
   * Get the mission directory path
   */
  getMissionDir(): string {
    return this.missionDir;
  }

  syncMissionMetadataToCloud(): void {
    const consent = getSettingsService().getCloudSessionSyncConsent();
    if (!consent.enabled) {
      if (this.missionMetadataSyncTimer) {
        clearTimeout(this.missionMetadataSyncTimer);
        this.missionMetadataSyncTimer = null;
      }
      this.missionMetadataSyncConsent = null;
      return;
    }
    this.missionMetadataSyncConsent = consent;

    // Coalesce bursts of writes into one deferred read+sync. The metadata read
    // is synchronous and re-parses the entire progress log, so running it inline
    // on every write would block the daemon event loop and scale poorly with
    // progress-log size.
    if (this.missionMetadataSyncTimer) {
      return;
    }
    this.missionMetadataSyncTimer = runOutsideAgentRuntimeScope(() =>
      setTimeout(() => {
        void this.flushPendingMissionMetadataSyncToCloud().catch((error) => {
          logWarn(
            '[MissionFileService] Failed to sync deferred mission metadata',
            {
              cause: error,
              baseSessionId: this.baseSessionId,
            }
          );
        });
      }, MISSION_METADATA_SYNC_COALESCE_MS)
    );
    this.missionMetadataSyncTimer.unref();
  }

  flushPendingMissionMetadataSyncToCloud(): Promise<void> {
    try {
      const pendingSync = this.takePendingMissionMetadataSync();
      if (!pendingSync) {
        return Promise.resolve();
      }
      return runOutsideAgentRuntimeScope(() =>
        enqueuePendingMissionMetadata(pendingSync)
      );
    } catch (error) {
      return Promise.reject(error);
    }
  }

  takePendingMissionMetadataSync(): PendingMissionMetadataSync | null {
    if (!this.missionMetadataSyncTimer) {
      return null;
    }

    clearTimeout(this.missionMetadataSyncTimer);
    this.missionMetadataSyncTimer = null;
    const consent = this.missionMetadataSyncConsent;
    this.missionMetadataSyncConsent = null;
    if (!consent) {
      return null;
    }
    const mission = readMissionArtifactMetadataForSession({
      missionsDir: path.dirname(this.missionDir),
      sessionId: this.baseSessionId,
    });
    if (!mission) {
      return null;
    }

    return {
      baseSessionId: this.baseSessionId,
      mission,
      consent,
    };
  }

  /**
   * Initialize the mission directory structure
   */
  async initializeMissionDir(): Promise<void> {
    this.assertMayWrite();
    await fs.mkdir(this.missionDir, { recursive: true });
  }

  /**
   * Check if a mission exists
   */
  async missionExists(): Promise<boolean> {
    try {
      await fs.access(this.missionDir);
      return true;
    } catch {
      return false;
    }
  }

  private get artifactLayoutMarkerPath(): string {
    return path.join(this.missionDir, 'canonical-artifact-layout.json');
  }

  async readCanonicalArtifactLayoutMarker(): Promise<ArtifactLayoutMarker | null> {
    try {
      const content = await fs.readFile(this.artifactLayoutMarkerPath, 'utf-8');
      return JSON.parse(content) as ArtifactLayoutMarker;
    } catch {
      return null;
    }
  }

  private async writeArtifactLayoutMarker(
    marker: ArtifactLayoutMarker
  ): Promise<void> {
    this.assertMayWrite();
    await fs.writeFile(
      this.artifactLayoutMarkerPath,
      JSON.stringify(marker, null, 2)
    );
  }

  async getPendingCanonicalArtifactLayoutNotice(): Promise<ArtifactLayoutMarker | null> {
    const marker = await this.readCanonicalArtifactLayoutMarker();
    if (!marker || marker.canonicalNoticeShownAt) {
      return null;
    }
    return marker;
  }

  async markCanonicalArtifactLayoutNoticeShown(
    shownAt = new Date().toISOString()
  ): Promise<void> {
    const marker = await this.readCanonicalArtifactLayoutMarker();
    if (!marker || marker.canonicalNoticeShownAt) {
      return;
    }

    await this.writeArtifactLayoutMarker({
      ...marker,
      canonicalNoticeShownAt: shownAt,
    });
  }

  async ensureCanonicalArtifactLayout(): Promise<CanonicalArtifactLayoutResult> {
    this.assertMayWrite();
    const state = await this.readState();
    const marker = await this.readCanonicalArtifactLayoutMarker();
    if (
      state?.artifactLayoutVersion ===
        CANONICAL_MISSION_ARTIFACT_LAYOUT_VERSION ||
      marker?.version === CANONICAL_MISSION_ARTIFACT_LAYOUT_VERSION
    ) {
      if (
        state &&
        state.artifactLayoutVersion !==
          CANONICAL_MISSION_ARTIFACT_LAYOUT_VERSION
      ) {
        await this.updateState({
          artifactLayoutVersion: CANONICAL_MISSION_ARTIFACT_LAYOUT_VERSION,
          legacyArtifactsHydratedAt: marker?.hydratedAt,
        });
      }
      return {
        status: 'canonical',
        importedPaths: [],
        ambiguousSkillNames: [],
      };
    }

    const featuresFile = await this.readFeatures();
    if (!featuresFile) {
      return {
        status: 'skipped',
        importedPaths: [],
        ambiguousSkillNames: [],
      };
    }

    const workingDirectory =
      state?.workingDirectory ?? (await this.readWorkingDirectory());
    if (!workingDirectory) {
      return {
        status: 'skipped',
        importedPaths: [],
        ambiguousSkillNames: [],
      };
    }

    const legacyFactoryDir = path.join(
      workingDirectory,
      LEGACY_FACTORY_DIR_NAME
    );
    if (!(await fileExists(legacyFactoryDir))) {
      return {
        status: 'skipped',
        importedPaths: [],
        ambiguousSkillNames: [],
      };
    }

    const referencedSkillNames = [
      ...new Set(
        featuresFile.features
          .map((feature) => sanitizeSkillName(feature.skillName))
          .filter(Boolean)
      ),
    ];

    const runtimeArtifactPresence = await Promise.all(
      LEGACY_RUNTIME_ARTIFACT_PATHS.map(async (relativePath) =>
        fileExists(path.join(legacyFactoryDir, relativePath))
      )
    );
    const hasRuntimeArtifactEvidence = runtimeArtifactPresence.some(Boolean);
    const hasPriorHydrationMarker = marker !== null;

    if (!hasRuntimeArtifactEvidence && !hasPriorHydrationMarker) {
      return {
        status: 'skipped',
        importedPaths: [],
        ambiguousSkillNames: [],
      };
    }

    const legacySkillMatches = await this.findLegacySkillMatches(
      path.join(legacyFactoryDir, 'skills'),
      referencedSkillNames
    );

    const importedPaths: string[] = [];
    for (const relativePath of LEGACY_RUNTIME_ARTIFACT_PATHS) {
      const copied = await this.copyLegacyArtifactIfMissing({
        sourcePath: path.join(legacyFactoryDir, relativePath),
        destinationPath: path.join(this.missionDir, relativePath),
        logicalPath: relativePath,
      });
      importedPaths.push(...copied);
    }

    const ambiguousSkillNames: string[] = [];
    for (const skillName of referencedSkillNames) {
      if (await this.hasMissionScopedSkill(skillName)) {
        continue;
      }

      const matches = legacySkillMatches.get(skillName) ?? [];
      if (matches.length === 0) {
        continue;
      }
      if (matches.length > 1) {
        ambiguousSkillNames.push(skillName);
        logWarn('[MissionFileService] Legacy mission skill is ambiguous', {
          baseSessionId: this.baseSessionId,
          name: skillName,
          paths: matches.map((match) => match.skillDirPath),
        });
        continue;
      }

      const [match] = matches;
      const copied = await this.copyLegacyArtifactIfMissing({
        sourcePath: match.skillDirPath,
        destinationPath: path.join(
          this.missionDir,
          'skills',
          match.relativeDir
        ),
        logicalPath: path.join('skills', match.relativeDir),
      });
      importedPaths.push(...copied);
    }

    let markedCanonical = false;
    const hydratedAt = marker?.hydratedAt ?? new Date().toISOString();
    const nextMarker: ArtifactLayoutMarker = {
      version:
        ambiguousSkillNames.length === 0
          ? CANONICAL_MISSION_ARTIFACT_LAYOUT_VERSION
          : undefined,
      hydratedAt,
      importedPaths: [
        ...new Set([...(marker?.importedPaths ?? []), ...importedPaths]),
      ],
      ambiguousSkillNames,
      canonicalNoticeShownAt: marker?.canonicalNoticeShownAt,
    };
    await this.writeArtifactLayoutMarker(nextMarker);

    if (ambiguousSkillNames.length === 0) {
      if (state) {
        await this.updateState({
          artifactLayoutVersion: CANONICAL_MISSION_ARTIFACT_LAYOUT_VERSION,
          legacyArtifactsHydratedAt: hydratedAt,
        });
      }
      markedCanonical = true;
    }

    logInfo('[MissionFileService] Checked legacy mission artifact layout', {
      baseSessionId: this.baseSessionId,
      cwd: workingDirectory,
      paths: importedPaths,
      skillNames: ambiguousSkillNames,
    });

    return {
      status: 'hydrated',
      importedPaths,
      ambiguousSkillNames,
      markedCanonical,
    };
  }

  private async findLegacySkillMatches(
    legacySkillsDir: string,
    referencedSkillNames: string[]
  ): Promise<Map<string, SkillMatch[]>> {
    if (
      referencedSkillNames.length === 0 ||
      !(await fileExists(legacySkillsDir))
    ) {
      return new Map();
    }

    const referencedSkillNamesSet = new Set(referencedSkillNames);
    const matches = new Map<string, SkillMatch[]>();
    const skillDirPaths = await findSkillDirectories(legacySkillsDir);
    for (const skillDirPath of skillDirPaths) {
      const skill = await loadSkillFile(
        path.join(skillDirPath, SKILL_PROMPT_FILE),
        SkillLocation.Project
      );
      if (!skill) {
        continue;
      }

      const normalizedName = sanitizeSkillName(skill.metadata.name);
      if (!referencedSkillNamesSet.has(normalizedName)) {
        continue;
      }

      const relativeDir = path.relative(legacySkillsDir, skillDirPath);
      if (
        relativeDir.startsWith('..') ||
        path.isAbsolute(relativeDir) ||
        relativeDir === ''
      ) {
        continue;
      }

      const current = matches.get(normalizedName) ?? [];
      current.push({ skillDirPath, relativeDir });
      matches.set(normalizedName, current);
    }

    return matches;
  }

  private async hasMissionScopedSkill(skillName: string): Promise<boolean> {
    const missionSkillsDir = path.join(this.missionDir, 'skills');
    if (!(await fileExists(missionSkillsDir))) {
      return false;
    }

    const skillDirPaths = await findSkillDirectories(missionSkillsDir);
    for (const skillDirPath of skillDirPaths) {
      const skill = await loadSkillFile(
        path.join(skillDirPath, SKILL_PROMPT_FILE),
        SkillLocation.Project
      );
      if (!skill) {
        continue;
      }
      if (sanitizeSkillName(skill.metadata.name) === skillName) {
        return true;
      }
    }

    return false;
  }

  private async copyLegacyArtifactIfMissing(params: {
    sourcePath: string;
    destinationPath: string;
    logicalPath: string;
  }): Promise<string[]> {
    if (!(await fileExists(params.sourcePath))) {
      return [];
    }

    const sourceStat = await fs.stat(params.sourcePath);
    if (sourceStat.isDirectory()) {
      return this.copyDirectoryContentsIfMissing(
        params.sourcePath,
        params.destinationPath,
        params.logicalPath
      );
    }

    const copied = await this.copyFileIfMissing(
      params.sourcePath,
      params.destinationPath
    );
    return copied ? [params.logicalPath] : [];
  }

  private async copyDirectoryContentsIfMissing(
    sourceDir: string,
    destinationDir: string,
    logicalDir: string
  ): Promise<string[]> {
    await fs.mkdir(destinationDir, { recursive: true });

    const copiedPaths: string[] = [];
    const entries = await fs.readdir(sourceDir, { withFileTypes: true });
    for (const entry of entries) {
      const sourcePath = path.join(sourceDir, entry.name);
      const destinationPath = path.join(destinationDir, entry.name);
      const logicalPath = path.join(logicalDir, entry.name);

      if (entry.isDirectory()) {
        copiedPaths.push(
          ...(await this.copyDirectoryContentsIfMissing(
            sourcePath,
            destinationPath,
            logicalPath
          ))
        );
        continue;
      }

      if (entry.isSymbolicLink()) {
        const stat = await fs.stat(sourcePath);
        if (stat.isDirectory()) {
          copiedPaths.push(
            ...(await this.copyDirectoryContentsIfMissing(
              sourcePath,
              destinationPath,
              logicalPath
            ))
          );
        } else if (await this.copyFileIfMissing(sourcePath, destinationPath)) {
          copiedPaths.push(logicalPath);
        }
        continue;
      }

      if (await this.copyFileIfMissing(sourcePath, destinationPath)) {
        copiedPaths.push(logicalPath);
      }
    }

    return copiedPaths;
  }

  private async copyFileIfMissing(
    sourcePath: string,
    destinationPath: string
  ): Promise<boolean> {
    if (await fileExists(destinationPath)) {
      return false;
    }

    await fs.mkdir(path.dirname(destinationPath), { recursive: true });
    await fs.copyFile(sourcePath, destinationPath);
    const sourceStat = await fs.stat(sourcePath);
    await fs.chmod(destinationPath, sourceStat.mode);
    return true;
  }

  // ============ state.json ============

  private get stateFilePath(): string {
    return path.join(this.missionDir, 'state.json');
  }

  /**
   * Read the mission state file
   */
  async readState(): Promise<MissionStateFile | null> {
    try {
      const content = await fs.readFile(this.stateFilePath, 'utf-8');
      return JSON.parse(content) as MissionStateFile;
    } catch (error) {
      this.handleReadStateError(error);
      return null;
    }
  }

  /** The state file as it is when called, read without yielding. */
  readStateSync(): MissionStateFile | null {
    try {
      const content = readFileSync(this.stateFilePath, 'utf-8');
      return JSON.parse(content) as MissionStateFile;
    } catch (error) {
      this.handleReadStateError(error);
      return null;
    }
  }

  private handleReadStateError(error: unknown): void {
    const errorCode = (error as NodeJS.ErrnoException).code;
    if (errorCode !== 'ENOENT') {
      logWarn('[MissionFileService] Failed to read state.json', {
        baseSessionId: this.baseSessionId,
        path: this.stateFilePath,
        cause: error,
      });
    }
  }

  async readStateOrThrow(): Promise<MissionStateFile | null> {
    const content = await fs.readFile(this.stateFilePath, 'utf-8');
    return JSON.parse(content) as MissionStateFile;
  }

  /**
   * Write the mission state file (system-managed only)
   */
  async writeState(state: MissionStateFile): Promise<void> {
    this.assertMayWrite();
    state.updatedAt = new Date().toISOString();
    // Synchronous, so no signal handler runs between the temporary file's
    // creation and its rename: `atomically` unlinks temporary files still in
    // flight when a signal arrives, and the process outlives some signals.
    writeFileAtomicSync(this.stateFilePath, JSON.stringify(state, null, 2));
    this.syncMissionMetadataToCloud();
  }

  /**
   * Create initial mission state
   */
  async createInitialState(
    workingDirectory: string,
    initialState: MissionState = MissionState.Initializing
  ): Promise<MissionStateFile> {
    const now = new Date().toISOString();
    const state: MissionStateFile = {
      missionId: `mis_${uuidv4().slice(0, 8)}`,
      state: initialState,
      workingDirectory,
      createdAt: now,
      updatedAt: now,
    };
    await this.writeState(state);
    return state;
  }

  async ensurePlanningState(workingDirectory: string): Promise<void> {
    await this.initializeMissionDir();
    const existingState = await this.readState();
    if (existingState) {
      // AwaitingInput covers two different missions: one interrupted before it
      // ever ran, and one whose orchestrator turn blocked on the user mid-run
      // (AskUser / permission prompt). Resuming the latter as Planning would
      // relabel a mission that already executed, and because completion only
      // runs from an orchestrator turn it would also strand a fully delivered
      // mission short of Completed.
      if (existingState.state === MissionState.AwaitingInput) {
        await this.updateState({
          state: (await this.hasMissionRunStarted())
            ? MissionState.OrchestratorTurn
            : MissionState.Planning,
        });
      }
      return;
    }
    await this.writeWorkingDirectory(workingDirectory);
    await this.createInitialState(workingDirectory, MissionState.Planning);
  }

  async hasMissionArtifacts(): Promise<boolean> {
    const markerChecks = await Promise.all(
      MISSION_ARTIFACT_MARKER_FILES.map((name) =>
        fileExists(path.join(this.missionDir, name))
      )
    );
    if (markerChecks.some(Boolean)) {
      return true;
    }

    if (!(await this.missionExists())) {
      return false;
    }

    const state = await this.readState();
    return (
      state === null ||
      (state.state !== MissionState.Planning &&
        state.state !== MissionState.AwaitingInput)
    );
  }

  /**
   * @returns true once a run has been started for this mission, i.e. it left
   * planning and dispatched workers at least once. Unlike the mission state,
   * this cannot be walked back by a later state transition.
   */
  async hasMissionRunStarted(): Promise<boolean> {
    try {
      const progressLog = await this.readProgressLogOrThrow();
      return progressLog.some(
        (entry) => entry.type === ProgressLogEntryType.MissionRunStarted
      );
    } catch {
      // readProgressLog() swallows a parse failure into an empty log, which
      // would make an executed mission look like it never ran and strand it in
      // planning. Scan line by line instead so one corrupt entry cannot hide
      // the marker.
      const raw = await this.readProgressLogRaw();
      return raw
        .split('\n')
        .filter((line) => line.trim())
        .some((line) => {
          try {
            const entry = JSON.parse(line) as ProgressLogEntry;
            return entry.type === ProgressLogEntryType.MissionRunStarted;
          } catch {
            return false;
          }
        });
    }
  }

  /**
   * Update mission state
   */
  async updateState(
    updates: Partial<Omit<MissionStateFile, 'missionId' | 'createdAt'>>
  ): Promise<MissionStateFile> {
    const current = await this.readState();
    if (!current) {
      throw new MetaError('Mission state not found for', {
        baseSessionId: this.baseSessionId,
      });
    }
    const updated = { ...current, ...updates };
    await this.writeState(updated);

    // Emit notification if state changed
    if (updates.state !== undefined) {
      agentEventBus.emit(AgentEvent.ProjectNotification, {
        notification: {
          type: SessionNotificationType.MISSION_STATE_CHANGED,
          state: updated.state,
          updatedAt: updated.updatedAt,
        },
      });
    }

    return updated;
  }

  // ============ features.json ============

  private get featuresFilePath(): string {
    return path.join(this.missionDir, 'features.json');
  }

  /**
   * Normalize a feature to ensure system-managed fields have defaults.
   *
   * `milestone` is canonicalised to a string at this read boundary so every
   * downstream comparison (`f.milestone === milestone`), template
   * interpolation, and the `z.string()`-typed MilestoneValidationTriggered
   * progress-log entry all see the same shape. The mission-artifact write
   * guard accepts numeric `milestone` by coercing only for validation (not
   * rewriting the on-disk content), so older files on disk can still contain
   * numbers — we normalise here so callers never have to care.
   */
  private static normalizeFeature(feature: Partial<Feature>): Feature {
    const rawMilestone = feature.milestone;
    const normalizedMilestone =
      typeof rawMilestone === 'number' || typeof rawMilestone === 'boolean'
        ? String(rawMilestone)
        : typeof rawMilestone === 'string'
          ? rawMilestone
          : undefined;

    return {
      id: feature.id || '',
      description: feature.description || '',
      skillName: feature.skillName || '',
      preconditions: Array.isArray(feature.preconditions)
        ? feature.preconditions
        : [],
      expectedBehavior: Array.isArray(feature.expectedBehavior)
        ? feature.expectedBehavior
        : typeof feature.expectedBehavior === 'string'
          ? [feature.expectedBehavior]
          : [],
      fulfills: Array.isArray(feature.fulfills)
        ? (feature.fulfills as string[])
        : undefined,
      milestone: normalizedMilestone,
      // System-managed fields with defaults
      status: feature.status || FeatureStatus.Pending,
      // Only non-blank strings name a worker session.
      workerSessionIds: Array.isArray(feature.workerSessionIds)
        ? feature.workerSessionIds.filter(
            (id): id is string => typeof id === 'string' && id.trim() !== ''
          )
        : [],
      currentWorkerSessionId: feature.currentWorkerSessionId ?? null,
      completedWorkerSessionId: feature.completedWorkerSessionId ?? null,
    };
  }

  /**
   * Read the features file
   */
  async readFeatures(): Promise<FeaturesFile | null> {
    try {
      const content = await fs.readFile(this.featuresFilePath, 'utf-8');
      return this.parseFeaturesContent(content);
    } catch (error) {
      this.handleReadFeaturesError(error);
      return null;
    }
  }

  readFeaturesSync(): FeaturesFile | null {
    try {
      const content = readFileSync(this.featuresFilePath, 'utf-8');
      return this.parseFeaturesContent(content);
    } catch (error) {
      this.handleReadFeaturesError(error);
      return null;
    }
  }

  private parseFeaturesContent(content: string): FeaturesFile | null {
    const parsed = JSON.parse(content) as
      | { features: Partial<Feature>[] }
      | Partial<Feature>[];
    // Handle both { features: [...] } wrapper and bare array formats
    const features = Array.isArray(parsed) ? parsed : parsed.features;
    if (!Array.isArray(features)) {
      logWarn('[MissionFileService] Invalid features.json schema', {
        baseSessionId: this.baseSessionId,
        path: this.featuresFilePath,
      });
      return null;
    }
    return {
      features: features.map((f) => MissionFileService.normalizeFeature(f)),
    };
  }

  private handleReadFeaturesError(error: unknown): void {
    const errorCode = (error as NodeJS.ErrnoException).code;
    if (errorCode !== 'ENOENT') {
      logWarn('[MissionFileService] Failed to read features.json', {
        baseSessionId: this.baseSessionId,
        path: this.featuresFilePath,
        cause: error,
      });
    }
  }

  async readFeaturesOrThrow(): Promise<FeaturesFile | null> {
    const content = await fs.readFile(this.featuresFilePath, 'utf-8');
    const parsed = JSON.parse(content) as
      | { features: Partial<Feature>[] }
      | Partial<Feature>[];
    const features = Array.isArray(parsed) ? parsed : parsed.features;
    if (!Array.isArray(features)) {
      throw new Error(
        'Invalid features.json: expected { "features": [...] } or a bare array'
      );
    }
    return {
      features: features.map((f) => MissionFileService.normalizeFeature(f)),
    };
  }

  /**
   * Write the features file
   */
  async writeFeatures(features: FeaturesFile): Promise<void> {
    this.assertMayWrite();
    // Synchronous for the reason given in writeState.
    writeFileAtomicSync(
      this.featuresFilePath,
      JSON.stringify(features, null, 2)
    );
    this.syncMissionMetadataToCloud();

    // Emit notification
    agentEventBus.emit(AgentEvent.ProjectNotification, {
      notification: {
        type: SessionNotificationType.MISSION_FEATURES_CHANGED,
        features: features.features,
      },
    });
  }

  /**
   * Get a specific feature by ID
   */
  async getFeature(featureId: string): Promise<Feature | null> {
    const featuresFile = await this.readFeatures();
    if (!featuresFile) return null;
    return featuresFile.features.find((f) => f.id === featureId) ?? null;
  }

  getFeatureForWorkerSessionSync(workerSessionId: string): Feature | null {
    const featuresFile = this.readFeaturesSync();
    if (!featuresFile) return null;
    return (
      featuresFile.features.find(
        (f) =>
          f.currentWorkerSessionId === workerSessionId ||
          (f.workerSessionIds ?? []).includes(workerSessionId)
      ) ?? null
    );
  }

  async getInProgressFeature(): Promise<Feature | null> {
    const featuresFile = await this.readFeatures();
    if (!featuresFile) return null;
    return (
      featuresFile.features.find(
        (f) => f.status === FeatureStatus.InProgress
      ) ?? null
    );
  }

  getInProgressFeatureSync(): Feature | null {
    const featuresFile = this.readFeaturesSync();
    if (!featuresFile) return null;
    return (
      featuresFile.features.find(
        (f) => f.status === FeatureStatus.InProgress
      ) ?? null
    );
  }

  /**
   * Update a specific feature
   */
  async updateFeature(
    featureId: string,
    updates: Partial<Feature>
  ): Promise<Feature | null> {
    const featuresFile = await this.readFeatures();
    if (!featuresFile) return null;

    const featureIndex = featuresFile.features.findIndex(
      (f) => f.id === featureId
    );
    if (featureIndex === -1) return null;

    featuresFile.features[featureIndex] = {
      ...featuresFile.features[featureIndex],
      ...updates,
    };
    await this.writeFeatures(featuresFile);
    return featuresFile.features[featureIndex];
  }

  /**
   * Get the next pending feature (first pending feature in array order)
   * Features are ordered by position in features.json (first = next to run)
   */
  async getNextPendingFeature(): Promise<Feature | null> {
    const featuresFile = await this.readFeatures();
    if (!featuresFile) return null;

    return (
      featuresFile.features.find((f) => f.status === FeatureStatus.Pending) ??
      null
    );
  }

  /**
   * Grant additional worker-attempt budget to any pending feature that has
   * exhausted its current budget. Called when the user resumes a mission that
   * was paused because a feature kept failing, so the feature is allowed to run
   * again instead of immediately re-pausing. Cancelled features are skipped
   * (only Pending features are considered). Returns the ids that were bumped.
   */
  async grantRetryBudgetForExhaustedFeatures(): Promise<string[]> {
    const [featuresFile, state] = await Promise.all([
      this.readFeatures(),
      this.readState(),
    ]);
    if (!featuresFile || !state) {
      return [];
    }

    const exhaustedPending = featuresFile.features.filter(
      (f) =>
        f.status === FeatureStatus.Pending &&
        getFeatureAttemptCount(f) >= getEffectiveMaxFeatureAttempts(f.id, state)
    );
    if (exhaustedPending.length === 0) {
      return [];
    }

    const bonus = { ...(state.featureRetryBudgetBonus ?? {}) };
    for (const feature of exhaustedPending) {
      bonus[feature.id] = (bonus[feature.id] ?? 0) + MAX_FEATURE_ATTEMPTS;
    }

    await this.updateState({ featureRetryBudgetBonus: bonus });

    return exhaustedPending.map((f) => f.id);
  }

  /**
   * Check if all features are completed
   */
  async areAllFeaturesCompleted(): Promise<boolean> {
    const featuresFile = await this.readFeatures();
    if (!featuresFile) return false;
    return featuresFile.features.every(
      (f) =>
        f.status === FeatureStatus.Completed ||
        f.status === FeatureStatus.Cancelled
    );
  }

  /**
   * Add a new feature to the end of features.json
   */
  async addFeature(feature: Feature): Promise<void> {
    const featuresFile = await this.readFeatures();
    if (!featuresFile) {
      await this.writeFeatures({ features: [feature] });
      return;
    }
    featuresFile.features.push(feature);
    await this.writeFeatures(featuresFile);
  }

  /**
   * Insert a feature at the top of features.json (index 0)
   * Used for urgent/blocking features that should run next
   */
  async insertFeatureAtTop(feature: Feature): Promise<void> {
    const featuresFile = await this.readFeatures();
    if (!featuresFile) {
      await this.writeFeatures({ features: [feature] });
      return;
    }
    featuresFile.features.unshift(feature);
    await this.writeFeatures(featuresFile);
  }

  /**
   * Move a feature to the bottom of features.json
   * Used when a feature is completed to keep completed features at the end
   */
  async moveFeatureToBottom(featureId: string): Promise<void> {
    const featuresFile = await this.readFeatures();
    if (!featuresFile) return;

    const featureIndex = featuresFile.features.findIndex(
      (f) => f.id === featureId
    );
    if (featureIndex === -1) return;

    const [feature] = featuresFile.features.splice(featureIndex, 1);
    featuresFile.features.push(feature);
    await this.writeFeatures(featuresFile);
  }

  /**
   * Move "stranded" completed/cancelled features to the bottom of features.json.
   *
   * The bottom of features.json typically has a contiguous block of done
   * (completed/cancelled) features, ordered earliest-to-latest. When the
   * orchestrator marks a feature as completed/cancelled outside the normal
   * worker flow, it may end up above active features ("stranded").
   *
   * This method:
   * 1. Identifies the existing done-tail (contiguous done block at the end).
   * 2. Finds stranded done features above the tail.
   * 3. Removes them and appends them after the existing tail, preserving
   *    their relative order.
   */
  async moveStrandedDoneFeaturesToBottom(): Promise<void> {
    const featuresFile = await this.readFeatures();
    if (!featuresFile || featuresFile.features.length === 0) return;

    const isDone = (f: Feature): boolean =>
      f.status === FeatureStatus.Completed ||
      f.status === FeatureStatus.Cancelled;

    const features = featuresFile.features;

    // Walk from the bottom to find the boundary of the existing done-tail
    let tailStart = features.length;
    while (tailStart > 0 && isDone(features[tailStart - 1])) {
      tailStart--;
    }

    // Everything above tailStart that is done is "stranded"
    const stranded: Feature[] = [];
    const remaining: Feature[] = [];
    for (let i = 0; i < tailStart; i++) {
      if (isDone(features[i])) {
        stranded.push(features[i]);
      } else {
        remaining.push(features[i]);
      }
    }

    if (stranded.length === 0) return;

    // Reconstruct: active features + existing done tail + newly appended stranded
    const doneTail = features.slice(tailStart);
    featuresFile.features = [...remaining, ...doneTail, ...stranded];
    await this.writeFeatures(featuresFile);
  }

  // ============ Milestone Methods ============

  /**
   * Get all features belonging to a specific milestone
   */
  async getMilestoneFeatures(milestone: string): Promise<Feature[]> {
    const featuresFile = await this.readFeatures();
    if (!featuresFile) return [];
    return featuresFile.features.filter((f) => f.milestone === milestone);
  }

  /**
   * Get all unique milestones in the mission
   */
  async getAllMilestones(): Promise<string[]> {
    const featuresFile = await this.readFeatures();
    if (!featuresFile) return [];
    const milestones = new Set<string>();
    for (const feature of featuresFile.features) {
      if (feature.milestone) {
        milestones.add(feature.milestone);
      }
    }
    return Array.from(milestones);
  }

  /**
   * Check if all implementation features in a milestone are completed.
   * Implementation features are those that are NOT validation workers.
   */
  async isMilestoneImplementationComplete(milestone: string): Promise<boolean> {
    const features = await this.getMilestoneFeatures(milestone);
    if (features.length === 0) return false;

    const implementationFeatures = features.filter(
      (feature) => !isMissionValidationFeature(feature.skillName)
    );

    if (implementationFeatures.length === 0) return false;

    return implementationFeatures.every(
      (f) =>
        f.status === FeatureStatus.Completed ||
        f.status === FeatureStatus.Cancelled
    );
  }

  /**
   * Check if validation-planner has already been triggered for a milestone.
   * Derived from progress_log.jsonl: a validation trigger entry already exists.
   */
  async hasValidationPlannerRun(milestone: string): Promise<boolean> {
    const progressLog = await this.readProgressLog();
    return progressLog.some(
      (entry) =>
        entry.type === ProgressLogEntryType.MilestoneValidationTriggered &&
        entry.milestone === milestone
    );
  }

  // ============ progress_log.jsonl ============

  private get progressLogPath(): string {
    return path.join(this.missionDir, 'progress_log.jsonl');
  }

  private static updateDerivedWorkerStatesFromProgressEntry(
    entry: ProgressLogEntry,
    derivedWorkerStates: Record<
      string,
      { startedAt: string; completedAt?: string; exitCode?: number }
    >,
    activeWorkerSessionId: string | undefined
  ): string | undefined {
    if (entry.type === ProgressLogEntryType.WorkerStarted) {
      const { workerSessionId, timestamp } = entry;

      if (activeWorkerSessionId) {
        const prev = derivedWorkerStates[activeWorkerSessionId];
        if (prev && !prev.completedAt) {
          derivedWorkerStates[activeWorkerSessionId] = {
            ...prev,
            completedAt: timestamp,
          };
        }
      }

      const existing = derivedWorkerStates[workerSessionId];
      derivedWorkerStates[workerSessionId] = {
        ...existing,
        startedAt:
          typeof existing?.startedAt === 'string'
            ? existing.startedAt
            : timestamp,
      };

      return workerSessionId;
    }

    if (entry.type === ProgressLogEntryType.WorkerCompleted) {
      const { workerSessionId, timestamp, exitCode } = entry;
      const existing = derivedWorkerStates[workerSessionId];
      derivedWorkerStates[workerSessionId] = {
        startedAt: existing?.startedAt ?? timestamp,
        completedAt: timestamp,
        exitCode,
      };

      return activeWorkerSessionId === workerSessionId
        ? undefined
        : activeWorkerSessionId;
    }

    if (entry.type === ProgressLogEntryType.WorkerFailed) {
      const { workerSessionId, timestamp, exitCode } = entry;
      if (workerSessionId) {
        const existing = derivedWorkerStates[workerSessionId];
        derivedWorkerStates[workerSessionId] = {
          startedAt: existing?.startedAt ?? timestamp,
          completedAt: timestamp,
          exitCode,
        };
        return activeWorkerSessionId === workerSessionId
          ? undefined
          : activeWorkerSessionId;
      }
    }

    return activeWorkerSessionId;
  }

  private async readProgressLogIncrementalOrThrow(): Promise<{
    progressLog: ProgressLogEntry[];
    derivedWorkerStates: Record<
      string,
      { startedAt: string; completedAt?: string; exitCode?: number }
    >;
  }> {
    let stat: { size: number; mtimeMs: number };
    try {
      const s = await fs.stat(this.progressLogPath);
      stat = { size: s.size, mtimeMs: s.mtimeMs };
    } catch (error) {
      const errorCode = (error as NodeJS.ErrnoException).code;
      if (errorCode === 'ENOENT') {
        this.progressLogCache = null;
        return { progressLog: [], derivedWorkerStates: {} };
      }
      throw error;
    }

    // Fast path: unchanged file
    if (
      this.progressLogCache &&
      this.progressLogCache.size === stat.size &&
      this.progressLogCache.mtimeMs === stat.mtimeMs
    ) {
      return {
        progressLog: this.progressLogCache.entries,
        derivedWorkerStates: this.progressLogCache.derivedWorkerStates,
      };
    }

    const cache = this.progressLogCache;
    const shouldReset =
      !cache ||
      stat.size < cache.offset ||
      (stat.size === cache.size && stat.mtimeMs !== cache.mtimeMs);

    if (shouldReset) {
      const content = await fs.readFile(this.progressLogPath, 'utf-8');
      const lines = content
        .trim()
        .split('\n')
        .filter((line) => line.trim());
      const entries = lines.map((line) => JSON.parse(line) as ProgressLogEntry);

      const derivedWorkerStates: Record<
        string,
        { startedAt: string; completedAt?: string; exitCode?: number }
      > = {};
      let activeWorkerSessionId: string | undefined;
      for (const entry of entries) {
        activeWorkerSessionId =
          MissionFileService.updateDerivedWorkerStatesFromProgressEntry(
            entry,
            derivedWorkerStates,
            activeWorkerSessionId
          );
      }

      this.progressLogCache = {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        offset: stat.size,
        remainder: '',
        entries,
        derivedWorkerStates,
        activeWorkerSessionId,
      };

      return { progressLog: entries, derivedWorkerStates };
    }

    // Incremental append-only update
    const handle = await fs.open(this.progressLogPath, 'r');
    try {
      const start = cache.offset;
      const length = stat.size - start;

      if (length <= 0) {
        this.progressLogCache = {
          ...cache,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          offset: stat.size,
        };
        return {
          progressLog: this.progressLogCache.entries,
          derivedWorkerStates: this.progressLogCache.derivedWorkerStates,
        };
      }

      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);

      const chunkText = buffer.toString('utf-8');
      const text = cache.remainder + chunkText;
      const parts = text.split('\n');
      const remainder = parts.pop() ?? '';
      const completeLines = parts.map((l) => l.trim()).filter(Boolean);

      const newEntries = completeLines.map(
        (line) => JSON.parse(line) as ProgressLogEntry
      );

      // IMPORTANT: Do not mutate cached arrays/objects in place.
      // Mission Control views rely on referential changes (useMemo deps) to
      // recompute derived UI state when new progress entries arrive.
      const entries = [...cache.entries, ...newEntries];
      const derivedWorkerStates = { ...cache.derivedWorkerStates };

      let activeWorkerSessionId = cache.activeWorkerSessionId;
      for (const entry of newEntries) {
        activeWorkerSessionId =
          MissionFileService.updateDerivedWorkerStatesFromProgressEntry(
            entry,
            derivedWorkerStates,
            activeWorkerSessionId
          );
      }

      this.progressLogCache = {
        ...cache,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        offset: stat.size,
        remainder,
        entries,
        derivedWorkerStates,
        activeWorkerSessionId,
      };

      return { progressLog: entries, derivedWorkerStates };
    } finally {
      await handle.close();
    }
  }

  /**
   * Read all progress log entries
   */
  async readProgressLog(): Promise<ProgressLogEntry[]> {
    try {
      const { progressLog } = await this.readProgressLogIncrementalOrThrow();
      return progressLog;
    } catch {
      return [];
    }
  }

  /**
   * Read all progress log entries, throwing on error (for detailed error handling)
   * Returns empty array if file doesn't exist, but throws on parse/permission errors
   */
  async readProgressLogOrThrow(): Promise<ProgressLogEntry[]> {
    const { progressLog } = await this.readProgressLogIncrementalOrThrow();
    return progressLog;
  }

  /**
   * Read progress log plus derived workerStates (cached + incrementally updated).
   */
  async readProgressLogWithDerivedWorkerStatesOrThrow(): Promise<{
    progressLog: ProgressLogEntry[];
    derivedWorkerStates: Record<
      string,
      { startedAt: string; completedAt?: string; exitCode?: number }
    >;
  }> {
    return this.readProgressLogIncrementalOrThrow();
  }

  /**
   * Read progress log as raw string (for agents to read)
   */
  async readProgressLogRaw(): Promise<string> {
    try {
      return await fs.readFile(this.progressLogPath, 'utf-8');
    } catch {
      return '';
    }
  }

  /**
   * Append an entry to the progress log (JSONL format)
   */
  async appendProgressLog(entry: ProgressLogEntry): Promise<void> {
    this.assertMayWrite();
    const entryWithTimestamp = {
      ...entry,
      timestamp: entry.timestamp || new Date().toISOString(),
    } as ProgressLogEntry;
    const logLine = `${JSON.stringify(entryWithTimestamp)}\n`;

    try {
      await fs.appendFile(this.progressLogPath, logLine);
    } catch {
      // If file doesn't exist, create it
      await fs.writeFile(this.progressLogPath, logLine);
    }
    this.syncMissionMetadataToCloud();

    // Emit full progress log notification
    const progressLog = await this.readProgressLog();
    agentEventBus.emit(AgentEvent.ProjectNotification, {
      notification: {
        type: SessionNotificationType.MISSION_PROGRESS_ENTRY,
        progressLog,
      },
    });

    // Emit specific worker notifications for easier desktop handling
    if (
      entryWithTimestamp.type === ProgressLogEntryType.WorkerStarted &&
      'workerSessionId' in entryWithTimestamp
    ) {
      agentEventBus.emit(AgentEvent.ProjectNotification, {
        notification: {
          type: SessionNotificationType.MISSION_WORKER_STARTED,
          workerSessionId: entryWithTimestamp.workerSessionId,
        },
      });
    } else if (
      entryWithTimestamp.type === ProgressLogEntryType.WorkerCompleted &&
      'workerSessionId' in entryWithTimestamp &&
      'exitCode' in entryWithTimestamp
    ) {
      agentEventBus.emit(AgentEvent.ProjectNotification, {
        notification: {
          type: SessionNotificationType.MISSION_WORKER_COMPLETED,
          workerSessionId: entryWithTimestamp.workerSessionId,
          exitCode: entryWithTimestamp.exitCode,
        },
      });
    }

    // Derive feature counts from features.json
    const featuresFile = await this.readFeatures();
    const allFeatures = featuresFile?.features ?? [];
    const totalFeatures = allFeatures.length;
    const completedFeatures = allFeatures.filter(
      (f) => f.status === FeatureStatus.Completed
    ).length;
    const missionProgressLabels = {
      ...(totalFeatures > 0
        ? { missionCompletedFeatures: completedFeatures }
        : {}),
      ...(totalFeatures > 0 ? { missionTotalFeatures: totalFeatures } : {}),
    };

    if (entryWithTimestamp.type === ProgressLogEntryType.MissionPaused) {
      Metrics.addToCounter(
        Metric.MISSION_PAUSED_COUNT,
        1,
        missionProgressLabels
      );
    }

    if (entryWithTimestamp.type === ProgressLogEntryType.MissionResumed) {
      Metrics.addToCounter(
        Metric.MISSION_RESUMED_COUNT,
        1,
        missionProgressLabels
      );
    }

    if (entryWithTimestamp.type === ProgressLogEntryType.WorkerFailed) {
      const failureReasonCode = getMissionFailureReasonCode(
        entryWithTimestamp.reason
      );
      const failureCategory =
        getMissionFailureCategoryFromReasonCode(failureReasonCode);
      Metrics.addToCounter(Metric.MISSION_WORKER_FAILED_COUNT, 1, {
        ...missionProgressLabels,
        missionFailureReason: failureReasonCode,
        missionFailureCategory: failureCategory,
        ...(entryWithTimestamp.workerSessionId
          ? { missionWorkerSessionId: entryWithTimestamp.workerSessionId }
          : {}),
      });
    }
  }

  /**
   * Get the session ID of an interrupted/paused worker.
   * Used to determine which worker to resume after orchestrator pause.
   * Returns null if no worker is currently paused/in-progress.
   *
   * Priority:
   * 1. Worker tracked by the in-progress feature
   * 2. Most recent WorkerPaused entry that hasn't completed/failed
   * 3. Most recent WorkerStarted that hasn't completed/failed (backward compat)
   */
  async getInterruptedWorkerSessionId(): Promise<string | null> {
    const inProgressFeature = await this.getInProgressFeature();
    const trackedWorkerSessionId =
      getWorkerSessionIdForFeature(inProgressFeature);
    if (trackedWorkerSessionId) {
      return trackedWorkerSessionId;
    }

    const progressLog = await this.readProgressLog();

    // Type guards for entry types with workerSessionId
    const isWorkerCompletedEntry = (
      entry: ProgressLogEntry
    ): entry is WorkerCompletedEntry =>
      entry.type === ProgressLogEntryType.WorkerCompleted;

    const isWorkerFailedEntry = (
      entry: ProgressLogEntry
    ): entry is WorkerFailedEntry =>
      entry.type === ProgressLogEntryType.WorkerFailed;

    const isWorkerPausedEntry = (
      entry: ProgressLogEntry
    ): entry is WorkerPausedEntry =>
      entry.type === ProgressLogEntryType.WorkerPaused;

    const isWorkerStartedEntry = (
      entry: ProgressLogEntry
    ): entry is WorkerStartedEntry =>
      entry.type === ProgressLogEntryType.WorkerStarted;

    // Track workers that have completed or failed
    const completedWorkers = new Set<string>();

    progressLog.forEach((entry) => {
      if (isWorkerCompletedEntry(entry) && entry.workerSessionId) {
        completedWorkers.add(entry.workerSessionId);
      } else if (isWorkerFailedEntry(entry) && entry.workerSessionId) {
        completedWorkers.add(entry.workerSessionId);
      }
    });

    // Find most recent paused worker that hasn't completed
    const pausedEntry = progressLog.findLast(
      (entry): entry is WorkerPausedEntry =>
        isWorkerPausedEntry(entry) &&
        Boolean(entry.workerSessionId) &&
        !completedWorkers.has(entry.workerSessionId)
    );

    if (pausedEntry) {
      return pausedEntry.workerSessionId;
    }

    // Fallback: find most recent started worker that hasn't completed/failed
    // (for backward compatibility with missions paused before WorkerPaused was added)
    const startedEntry = progressLog.findLast(
      (entry): entry is WorkerStartedEntry =>
        isWorkerStartedEntry(entry) &&
        Boolean(entry.workerSessionId) &&
        !completedWorkers.has(entry.workerSessionId)
    );

    if (startedEntry) {
      return startedEntry.workerSessionId;
    }

    return null;
  }

  // ============ handoffs.jsonl ============

  private get handoffsPath(): string {
    return path.join(this.missionDir, 'handoffs.jsonl');
  }

  /**
   * Append a handoff entry to handoffs.jsonl (searchable with jq)
   */
  async appendHandoff(entry: {
    workerSessionId: string;
    featureId: string;
    milestone?: string;
    commitId?: string;
    repoPath?: string;
    handoffFile?: string;
    handoff: Handoff;
  }): Promise<void> {
    this.assertMayWrite();
    const entryWithTimestamp = {
      ...entry,
      timestamp: new Date().toISOString(),
    };
    const logLine = `${JSON.stringify(entryWithTimestamp)}\n`;

    try {
      await fs.appendFile(this.handoffsPath, logLine);
    } catch {
      await fs.writeFile(this.handoffsPath, logLine);
    }
  }

  /**
   * Read all handoff entries from handoffs.jsonl
   */
  async readHandoffs(): Promise<HandoffEntry[]> {
    try {
      const content = await fs.readFile(this.handoffsPath, 'utf-8');
      const lines = content.trim().split('\n').filter(Boolean);
      return lines.map((line) => HandoffEntrySchema.parse(JSON.parse(line)));
    } catch {
      return [];
    }
  }

  async ensureWorkerHandoffJson(params: {
    timestamp: string;
    workerSessionId: string;
    featureId: string;
    milestone?: string;
    commitId?: string;
    repoPath?: string;
    successState?: string;
    returnToOrchestrator?: boolean;
    handoff: Handoff;
    preferredFilePath?: string;
  }): Promise<string> {
    this.assertMayWrite();
    // Store per-worker handoffs inside the mission directory so they travel with mission state.
    const dir = path.join(this.missionDir, 'handoffs');
    await fs.mkdir(dir, { recursive: true });

    const defaultFileName = `${isoToFilename(params.timestamp)}__${sanitizeFilenameSegment(params.featureId)}__${sanitizeFilenameSegment(params.workerSessionId)}.json`;
    const preferred = params.preferredFilePath;
    const filePath =
      preferred &&
      path.isAbsolute(preferred) &&
      path.normalize(preferred).startsWith(`${dir}${path.sep}`)
        ? preferred
        : path.join(dir, defaultFileName);

    if (await fileExists(filePath)) {
      return filePath;
    }

    const payload = {
      timestamp: params.timestamp,
      workerSessionId: params.workerSessionId,
      featureId: params.featureId,
      milestone: params.milestone,
      commitId: params.commitId,
      repoPath: params.repoPath,
      successState: params.successState,
      returnToOrchestrator: params.returnToOrchestrator,
      handoff: params.handoff,
    };

    await fs.writeFile(
      filePath,
      `${JSON.stringify(payload, null, 2)}\n`,
      'utf-8'
    );
    return filePath;
  }

  /**
   * Get the handoff directory path
   */
  private get handoffsDirPath(): string {
    return path.join(this.missionDir, 'handoffs');
  }

  /**
   * Read a worker's handoff from the correct source.
   *
   * Priority order:
   * 1. Per-worker JSON file in {missionDir}/handoffs/ (preferred, newer format)
   * 2. WorkerCompleted entry in progress_log.jsonl (always written)
   *
   * @param workerSessionId The worker session ID to find the handoff for
   * @returns The handoff if found, null otherwise
   */
  async readWorkerHandoff(workerSessionId: string): Promise<Handoff | null> {
    // First try to find per-worker JSON file in handoffs/ directory
    try {
      const handoffsDir = this.handoffsDirPath;
      const files = await fs.readdir(handoffsDir);

      // Find all files containing the workerSessionId (filename includes the session ID)
      // Filenames are formatted as: {timestamp}__{featureId}__{workerSessionId}.json
      // where timestamp is ISO formatted (e.g., 2026-01-27T12-34-56-789Z)
      // Sort descending to get most recent first (deterministic selection)
      const matchingFiles = files
        .filter(
          (file) => file.endsWith('.json') && file.includes(workerSessionId)
        )
        .sort((a, b) => b.localeCompare(a)); // Descending order - most recent first

      const matchingFile = matchingFiles[0];

      if (matchingFile) {
        const filePath = path.join(handoffsDir, matchingFile);
        const content = await fs.readFile(filePath, 'utf-8');
        const parsed = JSON.parse(content) as {
          workerSessionId: string;
          handoff: Handoff;
        };
        if (parsed.workerSessionId === workerSessionId && parsed.handoff) {
          return parsed.handoff;
        }
      }
    } catch {
      // Directory doesn't exist or can't be read - continue to fallback
    }

    // Fall back to extracting from progress_log.jsonl
    try {
      const progressLog = await this.readProgressLog();
      // Find the WorkerCompleted entry for this worker (most recent if multiple)
      const completedEntries = progressLog.filter(
        (entry): entry is ProgressLogEntry & { handoff?: Handoff } =>
          entry.type === ProgressLogEntryType.WorkerCompleted &&
          'workerSessionId' in entry &&
          entry.workerSessionId === workerSessionId
      );

      // Return the most recent handoff (last entry)
      const lastEntry = completedEntries[completedEntries.length - 1];
      if (lastEntry?.handoff) {
        return lastEntry.handoff;
      }
    } catch {
      // Progress log doesn't exist or can't be read
    }

    return null;
  }

  // ============ worker-transcripts.jsonl ============

  private get transcriptsPath(): string {
    return path.join(this.missionDir, 'worker-transcripts.jsonl');
  }

  /**
   * Append a transcript skeleton entry to worker-transcripts.jsonl
   * Used by scrutiny validator to verify worker claims against actual tool usage
   */
  async appendTranscriptSkeleton(entry: {
    workerSessionId: string;
    featureId: string;
    milestone?: string;
    skeleton: string;
  }): Promise<void> {
    this.assertMayWrite();
    const entryWithTimestamp = {
      ...entry,
      timestamp: new Date().toISOString(),
    };
    const logLine = `${JSON.stringify(entryWithTimestamp)}\n`;

    try {
      await fs.appendFile(this.transcriptsPath, logLine);
    } catch {
      await fs.writeFile(this.transcriptsPath, logLine);
    }
  }

  // ============ AGENTS.md ============

  private get agentsMdPath(): string {
    return path.join(this.missionDir, 'AGENTS.md');
  }

  /**
   * Read the mission AGENTS.md
   */
  async readAgentsMd(): Promise<string | null> {
    try {
      return await fs.readFile(this.agentsMdPath, 'utf-8');
    } catch {
      return null;
    }
  }

  /**
   * Write the mission AGENTS.md
   */
  async writeAgentsMd(content: string): Promise<void> {
    this.assertMayWrite();
    await fs.writeFile(this.agentsMdPath, content);
  }

  // ============ mission.md ============

  private get missionMdPath(): string {
    return path.join(this.missionDir, 'mission.md');
  }

  /**
   * Read the mission file (accepted proposal)
   */
  async readMissionMd(): Promise<string | null> {
    try {
      return await fs.readFile(this.missionMdPath, 'utf-8');
    } catch {
      return null;
    }
  }

  /**
   * Read the mission title from mission.md.
   */
  async readMissionTitle(): Promise<string | null> {
    const missionMd = await this.readMissionMd();
    return extractMissionTitleFromMarkdown(missionMd);
  }

  /**
   * Write the mission file (accepted proposal)
   */
  async writeMissionMd(title: string, content: string): Promise<void> {
    this.assertMayWrite();
    const fullContent = `# ${title}\n\n${content}`;
    await fs.writeFile(this.missionMdPath, fullContent);
    this.syncMissionMetadataToCloud();
  }

  // ============ Working Directory ============

  private get workingDirectoryPath(): string {
    return path.join(this.missionDir, 'working_directory.txt');
  }

  /**
   * Store the working directory for this mission
   */
  async writeWorkingDirectory(workingDirectory: string): Promise<void> {
    this.assertMayWrite();
    await fs.writeFile(this.workingDirectoryPath, workingDirectory, 'utf-8');
    this.syncMissionMetadataToCloud();
  }

  /**
   * Read the stored working directory for this mission
   */
  async readWorkingDirectory(): Promise<string | null> {
    try {
      const content = await fs.readFile(this.workingDirectoryPath, 'utf-8');
      return content.trim();
    } catch {
      return null;
    }
  }

  // ============ model-settings.json ============

  private get modelSettingsPath(): string {
    return path.join(this.missionDir, 'model-settings.json');
  }

  /**
   * Read mission-specific model settings.
   * Returns null if file doesn't exist or is invalid JSON.
   */
  async readModelSettings(): Promise<MissionModelSettings | null> {
    return this.readModelSettingsSync();
  }

  private readModelSettingsSync(): MissionModelSettings | null {
    try {
      const content = readFileSync(this.modelSettingsPath, 'utf-8');
      return JSON.parse(content) as MissionModelSettings;
    } catch (error) {
      const errorCode = (error as NodeJS.ErrnoException).code;
      // ENOENT is expected for missions without custom model settings
      if (errorCode !== 'ENOENT') {
        logWarn('[MissionFileService] Failed to read model-settings.json', {
          baseSessionId: this.baseSessionId,
          path: this.modelSettingsPath,
          cause: error,
        });
      }
      return null;
    }
  }

  async readEffectiveModelSettings(): Promise<MissionModelSettings> {
    const missionSettings = await this.readModelSettings();
    const globalSettings = getSettingsService().getMissionModelSettings();

    return {
      workerModel: missionSettings?.workerModel ?? globalSettings.workerModel,
      workerReasoningEffort:
        missionSettings?.workerReasoningEffort ??
        globalSettings.workerReasoningEffort,
      validationWorkerModel:
        missionSettings?.validationWorkerModel ??
        globalSettings.validationWorkerModel,
      validationWorkerReasoningEffort:
        missionSettings?.validationWorkerReasoningEffort ??
        globalSettings.validationWorkerReasoningEffort,
      skipScrutiny:
        missionSettings?.skipScrutiny ?? globalSettings.skipScrutiny,
      skipUserTesting:
        missionSettings?.skipUserTesting ?? globalSettings.skipUserTesting,
    };
  }

  /**
   * Write mission-specific model settings.
   * Merges with existing settings if the file already exists.
   */
  async writeModelSettings(
    settings: Partial<MissionModelSettings>
  ): Promise<void> {
    this.assertMayWrite();
    // Read, merge and replace with no await between them, so a second call
    // cannot merge into settings this one is about to replace.
    const existing = this.readModelSettingsSync() ?? {};
    const merged: MissionModelSettings = { ...existing, ...settings };

    writeFileAtomicSync(
      this.modelSettingsPath,
      JSON.stringify(merged, null, 2)
    );

    logInfo('[MissionFileService] Wrote mission model settings', {
      baseSessionId: this.baseSessionId,
      workerModel: merged.workerModel,
      validationWorkerModel: merged.validationWorkerModel,
    });
  }

  // ============ standard-models-to-restore.json ============

  private get standardModelsToRestorePath(): string {
    return path.join(this.missionDir, 'standard-models-to-restore.json');
  }

  async readStandardModelsToRestore(): Promise<
    MissionStandardModelsToRestore | undefined
  > {
    let content: string;
    try {
      content = await fs.readFile(this.standardModelsToRestorePath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logWarn(
          '[MissionFileService] Failed to read standard-models-to-restore.json',
          { baseSessionId: this.baseSessionId, cause: error }
        );
      }
      return undefined;
    }
    try {
      const parsed = MissionStandardModelsToRestoreSchema.safeParse(
        JSON.parse(content)
      );
      if (!parsed.success) {
        logWarn(
          '[MissionFileService] Invalid standard-models-to-restore.json; skipping Standard restore',
          { baseSessionId: this.baseSessionId, cause: parsed.error }
        );
        return undefined;
      }
      return parsed.data;
    } catch (error) {
      logWarn(
        '[MissionFileService] Malformed standard-models-to-restore.json',
        { baseSessionId: this.baseSessionId, cause: error }
      );
      return undefined;
    }
  }

  async writeStandardModelsToRestore(
    record: MissionStandardModelsToRestore
  ): Promise<void> {
    this.assertMayWrite();
    await fs.writeFile(
      this.standardModelsToRestorePath,
      JSON.stringify(record, null, 2),
      'utf-8'
    );
  }

  async clearStandardModelsToRestore(): Promise<void> {
    this.assertMayWrite();
    await fs.rm(this.standardModelsToRestorePath, { force: true });
  }

  /**
   * Drops the given slots from the restore record after an explicit user
   * change, removing the record once no slot is left to restore.
   */
  async releaseStandardModelsToRestore(
    slots: ReadonlyArray<'worker' | 'validator'>
  ): Promise<void> {
    const record = await this.readStandardModelsToRestore();
    if (!record) return;
    const restore = { ...record.restore };
    if (slots.includes('worker')) {
      delete restore.workerModel;
      delete restore.workerReasoningEffort;
    }
    if (slots.includes('validator')) {
      delete restore.validationWorkerModel;
      delete restore.validationWorkerReasoningEffort;
    }
    if (
      restore.workerModel === undefined &&
      restore.validationWorkerModel === undefined
    ) {
      await this.clearStandardModelsToRestore();
      return;
    }
    await this.writeStandardModelsToRestore({ ...record, restore });
  }

  // ============ runtime-custom-models.json ============

  private get runtimeCustomModelsPath(): string {
    return path.join(this.missionDir, MISSION_RUNTIME_CUSTOM_MODELS_FILENAME);
  }

  getRuntimeCustomModelsPath(): string {
    return this.runtimeCustomModelsPath;
  }

  async writeRuntimeCustomModels(
    customModels: CustomModel[],
    auxiliaryModels: Parameters<typeof toRuntimeCustomModelsSnapshot>[1] = []
  ): Promise<string> {
    this.assertMayWrite();
    await this.initializeMissionDir();

    const { settings, omitted } = toRuntimeCustomModelsSnapshot(
      customModels,
      auxiliaryModels
    );
    if (omitted > 0) {
      logWarn(
        '[MissionFileService] Left custom models with withheld credentials out of the runtime overlay',
        { baseSessionId: this.baseSessionId, count: omitted }
      );
    }
    await fs.writeFile(
      this.runtimeCustomModelsPath,
      JSON.stringify(settings, null, 2),
      'utf-8'
    );
    await setSecureFilePermissions(this.runtimeCustomModelsPath);

    logInfo('[MissionFileService] Wrote runtime custom models', {
      baseSessionId: this.baseSessionId,
      count: customModels.length - omitted,
      path: this.runtimeCustomModelsPath,
    });

    return this.runtimeCustomModelsPath;
  }

  // ============ Utility methods ============

  /**
   * Get all mission file paths
   */
  getFilePaths(): {
    state: string;
    features: string;
    progressLog: string;
    agentsMd: string;
    missionMd: string;
    workingDirectory: string;
    modelSettings: string;
    handoffsDir: string;
    transcripts: string;
  } {
    return {
      state: this.stateFilePath,
      features: this.featuresFilePath,
      progressLog: this.progressLogPath,
      agentsMd: this.agentsMdPath,
      missionMd: this.missionMdPath,
      workingDirectory: this.workingDirectoryPath,
      modelSettings: this.modelSettingsPath,
      handoffsDir: this.handoffsDirPath,
      transcripts: this.transcriptsPath,
    };
  }
}

type MissionFileServiceEntry = {
  service: MissionFileService;
  owners: number;
};

// Borrowed lookups are retained briefly for cache reuse, but cannot grow this
// process-wide cache without bound. Explicit owners pin an entry until release.
const MAX_UNOWNED_MISSION_FILE_SERVICES = 100;
const missionFileServices = new Map<string, MissionFileServiceEntry>();
let missionMetadataSyncShutdownHookRegistered = false;

function flushPendingMissionMetadataAfterEviction(
  pendingSync: PendingMissionMetadataSync
): Promise<void> {
  const { baseSessionId } = pendingSync;
  return runOutsideAgentRuntimeScope(() =>
    enqueuePendingMissionMetadata(pendingSync).then(
      () => undefined,
      (error) => {
        logWarn(
          '[MissionFileService] Failed to flush metadata while releasing service',
          { cause: error, baseSessionId }
        );
      }
    )
  );
}

function enqueueMissionMetadataSync(service: MissionFileService): void {
  const pendingSync = service.takePendingMissionMetadataSync();
  if (!pendingSync) return;
  void flushPendingMissionMetadataAfterEviction(pendingSync);
}

function evictExcessUnownedMissionFileServices(): void {
  let unownedCount = 0;
  for (const entry of missionFileServices.values()) {
    if (entry.owners === 0) {
      unownedCount += 1;
    }
  }

  for (const [baseSessionId, entry] of missionFileServices) {
    if (unownedCount <= MAX_UNOWNED_MISSION_FILE_SERVICES) {
      return;
    }
    if (entry.owners !== 0) {
      continue;
    }
    missionFileServices.delete(baseSessionId);
    unownedCount -= 1;
    enqueueMissionMetadataSync(entry.service);
  }
}

function getOrCreateMissionFileServiceEntry(
  baseSessionId: string
): MissionFileServiceEntry {
  const existing = missionFileServices.get(baseSessionId);
  if (existing) {
    // Map insertion order doubles as the borrowed-entry LRU order.
    missionFileServices.delete(baseSessionId);
    missionFileServices.set(baseSessionId, existing);
    return existing;
  }

  const entry = {
    service: new MissionFileService(baseSessionId),
    owners: 0,
  };
  missionFileServices.set(baseSessionId, entry);
  evictExcessUnownedMissionFileServices();
  return entry;
}

async function drainMissionMetadataSyncQueue(): Promise<void> {
  while (
    missionMetadataSyncQueue.size > 0 ||
    activeMissionMetadataSyncs.size > 0
  ) {
    pumpMissionMetadataSyncQueue();
    await Promise.allSettled([...activeMissionMetadataSyncs.values()]);
  }
  evictExcessUnownedMissionFileServices();
}

export function drainMissionFileServices(): Promise<void> {
  try {
    for (const [baseSessionId, entry] of missionFileServices) {
      if (entry.owners === 0) {
        missionFileServices.delete(baseSessionId);
      }
      enqueueMissionMetadataSync(entry.service);
    }
    return runOutsideAgentRuntimeScope(drainMissionMetadataSyncQueue);
  } catch (error) {
    return Promise.reject(error);
  }
}

function registerMissionMetadataSyncShutdownHook(): void {
  if (missionMetadataSyncShutdownHookRegistered) {
    return;
  }
  missionMetadataSyncShutdownHookRegistered = true;

  getShutdownCoordinator().registerHook(
    MISSION_METADATA_SYNC_SHUTDOWN_HOOK_NAME,
    drainMissionFileServices,
    {
      // Flush pending mission metadata before the general CloudSyncService hook
      // drains tracked requests.
      priority: SHUTDOWN_HOOK_PRIORITY.Default - 1,
    }
  );
}

/**
 * Get or create a MissionFileService for a given session
 */
export function getMissionFileService(
  baseSessionId: string
): MissionFileService {
  registerMissionMetadataSyncShutdownHook();
  return getOrCreateMissionFileServiceEntry(baseSessionId).service;
}

/**
 * Retain a shared mission file service until the returned owner is released.
 * Final release removes the service from the process cache before awaiting any
 * pending cloud I/O, so reopening cannot observe stale in-memory state.
 */
export function acquireMissionFileService(baseSessionId: string) {
  registerMissionMetadataSyncShutdownHook();
  const entry = getOrCreateMissionFileServiceEntry(baseSessionId);
  entry.owners += 1;
  let released = false;

  return {
    service: entry.service,
    release: () => {
      try {
        if (released) {
          return Promise.resolve();
        }
        released = true;

        const current = missionFileServices.get(baseSessionId);
        if (current !== entry) {
          return Promise.resolve();
        }
        entry.owners -= 1;
        if (entry.owners > 0) {
          return Promise.resolve();
        }
        missionFileServices.delete(baseSessionId);
        const pendingSync = entry.service.takePendingMissionMetadataSync();
        return pendingSync
          ? flushPendingMissionMetadataAfterEviction(pendingSync)
          : Promise.resolve();
      } catch (error) {
        return Promise.reject(error);
      }
    },
  };
}
