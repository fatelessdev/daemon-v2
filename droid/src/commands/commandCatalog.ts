import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import path from 'path';

import { logException, logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import {
  getCommandCatalogCachePath,
  getCommandCatalogStartupMetadataPath,
  invalidateCommandCatalogCacheRead,
  readCommandCatalogCache,
  readCommandCatalogStartupMetadata,
  serializeCommandCatalogStartupMetadata,
} from '@/commands/commandCatalogCache';
import { COMMAND_CATALOG_CACHE_VERSION } from '@/commands/commandCatalogCache/schema';
import {
  getSlashCommandCatalogSnapshot as getCatalogSnapshot,
  publishSlashCommandCatalogSnapshot as publish,
} from '@/commands/commandCatalogSnapshot';
import { SlashCommandSource } from '@/commands/enums';
import { extractSlashCommandName } from '@/commands/parseCommandText';
import {
  commandRegistry,
  resolveSlashCommandSourceLayers,
} from '@/commands/registry';
import type {
  SlashCommandCatalogSnapshot,
  SlashCommandPresentation,
} from '@/commands/types';
import {
  bindAgentRuntimeScope,
  getAgentScopedService,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';

const MAX_RECENT_COMMAND_CATALOGS = 8;

let persistenceGeneration = 0;
const latestPersistenceGenerationByPath = new Map<string, number>();
const lastPersistedPayloadByPath = new Map<string, string>();
const lastPersistedStartupMetadataByPath = new Map<string, string>();
const activePersistenceGenerationsByPath = new Map<
  string,
  Map<string, number>
>();
const persistenceCommitByPath = new Map<string, Promise<void>>();

// Persistence generations serialize writes only within this process. The
// cross-process cache remains last-writer-wins by design: it is presentation
// only, schema-validated on read, and self-heals on the next discovery pass.
function rememberRecentPayload(
  payloads: Map<string, string>,
  cachePath: string,
  payload: string
): void {
  payloads.delete(cachePath);
  payloads.set(cachePath, payload);
  while (payloads.size > MAX_RECENT_COMMAND_CATALOGS) {
    const oldestPath = payloads.keys().next().value;
    if (oldestPath === undefined) break;
    payloads.delete(oldestPath);
  }
}

type SourceLayeredSlashCommandPresentation = SlashCommandPresentation & {
  source: SlashCommandSource;
};

function toPresentation({
  source,
  command,
}: ReturnType<
  typeof commandRegistry.getSourceCommands
>[number]): SourceLayeredSlashCommandPresentation {
  return {
    source,
    name: command.name,
    description: command.description,
    ...(command.suggestionKind !== undefined
      ? { suggestionKind: command.suggestionKind }
      : {}),
    ...(command.menuGroup !== undefined
      ? { menuGroup: command.menuGroup }
      : {}),
  };
}

function getBuiltinPresentations(): SourceLayeredSlashCommandPresentation[] {
  const presentations: SourceLayeredSlashCommandPresentation[] = [];
  for (const command of commandRegistry.getSourceCommands(
    SlashCommandSource.Builtin
  )) {
    const presentation = toPresentation(command);
    if (presentation.suggestionKind === 'internal-menu') {
      presentations.push(presentation);
    }
  }
  return presentations;
}

function getRegistryPresentationLayers(): SourceLayeredSlashCommandPresentation[] {
  return [
    SlashCommandSource.Builtin,
    SlashCommandSource.Custom,
    SlashCommandSource.Skill,
  ].flatMap((source) =>
    commandRegistry.getSourceCommands(source).map(toPresentation)
  );
}

function resolvePresentations(
  commands: readonly SourceLayeredSlashCommandPresentation[]
): SlashCommandPresentation[] {
  return resolveSlashCommandSourceLayers(
    [
      SlashCommandSource.Builtin,
      SlashCommandSource.Custom,
      SlashCommandSource.Skill,
    ].map((source) => ({
      source,
      commands: commands.filter((command) => command.source === source),
    })),
    (command) => command.name
  ).map(({ command: { source: _source, ...command } }) => command);
}

function withCurrentBuiltins(
  commands: readonly SourceLayeredSlashCommandPresentation[]
): SourceLayeredSlashCommandPresentation[] {
  return [
    ...getBuiltinPresentations(),
    ...commands.filter(
      (command) => command.source !== SlashCommandSource.Builtin
    ),
  ];
}

/**
 * `refresh` rebuilds the executable commands; `join` republishes the generation
 * the executable owner already started for a settings change.
 */
type DiscoveryMode = 'join' | 'refresh';

interface CommandCatalogState {
  activeCwd: string;
  generation: number;
  presentationLayers: SourceLayeredSlashCommandPresentation[];
  readinessPromise: Promise<void> | undefined;
  queuedDiscovery: DiscoveryMode | null;
  invalidationFollower: (() => void) | null;
}
function createCommandCatalogState(): CommandCatalogState {
  return {
    activeCwd: getAgentWorkingDirectory(),
    generation: 0,
    presentationLayers: getBuiltinPresentations(),
    readinessPromise: undefined,
    queuedDiscovery: null,
    invalidationFollower: null,
  };
}

function queueDiscovery(state: CommandCatalogState, mode: DiscoveryMode): void {
  state.queuedDiscovery =
    state.queuedDiscovery === 'refresh' ? 'refresh' : mode;
}
const sharedCommandCatalogState = createCommandCatalogState();
const commandCatalogStateDescriptor = createAgentServiceDescriptor({
  name: 'CommandCatalogState',
  lifecycle: 'cwd',
  create: createCommandCatalogState,
});
function getCommandCatalogState(): CommandCatalogState {
  return (
    getAgentScopedService(commandCatalogStateDescriptor) ??
    sharedCommandCatalogState
  );
}

function toUnconfirmedStatus(
  status: SlashCommandCatalogSnapshot['status']
): Exclude<SlashCommandCatalogSnapshot['status'], 'ready'> {
  return status === 'ready' ? 'stale' : status;
}

const initialState = getCommandCatalogState();
publish({
  commands: resolvePresentations(initialState.presentationLayers),
  skillsCount: getCatalogSnapshot().skillsCount,
  status: 'pending',
});

async function unlinkCatalogFile(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      logWarn('[Commands] Failed to remove stale catalog file', {
        cause: error,
      });
    }
  }
}

