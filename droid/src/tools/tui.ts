import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { MissionV2SessionKind } from '@factory/common/session';
import {
  todoWriteTool,
  applyPatchCliTool,
  createCliTool,
  editCliTool,
  grepSearchCliTool,
  searchSessionsCliTool,
  globSearchCliTool,
  lsCliTool,
  readCliTool,
  generateDroidCliTool,
  exitSpecModeTool,
  askUserTool,
  proposeWorkstreamTool,
  webSearchTool,
  fetchUrlTool,
  slackPostFileTool,
  slackPostMessageTool,
  slackCreateOrUpdateCodeChannelTool,
  slackArchiveCodeChannelTool,
  slackListChannelsTool,
  storeAgentReadinessReportRemoteTool,
  getAgentEffectivenessUsageTool,
  renderAgentEffectivenessReportTool,
  skillTool,
  proposeMissionTool,
  startMissionRunTool,
  endFeatureRunTool,
  dismissHandoffItemsTool,
  taskOutputCliTool,
  taskStopCliTool,
  toolSearchCliTool,
  upgradeSessionModelCliTool,
  connectAppTool,
  decisionModelTool,
  generateImageTool,
  scriptCliTool,
  waitForScriptCliTool,
  spawnAgentTool,
  listAgentsTool,
  sendMessageTool,
  interruptAgentTool,
  renameAgentTool,
  archiveAgentTool,
  createListenerTool,
  stageSettingsChangesTool,
} from '@factory/droid-core/tools/definitions';
import { EVALUATION_CLI_TOOLS } from '@factory/droid-core/tools/definitions/cli';
import { executeCliWithBackgroundTool } from '@factory/droid-core/tools/definitions/cli/executeCliWithBackground';
import { logException } from '@factory/logging';
import { fetchFeatureFlags, getFlag } from '@factory/runtime/feature-flags';
import { getMissionV2SessionTagMetadata } from '@factory/utils/session';

