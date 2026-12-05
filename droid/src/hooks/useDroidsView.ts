import path from 'path';

import { useCallback, useMemo, useRef, useState } from 'react';

import { type SandboxEnvironment } from '@factory/common/api/v0/environments';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import { isMissionV2Lead } from '@factory/droid-sdk-core/protocol/session';
import { DroidInteractionMode } from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';
import { expandTilde } from '@factory/runtime/shell';
import {
  buildTemplateComputerName,
  getComputerStartFolder,
  isSandboxEnvironmentLaunchable,
} from '@factory/utils/computers';
import { assertNever } from '@factory/utils/errors';
import { buildWorktreePromptSlug } from '@factory/utils/git';

import { listSandboxEnvironments } from '@/api/sandboxEnvironment';
import { getCwdErrorMessage } from '@/commands/cwd';
import { isCliHostedActionAvailable } from '@/commands/deploymentAvailability';
import { SlashCommandSource } from '@/commands/enums';
import { commandRegistry } from '@/commands/registry';
import type { ChatFileSearch, ChatInputApi } from '@/components/chat/types';
import {
  DroidsViewFocus,
  DroidsWorktreeSupport,
  MachinePickerCreateKind,
} from '@/components/droids-view/enums';
import type {
  ConversationDraft,
  DroidTask,
  DroidTarget,
  DroidTemplateCatalog,
  DroidsSearchReader,
  DroidsViewState,
  NewDroidContext,
  NewDroidContextOverrides,
  ResolvedFolder,
  WorktreeCheck,
} from '@/components/droids-view/types';
import {
  checkRemoteFolder,
  checkRemoteWorktree,
  createDroidsListState,
  errorMessage,
  findListedRoot,
  foldsIdleGroup,
  getDroidComputerName,
  getDroidMachineName,
  getFirstDroidNeedingAttention,
  getLocalWorktreeSupport,
  getPreInitTarget,
  getRevealedForDroid,
  getTargetSlashCommands,
  getWorktreeUnavailableMessage,
  isMissionLeadNode,
  isOtherTargetMachine,
  isShownMachine,
  isTargetMachine,
  isWorktreeUnavailable,
  joinRemoteFolder,
  resolveNewDroidModelOnMachine,
  safeDroidText,
  withDroidExpanded,
  withGroupCollapsed,
} from '@/components/droids-view/utils';
import { shortenHomePath } from '@/components/plugin/pluginDisplay';
import { getRuntimeAuthConfig } from '@/environment';
import { createComposerStore } from '@/hooks/composerStore';
import type { DroidsViewEntryOptions, HeldMissionAgents } from '@/hooks/types';
import {
  readHeldMissionAgents,
  useHeldMissionAgents,
} from '@/hooks/useMissionRoster';
import { useDefaultSessionSettings } from '@/hooks/useSessionSettings';
import { getI18n } from '@/i18n';
import { getMachineOfflineMessage } from '@/services/daemon/daemonErrorMessages';
import { ComputerConnectIntent } from '@/services/daemon/enums';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getBackendReachability } from '@/services/droids-view/BackendReachability';
import {
  DROIDS_VIEW_LOADING_SESSION_DELAY_MS,
  DROIDS_VIEW_OPEN_STILL_TRYING_MS,
  IDLE_CATALOG_LOAD_STATE,
} from '@/services/droids-view/constants';
import {
  connectRemoteMachine,
  prepareDroidToOpen,
  recordDroidOpen,
  searchLocalDroids,
} from '@/services/droids-view/droidActions';
import { getDroidSeenStore } from '@/services/droids-view/DroidSeenStore';
import {
  buildDroidTree,
  getRemoteDaemonMachineId,
  getPausedMachines,
  getTemplateLaunchMachineId,
  getUnreachableMachines,
  getUnseenDroidIds,
  groupDroidNodes,
  isDroidsViewEnabled,
  mergeElsewhereDroids,
} from '@/services/droids-view/droidState';
import {
  DroidExecutionLocation,
  DroidGroup,
  DroidOpenOutcome,
  DroidOpenPhase,
} from '@/services/droids-view/enums';
import {
  readSavedEnvironmentNames,
  saveEnvironmentNames,
} from '@/services/droids-view/environmentNames';
import { DroidStartRefusedError } from '@/services/droids-view/errors';
import { PreInitSession } from '@/services/droids-view/PreInitSession';
import { getRemoteDroidCatalog } from '@/services/droids-view/RemoteDroidCatalog';
import type {
  Droid,
  DroidGroupSection,
  DroidNode,
  DroidOpening,
  DroidPreview,
  DroidSeenSnapshot,
  DroidSwitchPreparation,
  DroidToOpen,
  FileSearchParams,
} from '@/services/droids-view/types';
import { MACHINE_HOME_FOLDER } from '@/services/machines/constants';
import { ForceRebootOutcome, MachineState } from '@/services/machines/enums';
import {
  getMachineInventory,
  type MachineInventory,
} from '@/services/machines/MachineInventory';
import { TemplateComputerLaunch } from '@/services/machines/TemplateComputerLaunch';
import type {
  MachineEntry,
  MachineFolderList,
  MachineInventoryState,
} from '@/services/machines/types';
import { isKnownStopped } from '@/services/machines/utils';
import { isMissionsV2TuiEnabled } from '@/services/mission/missionV2Access';
import { getListedMissionAgents } from '@/services/mission-v2/listedAgents';
import {
  getMissionRosterStore,
  getMissionRosterStores,
} from '@/services/mission-v2/rosterStores';
import type { ChatSubmitOptions, ImageAttachment } from '@/types/types';
import { usePacedStore } from '@/utils/changeSignal';
import { resolveWorkingDirectoryPath } from '@/utils/sessionCwd';
import { generateUUID } from '@/utils/uuid';

import type { DaemonSessionController } from '@factory/daemon-sdk';

const noopSubscribe = () => () => {};
// Building inventory state reads this machine's name, which can spawn
// `scutil`, so the hook skips it entirely while the view is flagged off.
const DISABLED_INVENTORY_STATE: MachineInventoryState = { machines: [] };
const getDisabledInventoryState = () => DISABLED_INVENTORY_STATE;
const NO_DROIDS: readonly Droid[] = [];
const getNoDroids = () => NO_DROIDS;
const NO_LEADS: ReadonlySet<string> = new Set();
const getNoLeads = () => NO_LEADS;
const getIdleCatalogLoad = () => IDLE_CATALOG_LOAD_STATE;
const NO_PREVIEWS: ReadonlyMap<string, DroidPreview> = new Map();
const getNoPreviews = () => NO_PREVIEWS;
const NO_IDS: ReadonlySet<string> = new Set();
const getNoIds = () => NO_IDS;
const ALL_SEEN: DroidSeenSnapshot = {
  baselineAt: Number.POSITIVE_INFINITY,
  seen: new Map(),
};
const getAllSeen = () => ALL_SEEN;
const isNeverOffline = () => false;

const TEMPLATE_CATALOG_FRESH_MS = 30_000;

/** A template computer's folder doesn't exist until it starts. */
const searchNoFiles: ChatFileSearch = () => Promise.resolve([]);

function isBuiltinCommand(name: string): boolean {
  return (
    commandRegistry.getSourceCommand(SlashCommandSource.Builtin, name) !==
    undefined
  );
}

/**
 * The droids the view lists. Each mission's agents nest under its lead: a
 * held mission's from its roster once it loads, the others' as their
 * listing reports.
 */
function listDroids(
  owned: readonly Droid[],
  elsewhere: readonly Droid[],
  missionAgents: HeldMissionAgents,
  listedMissionAgents: readonly Droid[]
): readonly Droid[] {
  const held = new Set(missionAgents.missionIds);
  return [
    ...mergeElsewhereDroids(owned, elsewhere),
    ...missionAgents.agents,
    ...listedMissionAgents.filter(
      (agent) => !agent.parentSessionId || !held.has(agent.parentSessionId)
    ),
  ];
}

function buildDroidSections(
  droids: readonly Droid[],
  machines: readonly MachineEntry[]
): DroidGroupSection[] {
  return groupDroidNodes(
    buildDroidTree(
      droids,
      getUnreachableMachines(machines),
      getPausedMachines(machines)
    )
  );
}

/** Where a new droid on a machine starts before the user picks a folder. */
function getDefaultFolder(machine: MachineEntry | undefined): string {
  return machine?.computer?.clonedRepoDirectories?.[0] ?? MACHINE_HOME_FOLDER;
}

const LOCAL_TARGET: DroidTarget = {
  kind: 'machine',
  machineId: LOCAL_MACHINE_ID,
};

/**
 * The target new droids start on. One no longer offered falls back to this
 * machine without being forgotten, so it comes back if it returns. A
 * template is read from the catalog to pick up its current status.
 */
function resolveTarget(
  target: DroidTarget,
  machinesById: ReadonlyMap<string, MachineEntry>,
  templates: readonly SandboxEnvironment[] | undefined
): DroidTarget {
  if (target.kind === 'template') {
    const template = templates?.find(({ id }) => id === target.template.id);
    return template ? { kind: 'template', template } : LOCAL_TARGET;
  }
  const machine = machinesById.get(target.machineId);
  return target.machineId === LOCAL_MACHINE_ID ||
    (machine && isTargetMachine(machine))
    ? target
    : LOCAL_TARGET;
}