async function pruneCatalogCacheDirectory(
  cacheDirectory: string,
  retainedPath: string
): Promise<void> {
  const entries = await fs.readdir(cacheDirectory, { withFileTypes: true });
  const cachePaths: string[] = [];
  for (const entry of entries) {
    if (
      entry.isFile() &&
      entry.name.endsWith('.json') &&
      !entry.name.endsWith('.startup.json')
    ) {
      cachePaths.push(path.join(cacheDirectory, entry.name));
    }
  }
  if (cachePaths.length <= MAX_RECENT_COMMAND_CATALOGS) return;

  const cachesByRecency = await Promise.all(
    cachePaths.map(async (cachePath) => {
      try {
        return {
          cachePath,
          mtimeMs: (await fs.stat(cachePath)).mtimeMs,
        };
      } catch {
        return null;
      }
    })
  );
  const existingCachesByRecency = cachesByRecency.filter(
    (
      cache
    ): cache is {
      cachePath: string;
      mtimeMs: number;
    } => cache !== null
  );
  existingCachesByRecency.sort(
    (left, right) =>
      Number(right.cachePath === retainedPath) -
        Number(left.cachePath === retainedPath) ||
      right.mtimeMs - left.mtimeMs ||
      left.cachePath.localeCompare(right.cachePath)
  );

  await Promise.all(
    existingCachesByRecency
      .slice(MAX_RECENT_COMMAND_CATALOGS)
      .flatMap(({ cachePath }) => [
        unlinkCatalogFile(cachePath),
        unlinkCatalogFile(cachePath.replace(/\.json$/, '.startup.json')),
      ])
  );
}