import { getEnv, getRuntimeAuthConfig } from '@/environment';
import {
  initSubagentsRemoteExecutionFlag,
  isSearchSessionsToolEnabled,
} from '@/feature-flags/service';
import {
  isReplLifecycleToolAvailable,
  isScriptStartToolAvailable,
} from '@/repl/settings';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import {
  isMissionsV2FlagEnabled,
  isMissionsV2SharedContextEnabled,
} from '@/services/mission/missionV2Access';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { ApplyPatchCliExecutor } from '@/tools/executors/client/apply-patch-cli';
import { AskUserExecutor } from '@/tools/executors/client/ask-user';
import { ConnectAppCliExecutor } from '@/tools/executors/client/connectors/connect-app-cli';
import { CreateCliExecutor } from '@/tools/executors/client/create-cli';
import { DecisionModelCliExecutor } from '@/tools/executors/client/decision-model-cli';
import { EditCliExecutor } from '@/tools/executors/client/edit-cli';
import { CreateDatasetCliExecutor } from '@/tools/executors/client/evaluations/create-dataset';
import { CreateEvalRunCliExecutor } from '@/tools/executors/client/evaluations/create-eval-run';
import { ListDatasetsCliExecutor } from '@/tools/executors/client/evaluations/list-datasets';
import { ListEvalPresetsCliExecutor } from '@/tools/executors/client/evaluations/list-eval-presets';
import { ListEvalRunsCliExecutor } from '@/tools/executors/client/evaluations/list-eval-runs';
import { ReadDatasetCliExecutor } from '@/tools/executors/client/evaluations/read-dataset';
import { ReadEvalRunCliExecutor } from '@/tools/executors/client/evaluations/read-eval-run';
import { SaveEvalPresetCliExecutor } from '@/tools/executors/client/evaluations/save-eval-preset';
import { ExecuteCliExecutor } from '@/tools/executors/client/execute-cli';
import { ExitSpecModeExecutor } from '@/tools/executors/client/exit-spec-mode';
import { FetchUrlExecutor } from '@/tools/executors/client/fetch-url-cli';
import { GenerateDroidCliExecutor } from '@/tools/executors/client/generate-droid-cli';
import { GenerateImageExecutor } from '@/tools/executors/client/generate-image-cli';
import { GetAgentEffectivenessUsageCliExecutor } from '@/tools/executors/client/get-agent-effectiveness-usage-cli';
import { CliGlobSearchExecutor } from '@/tools/executors/client/glob-search-cli';
import { GrepSearchCliExecutor } from '@/tools/executors/client/grep-search-cli';
import { LsCliExecutor } from '@/tools/executors/client/ls-cli';
import { DismissHandoffItemsExecutor } from '@/tools/executors/client/mission/dismiss-handoff-items';
import { EndFeatureRunExecutor } from '@/tools/executors/client/mission/end-feature-run';
import { ProposeMissionExecutor } from '@/tools/executors/client/mission/propose-mission';
import { StartMissionRunExecutor } from '@/tools/executors/client/mission/start-mission-run';
import { ArchiveAgentExecutor } from '@/tools/executors/client/mission-v2/archive-agent';
import { CreateListenerExecutor } from '@/tools/executors/client/mission-v2/create-listener';
import { InterruptAgentExecutor } from '@/tools/executors/client/mission-v2/interrupt-agent';
import { ListAgentsExecutor } from '@/tools/executors/client/mission-v2/list-agents';
import { RenameAgentExecutor } from '@/tools/executors/client/mission-v2/rename-agent';
import { SendMessageExecutor } from '@/tools/executors/client/mission-v2/send-message';
import { SpawnAgentExecutor } from '@/tools/executors/client/mission-v2/spawn-agent';
import { ProposeWorkstreamExecutor } from '@/tools/executors/client/propose-workstream';
import { ReadCliExecutor } from '@/tools/executors/client/read-cli';
import { RenderAgentEffectivenessReportCliExecutor } from '@/tools/executors/client/render-agent-effectiveness-report-cli';
import {
  createScriptCliExecutor,
  createWaitForScriptCliExecutor,
} from '@/tools/executors/client/script-cli';
import { SearchSessionsCliExecutor } from '@/tools/executors/client/search-sessions-cli';
import { UpgradeSessionModelExecutor } from '@/tools/executors/client/session-model-upgrade';
import { SlackArchiveCodeChannelCliExecutor } from '@/tools/executors/client/slack/slack-archive-code-channel-cli';
import { SlackCreateOrUpdateCodeChannelCliExecutor } from '@/tools/executors/client/slack/slack-create-or-update-code-channel-cli';
import { SlackListChannelsCliExecutor } from '@/tools/executors/client/slack/slack-list-channels-cli';
import { SlackPostFileCliExecutor } from '@/tools/executors/client/slack/slack-post-file-cli';
import { SlackPostMessageCliExecutor } from '@/tools/executors/client/slack/slack-post-message-cli';
import { StageSettingsChangesCliExecutor } from '@/tools/executors/client/stage-settings-changes-cli';
import { StoreAgentReadinessReportCliExecutor } from '@/tools/executors/client/store-agent-readiness-report-cli';
import { TaskOutputCliExecutor } from '@/tools/executors/client/task-output-cli';
import { TaskStopCliExecutor } from '@/tools/executors/client/task-stop-cli';
import { TodoWriteCliExecutor } from '@/tools/executors/client/todo-write-cli';
import { ToolSearchCliExecutor } from '@/tools/executors/client/tool-search-cli';
import { WebSearchExecutor } from '@/tools/executors/client/web-search';
import { SkillExecutor } from '@/tools/executors/SkillExecutor';
import {
  initializeTaskToolManager,
  reconcileTaskToolRemoteExecution,
} from '@/tools/managers/taskToolManager';
import { getTUIToolRegistry, registerBuiltinTuiTool } from '@/tools/registry';
import { registerHackbotNativeTools } from '@/tools/hackbot';
import type { BuiltinTuiTool } from '@/tools/types';