/**
 * Where new droids on a machine start: the folder picked there, else the
 * folder the view was entered in on this machine, else the machine's default.
 */
function getTargetFolder(
  state: Pick<DroidsViewState, 'cwd' | 'pickedFolders'>,
  machineId: string,
  machine: MachineEntry | undefined
): string {
  return (
    state.pickedFolders.get(machineId) ??
    (machineId === LOCAL_MACHINE_ID ? state.cwd : undefined) ??
    getDefaultFolder(machine)
  );
}

function getWorktreeCheckKey(machineId: string, cwd: string): string {
  return `${machineId}\0${cwd}`;
}

/** Wakes a machine and checks the folder there, refusing when it's missing. */
async function connectToRemoteFolder(
  inventory: MachineInventory,
  { machineId, cwd }: { machineId: string; cwd: string },
  machineName: string
): Promise<{ controller: DaemonSessionController; cwd: string }> {
  const controller = await inventory.connect(
    machineId,
    ComputerConnectIntent.Wake
  );
  const folder = await checkRemoteFolder(controller, cwd, machineName);
  if (!folder.ok) throw new DroidStartRefusedError(folder.error);
  return { controller, cwd: folder.cwd };
}

/**
 * Wakes the droid's machine and checks the folder there, and that a new
 * worktree can be made of it when one is asked for, then applies the
 * machine's model fallback. Folder trust isn't asked for on other machines,
 * matching Desktop.
 */
async function prepareRemoteStart(
  inventory: MachineInventory,
  context: NewDroidContext,
  machineName: string
) {
  const { controller, cwd } = await connectToRemoteFolder(
    inventory,
    context,
    machineName
  );
  if (context.worktree) {
    // A failed check isn't a refusal: starting the session asks again.
    const support = await checkRemoteWorktree(controller, cwd).catch(
      (error: unknown) => {
        logWarn('[DroidsView] Cannot check worktrees before a remote start', {
          machineId: context.machineId,
          cause: error,
        });
        return DroidsWorktreeSupport.Unknown;
      }
    );
    if (isWorktreeUnavailable(support)) {
      throw new DroidStartRefusedError(
        getWorktreeUnavailableMessage(support, {
          machine: safeDroidText(machineName),
          folder: safeDroidText(cwd),
        })
      );
    }
  }
  const defaults = await inventory
    .loadModelDefaults(context.machineId)
    .catch((error: unknown) => {
      logWarn('[DroidsView] Cannot read the models of a machine', {
        machineId: context.machineId,
        cause: error,
      });
      return undefined;
    });
  const { settings } = resolveNewDroidModelOnMachine(context, defaults);
  return {
    cwd,
    ...('modelId' in settings && {
      modelId: settings.modelId,
      reasoningEffort: settings.reasoningEffort,
    }),
    ...('specModeModelId' in settings && {
      specModeModelId: undefined,
      specModeReasoningEffort: undefined,
    }),
  };
}

/**
 * The inventory's machines, kept current as they change, while `follow`;
 * none otherwise, so a caller with no machine to ask about leaves the
 * inventory untouched.
 */
export function useMachineEntries(follow: boolean): readonly MachineEntry[] {
  const inventory = getMachineInventory();
  return usePacedStore(
    follow ? inventory.subscribe : noopSubscribe,
    follow ? inventory.getState : getDisabledInventoryState
  ).machines;
}

/** The inventory entry for `machineId`; see {@link useMachineEntries}. */
export function useMachineEntry(
  machineId: string | undefined
): MachineEntry | undefined {
  const machines = useMachineEntries(machineId !== undefined);
  return machineId ? machines.find(({ id }) => id === machineId) : undefined;
}

/**
 * State of the Droids view that outlives the view itself: fold state, the
 * composer draft, settings and target, and the drafts of conversations the
 * user switched away from. Of these, only which droids the user has seen is
 * saved; a new TUI starts the rest over.
 */