async function commitCatalogCache(
  cwd: string,
  cachePath: string,
  tempPath: string,
  payload: string,
  startupMetadataPath: string,
  startupMetadataTempPath: string,
  startupMetadataPayload: string,
  targetGeneration: number
): Promise<void> {
  const previousCommit =
    persistenceCommitByPath.get(cachePath) ?? Promise.resolve();
  const commit = previousCommit.then(async () => {
    if (latestPersistenceGenerationByPath.get(cachePath) !== targetGeneration) {
      await Promise.all([
        unlinkCatalogFile(tempPath),
        unlinkCatalogFile(startupMetadataTempPath),
      ]);
      return;
    }
    await fs.rename(tempPath, cachePath);
    invalidateCommandCatalogCacheRead(cwd);
    try {
      await fs.rename(startupMetadataTempPath, startupMetadataPath);
    } catch (error) {
      await unlinkCatalogFile(startupMetadataPath);
      throw error;
    }
    rememberRecentPayload(lastPersistedPayloadByPath, cachePath, payload);
    rememberRecentPayload(
      lastPersistedStartupMetadataByPath,
      startupMetadataPath,
      startupMetadataPayload
    );
    await pruneCatalogCacheDirectory(path.dirname(cachePath), cachePath);
  });
  const settledCommit = commit.catch(async (error) => {
    logWarn('[Commands] Failed to commit slash command catalog', {
      cause: error,
    });
    await Promise.all([
      unlinkCatalogFile(tempPath),
      unlinkCatalogFile(startupMetadataTempPath),
    ]);
  });
  persistenceCommitByPath.set(cachePath, settledCommit);
  try {
    await settledCommit;
  } finally {
    if (persistenceCommitByPath.get(cachePath) === settledCommit) {
      persistenceCommitByPath.delete(cachePath);
    }
  }
}

function serializeCatalogCache(
  cwd: string,
  skillsCount: number,
  commands: SourceLayeredSlashCommandPresentation[]
): string {
  return JSON.stringify({
    version: COMMAND_CATALOG_CACHE_VERSION,
    cwd,
    skillsCount,
    commands,
  });
}

async function readCatalogCache(cwd: string) {
  try {
    return await readCommandCatalogCache(cwd);
  } catch (error) {
    logWarn('[Commands] Failed to read slash command catalog cache', {
      cause: error,
    });
    return null;
  }
}

async function readCatalogStartupMetadata(cwd: string) {
  try {
    return await readCommandCatalogStartupMetadata(cwd);
  } catch (error) {
    logWarn(
      '[Commands] Failed to read slash command catalog startup metadata',
      { cause: error }
    );
    return null;
  }
}

async function hydrateCachedPresentation(
  cwd: string,
  targetGeneration: number
): Promise<void> {
  const state = getCommandCatalogState();
  const cache = await readCatalogCache(cwd);
  if (
    !cache ||
    state.generation !== targetGeneration ||
    state.activeCwd !== cwd ||
    getCatalogSnapshot().status === 'ready'
  ) {
    return;
  }

  state.presentationLayers = withCurrentBuiltins(cache.commands);
  publish({
    commands: resolvePresentations(state.presentationLayers),
    skillsCount: cache.skillsCount,
    status: 'stale',
  });
}

/**
 * Pre-render SWR prime from the per-cwd disk cache: seeds the Header skills
 * count and the cached slash menu without running discovery. On a cold cache
 * it leaves the Header's honest pending count in place until the next launch
 * can consume metadata persisted by post-input discovery.
 */
export async function primeSlashCommandCatalogFromDisk(): Promise<void> {
  const cwd = getAgentWorkingDirectory();
  const state = getCommandCatalogState();
  const [cache, startupMetadata] = await Promise.all([
    readCatalogCache(cwd),
    readCatalogStartupMetadata(cwd),
  ]);
  if (!cache) {
    return;
  }

  if (
    startupMetadata?.cwd === cwd &&
    startupMetadata.skillsCount === cache.skillsCount
  ) {
    rememberRecentPayload(
      lastPersistedPayloadByPath,
      getCommandCatalogCachePath(cwd),
      serializeCatalogCache(cwd, cache.skillsCount, cache.commands)
    );
    const startupMetadataPayload = serializeCommandCatalogStartupMetadata(
      cwd,
      cache.skillsCount
    );
    if (startupMetadataPayload !== null) {
      rememberRecentPayload(
        lastPersistedStartupMetadataByPath,
        getCommandCatalogStartupMetadataPath(cwd),
        startupMetadataPayload
      );
    }
  }
  if (
    !state.readinessPromise &&
    state.activeCwd === cwd &&
    getCatalogSnapshot().status !== 'ready'
  ) {
    state.presentationLayers = withCurrentBuiltins(cache.commands);
    publish({
      commands: resolvePresentations(state.presentationLayers),
      skillsCount: cache.skillsCount,
      status: 'stale',
    });
  }
}