import type { z } from 'zod';

interface TuiToolsState {
  scriptLifecycleAvailability?: boolean;
  toolsReadyPromise?: Promise<void>;
  disposed: boolean;
}

const tuiToolsStateDescriptor = createAgentServiceDescriptor({
  name: 'TuiToolsState',
  lifecycle: 'cwd',
  create: (): TuiToolsState => ({ disposed: false }),
  dispose: (state: TuiToolsState) => {
    state.disposed = true;
  },
});
const hostTuiToolsState = tuiToolsStateDescriptor.create();

function getTuiToolsState(): TuiToolsState {
  return getAgentScopedService(tuiToolsStateDescriptor) ?? hostTuiToolsState;
}

async function waitForE2EToolsReadyGate(): Promise<void> {
  const configuredPath = process.env.FACTORY_E2E_TOOLS_READY_GATE_FILE;
  if (!configuredPath) return;

  const fs = await import('node:fs');
  const path = await import('node:path');
  const gatePath = path.resolve(configuredPath);
  if (fs.existsSync(gatePath)) return;

  await new Promise<void>((resolve, reject) => {
    const watcher = fs.watch(path.dirname(gatePath));
    const finishIfReleased = (): void => {
      if (!fs.existsSync(gatePath)) return;
      watcher.close();
      resolve();
    };
    watcher.on('change', finishIfReleased);
    watcher.on('error', (error) => {
      watcher.close();
      reject(error);
    });
    finishIfReleased();
  });
}

function isScriptLifecycleToolAvailable(): boolean {
  const state = getTuiToolsState();
  if (state.scriptLifecycleAvailability !== undefined) {
    return state.scriptLifecycleAvailability;
  }
  const available = isReplLifecycleToolAvailable();
  state.scriptLifecycleAvailability = available;
  queueMicrotask(() => {
    if (state.scriptLifecycleAvailability === available) {
      state.scriptLifecycleAvailability = undefined;
    }
  });
  return available;
}

registerBuiltinTuiTool({
  tool: readCliTool,
  executorFactory: () => new ReadCliExecutor(),
});

registerBuiltinTuiTool({
  tool: lsCliTool,
  executorFactory: () => new LsCliExecutor(),
});

registerBuiltinTuiTool({
  tool: executeCliWithBackgroundTool,
  executorFactory: () => new ExecuteCliExecutor(),
});

registerBuiltinTuiTool({
  tool: editCliTool,
  executorFactory: () => new EditCliExecutor(),
});

registerBuiltinTuiTool({
  tool: applyPatchCliTool,
  executorFactory: () => new ApplyPatchCliExecutor(),
});

registerBuiltinTuiTool({
  tool: grepSearchCliTool,
  executorFactory: () => new GrepSearchCliExecutor(),
});

registerBuiltinTuiTool({
  // Read live, so its own rollout gate and the index's decide each turn's
  // catalog.
  tool: {
    ...searchSessionsCliTool,
    isToolEnabled: isSearchSessionsToolEnabled,
  },
  executorFactory: () => new SearchSessionsCliExecutor(),
});

registerBuiltinTuiTool({
  tool: globSearchCliTool,
  executorFactory: () => new CliGlobSearchExecutor(),
});

registerBuiltinTuiTool({
  tool: createCliTool,
  executorFactory: () => new CreateCliExecutor(),
});

registerBuiltinTuiTool({
  tool: exitSpecModeTool,
  executorFactory: () => new ExitSpecModeExecutor(),
});

/**
 * The executing session's place in a mission, read live so a tag stamped
 * after the catalog was first built still takes effect on the next turn.
 */