export function useDroidsView() {
  const adapter = getTuiDaemonAdapter();
  const inventory = getMachineInventory();
  const enabled = isDroidsViewEnabled();
  const catalog = getRemoteDroidCatalog();
  // Environments are a Factory-hosted service; airgap and customer-prem CLIs
  // never list or launch them.
  const environmentsAvailable =
    isCliHostedActionAvailable(getRuntimeAuthConfig);
  const templatesLaunchable =
    environmentsAvailable &&
    !getFlag(FactoryFeatureFlags.ExecutionTemplatesComputersOnly);
  const templatesEnabled = enabled && templatesLaunchable;
  // New Mission offers template computers as leads whether or not the
  // Droids view is on.
  const missionTemplatesEnabled =
    isMissionsV2TuiEnabled() && templatesLaunchable;
  const [templateCatalog, setTemplateCatalog] = useState<DroidTemplateCatalog>({
    templates: [],
    loading: false,
  });
  // Names saved from an earlier list stand in until this process's first
  // list answers, so environment computers keep their names from the start.
  const [savedTemplateNames, setSavedTemplateNames] = useState<
    ReadonlyMap<string, string>
  >(() => new Map());
  const savedTemplateNamesRef = useRef<ReadonlyMap<string, string> | undefined>(
    undefined
  );
  const templateNames = useMemo(
    () =>
      new Map([
        ...savedTemplateNames,
        ...templateCatalog.templates.map((template): [string, string] => [
          template.id,
          template.name,
        ]),
      ]),
    [savedTemplateNames, templateCatalog.templates]
  );
  const templateLoadRef = useRef<Promise<void> | undefined>(undefined);
  const templateLoadedAt = useRef<number | undefined>(undefined);
  // The Droids view loads them even when template launches are restricted to
  // Droid Computers: template computers started before the restriction still
  // go by these names. New Mission needs them only to launch.
  const loadTemplates = async (force = false): Promise<void> => {
    if (
      !environmentsAvailable ||
      (!isDroidsViewEnabled() &&
        !(
          isMissionsV2TuiEnabled() &&
          !getFlag(FactoryFeatureFlags.ExecutionTemplatesComputersOnly)
        ))
    )
      return;
    if (templateLoadRef.current) return templateLoadRef.current;
    if (
      !force &&
      templateLoadedAt.current !== undefined &&
      Date.now() - templateLoadedAt.current < TEMPLATE_CATALOG_FRESH_MS
    )
      return;
    if (!savedTemplateNamesRef.current) {
      savedTemplateNamesRef.current = readSavedEnvironmentNames();
      setSavedTemplateNames(savedTemplateNamesRef.current);
    }
    setTemplateCatalog((previous) => ({
      ...previous,
      loading: templateLoadedAt.current === undefined,
      error: undefined,
    }));
    templateLoadRef.current = (async () => {
      try {
        const templates = await listSandboxEnvironments();
        templateLoadedAt.current = Date.now();
        setTemplateCatalog({
          templates: templates.sort((a, b) => a.name.localeCompare(b.name)),
          loading: false,
        });
        setSavedTemplateNames(new Map());
        const names = new Map(
          templates.map((template) => [template.id, template.name])
        );
        const saved = savedTemplateNamesRef.current;
        if (
          names.size !== saved?.size ||
          [...names].some(([id, name]) => saved.get(id) !== name)
        ) {
          saveEnvironmentNames(names);
          savedTemplateNamesRef.current = names;
        }
      } catch (error) {
        logWarn('[DroidsView] Cannot load the environment catalog', {
          cause: error,
        });
        setTemplateCatalog((previous) => ({
          ...previous,
          loading: false,
          error: errorMessage(error),
        }));
      }
    })().finally(() => {
      templateLoadRef.current = undefined;
    });
    return templateLoadRef.current;
  };
  // Set once a create row opened the web app, which may have added a target
  // the fresh catalog lacks. It lives here, not in the view, so returning to
  // the view relists too.
  const targetsStaleRef = useRef(false);
  /** View entry and manual refresh share one non-blocking catalog load. */
  const refreshTargets = async (force = false): Promise<void> => {
    const stale = targetsStaleRef.current;
    targetsStaleRef.current = false;
    await Promise.all([inventory.refresh(), loadTemplates(force || stale)]);
  };
  const ownedDroids = usePacedStore(
    adapter.subscribeToDroids,
    adapter.getDroids
  );
  const elsewhereDroids = usePacedStore(
    catalog?.subscribe ?? noopSubscribe,
    catalog?.getDroids ?? getNoDroids
  );
  const elsewhereLoad = usePacedStore(
    catalog?.subscribe ?? noopSubscribe,
    catalog?.getLoadState ?? getIdleCatalogLoad
  );
  const matchPreviews = usePacedStore(
    catalog?.subscribe ?? noopSubscribe,
    catalog?.getMatchPreviews ?? getNoPreviews
  );
  const archivedIds = usePacedStore(
    catalog?.subscribe ?? noopSubscribe,
    catalog?.getArchivedIds ?? getNoIds
  );
  const reachability = getBackendReachability();
  const offline = usePacedStore(
    enabled ? reachability.subscribe : noopSubscribe,
    enabled ? reachability.isOffline : isNeverOffline
  );
  const missionAgents = useHeldMissionAgents(enabled);
  const listedMissionAgentsStore = getListedMissionAgents();
  const listedMissionAgents = usePacedStore(
    enabled ? listedMissionAgentsStore.subscribe : noopSubscribe,
    enabled ? listedMissionAgentsStore.getSnapshot : getNoDroids
  );
  const listedLeads = usePacedStore(
    enabled ? listedMissionAgentsStore.subscribe : noopSubscribe,
    enabled ? listedMissionAgentsStore.getListedLeads : getNoLeads
  );
  const droids = useMemo(
    () =>
      listDroids(
        ownedDroids,
        elsewhereDroids,
        missionAgents,
        listedMissionAgents
      ),
    [ownedDroids, elsewhereDroids, missionAgents, listedMissionAgents]
  );
  // A lead whose agents haven't listed yet would read idle and then move
  // once they do, so it stays behind the loading line until then.
  const shownDroids = useMemo(
    () =>
      enabled
        ? droids.filter(
            (droid) =>
              !listedMissionAgentsStore.awaitsAgents(droid, listedLeads)
          )
        : droids,
    [enabled, droids, listedMissionAgentsStore, listedLeads]
  );
  const catalogLoad = useMemo(
    () =>
      shownDroids.length < droids.length && !elsewhereLoad.loading
        ? { ...elsewhereLoad, loading: true }
        : elsewhereLoad,
    [elsewhereLoad, shownDroids, droids]
  );
  const droidMachineIds = useMemo(
    () => new Set(droids.map((droid) => droid.machineId)),
    [droids]
  );
  const inventoryState = usePacedStore(
    enabled ? inventory.subscribe : noopSubscribe,
    enabled ? inventory.getState : getDisabledInventoryState
  );
  const { machines } = inventoryState;
  const machinesById = useMemo(
    () => new Map(machines.map((machine) => [machine.id, machine])),
    [machines]
  );
  const sections = useMemo(
    () => buildDroidSections(shownDroids, machines),
    [shownDroids, machines]
  );
  const seenStore = getDroidSeenStore();
  const seen = usePacedStore(
    enabled ? seenStore.subscribe : noopSubscribe,
    enabled ? seenStore.getSnapshot : getAllSeen
  );
  const unseenIds = useMemo(
    () => getUnseenDroidIds(sections, seen, machines),
    [sections, seen, machines]
  );
  const markSeen = useCallback(
    (sessionId: string, lastActivityAt: number): void => {
      if (enabled) seenStore.markSeen(sessionId, lastActivityAt);
    },
    [enabled, seenStore]
  );
  /**
   * The top-level node listing `sessionId` as the stores read now. The list
   * on screen draws on the redraw clock, so it can lag them.
   */
  const readDroidNode = (sessionId: string): DroidNode | undefined => {
    const { machines: current } = (
      enabled ? inventory.getState : getDisabledInventoryState
    )();
    return buildDroidSections(
      listDroids(
        adapter.getDroids(),
        (catalog?.getDroids ?? getNoDroids)(),
        enabled ? readHeldMissionAgents() : missionAgents,
        enabled ? getListedMissionAgents().getSnapshot() : NO_DROIDS
      ),
      current
    )
      .flatMap((section) => section.nodes)
      .find((node) => node.droid.sessionId === sessionId);
  };
  const [state, setState] = useState<DroidsViewState>(() => ({
    ...createDroidsListState(),
    focus: DroidsViewFocus.Composer,
    cwd: undefined,
    target: LOCAL_TARGET,
    pickedFolders: new Map(),
    contextOverrides: {},
    feedback: undefined,
    submitting: false,
  }));
  const [opening, setOpening] = useState<DroidOpening>();
  /** The pick that showed the opening line, which only it changes. */
  const openingPick = useRef<object | null>(null);
  /**
   * Shows the opening line of each droid whose first pick hasn't settled,
   * for a later pick that joins it.
   */
  const openingLines = useRef(new Map<string, () => void>());
  /** The droids whose open was stopped since they were last picked. */
  const cancelledIds = useRef(new Set<string>());
  /** Answers from other machines about their folders, by machine and folder. */
  const [worktreeChecks, setWorktreeChecks] = useState<
    ReadonlyMap<string, DroidsWorktreeSupport>
  >(() => new Map());
  const defaults = useDefaultSessionSettings();
  const target = resolveTarget(
    state.target,
    machinesById,
    templatesEnabled ? templateCatalog.templates : undefined
  );
  const targetMachineId =
    target.kind === 'machine' ? target.machineId : LOCAL_MACHINE_ID;
  const context: NewDroidContext | undefined =
    state.cwd === undefined
      ? undefined
      : {
          modelId: defaults.model ?? undefined,
          reasoningEffort: defaults.reasoningEffort ?? undefined,
          // Missions start from their own surface, never from this composer.
          interactionMode:
            defaults.interactionMode === DroidInteractionMode.Spec
              ? DroidInteractionMode.Spec
              : DroidInteractionMode.Auto,
          autonomyLevel: defaults.autonomyLevel ?? undefined,
          specModeModelId: defaults.specModeModel ?? null,
          specModeReasoningEffort: defaults.specReasoningEffort,
          compactionThresholdCheckEnabled:
            defaults.compactionThresholdCheckEnabled,
          ...state.contextOverrides,
          machineId: targetMachineId,
          cwd: getTargetFolder(
            state,
            targetMachineId,
            machinesById.get(targetMachineId)
          ),
          ...(target.kind === 'template' && { template: target.template }),
        };
  const targetMachine = context
    ? machinesById.get(context.machineId)
    : undefined;
  const localWorktreeCwd =
    context && !context.template && context.machineId === LOCAL_MACHINE_ID
      ? context.cwd
      : undefined;
  // Forgetting the answers on entry and refresh asks this machine's git again
  // too, so a repository made meanwhile is noticed.
  const localWorktreeSupport = useMemo(
    () =>
      localWorktreeCwd === undefined
        ? undefined
        : getLocalWorktreeSupport(localWorktreeCwd),
    [localWorktreeCwd, worktreeChecks]
  );
  const worktreeSupport: DroidsWorktreeSupport | undefined =
    !context || context.template
      ? undefined
      : context.machineId === LOCAL_MACHINE_ID
        ? localWorktreeSupport
        : (worktreeChecks.get(
            getWorktreeCheckKey(context.machineId, context.cwd)
          ) ??
          (targetMachine?.state === MachineState.Connected
            ? DroidsWorktreeSupport.Checking
            : DroidsWorktreeSupport.Unknown));
  // The machine's fallback is shown, never saved: choosing this machine
  // again brings the chosen model back.
  const machineModel =
    context && !context.template && context.machineId !== LOCAL_MACHINE_ID
      ? resolveNewDroidModelOnMachine(
          context,
          inventory.peekModelDefaults(context.machineId)
        )
      : undefined;
  const effectiveContext =
    context && machineModel
      ? { ...context, ...machineModel.settings }
      : context;
  const modelFallback =
    machineModel?.fallback && targetMachine
      ? getI18n().t('common:droidsView.modelFallback', {
          model: machineModel.fallback.from,
          machine: safeDroidText(targetMachine.name),
          fallback: machineModel.fallback.to,
        })
      : undefined;
  const stateRef = useRef(state);
  stateRef.current = state;
  /**
   * The droid the user came from while it isn't listed, and the selection
   * and focus entering left, or no focus once the user moved it; see
   * `expandLateEntry`.
   */
  const pendingEntryRef = useRef<{
    sessionId: string;
    selectedId: string | undefined;
    focus: DroidsViewFocus | undefined;
    draftText: string;
    expandMission: boolean;
  } | null>(null);
  /**
   * Set while Idle stays folded as entering left it, untouched by the user,
   * with the droid the user came from; see `revealIdle`.
   */
  const idleFoldRef = useRef<{ fromSessionId: string | null } | null>(null);
  const contextRef = useRef(context);
  contextRef.current = context;
  const droidsRef = useRef(droids);
  droidsRef.current = droids;
  const machinesRef = useRef(machinesById);
  machinesRef.current = machinesById;
  // Ahead of renders, so a check that settles is never asked for again.
  const worktreeChecksRef = useRef(worktreeChecks);
  worktreeChecksRef.current = worktreeChecks;
  const worktreeProbes = useRef(
    new Map<string, Promise<DroidsWorktreeSupport>>()
  );
  const inputApiRef = useRef<ChatInputApi | null>(null);
  const conversationDrafts = useRef(new Map<string, ConversationDraft>());
  const { screenSwitches } = adapter;
  /** Droids from elsewhere joined for a pick, until one opens or none may. */
  const joinedForPicks = useRef(new Set<string>());
  const submittingRef = useRef(false);
  /** The composer's draft, kept while the composer unmounts. */
  const [composerStore] = useState(createComposerStore);
  /** Tasks of droids starting on other machines, kept for retry and removal. */
  const remoteTasks = useRef(new Map<string, DroidTask>());
  const [preInit] = useState(
    () =>
      new PreInitSession({
        createSessionId: generateUUID,
        now: Date.now,
        prepare: async (preInitTarget) => {
          const { cwd } = await connectToRemoteFolder(
            inventory,
            preInitTarget,
            getDroidMachineName(
              preInitTarget.machineId,
              machinesRef.current.get(preInitTarget.machineId)
            )
          );
          return { cwd };
        },
        initialize: async ({ sessionId, machineId, cwd }) => {
          await adapter.initializeTuiSession({
            sessionId,
            machineId,
            cwd,
            preInit: true,
          });
        },
        listSkills: async (sessionId) =>
          // The slash menu needs names and descriptions, not each SKILL.md body.
          (await adapter.listSkills(sessionId, { includeContent: false }))
            .skills,
        listCommands: async (sessionId) =>
          (await adapter.listCommands(sessionId)).commands,
        searchFiles: (sessionId, params) =>
          adapter.searchFiles(sessionId, params),
        close: (sessionId, machineId) =>
          adapter.closeSession(sessionId, machineId),
      })
  );
  const preInitState = usePacedStore(preInit.subscribe, preInit.getState);
  /**
   * Picking a machine or typing for it this visit starts its session, waking
   * the machine; opening the view alone doesn't.
   */
  const preInitArmed = useRef(false);
  /** A pick tries a machine whose session failed to start again. */
  const preInitRetry = useRef(false);
  /**
   * The next catalog hold counts how long the visit's droids take to list;
   * only the hold right after an entry does, not one a remount takes.
   */
  const measureNextLoad = useRef(false);
  /** Typing or a pick replaces an expired session; an idle view doesn't. */
  const preInitRenew = useRef(false);
  /**
   * Changes on every visit, target change, folder choice and closed folder
   * picker, so a folder choice that settles after any of them is dropped.
   */
  const folderChoiceRef = useRef(0);
  /**
   * Machines are asked again after this, since a droid may have been updated
   * or a repository made since they answered.
   */
  const forgetWorktreeChecks = (): void => {
    const next = new Map<string, DroidsWorktreeSupport>();
    worktreeChecksRef.current = next;
    setWorktreeChecks(next);
  };

  /** Targets refreshed by hand ask every machine about its folder again. */
  const refreshTargetsAndWorktrees = (force = false): Promise<void> => {
    if (force) forgetWorktreeChecks();
    return refreshTargets(force);
  };

  /**
   * Dials the target machine if it isn't connected, never waking it: its
   * models and folder checks need the connection.
   */
  const dialTarget = (machineId: string): void => {
    if (machineId !== LOCAL_MACHINE_ID) inventory.discoverMachines([machineId]);
  };

  const loadModelDefaults = (machineId: string): void => {
    if (
      machineId === LOCAL_MACHINE_ID ||
      inventory.peekModelDefaults(machineId) ||
      machinesRef.current.get(machineId)?.state !== MachineState.Connected
    ) {
      return;
    }
    void inventory.loadModelDefaults(machineId).catch((error: unknown) => {
      logWarn('[DroidsView] Cannot preload the models of a machine', {
        machineId,
        cause: error,
      });
    });
  };

  /**
   * Focus goes to the top-level droid the user came from when it is in the
   * list: a mission's lead from any of its participants, expanded so its
   * agents list under it with `expandMission` and folded without it, even
   * when an earlier visit left it expanded. Other droids' subagents stay
   * folded. Else it goes
   * to the first droid that needs attention, else the composer. Every visit
   * starts the composer on the session defaults; changes to them last until
   * the view closes. The machine or template and the folders picked on each
   * machine outlast visits, and this machine's folder follows `cwd` until
   * one is picked. An armed worktree outlasts the visit too, and holds this
   * machine's folder while armed: opening a droid to approve an action and
   * coming back would otherwise drop the isolation and adopt that droid's
   * checkout for the next one. Idle droids revealed during the last visit
   * are held back again, except up to the focused one. Idle is folded
   * unless it lists an unseen droid or the droid the user came from; see
   * `revealIdle`.
   */
  const enter = (
    cwd: string,
    fromSessionId: string | null,
    { expandMission = false }: DroidsViewEntryOptions = {}
  ): void => {
    measureNextLoad.current = true;
    // A pick abandoned on leaving may still be waking its computer, but it
    // no longer opens.
    openingPick.current = null;
    setOpening(undefined);
    const root = fromSessionId
      ? findListedRoot(sections, fromSessionId)
      : undefined;
    const focusId =
      root?.droid.sessionId ?? getFirstDroidNeedingAttention(sections);
    pendingEntryRef.current =
      fromSessionId && !root
        ? {
            sessionId: fromSessionId,
            selectedId: focusId ?? stateRef.current.selectedId,
            focus: focusId ? DroidsViewFocus.List : DroidsViewFocus.Composer,
            draftText: composerStore.getState().active.text,
            expandMission,
          }
        : null;
    const worktree = contextRef.current?.worktree;
    const foldIdle = foldsIdleGroup(sections, unseenIds, fromSessionId);
    idleFoldRef.current = foldIdle ? { fromSessionId } : null;
    folderChoiceRef.current += 1;
    forgetWorktreeChecks();
    preInitArmed.current = false;
    setState((previous) => ({
      ...withGroupCollapsed(previous, DroidGroup.Ready, foldIdle),
      cwd: worktree ? (previous.cwd ?? cwd) : cwd,
      contextOverrides: worktree ? { worktree } : {},
      feedback: undefined,
      focus: focusId ? DroidsViewFocus.List : DroidsViewFocus.Composer,
      selectedId: focusId ?? previous.selectedId,
      expandedDroids:
        root && isMissionLeadNode(root)
          ? withDroidExpanded(previous, root.droid.sessionId, expandMission)
              .expandedDroids
          : previous.expandedDroids,
      revealed: focusId
        ? getRevealedForDroid(sections, machinesById, focusId)
        : new Map(),
    }));
    const saved = stateRef.current.target;
    if (saved.kind === 'machine') {
      dialTarget(saved.machineId);
      loadModelDefaults(saved.machineId);
    }
    void refreshTargets();
  };

  /**
   * Called after each render of the view: once the droid the user came from
   * lists during the visit, as a mission's lead on another machine does
   * when the backend list answers, expands or folds a mission's lead as
   * entering would have. It takes focus too unless the user moved it or
   * typed in the composer meanwhile.
   */
  const expandLateEntry = (): void => {
    const pending = pendingEntryRef.current;
    if (!pending) return;
    const root = findListedRoot(sections, pending.sessionId);
    if (!root) return;
    pendingEntryRef.current = null;
    const rootId = root.droid.sessionId;
    const draftUntouched =
      composerStore.getState().active.text === pending.draftText;
    setState((previous) => {
      const untouched =
        pending.focus !== undefined &&
        previous.selectedId === pending.selectedId &&
        previous.focus === pending.focus &&
        draftUntouched;
      return {
        ...previous,
        expandedDroids: isMissionLeadNode(root)
          ? withDroidExpanded(previous, rootId, pending.expandMission)
              .expandedDroids
          : previous.expandedDroids,
        ...(untouched && {
          focus: DroidsViewFocus.List,
          selectedId: rootId,
          revealed: getRevealedForDroid(sections, machinesById, rootId),
        }),
      };
    });
  };

  /**
   * Called after each render of the view. Entering folds Idle when it lists
   * no unseen droid and not the droid the user came from. Until the user
   * folds or unfolds Idle themselves, it unfolds as soon as it lists one:
   * a droid that finishes, or lists late on a later backend page. Nothing
   * folds it after entering.
   */
  const revealIdle = (): void => {
    const fold = idleFoldRef.current;
    if (!fold || foldsIdleGroup(sections, unseenIds, fold.fromSessionId)) {
      return;
    }
    idleFoldRef.current = null;
    setState((previous) =>
      withGroupCollapsed(previous, DroidGroup.Ready, false)
    );
  };

  /** Called after each render of the view: loads the target machine's models once it connects. */
  const loadTargetModelDefaults = (): void => {
    const machineId = contextRef.current?.machineId;
    if (machineId) loadModelDefaults(machineId);
  };

  /**
   * Dials every remote machine the target picker shows that isn't connected,
   * never waking one, so the picker shows each machine's state. With
   * `retry`, machines whose dial failed recently are dialed too, but not
   * those whose provider reports them stopped: a retry follows a reload of
   * the computer list, so that report is current.
   */
  const discoverTargets = ({
    retry = false,
  }: { retry?: boolean } = {}): void => {
    // Read fresh: a retry runs after the reload this render predates.
    const dial = (): void => {
      const targets = inventory
        .getState()
        .machines.filter(isOtherTargetMachine);
      const retryIds = retry
        ? new Set(
            targets
              .filter(({ computer }) => !computer || !isKnownStopped(computer))
              .map(({ id }) => id)
          )
        : false;
      inventory.discoverMachines(
        targets.map(({ id }) => id),
        { retry: retryIds }
      );
    };
    // The picker can open before the first computer list answers.
    if (inventory.isLoaded()) dial();
    else void inventory.ensureLoaded().then(dial);
  };

  const setFeedback = (feedback: string | undefined): void => {
    setState((previous) =>
      previous.feedback === feedback ? previous : { ...previous, feedback }
    );
  };

  /**
   * Searches the catalog and, with its first page, this machine's session
   * index, which the catalog leaves out. The index is read whole, so its
   * matches come with the first page and still show when the backend can't
   * be read. An index that can't be read only loses its own matches.
   */
  const searchDroids: DroidsSearchReader | undefined = catalog
    ? async (query, options) => {
        if (options.cursors) return await catalog.search(query, options);
        const localMatches = searchLocalDroids(query);
        const page = await catalog
          .search(query, options)
          .catch((error: unknown) => ({ error }));
        const local = await localMatches;
        // A search dropped while it read leaves the newer one's matches alone.
        options.signal.throwIfAborted();
        if ('error' in page) {
          if (!local) throw page.error;
          catalog.addLocalMatches(local);
          return { droids: local, failed: true };
        }
        const listed = new Set(page.droids.map((droid) => droid.sessionId));
        const unlisted = (local ?? []).filter(
          (droid) => !listed.has(droid.sessionId)
        );
        catalog.addLocalMatches(unlisted);
        return { ...page, droids: [...page.droids, ...unlisted] };
      }
    : undefined;

  /** Loads droids older than the window; a failure goes in the notice line. */
  const loadOlderDroids = async (): Promise<void> => {
    try {
      await catalog?.loadOlder();
    } catch (error) {
      setFeedback(
        getI18n().t('common:droidsView.loadOlderFailed', {
          error: safeDroidText(errorMessage(error)),
        })
      );
    }
  };

  const updateContext = (patch: NewDroidContextOverrides): void => {
    setState((previous) => ({
      ...previous,
      contextOverrides: { ...previous.contextOverrides, ...patch },
    }));
  };

  const describeUnavailableWorktree = (
    support: DroidsWorktreeSupport.NotGit | DroidsWorktreeSupport.Unsupported,
    machineId: string,
    cwd: string
  ): string =>
    getWorktreeUnavailableMessage(support, {
      machine: getDroidMachineName(
        machineId,
        machinesRef.current.get(machineId)
      ),
      folder: safeDroidText(shortenHomePath(cwd)),
    });

  const recordWorktreeCheck = (
    key: string,
    support: DroidsWorktreeSupport
  ): void => {
    const next = new Map(worktreeChecksRef.current).set(key, support);
    worktreeChecksRef.current = next;
    setWorktreeChecks(next);
  };

  /**
   * Drops the armed worktree once the target folder turns out unable to hold
   * one, saying why, unless the target moved on meanwhile.
   */
  const dropUnavailableWorktree = (
    machineId: string,
    cwd: string,
    support: DroidsWorktreeSupport
  ): void => {
    const current = contextRef.current;
    if (
      !isWorktreeUnavailable(support) ||
      !current?.worktree ||
      current.template ||
      current.machineId !== machineId ||
      current.cwd !== cwd
    ) {
      return;
    }
    setState((previous) => ({
      ...previous,
      contextOverrides: { ...previous.contextOverrides, worktree: undefined },
      feedback: describeUnavailableWorktree(support, machineId, cwd),
    }));
  };

  /** Asks a connected machine about a folder; asks in flight share one answer. */
  const probeWorktree = (
    machineId: string,
    cwd: string
  ): Promise<DroidsWorktreeSupport> => {
    const key = getWorktreeCheckKey(machineId, cwd);
    const pending = worktreeProbes.current.get(key);
    if (pending) return pending;
    const probe = (async () => {
      const support = await inventory
        .getController(machineId)
        .then(async (controller) => {
          // The machine's git lookup takes the path as written, so `~` and
          // relative folders are resolved there first.
          const folder = await controller.validateWorkingDirectory(cwd);
          // A missing folder is refused when a droid starts there.
          if (!folder.isValid) return DroidsWorktreeSupport.Unknown;
          return checkRemoteWorktree(controller, folder.resolvedPath ?? cwd);
        })
        .catch((error: unknown) => {
          logWarn('[DroidsView] Cannot probe worktrees for the target line', {
            machineId,
            cause: error,
          });
          return DroidsWorktreeSupport.Unknown;
        });
      worktreeProbes.current.delete(key);
      recordWorktreeCheck(key, support);
      dropUnavailableWorktree(machineId, cwd, support);
      return support;
    })();
    worktreeProbes.current.set(key, probe);
    return probe;
  };

  /**
   * Asks the target machine about its folder once it is connected, unless it
   * answered since it last connected. Never wakes a machine just to ask.
   */
  const requestWorktreeCheck = (): void => {
    const current = contextRef.current;
    if (
      !current ||
      current.template ||
      current.machineId === LOCAL_MACHINE_ID
    ) {
      return;
    }
    const key = getWorktreeCheckKey(current.machineId, current.cwd);
    const known = worktreeChecksRef.current.has(key);
    if (
      machinesRef.current.get(current.machineId)?.state !==
      MachineState.Connected
    ) {
      // Its droid may be updated before it connects again.
      if (known) {
        const next = new Map(worktreeChecksRef.current);
        next.delete(key);
        worktreeChecksRef.current = next;
        setWorktreeChecks(next);
      }
      return;
    }
    if (!known) void probeWorktree(current.machineId, current.cwd);
  };

  /**
   * Whether new droids may start in a new worktree of the target folder. A
   * machine that isn't connected isn't woken: its folder is checked when a
   * droid starts.
   */
  const checkWorktree = async (): Promise<WorktreeCheck> => {
    const current = contextRef.current;
    if (!current || current.template) {
      return {
        ok: false,
        error: getI18n().t('common:droidsView.worktreeTemplate'),
      };
    }
    const { machineId, cwd } = current;
    let support: DroidsWorktreeSupport;
    if (machineId === LOCAL_MACHINE_ID) {
      support = getLocalWorktreeSupport(cwd);
    } else if (
      machinesRef.current.get(machineId)?.state !== MachineState.Connected
    ) {
      return { ok: true };
    } else {
      const known = worktreeChecksRef.current.get(
        getWorktreeCheckKey(machineId, cwd)
      );
      support =
        known && known !== DroidsWorktreeSupport.Unknown
          ? known
          : await probeWorktree(machineId, cwd);
    }
    return isWorktreeUnavailable(support)
      ? {
          ok: false,
          error: describeUnavailableWorktree(support, machineId, cwd),
        }
      : { ok: true };
  };

  /**
   * Points the composer at a machine. A folder given is remembered for that
   * machine; without one, the folder picked there before is used, else its
   * default. An armed worktree is dropped, with the reason returned, where
   * the folder is known unable to hold one; another machine that hasn't
   * answered yet drops it once it does. `worktreeSupport` is what is known
   * so far about the folder, unset while another machine hasn't answered.
   */
  const setTarget = (
    machineId: string,
    cwd?: string
  ): {
    worktreeRefusal: string | undefined;
    worktreeSupport: DroidsWorktreeSupport | undefined;
  } => {
    const folder =
      cwd ??
      getTargetFolder(
        stateRef.current,
        machineId,
        machinesRef.current.get(machineId)
      );
    const support =
      machineId === LOCAL_MACHINE_ID
        ? getLocalWorktreeSupport(folder)
        : worktreeChecksRef.current.get(getWorktreeCheckKey(machineId, folder));
    const worktreeRefusal =
      contextRef.current?.worktree !== undefined &&
      isWorktreeUnavailable(support)
        ? describeUnavailableWorktree(support, machineId, folder)
        : undefined;
    folderChoiceRef.current += 1;
    if (machineId !== LOCAL_MACHINE_ID) {
      preInitArmed.current = true;
      preInitRetry.current = true;
      preInitRenew.current = true;
    }
    setState((previous) => ({
      ...previous,
      target: { kind: 'machine', machineId },
      pickedFolders:
        cwd === undefined
          ? previous.pickedFolders
          : new Map(previous.pickedFolders).set(machineId, cwd),
      contextOverrides:
        worktreeRefusal !== undefined
          ? { ...previous.contextOverrides, worktree: undefined }
          : previous.contextOverrides,
    }));
    dialTarget(machineId);
    loadModelDefaults(machineId);
    return { worktreeRefusal, worktreeSupport: support };
  };

  const setTemplateTarget = (template: SandboxEnvironment): void => {
    folderChoiceRef.current += 1;
    setState((previous) => ({
      ...previous,
      target: { kind: 'template', template },
      contextOverrides: { ...previous.contextOverrides, worktree: undefined },
    }));
  };

  /** Lists a machine's folders, waking it first when asked. */
  const loadMachineFolders = async (
    machineId: string,
    wake: boolean
  ): Promise<MachineFolderList> => {
    if (wake) await inventory.connect(machineId, ComputerConnectIntent.Wake);
    return inventory.listFolders(machineId);
  };

  /**
   * Resolves a folder typed or picked for a machine. A relative path is taken
   * from the composer's folder when that machine is the target, else from
   * this machine's folder for new droids; another machine resolves it
   * itself. A machine that isn't connected isn't woken: its folder is checked
   * when a droid starts.
   */
  const resolveFolder = async (
    current: NewDroidContext,
    machineId: string,
    rawPath: string
  ): Promise<ResolvedFolder> => {
    if (machineId === LOCAL_MACHINE_ID) {
      const base =
        current.machineId === LOCAL_MACHINE_ID
          ? current.cwd
          : getTargetFolder(
              stateRef.current,
              LOCAL_MACHINE_ID,
              machinesRef.current.get(LOCAL_MACHINE_ID)
            );
      try {
        return {
          ok: true,
          cwd: resolveWorkingDirectoryPath(
            path.resolve(base, expandTilde(rawPath))
          ),
        };
      } catch (error) {
        return { ok: false, error: getCwdErrorMessage(error) };
      }
    }
    const requested =
      current.machineId === machineId
        ? joinRemoteFolder(current.cwd, rawPath)
        : rawPath;
    const machine = machinesRef.current.get(machineId);
    if (machine?.state !== MachineState.Connected) {
      return { ok: true, cwd: requested };
    }
    try {
      return await checkRemoteFolder(
        await inventory.getController(machineId),
        requested,
        machine.name
      );
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  };

  /**
   * Starts a droid on another machine. Its row is listed at once and follows
   * the machine waking; if it doesn't start, the row keeps the task with the
   * reason.
   */
  const startRemote = (task: DroidTask): string => {
    const { context: droidContext } = task;
    // A worktree is made when the session starts, so it needs a new one.
    const preInitSessionId =
      task.templateLaunch || droidContext.worktree
        ? undefined
        : preInit.take(droidContext);
    const sessionId = preInitSessionId ?? generateUUID();
    const machineName = getDroidMachineName(
      droidContext.machineId,
      machinesRef.current.get(droidContext.machineId)
    );
    remoteTasks.current.set(sessionId, task);
    const templateLaunch = task.templateLaunch;
    const submitDroid = () =>
      adapter.submitIndependentDroid(
        {
          machineId: templateLaunch
            ? getTemplateLaunchMachineId(templateLaunch.templateId, sessionId)
            : droidContext.machineId,
          cwd: templateLaunch ? '' : droidContext.cwd,
          modelId: droidContext.modelId,
          reasoningEffort: droidContext.reasoningEffort,
          interactionMode: droidContext.interactionMode,
          autonomyLevel: droidContext.autonomyLevel,
          specModeModelId: droidContext.specModeModelId ?? undefined,
          specModeReasoningEffort:
            droidContext.specModeReasoningEffort ?? undefined,
          compactionThresholdCheckEnabled:
            droidContext.compactionThresholdCheckEnabled,
          ...(!templateLaunch &&
            droidContext.worktree && {
              worktree: {
                ...droidContext.worktree,
                promptSlug: buildWorktreePromptSlug(task.text),
              },
            }),
        },
        {
          sessionId,
          messageId: generateUUID(),
          requestId: generateUUID(),
          text: task.text,
          images: task.images,
          files: task.files,
        },
        {
          keepFailedRow: true,
          preInitialized: preInitSessionId !== undefined,
          prepare: async () => {
            if (!templateLaunch)
              return prepareRemoteStart(inventory, droidContext, machineName);
            const computer = await templateLaunch.prepare();
            const remoteContext = {
              ...droidContext,
              template: undefined,
              machineId: computer.id,
              cwd: getComputerStartFolder(computer),
            };
            return {
              ...(await prepareRemoteStart(
                inventory,
                remoteContext,
                computer.name
              )),
              machineId: computer.id,
            };
          },
          beforeSend: templateLaunch ? () => templateLaunch.claim() : undefined,
          onStartFailure: templateLaunch
            ? () => templateLaunch.cleanup()
            : undefined,
        }
      );
    void (
      templateLaunch
        ? templateLaunch.untilStarted(sessionId, submitDroid)
        : submitDroid()
    ).then(
      () => {
        remoteTasks.current.delete(sessionId);
      },
      (error: unknown) => {
        logWarn('[DroidsView] A droid on another machine did not start', {
          sessionId,
          machineId: droidContext.machineId,
          cause: error,
        });
      }
    );
    return sessionId;
  };

  /**
   * Starts a droid with the composer's text. Resolves false when it did not
   * start, so the composer puts the draft back. `overrides` apply to this
   * droid only, such as the model a command asks for.
   */
  const submit = async (
    text: string,
    images?: ImageAttachment[],
    options?: ChatSubmitOptions,
    overrides?: Partial<NewDroidContext>
  ): Promise<boolean> => {
    const droidContext = contextRef.current
      ? { ...contextRef.current, ...overrides }
      : undefined;
    const files = options?.files;
    if (!droidContext || submittingRef.current) return false;
    if (!text.trim() && !images?.length && !files?.length) return false;
    if (droidContext.template) {
      if (
        !templatesEnabled ||
        !isSandboxEnvironmentLaunchable(droidContext.template)
      ) {
        setFeedback(getI18n().t('common:droidsView.templateNotReady'));
        return false;
      }
      const templateLaunch = new TemplateComputerLaunch({
        templateId: droidContext.template.id,
        name: buildTemplateComputerName(droidContext.template.name),
      });
      const sessionId = startRemote({
        context: droidContext,
        text,
        images,
        files,
        templateLaunch,
      });
      setState((previous) => ({
        ...previous,
        feedback: undefined,
        selectedId: sessionId,
      }));
      return true;
    }
    if (droidContext.machineId !== LOCAL_MACHINE_ID) {
      const sessionId = startRemote({
        context: droidContext,
        text,
        images,
        files,
      });
      // The next droid's session starts once the user types for it.
      preInitArmed.current = false;
      setState((previous) => ({
        ...previous,
        feedback: undefined,
        selectedId: sessionId,
      }));
      return true;
    }
    submittingRef.current = true;
    setState((previous) => ({
      ...previous,
      submitting: true,
      feedback: undefined,
    }));
    const sessionId = generateUUID();
    try {
      await adapter.submitIndependentDroid(
        {
          cwd: droidContext.cwd,
          modelId: droidContext.modelId,
          reasoningEffort: droidContext.reasoningEffort,
          interactionMode: droidContext.interactionMode,
          autonomyLevel: droidContext.autonomyLevel,
          specModeModelId: droidContext.specModeModelId ?? undefined,
          specModeReasoningEffort:
            droidContext.specModeReasoningEffort ?? undefined,
          compactionThresholdCheckEnabled:
            droidContext.compactionThresholdCheckEnabled,
          ...(droidContext.worktree && {
            worktree: {
              ...droidContext.worktree,
              promptSlug: buildWorktreePromptSlug(text),
            },
          }),
        },
        {
          sessionId,
          messageId: generateUUID(),
          requestId: generateUUID(),
          text,
          images,
          files,
        }
      );
      setState((previous) => ({
        ...previous,
        submitting: false,
        // A start can finish after the user moved into the list or its
        // filter; their selection, not the new droid, is what list actions
        // target then.
        selectedId:
          previous.focus === DroidsViewFocus.List ||
          previous.focus === DroidsViewFocus.Filter
            ? previous.selectedId
            : sessionId,
      }));
      return true;
    } catch (error) {
      logWarn('[DroidsView] A droid did not start', {
        sessionId,
        cause: error,
      });
      setState((previous) => ({
        ...previous,
        submitting: false,
        feedback: getI18n().t('common:droidsView.startFailed', {
          error: errorMessage(error),
        }),
      }));
      return false;
    } finally {
      submittingRef.current = false;
    }
  };

  /** Starts a droid that didn't start again, with the same task, machine and folder. */
  const retryFailedDroid = (sessionId: string): void => {
    const task = remoteTasks.current.get(sessionId);
    if (!task) return;
    remoteTasks.current.delete(sessionId);
    adapter.forgetFailedDroid(sessionId);
    const retryId = startRemote(task);
    setState((previous) => ({ ...previous, selectedId: retryId }));
  };

  /** Removes a droid that didn't start and puts its task back in the composer. */
  const removeFailedDroid = async (sessionId: string): Promise<void> => {
    const task = remoteTasks.current.get(sessionId);
    if (!task) return;
    // Claim the task before cleanup awaits, so Enter cannot race a removal.
    remoteTasks.current.delete(sessionId);
    if (task.templateLaunch) {
      try {
        await task.templateLaunch.cleanup();
      } catch (error) {
        remoteTasks.current.set(sessionId, task);
        setFeedback(errorMessage(error));
        return;
      }
    }
    adapter.forgetFailedDroid(sessionId);
    const current = composerStore.getState().active;
    const text = current.text.trim()
      ? `${current.text}\n\n${task.text}`
      : task.text;
    composerStore.setText(text, text.length);
    composerStore.setAttachments((attachments) => ({
      images: [...attachments.images, ...(task.images ?? [])],
      files: [...attachments.files, ...(task.files ?? [])],
    }));
  };

  /**
   * Connects to a machine for a keypress on it or its droids; see
   * {@link connectRemoteMachine}. `machine` is its inventory entry when the
   * caller lists it, as a Missions 2.0 session on another computer does
   * while this view's own list is off.
   */
  const connectMachine = (
    machineId: string,
    machine = machinesRef.current.get(machineId)
  ): Promise<string | undefined> =>
    connectRemoteMachine(machineId, machine, templateNames);

  /**
   * Connects to a droid's remote machine before acting on the droid there.
   * False after showing why the machine can't be reached.
   */
  const connectDroidMachine = async (machineId: string): Promise<boolean> => {
    const remoteMachineId = getRemoteDaemonMachineId(machineId);
    if (!remoteMachineId) return true;
    const unreachable = await connectMachine(remoteMachineId);
    if (unreachable) setFeedback(unreachable);
    return unreachable === undefined;
  };

  /** The listed droids above `droid`, nearest first, from `parents`. */
  const parentsOf = (
    droid: Pick<Droid, 'sessionId' | 'parentSessionId'>,
    parents: ReadonlyMap<string, string | null>
  ): string[] => {
    const found: string[] = [];
    let id = droid.parentSessionId;
    while (id && id !== droid.sessionId && !found.includes(id)) {
      found.push(id);
      id = parents.get(id) ?? null;
    }
    return found;
  };

  /**
   * Opens a droid with `open`, which ranks it among picks and first runs
   * the preparation given to it: connecting to the droid's remote machine,
   * then readying the droid to load there. Resolves true once the droid is
   * on screen. A joined droid that doesn't open, and that no later pick may
   * still open, is listed from the catalog again. Its session is never
   * closed here.
   *
   * A caller outside the view passes `say`, which hears that the machine
   * connects and, in place of the view's feedback, why the droid didn't
   * open. Once its `stillWanted` returns false, the open is called off.
   */
  const openDroid = async (
    droid: DroidToOpen,
    open: (
      sessionId: string,
      prepare: DroidSwitchPreparation,
      onFailed: (error: unknown) => void,
      stillWanted?: () => boolean
    ) => Promise<boolean>,
    outside?: { say: (line: string) => void; stillWanted?: () => boolean }
  ): Promise<boolean> => {
    const t = getI18n().t;
    const startedAt = performance.now();
    const { sessionId } = droid;
    const remoteMachineId = getRemoteDaemonMachineId(droid.machineId);
    const say = outside?.say ?? setFeedback;
    // Read from the inventory: the view's own machines are unset while it
    // is off.
    const findMachine = () =>
      inventory.getState().machines.find(({ id }) => id === remoteMachineId);
    const pick = {};
    // Picking a droid still opening joins its switch, which the first pick counts.
    const joinsPick = screenSwitches.isPending(sessionId);
    cancelledIds.current.delete(sessionId);
    let outcome = DroidOpenOutcome.Superseded;
    let phase = remoteMachineId
      ? DroidOpenPhase.Connecting
      : DroidOpenPhase.Loading;
    let showOpening: ReturnType<typeof setTimeout> | undefined;
    let tookLong: ReturnType<typeof setTimeout> | undefined;
    let stillTrying = false;
    const showLine = () => {
      openingPick.current = pick;
      setOpening({ sessionId, phase, stillTrying });
    };
    // A pick stopped with Esc and picked again joins its switch, which shows
    // its line again.
    if (joinsPick && openingPick.current === null) {
      openingLines.current.get(sessionId)?.();
    }
    const prepare: DroidSwitchPreparation = async (isNewest) => {
      openingLines.current.set(sessionId, showLine);
      // A later pick owns the opening line.
      showOpening = setTimeout(() => {
        if (isNewest()) showLine();
      }, DROIDS_VIEW_LOADING_SESSION_DELAY_MS);
      if (remoteMachineId) {
        const machine = findMachine();
        if (outside && machine?.state !== MachineState.Connected) {
          say(
            t('common:newMission.progressConnecting', {
              machine: getDroidMachineName(
                remoteMachineId,
                machine,
                templateNames
              ),
            })
          );
        }
        tookLong = setTimeout(() => {
          stillTrying = true;
          if (openingPick.current === pick) showLine();
        }, DROIDS_VIEW_OPEN_STILL_TRYING_MS);
        const unreachable = await connectMachine(remoteMachineId, machine);
        // A droid picked while this machine connected wins the screen.
        if (!isNewest()) return false;
        if (unreachable) {
          outcome = DroidOpenOutcome.Unreachable;
          say(unreachable);
          return false;
        }
        phase = DroidOpenPhase.Loading;
        if (openingPick.current === pick) showLine();
      }
      if (await prepareDroidToOpen(droid, isNewest)) {
        joinedForPicks.current.add(sessionId);
      }
      return true;
    };
    try {
      const opened = await open(
        sessionId,
        prepare,
        (error) => {
          outcome = DroidOpenOutcome.Error;
          if (
            remoteMachineId &&
            adapter.isConnectionLossFailure(error, remoteMachineId)
          ) {
            const machine = findMachine();
            const name = getDroidMachineName(
              remoteMachineId,
              machine,
              templateNames
            );
            say(getMachineOfflineMessage(machine?.kind, name, error));
            return;
          }
          say(
            t('common:droidsView.openFailed', { error: errorMessage(error) })
          );
        },
        outside?.stillWanted
      );
      if (opened) outcome = DroidOpenOutcome.Opened;
      const parents = new Map(
        droidsRef.current.map((listed) => [
          listed.sessionId,
          listed.parentSessionId,
        ])
      );
      if (opened) {
        // The droids above an opened subagent stay listed with it.
        for (const id of [sessionId, ...parentsOf(droid, parents)]) {
          joinedForPicks.current.delete(id);
        }
      }
      // Droids on screen or still being opened, and the droids above them.
      // Forgetting a joined droid forgets the subagents under it as well.
      const kept = new Set<string>();
      for (const listed of droidsRef.current) {
        if (!screenSwitches.isShownOrPending(listed.sessionId)) continue;
        kept.add(listed.sessionId);
        for (const id of parentsOf(listed, parents)) kept.add(id);
      }
      // A join waits while something under it may still open, so whichever
      // pick settles checks them all.
      for (const id of [...joinedForPicks.current]) {
        if (kept.has(id) || screenSwitches.isShownOrPending(id)) continue;
        joinedForPicks.current.delete(id);
        adapter.forgetJoinedDroid(id);
      }
      return opened;
    } catch (error) {
      outcome = DroidOpenOutcome.Error;
      throw error;
    } finally {
      clearTimeout(showOpening);
      clearTimeout(tookLong);
      if (openingLines.current.get(sessionId) === showLine) {
        openingLines.current.delete(sessionId);
      }
      if (openingPick.current === pick) {
        openingPick.current = null;
        setOpening(undefined);
      }
      if (!joinsPick) {
        const cancelled = cancelledIds.current.delete(sessionId);
        recordDroidOpen(
          cancelled && outcome === DroidOpenOutcome.Superseded
            ? DroidOpenOutcome.Cancelled
            : outcome,
          remoteMachineId
            ? DroidExecutionLocation.Remote
            : DroidExecutionLocation.Local,
          startedAt
        );
      }
    }
  };

  /**
   * Stops opening the droid being opened, if any, and says whether one was.
   * One already taking the screen can't be stopped. Its machine may still
   * connect; picking the droid again carries on.
   */
  const cancelOpen = (): boolean => {
    const sessionId = screenSwitches.getAbandonableNewestPick();
    if (sessionId === undefined) return false;
    cancelledIds.current.add(sessionId);
    openingPick.current = null;
    setOpening(undefined);
    void screenSwitches.abandonPicks();
    return true;
  };

  /**
   * Force reboots a machine. `onSending` runs when the request goes out;
   * a reboot that wasn't sent or failed says why in the feedback line.
   */
  const forceRebootMachine = async (
    machineId: string,
    { onSending }: { onSending: () => void }
  ): Promise<void> => {
    const t = getI18n().t;
    const result = await inventory.forceReboot(machineId, { onSending });
    const machine = getDroidComputerName(
      machineId,
      machinesRef.current.get(machineId),
      templateNames
    );
    switch (result.outcome) {
      case ForceRebootOutcome.Sent:
        return;
      case ForceRebootOutcome.ConnectPending:
        setFeedback(t('common:droidsView.rebootConnectPending'));
        return;
      case ForceRebootOutcome.Unlisted:
        setFeedback(t('common:droidsView.rebootUnlisted', { machine }));
        return;
      case ForceRebootOutcome.Failed:
        setFeedback(
          t('common:droidsView.rebootFailed', {
            machine,
            error: safeDroidText(result.message),
          })
        );
        return;
      default:
        assertNever(result);
    }
  };

  /**
   * Called after each render of the view: starts the session for the target
   * machine and folder once armed, and closes it when the target moves to
   * this machine or a template.
   */
  const syncPreInit = (): void => {
    const preInitTarget = preInitArmed.current
      ? getPreInitTarget(contextRef.current)
      : undefined;
    if (!preInitTarget) {
      preInit.discard();
      return;
    }
    const retry = preInitRetry.current;
    const renew = preInitRenew.current;
    preInitRetry.current = false;
    preInitRenew.current = false;
    preInit.ensure(preInitTarget, { retry, renew });
  };

  /** Only typing arms: a draft the app puts back is no sign of a new droid. */
  const onDraftEdited = (): void => {
    if (!composerStore.getState().active.text.trim()) return;
    preInitArmed.current = true;
    preInitRenew.current = true;
    // Typing redraws only the composer, not the view that syncs after it.
    syncPreInit();
  };

  const targetMachineName = context
    ? getDroidMachineName(context.machineId, targetMachine)
    : '';
  // The context is a new object each render; a stable list keeps the
  // composer from refiltering its menu on every one.
  const targetCwd = context?.cwd;
  const targetTemplate =
    target.kind === 'template' ? target.template : undefined;
  const targetSlashCommands = useMemo(
    () =>
      targetCwd === undefined
        ? undefined
        : getTargetSlashCommands(
            {
              machineId: targetMachineId,
              cwd: targetCwd,
              template: targetTemplate,
            },
            preInitState,
            targetMachineName,
            isBuiltinCommand
          ),
    [
      targetMachineId,
      targetCwd,
      targetTemplate,
      preInitState,
      targetMachineName,
    ]
  );
  const preInitTarget = getPreInitTarget(context);
  const preInitMachineId = preInitTarget?.machineId;
  const preInitCwd = preInitTarget?.cwd;
  /**
   * A new search for each machine and folder, so the composer drops the files
   * it found on the previous one. A bare `@` searches during its keypress,
   * before the render that starts the session for typing, so the search
   * starts it itself.
   */
  const searchPreInitFiles = useMemo(() => {
    if (preInitMachineId === undefined || preInitCwd === undefined) {
      return undefined;
    }
    const searchTarget = { machineId: preInitMachineId, cwd: preInitCwd };
    return (params: FileSearchParams) => {
      preInitArmed.current = true;
      preInit.ensure(searchTarget, { renew: true });
      return preInit.searchFiles(params);
    };
  }, [preInit, preInitMachineId, preInitCwd]);
  const targetSearchFiles: ChatFileSearch | undefined = context?.template
    ? searchNoFiles
    : searchPreInitFiles;

  const targetMachines = machines.filter(isTargetMachine);
  const shownMachineCount = machines.filter((machine) =>
    isShownMachine(machine, droidMachineIds)
  ).length;
  const targets: DroidTarget[] = [
    ...targetMachines.map((machine): DroidTarget => ({
      kind: 'machine',
      machineId: machine.id,
    })),
    ...(templatesEnabled
      ? templateCatalog.templates.map((template): DroidTarget => ({
          kind: 'template',
          template,
        }))
      : []),
  ];
  // Droid Computers and environments are created in the Factory-hosted web
  // app, so only CLIs that can reach it offer to.
  const machinePickerCreates: MachinePickerCreateKind[] = [
    ...(enabled && environmentsAvailable
      ? [MachinePickerCreateKind.Computer]
      : []),
    ...(templatesEnabled ? [MachinePickerCreateKind.Environment] : []),
  ];

  return {
    droids,
    sections,
    /** Idle top-level droids active since they were last on screen. */
    unseenIds,
    /** Records the droid as seen now, while it is on screen. */
    markSeen,
    readDroidNode,
    state,
    context,
    /** `context` with the target machine's model fallback applied. */
    effectiveContext,
    /** Why the status row shows another model than the one chosen. */
    modelFallback,
    /** Whether the next droid can start in a new worktree; unset for a template. */
    worktreeSupport,
    requestWorktreeCheck,
    checkWorktree,
    machines,
    machinesById,
    targetMachine,
    /** Machines new droids can be pointed at, in `machines` order. */
    targetMachines,
    targets,
    /** The machine picker's rows that open the web app to create a target. */
    machinePickerCreates,
    templateCatalog,
    /** Template names by id, which template computers go by. */
    templateNames,
    templatesEnabled,
    /** Whether New Mission offers template computers as mission leads. */
    missionTemplatesEnabled,
    refreshTargets: refreshTargetsAndWorktrees,
    /** Makes the next target refresh fetch even a fresh catalog. */
    markTargetsStale: () => {
      targetsStaleRef.current = true;
    },
    /** Whether a target refresh is owed since {@link markTargetsStale}. */
    areTargetsStale: () => targetsStaleRef.current,
    /**
     * Loads the template catalog behind `templateNames`, unless it is fresh
     * and not `force`d.
     */
    loadTemplates: (force?: boolean) => loadTemplates(force),
    setTemplateTarget,
    /** Machines the view lists: targets, plus unlisted ones running droids. */
    shownMachineCount,
    /** A machine column shows once there are remote machines. */
    showMachines: shownMachineCount > 1,
    setState,
    inputApiRef,
    conversationDrafts,
    /** Switches the conversation on screen between droids. */
    screenSwitches,
    composerStore,
    enter,
    /**
     * Starts a folder choice, dropping any still pending. The check stays
     * true until the view is entered again, the target changes, another
     * choice starts or `dropFolderChoice` is called.
     */
    trackFolderChoice: () => {
      folderChoiceRef.current += 1;
      const choice = folderChoiceRef.current;
      return () => folderChoiceRef.current === choice;
    },
    dropFolderChoice: () => {
      folderChoiceRef.current += 1;
    },
    loadTargetModelDefaults,
    syncPreInit,
    /** Closes the session started for the composer's target, if any. */
    discardPreInit: () => preInit.discard(),
    /**
     * The skills and custom commands the composer suggests on another
     * machine; undefined on this machine, whose own catalog applies.
     */
    targetSlashCommands,
    /** Searches the target folder for @ suggestions on another machine. */
    targetSearchFiles,
    discoverTargets,
    /**
     * Keeps droids from elsewhere relisting, every machine connected and the
     * backend checked while the view is open, and listed machines connected
     * from then on. Asks the inventory for the computers mission agents run
     * on, which no list names: at once, as they list and after each load.
     */
    holdMachineConnections: () => {
      const releaseReachability = reachability.hold();
      const releaseConnections = inventory.holdConnections();
      const releaseCatalog = catalog?.hold({
        measureLoad: measureNextLoad.current,
      });
      measureNextLoad.current = false;
      const lookUpAgentComputers = () => {
        // The load's own notice asks once it ends, while the view is open.
        if (!inventory.isLoaded()) return;
        void inventory.lookUpComputers(
          listDroids(
            [],
            [],
            readHeldMissionAgents(),
            getListedMissionAgents().getSnapshot()
          ).flatMap(({ machineId }) =>
            machineId === LOCAL_MACHINE_ID ? [] : [{ computerId: machineId }]
          )
        );
      };
      const unfollowAgents = [
        inventory,
        getListedMissionAgents(),
        getMissionRosterStores(),
      ].map((store) => store.subscribe(lookUpAgentComputers));
      lookUpAgentComputers();
      return () => {
        // A droid listing after the visit ends doesn't expand.
        pendingEntryRef.current = null;
        idleFoldRef.current = null;
        for (const unfollow of unfollowAgents) unfollow();
        releaseCatalog?.();
        releaseConnections();
        releaseReachability();
      };
    },
    expandLateEntry,
    revealIdle,
    /** The user folded or unfolded Idle, so it stays as they left it. */
    keepIdleFold: () => {
      idleFoldRef.current = null;
    },
    /**
     * Stops the droid the user came from taking focus once it lists, for
     * focus the user moved even if it comes back to where entering left it.
     */
    releaseEntryFocus: () => {
      const pending = pendingEntryRef.current;
      if (pending) pendingEntryRef.current = { ...pending, focus: undefined };
    },
    /**
     * Lists the agents of these leads' missions from their listings, so a
     * folded lead reads as its agents do, until the returned release runs or
     * the next call replaces them; once released they stay as last listed.
     */
    followMissionLeads: (leads: readonly Droid[]) =>
      getListedMissionAgents().follow(leads),
    /**
     * Lists the agents of each mission whose lead is expanded, with their
     * previews, until the returned release runs.
     */
    holdMissions: (leads: readonly Droid[]) => {
      const releases = leads.flatMap((lead) => {
        if (!isMissionV2Lead(lead.mission)) return [];
        const store = getMissionRosterStore(lead.mission.missionId);
        return [store.hold(lead.mission, lead.machineId), store.holdPanel()];
      });
      return () => {
        for (const release of releases) release();
      };
    },
    /** Reads the latest message of droids from elsewhere among the rows on screen. */
    requestPreviews: (sessionIds: readonly string[]) =>
      catalog?.requestPreviews(sessionIds),
    /** Dials the machines that stay on screen with droids from elsewhere. */
    setMachinesOnScreen: (
      machineIds: readonly string[],
      selectedSessionId?: string
    ) => catalog?.setMachinesOnScreen(machineIds, selectedSessionId),
    /** Relists droids started elsewhere, such as after a stop or archive. */
    refreshElsewhereDroids: () => {
      void catalog?.refresh();
    },
    /** How far droids started elsewhere have loaded. */
    catalogLoad,
    /** Factory's backend stopped answering while the view was open. */
    offline,
    loadOlderDroids,
    /**
     * Searches remote droids by title or session id, however old; unset
     * while the Droids view is off.
     */
    searchDroids,
    /** The latest message read of each search match the list doesn't hold. */
    matchPreviews,
    /** Remote droids archived since they were listed, which a search may still hold. */
    archivedIds,
    connectMachine,
    connectDroidMachine,
    openDroid,
    cancelOpen,
    /**
     * The droid being opened, after a short wait, whether it waits on its
     * machine or its session, and whether it has for a while.
     */
    opening,
    forceRebootMachine,
    onDraftEdited,
    setFeedback,
    updateContext,
    setTarget,
    loadMachineFolders,
    resolveFolder,
    submit,
    retryFailedDroid,
    removeFailedDroid,
  };
}