async function persistPresentation(
  cwd: string,
  commands: readonly SourceLayeredSlashCommandPresentation[],
  skillsCount: number | null
): Promise<void> {
  // A failed skills pass leaves the count unknown; keep the previous cache
  // generation rather than persisting a poisoned zero for the next launch.
  if (skillsCount === null) {
    return;
  }

  const cachePath = getCommandCatalogCachePath(cwd);
  const startupMetadataPath = getCommandCatalogStartupMetadataPath(cwd);
  const dynamicCommands = commands.filter(
    (command) => command.source !== SlashCommandSource.Builtin
  );
  const payload = serializeCatalogCache(cwd, skillsCount, dynamicCommands);
  const startupMetadataPayload = serializeCommandCatalogStartupMetadata(
    cwd,
    skillsCount
  );
  if (startupMetadataPayload === null) {
    return;
  }
  const activeGenerations =
    activePersistenceGenerationsByPath.get(cachePath) ?? new Map();
  const activeGeneration = activeGenerations.get(payload);
  // Steady-state launches rediscover an identical catalog; skip the write.
  if (
    (payload === lastPersistedPayloadByPath.get(cachePath) &&
      startupMetadataPayload ===
        lastPersistedStartupMetadataByPath.get(startupMetadataPath)) ||
    (activeGeneration !== undefined &&
      activeGeneration === latestPersistenceGenerationByPath.get(cachePath))
  ) {
    return;
  }

  const targetGeneration = ++persistenceGeneration;
  latestPersistenceGenerationByPath.set(cachePath, targetGeneration);
  activeGenerations.set(payload, targetGeneration);
  activePersistenceGenerationsByPath.set(cachePath, activeGenerations);
  const cacheDirectory = path.dirname(cachePath);
  const tempPath = `${cachePath}.${process.pid}.${randomUUID()}.tmp`;
  const startupMetadataTempPath = `${startupMetadataPath}.${process.pid}.${randomUUID()}.tmp`;

  try {
    await fs.mkdir(cacheDirectory, { recursive: true });
    // Both writes must settle before the catch below unlinks the temp paths:
    // a fail-fast Promise.all would leave the sibling write still running
    // after this persistence resolved.
    const writes = await Promise.allSettled([
      fs.writeFile(tempPath, payload, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      }),
      fs.writeFile(startupMetadataTempPath, startupMetadataPayload, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      }),
    ]);
    const failedWrite = writes.find(
      (write): write is PromiseRejectedResult => write.status === 'rejected'
    );
    if (failedWrite) {
      throw failedWrite.reason;
    }
    await commitCatalogCache(
      cwd,
      cachePath,
      tempPath,
      payload,
      startupMetadataPath,
      startupMetadataTempPath,
      startupMetadataPayload,
      targetGeneration
    );
  } catch (error) {
    logWarn('[Commands] Failed to persist slash command catalog', {
      cause: error,
    });
    await Promise.all([
      unlinkCatalogFile(tempPath),
      unlinkCatalogFile(startupMetadataTempPath),
    ]);
  } finally {
    if (activeGenerations.get(payload) === targetGeneration) {
      activeGenerations.delete(payload);
    }
    if (activeGenerations.size === 0) {
      activePersistenceGenerationsByPath.delete(cachePath);
      latestPersistenceGenerationByPath.delete(cachePath);
    }
  }
}

const inFlightPersistence = new Set<Promise<void>>();