function getCurrentMissionV2Kind(): MissionV2SessionKind | undefined {
  if (!isMissionsV2FlagEnabled()) return undefined;
  return getMissionV2SessionTagMetadata(
    getSessionService().getCurrentSessionTags()
  )?.kind;
}

registerBuiltinTuiTool({
  tool: {
    ...spawnAgentTool,
    isToolEnabled: () =>
      getCurrentMissionV2Kind() === MissionV2SessionKind.Orchestrator,
  },
  executorFactory: () => new SpawnAgentExecutor(),
});

registerBuiltinTuiTool({
  tool: {
    ...createListenerTool,
    isToolEnabled: () =>
      getCurrentMissionV2Kind() === MissionV2SessionKind.Orchestrator &&
      isMissionsV2SharedContextEnabled() &&
      getFlag(FactoryFeatureFlags.Listeners),
  },
  executorFactory: () => new CreateListenerExecutor(),
});

registerBuiltinTuiTool({
  tool: {
    ...interruptAgentTool,
    isToolEnabled: () =>
      getCurrentMissionV2Kind() === MissionV2SessionKind.Orchestrator,
  },
  executorFactory: () => new InterruptAgentExecutor(),
});

registerBuiltinTuiTool({
  tool: {
    ...renameAgentTool,
    isToolEnabled: () =>
      getCurrentMissionV2Kind() === MissionV2SessionKind.Orchestrator,
  },
  executorFactory: () => new RenameAgentExecutor(),
});

registerBuiltinTuiTool({
  tool: {
    ...archiveAgentTool,
    isToolEnabled: () =>
      getCurrentMissionV2Kind() === MissionV2SessionKind.Orchestrator,
  },
  executorFactory: () => new ArchiveAgentExecutor(),
});

registerBuiltinTuiTool({
  tool: {
    ...listAgentsTool,
    isToolEnabled: () =>
      getCurrentMissionV2Kind() === MissionV2SessionKind.Orchestrator,
  },
  executorFactory: () => new ListAgentsExecutor(),
});

registerBuiltinTuiTool({
  tool: {
    ...sendMessageTool,
    isToolEnabled: () => getCurrentMissionV2Kind() !== undefined,
  },
  executorFactory: () => new SendMessageExecutor(),
});

registerBuiltinTuiTool({
  tool: askUserTool,
  executorFactory: () => new AskUserExecutor(),
});

registerBuiltinTuiTool({
  tool: proposeWorkstreamTool,
  executorFactory: () => new ProposeWorkstreamExecutor(),
});

registerBuiltinTuiTool({
  tool: webSearchTool,
  executorFactory: () => new WebSearchExecutor(),
});

registerBuiltinTuiTool({
  tool: todoWriteTool,
  executorFactory: () => new TodoWriteCliExecutor(),
});

registerBuiltinTuiTool({
  tool: fetchUrlTool,
  executorFactory: () => new FetchUrlExecutor(),
});

registerBuiltinTuiTool({
  tool: slackPostFileTool,
  executorFactory: () => new SlackPostFileCliExecutor(),
});

registerBuiltinTuiTool({
  tool: slackPostMessageTool,
  executorFactory: () => new SlackPostMessageCliExecutor(),
});

registerBuiltinTuiTool({
  tool: slackCreateOrUpdateCodeChannelTool,
  executorFactory: () => new SlackCreateOrUpdateCodeChannelCliExecutor(),
});

registerBuiltinTuiTool({
  tool: slackArchiveCodeChannelTool,
  executorFactory: () => new SlackArchiveCodeChannelCliExecutor(),
});

registerBuiltinTuiTool({
  tool: slackListChannelsTool,
  executorFactory: () => new SlackListChannelsCliExecutor(),
});

registerBuiltinTuiTool({
  tool: storeAgentReadinessReportRemoteTool,
  executorFactory: () => new StoreAgentReadinessReportCliExecutor(),
});

registerBuiltinTuiTool({
  tool: getAgentEffectivenessUsageTool,
  executorFactory: () => new GetAgentEffectivenessUsageCliExecutor(),
});

const {
  listEvalRuns,
  listDatasets,
  readDataset,
  readEvalRun,
  createEvalRun,
  listEvalPresets,
  saveEvalPreset,
  createDataset,
} = EVALUATION_CLI_TOOLS;
function registerEvaluationTool<TInputSchema extends z.ZodTypeAny>({
  tool,
  executorFactory,
}: BuiltinTuiTool<TInputSchema>): void {
  registerBuiltinTuiTool({
    tool: {
      ...tool,
      isToolEnabled: () => getFlag(FactoryFeatureFlags.AutoEvalPipeline),
    },
    executorFactory,
  });
}

const EVALUATION_TOOL_REGISTRATIONS = {
  listEvalRuns: () =>
    registerEvaluationTool({
      tool: listEvalRuns,
      executorFactory: () => new ListEvalRunsCliExecutor(),
    }),
  listDatasets: () =>
    registerEvaluationTool({
      tool: listDatasets,
      executorFactory: () => new ListDatasetsCliExecutor(),
    }),
  readDataset: () =>
    registerEvaluationTool({
      tool: readDataset,
      executorFactory: () => new ReadDatasetCliExecutor(),
    }),
  readEvalRun: () =>
    registerEvaluationTool({
      tool: readEvalRun,
      executorFactory: () => new ReadEvalRunCliExecutor(),
    }),
  createEvalRun: () =>
    registerEvaluationTool({
      tool: createEvalRun,
      executorFactory: () => new CreateEvalRunCliExecutor(),
    }),
  listEvalPresets: () =>
    registerEvaluationTool({
      tool: listEvalPresets,
      executorFactory: () => new ListEvalPresetsCliExecutor(),
    }),
  saveEvalPreset: () =>
    registerEvaluationTool({
      tool: saveEvalPreset,
      executorFactory: () => new SaveEvalPresetCliExecutor(),
    }),
  createDataset: () =>
    registerEvaluationTool({
      tool: createDataset,
      executorFactory: () => new CreateDatasetCliExecutor(),
    }),
} satisfies Record<keyof typeof EVALUATION_CLI_TOOLS, () => void>;

for (const register of Object.values(EVALUATION_TOOL_REGISTRATIONS)) {
  register();
}

registerBuiltinTuiTool({
  tool: {
    ...decisionModelTool,
    isToolEnabled: () => getFlag(FactoryFeatureFlags.DecisionModels),
  },
  executorFactory: () => new DecisionModelCliExecutor(),
});

registerBuiltinTuiTool({
  tool: renderAgentEffectivenessReportTool,
  executorFactory: () => new RenderAgentEffectivenessReportCliExecutor(),
});

registerBuiltinTuiTool({
  tool: generateDroidCliTool,
  executorFactory: () => new GenerateDroidCliExecutor(),
});

registerBuiltinTuiTool({
  tool: upgradeSessionModelCliTool,
  executorFactory: () => new UpgradeSessionModelExecutor(),
});

// Cloud connector tools are unavailable in airgap mode.
export function registerConnectorsTools(): void {
  if (getRuntimeAuthConfig().airgapEnabled) {
    return;
  }

  // Connected apps' tools are first-class deferred tools (loaded via
  // ToolSearch); ConnectApp produces connect links for apps not yet connected.
  getTUIToolRegistry().register({
    tool: connectAppTool,
    executorFactory: () => new ConnectAppCliExecutor(),
  });
}