function schedulePersistence(
  cwd: string,
  commands: readonly SourceLayeredSlashCommandPresentation[],
  skillsCount: number | null
): void {
  const persistence = persistPresentation(cwd, commands, skillsCount);
  inFlightPersistence.add(persistence);
  void persistence.finally(() => {
    inFlightPersistence.delete(persistence);
  });
}

/**
 * Resolves once every detached cache write has settled. Readiness never waits
 * for disk, so a test that removes its temp home right after
 * `ensureSlashCommandsReady()` would otherwise race a writer that is still
 * creating `cache/` and renaming temp files into it.
 */
export async function settleSlashCommandCatalogPersistenceForTests(): Promise<void> {
  while (inFlightPersistence.size > 0) {
    await Promise.all(inFlightPersistence);
  }
}

async function runDiscovery(mode: DiscoveryMode): Promise<void> {
  const cwd = getAgentWorkingDirectory();
  const state = getCommandCatalogState();
  const previousSnapshot: SlashCommandCatalogSnapshot = getCatalogSnapshot();
  const previousPresentationLayers = state.presentationLayers;
  const cwdChanged = state.activeCwd !== cwd;
  const targetGeneration = ++state.generation;
  let discoveredSkillsCount: number | undefined;
  state.activeCwd = cwd;
  state.presentationLayers = cwdChanged
    ? getBuiltinPresentations()
    : withCurrentBuiltins(state.presentationLayers);
  publish({
    commands: resolvePresentations(state.presentationLayers),
    skillsCount: cwdChanged ? null : previousSnapshot.skillsCount,
    status: cwdChanged
      ? 'pending'
      : toUnconfirmedStatus(previousSnapshot.status),
  });
  void hydrateCachedPresentation(cwd, targetGeneration);

  try {
    const {
      ensureDeferredPromptCommandsReady,
      onDeferredPromptCommandsInvalidated,
      refreshDeferredPromptCommands,
    } = await import('@/commands/deferredPromptResolution');
    // The owner keeps followers in a Set, so attaching on every pass is a no-op
    // after the first.
    if (state.invalidationFollower) {
      onDeferredPromptCommandsInvalidated(state.invalidationFollower);
    }
    const discover: Record<
      DiscoveryMode,
      typeof ensureDeferredPromptCommandsReady
    > = {
      join: ensureDeferredPromptCommandsReady,
      refresh: refreshDeferredPromptCommands,
    };
    const discovery = await discover[mode]();
    discoveredSkillsCount = discovery.skillsCount;
  } catch (error) {
    if (
      !cwdChanged &&
      state.generation === targetGeneration &&
      state.activeCwd === cwd
    ) {
      state.presentationLayers = previousPresentationLayers;
      publish(
        state.queuedDiscovery !== null
          ? {
              ...previousSnapshot,
              status: toUnconfirmedStatus(previousSnapshot.status),
            }
          : previousSnapshot
      );
    }
    throw error;
  }

  if (
    state.generation !== targetGeneration ||
    state.activeCwd !== cwd ||
    state.queuedDiscovery !== null
  ) {
    return;
  }

  state.presentationLayers = getRegistryPresentationLayers();
  const commands = resolvePresentations(state.presentationLayers);
  const skillsCount = discoveredSkillsCount ?? getCatalogSnapshot().skillsCount;
  publish({ commands, skillsCount, status: 'ready' });
  // A failed skills leg leaves the prior display count intact but must not
  // persist a mixed command/count generation for the next launch.
  schedulePersistence(
    cwd,
    state.presentationLayers,
    discoveredSkillsCount ?? null
  );
}