// The generate_image tool is gated at availability time, not registration
// time: the image models are hidden from the model picker so image generation
// is reachable solely through this tool, and the org-managed
// `imageGenerationEnabled` enterprise control (absent/true = enabled) plus
// the org model policy (image models sit in the Model Access table; a policy
// that admits none leaves no model to drive) govern whether it is advertised.
// `isToolEnabled` re-reads the settings on every turn so an org policy that
// hydrates after registration (managed settings can land late) is honored
// without re-registering. The LLM proxy enforces the same controls server-side.
export function registerImageTools(): void {
  getTUIToolRegistry().register({
    tool: {
      ...generateImageTool,
      isToolEnabled: () => {
        const settingsService = getSettingsService();
        return (
          settingsService.getSettings().general?.imageGenerationEnabled !==
            false && settingsService.getImageGenerationModelIds().length > 0
        );
      },
    },
    executorFactory: () => new GenerateImageExecutor(),
  });
}

registerBuiltinTuiTool({
  tool: stageSettingsChangesTool,
  executorFactory: () => new StageSettingsChangesCliExecutor(),
});
registerBuiltinTuiTool({
  tool: {
    ...scriptCliTool,
    isToolEnabled: isScriptStartToolAvailable,
  },
  executorFactory: createScriptCliExecutor,
});
registerBuiltinTuiTool({
  tool: {
    ...waitForScriptCliTool,
    isToolEnabled: isScriptLifecycleToolAvailable,
  },
  executorFactory: createWaitForScriptCliExecutor,
});

registerBuiltinTuiTool({
  tool: taskOutputCliTool,
  executorFactory: () => new TaskOutputCliExecutor(),
});

registerBuiltinTuiTool({
  tool: taskStopCliTool,
  executorFactory: () => new TaskStopCliExecutor(),
});

// ToolSearch — client-side deferred tool loader (only meaningful when feature flag is on,
// but always registered; filtering happens in generateToolsFromRegistry based on deferred flag)
registerBuiltinTuiTool({
  tool: toolSearchCliTool,
  executorFactory: () => new ToolSearchCliExecutor(),
});

// Register Skill tool statically - filtering happens in generateToolsFromRegistry
registerBuiltinTuiTool({
  tool: skillTool,
  executorFactory: () => new SkillExecutor(),
});

// Mission decomposition tools
registerBuiltinTuiTool({
  tool: proposeMissionTool,
  executorFactory: () => new ProposeMissionExecutor(),
});

registerBuiltinTuiTool({
  tool: startMissionRunTool,
  executorFactory: () => new StartMissionRunExecutor(),
});

registerBuiltinTuiTool({
  tool: endFeatureRunTool,
  executorFactory: () => new EndFeatureRunExecutor(),
});

registerBuiltinTuiTool({
  tool: dismissHandoffItemsTool,
  executorFactory: () => new DismissHandoffItemsExecutor(),
});

// Daemon (Hackbot v8): 8 native gateway tools (4 core + 4 deferred), gated by
// `isHackbotAirgapSession()` so non-Hackbot sessions see zero `hb_*` tools.
registerHackbotNativeTools();

/**
 * Bring every flag-derived tool surface in line with one captured flag value:
 * the companion computer tools (ListComputers) and the Task tool's
 * schema/description (machine_name, remote section).
 */
async function applyRemoteExecutionToolset(
  enabled: boolean,
  state: TuiToolsState
): Promise<void> {
  const { registerComputerTools, unregisterComputerTools } =
    await import('@/tools/computer-tools');
  if (state.disposed) return;
  const runtimeConfig = getExecRuntimeConfig();
  const previousEnabled = runtimeConfig.isSubagentsRemoteExecutionEnabled();
  runtimeConfig.setSubagentsRemoteExecutionEnabled(enabled);
  try {
    await reconcileTaskToolRemoteExecution(enabled);
    if (state.disposed) return;
    if (enabled) {
      registerComputerTools();
    } else {
      unregisterComputerTools();
    }
  } catch (error) {
    if (state.disposed) return;
    runtimeConfig.setSubagentsRemoteExecutionEnabled(previousEnabled);
    try {
      await reconcileTaskToolRemoteExecution(previousEnabled);
    } catch (rollbackError) {
      logException(
        rollbackError,
        '[Tool] Failed to roll back Task remote-execution support'
      );
    }
    logException(
      error,
      '[Tool] Failed to hydrate Task remote-execution support'
    );
  }
}