async function drainDiscoveries(initialMode: DiscoveryMode): Promise<void> {
  const state = getCommandCatalogState();
  let mode: DiscoveryMode | null = initialMode;
  let lastError: unknown;
  while (mode !== null) {
    state.queuedDiscovery = null;
    try {
      await runDiscovery(mode);
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    mode = state.queuedDiscovery;
  }
  if (lastError !== undefined) {
    throw lastError;
  }
}

function beginDiscovery(mode: DiscoveryMode): Promise<void> {
  const state = getCommandCatalogState();
  const readiness = drainDiscoveries(mode).finally(() => {
    if (state.readinessPromise === readiness) {
      state.readinessPromise = undefined;
    }
  });
  state.readinessPromise = readiness;
  return readiness;
}

function requestRefresh(mode: DiscoveryMode): Promise<void> {
  const state = getCommandCatalogState();
  if (state.readinessPromise) {
    queueDiscovery(state, mode);
    const currentSnapshot = getCatalogSnapshot();
    publish({
      ...currentSnapshot,
      status: toUnconfirmedStatus(currentSnapshot.status),
    });
    return state.readinessPromise;
  }
  return beginDiscovery(mode);
}

/** Discovery attaches this follower once the executable owner is loaded. */
function prepareInvalidationFollower(): void {
  const state = getCommandCatalogState();
  state.invalidationFollower ??= bindAgentRuntimeScope(() => {
    void requestRefresh('join').catch((error) => {
      logException(error, '[Commands] Failed to refresh slash commands');
    });
  });
}

/**
 * Starts or joins discovery for the current cwd.
 *
 * Nameable submissions join this before registry observation. Startup may
 * schedule it after input readiness because cached presentation is not
 * executable authority.
 */
export function ensureSlashCommandsReady(): Promise<void> {
  prepareInvalidationFollower();
  const state = getCommandCatalogState();
  const cwdChanged = getAgentWorkingDirectory() !== state.activeCwd;
  if (state.readinessPromise) {
    if (cwdChanged) {
      queueDiscovery(state, 'refresh');
      publish({
        commands: getBuiltinPresentations(),
        skillsCount: null,
        status: 'pending',
      });
    }
    return state.readinessPromise;
  }
  if (cwdChanged) {
    return beginDiscovery('refresh');
  }
  if (getCatalogSnapshot().status === 'ready') {
    return Promise.resolve();
  }
  return beginDiscovery('join');
}

/**
 * Invalidates presentation and executable dynamic commands for the current cwd.
 *
 * Use after a cwd change. Settings changes (skills, commands, plugins) arrive
 * through the executable owner's invalidation instead.
 */
export function refreshSlashCommands(): Promise<void> {
  prepareInvalidationFollower();
  return requestRefresh('refresh');
}

/**
 * Joins discovery and flag-aware tool hydration before dynamic registry
 * observation.
 *
 * Registered builtins are already authoritative and must remain executable
 * while unrelated dynamic command discovery is pending. Other nameable
 * submissions join readiness because dynamic commands may appear while
 * discovery is detached from startup and flag-gated builtins register during
 * tool hydration.
 */
export async function ensureSlashCommandExecutionReady(
  commandText: string
): Promise<void> {
  // Input that cannot name a command is classified as a plain chat message
  // downstream regardless of discovery state, so joining here is pure latency.
  const commandName = extractSlashCommandName(commandText);
  if (
    !commandName ||
    commandRegistry.getSourceCommand(SlashCommandSource.Builtin, commandName)
  ) {
    return;
  }
  await Promise.all([
    ensureSlashCommandsReady(),
    import('@/tools/tui').then(({ ensureTuiToolsReady }) =>
      ensureTuiToolsReady()
    ),
  ]);
}

/** Publishes a count resolved by command-catalog-owned startup or discovery. */
export function publishSlashCommandCatalogSkillsCount(count: number): void {
  const state = getCommandCatalogState();
  const currentSnapshot = getCatalogSnapshot();
  const didPublish = publish({ ...currentSnapshot, skillsCount: count });
  if (didPublish && currentSnapshot.status === 'ready') {
    schedulePersistence(state.activeCwd, state.presentationLayers, count);
  }
}

/** Publishes synchronous registry changes such as a newly enabled builtin. */
export function syncSlashCommandCatalogFromRegistry(): void {
  const state = getCommandCatalogState();
  const currentSnapshot = getCatalogSnapshot();
  state.presentationLayers =
    currentSnapshot.status === 'ready'
      ? getRegistryPresentationLayers()
      : withCurrentBuiltins(state.presentationLayers);
  publish({
    commands: resolvePresentations(state.presentationLayers),
    skillsCount: currentSnapshot.skillsCount,
    status: currentSnapshot.status,
  });
}