async function hydrateTuiTools(
  state: TuiToolsState,
  flagsReady?: Promise<unknown>
): Promise<void> {
  await waitForE2EToolsReadyGate();
  if (state.disposed) return;
  const computerToolsPromise = import('@/tools/computer-tools');
  const loopToolPromise = import('@/tools/loop-tool');
  const flagFetchPromise = flagsReady ?? fetchFeatureFlags();

  initSubagentsRemoteExecutionFlag(undefined, flagFetchPromise);

  try {
    await flagFetchPromise;
  } catch (error) {
    logException(
      error,
      '[Tool] Failed to fetch feature flags before hydration'
    );
  }

  // The Task catalog is built exactly once, after the flag commit, so the
  // schema consumers first see already reflects authoritative flags instead
  // of a cached-defaults build that a later reconcile re-commits.
  if (state.disposed) return;
  const taskCatalogPromise = initializeTaskToolManager().then(
    () => true,
    (error) => {
      logException(error, '[Tool] Failed to hydrate the Task tool catalog');
      return false;
    }
  );

  if (!getRuntimeAuthConfig().airgapEnabled) {
    registerConnectorsTools();
    const { registerConnectorsSlashCommand } = await import('@/commands');
    if (state.disposed) return;
    registerConnectorsSlashCommand();
  }
  const { registerMissionsSlashCommand } = await import('@/commands');
  if (state.disposed) return;
  registerMissionsSlashCommand();
  registerImageTools();

  // Loop crons fire from the host daemon, whose idle timeouts on remote
  // machines let scheduled runs silently stop firing.
  if (!getEnv().extras.remoteMachineId) {
    const { registerLoopTool } = await loopToolPromise;
    if (state.disposed) return;
    registerLoopTool();
  }
  // Airgap keeps local automations: the daemon schedules and runs them
  // without the backend; remote ones fail on the airgap veto.
  const { registerAutomationTools } = await import('@/tools/automation-tools');
  if (state.disposed) return;
  registerAutomationTools();
  if (getFlag(FactoryFeatureFlags.LinkWork)) {
    const { registerLinkWorkTools } = await import('@/tools/link-work-tools');
    if (state.disposed) return;
    registerLinkWorkTools();
  }
  if (getFlag(FactoryFeatureFlags.ExperimentLedger)) {
    const [{ registerExperimentTools }, { registerExperimentsSlashCommand }] =
      await Promise.all([
        import('@/tools/experiment-tools'),
        import('@/commands'),
      ]);
    if (state.disposed) return;
    registerExperimentTools();
    registerExperimentsSlashCommand();
  }

  const taskCatalogReady = await taskCatalogPromise;
  const { unregisterComputerTools } = await computerToolsPromise;
  if (state.disposed) return;
  if (taskCatalogReady) {
    await applyRemoteExecutionToolset(
      getFlag(FactoryFeatureFlags.SubagentsRemoteExecution),
      state
    );
  } else {
    getExecRuntimeConfig().setSubagentsRemoteExecutionEnabled(false);
    unregisterComputerTools();
  }
}

/**
 * Resolves when the initial TUI tool catalog is complete and safe to consume.
 *
 * Start this after settings and cwd finalization, then await the same promise
 * at the first model-submission boundary.
 */
export function ensureTuiToolsReady(options?: {
  flagsReady?: Promise<unknown>;
}): Promise<void> {
  const state = getTuiToolsState();
  if (!state.toolsReadyPromise) {
    state.toolsReadyPromise = hydrateTuiTools(state, options?.flagsReady).catch(
      (error) => {
        state.toolsReadyPromise = undefined;
        throw error;
      }
    );
  }
  return state.toolsReadyPromise;
}
