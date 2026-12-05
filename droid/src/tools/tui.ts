import { BackendRoute } from '@factory/common/api/backend';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  todoWriteTool,
  applyPatchCliTool,
  createCliTool,
  editCliTool,
  grepSearchCliTool,
  searchSessionsCliTool,
  readSessionCliTool,
  globSearchCliTool,
  lsCliTool,
  readCliTool,
  generateDroidCliTool,
  exitSpecModeTool,
  askUserTool,
  webSearchTool,
  fetchUrlTool,
  slackPostFileTool,
  slackPostMessageTool,
  slackCreateOrUpdateCodeChannelTool,
  slackArchiveCodeChannelTool,
  slackListChannelsTool,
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
  requestAttentionTool,
  setPrAutofixTool,
  setWorkstreamPrAutofixTool,
  createTaskTool,
  readTaskTool,
  listTasksTool,
  updateTaskTool,
  deleteTaskTool,
  listSessionsTool,
  viewSessionTool,
  startSessionTool,
  startWorkstreamTool,
  messageSessionTool,
  answerPromptTool,
  watchTool,
  unwatchTool,
  listSettingsTool,
  messageUserTool,
  stageSettingsChangesTool,
} from '@factory/droid-core/tools/definitions';
import { executeCliWithBackgroundTool } from '@factory/droid-core/tools/definitions/cli/executeCliWithBackground';
import { logException } from '@factory/logging';
import {
  getCachedPremBaseHost,
  getCustomerPremOrigin,
} from '@factory/runtime/auth';
import { fetchFeatureFlags, getFlag } from '@factory/runtime/feature-flags';
import { isByokOnlyPolicy } from '@factory/utils/models/policy';
import {
  getMissionV2SessionTagMetadata,
  isAutomationRunSession,
  isMissionV2ToolMessagingOn,
} from '@factory/utils/session';

import { BackendClient } from '@/api/BackendClient';
import { isPrAutofixAvailable } from '@/api/prAutofix';
import { getRuntimeAuthConfig, isAirgapEnabled } from '@/environment';
import { isSearchSessionsToolEnabled } from '@/feature-flags/service';
import {
  isReplLifecycleToolAvailable,
  isScriptStartToolAvailable,
} from '@/repl/settings';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import {
  isMissionsV2FlagEnabled,
  isTopLevelDroidEnabled,
  isWorkstreamDocCollabM2Enabled,
} from '@/services/mission/missionV2Access';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { ApplyPatchCliExecutor } from '@/tools/executors/client/apply-patch-cli';
import { AskUserExecutor } from '@/tools/executors/client/ask-user';
import { ConnectAppCliExecutor } from '@/tools/executors/client/connectors/connect-app-cli';
import { CreateCliExecutor } from '@/tools/executors/client/create-cli';
import { DecisionModelCliExecutor } from '@/tools/executors/client/decision-model-cli';
import { EditCliExecutor } from '@/tools/executors/client/edit-cli';
import { ExecuteCliExecutor } from '@/tools/executors/client/execute-cli';
import { ExitSpecModeExecutor } from '@/tools/executors/client/exit-spec-mode';
import { FetchUrlExecutor } from '@/tools/executors/client/fetch-url-cli';
import { GenerateDroidCliExecutor } from '@/tools/executors/client/generate-droid-cli';
import { GenerateImageExecutor } from '@/tools/executors/client/generate-image-cli';
import { CliGlobSearchExecutor } from '@/tools/executors/client/glob-search-cli';
import { GrepSearchCliExecutor } from '@/tools/executors/client/grep-search-cli';
import { ListSettingsCliExecutor } from '@/tools/executors/client/list-settings-cli';
import { LsCliExecutor } from '@/tools/executors/client/ls-cli';
import { DismissHandoffItemsExecutor } from '@/tools/executors/client/mission/dismiss-handoff-items';
import { EndFeatureRunExecutor } from '@/tools/executors/client/mission/end-feature-run';
import { ProposeMissionExecutor } from '@/tools/executors/client/mission/propose-mission';
import { StartMissionRunExecutor } from '@/tools/executors/client/mission/start-mission-run';
import { AnswerPromptExecutor } from '@/tools/executors/client/mission-v2/answer-prompt';
import { ArchiveAgentExecutor } from '@/tools/executors/client/mission-v2/archive-agent';
import { CreateTaskExecutor } from '@/tools/executors/client/mission-v2/create-task';
import { DeleteTaskExecutor } from '@/tools/executors/client/mission-v2/delete-task';
import { InterruptAgentExecutor } from '@/tools/executors/client/mission-v2/interrupt-agent';
import { ListAgentsExecutor } from '@/tools/executors/client/mission-v2/list-agents';
import { ListSessionsExecutor } from '@/tools/executors/client/mission-v2/list-sessions';
import { ListTasksExecutor } from '@/tools/executors/client/mission-v2/list-tasks';
import { MessageSessionExecutor } from '@/tools/executors/client/mission-v2/message-session';
import { MessageUserExecutor } from '@/tools/executors/client/mission-v2/message-user';
import { ReadTaskExecutor } from '@/tools/executors/client/mission-v2/read-task';
import { RenameAgentExecutor } from '@/tools/executors/client/mission-v2/rename-agent';
import { RequestAttentionExecutor } from '@/tools/executors/client/mission-v2/request-attention';
import { SendMessageExecutor } from '@/tools/executors/client/mission-v2/send-message';
import { SetPrAutofixExecutor } from '@/tools/executors/client/mission-v2/set-pr-autofix';
import { SetWorkstreamPrAutofixExecutor } from '@/tools/executors/client/mission-v2/set-workstream-pr-autofix';
import { SpawnAgentExecutor } from '@/tools/executors/client/mission-v2/spawn-agent';
import { StartSessionExecutor } from '@/tools/executors/client/mission-v2/start-session';
import { StartWorkstreamExecutor } from '@/tools/executors/client/mission-v2/start-workstream';
import { UnwatchExecutor } from '@/tools/executors/client/mission-v2/unwatch';
import { UpdateTaskExecutor } from '@/tools/executors/client/mission-v2/update-task';
import { ViewSessionExecutor } from '@/tools/executors/client/mission-v2/view-session';
import { WatchExecutor } from '@/tools/executors/client/mission-v2/watch';
import { ReadCliExecutor } from '@/tools/executors/client/read-cli';
import { ReadSessionCliExecutor } from '@/tools/executors/client/read-session-cli';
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
import { TaskOutputCliExecutor } from '@/tools/executors/client/task-output-cli';
import { TaskStopCliExecutor } from '@/tools/executors/client/task-stop-cli';
import { TodoWriteCliExecutor } from '@/tools/executors/client/todo-write-cli';
import { ToolSearchCliExecutor } from '@/tools/executors/client/tool-search-cli';
import { WebSearchExecutor } from '@/tools/executors/client/web-search';
import { SkillExecutor } from '@/tools/executors/SkillExecutor';
import { initializeTaskToolManager } from '@/tools/managers/taskToolManager';
import { registerHackbotNativeTools } from '@/tools/hackbot';
import { getTUIToolRegistry, registerBuiltinTuiTool } from '@/tools/registry';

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
  // Rolls out with SearchSessions, whose cloud hits it reads. A service
  // account runs shared sessions for their members and can read its other
  // sessions, which members must not reach.
  tool: {
    ...readSessionCliTool,
    isToolEnabled: ({ principalKind }) =>
      principalKind === 'human' &&
      isSearchSessionsToolEnabled() &&
      new BackendClient().isRouteAvailable(BackendRoute.ListSessionMessages),
  },
  executorFactory: () => new ReadSessionCliExecutor(),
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

// The session's place in a mission gates these in sessionToolPredicate, which
// reads a durable Script's owning session rather than whichever is loaded.
registerBuiltinTuiTool({
  tool: { ...spawnAgentTool, isToolEnabled: isMissionsV2FlagEnabled },
  executorFactory: () => new SpawnAgentExecutor(),
});

// sessionToolPredicate admits these while workstream tasks are on (the live
// flag, read at each call); the task store checks the same flag.
registerBuiltinTuiTool({
  tool: { ...createTaskTool, isToolEnabled: isMissionsV2FlagEnabled },
  executorFactory: () => new CreateTaskExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...readTaskTool, isToolEnabled: isMissionsV2FlagEnabled },
  executorFactory: () => new ReadTaskExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...listTasksTool, isToolEnabled: isMissionsV2FlagEnabled },
  executorFactory: () => new ListTasksExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...updateTaskTool, isToolEnabled: isMissionsV2FlagEnabled },
  executorFactory: () => new UpdateTaskExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...deleteTaskTool, isToolEnabled: isMissionsV2FlagEnabled },
  executorFactory: () => new DeleteTaskExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...interruptAgentTool, isToolEnabled: isMissionsV2FlagEnabled },
  executorFactory: () => new InterruptAgentExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...renameAgentTool, isToolEnabled: isMissionsV2FlagEnabled },
  executorFactory: () => new RenameAgentExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...archiveAgentTool, isToolEnabled: isMissionsV2FlagEnabled },
  executorFactory: () => new ArchiveAgentExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...listAgentsTool, isToolEnabled: isMissionsV2FlagEnabled },
  executorFactory: () => new ListAgentsExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...sendMessageTool, isToolEnabled: isMissionsV2FlagEnabled },
  executorFactory: () => new SendMessageExecutor(),
});

registerBuiltinTuiTool({
  tool: {
    ...requestAttentionTool,
    isToolEnabled: isWorkstreamDocCollabM2Enabled,
  },
  executorFactory: () => new RequestAttentionExecutor(),
});

registerBuiltinTuiTool({
  // MessageUser runs only as a top-level call, never inside Script, so the
  // loaded session is the one calling it.
  tool: {
    ...messageUserTool,
    isToolEnabled: () =>
      isMissionsV2FlagEnabled() &&
      isMissionV2ToolMessagingOn(
        getMissionV2SessionTagMetadata(
          getSessionService().getCurrentSessionTags()
        )
      ),
  },
  executorFactory: () => new MessageUserExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...listSessionsTool, isToolEnabled: isTopLevelDroidEnabled },
  executorFactory: () => new ListSessionsExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...viewSessionTool, isToolEnabled: isTopLevelDroidEnabled },
  executorFactory: () => new ViewSessionExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...startSessionTool, isToolEnabled: isTopLevelDroidEnabled },
  executorFactory: () => new StartSessionExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...startWorkstreamTool, isToolEnabled: isTopLevelDroidEnabled },
  executorFactory: () => new StartWorkstreamExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...messageSessionTool, isToolEnabled: isTopLevelDroidEnabled },
  executorFactory: () => new MessageSessionExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...answerPromptTool, isToolEnabled: isTopLevelDroidEnabled },
  executorFactory: () => new AnswerPromptExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...watchTool, isToolEnabled: isTopLevelDroidEnabled },
  executorFactory: () => new WatchExecutor(),
});

registerBuiltinTuiTool({
  tool: { ...unwatchTool, isToolEnabled: isTopLevelDroidEnabled },
  executorFactory: () => new UnwatchExecutor(),
});

function isPrAutofixToolEnabled(): boolean {
  return (
    isMissionsV2FlagEnabled() &&
    getFlag(FactoryFeatureFlags.PrAutofix) &&
    !isAirgapEnabled() &&
    isPrAutofixAvailable(new BackendClient())
  );
}

registerBuiltinTuiTool({
  tool: { ...setPrAutofixTool, isToolEnabled: isPrAutofixToolEnabled },
  executorFactory: () => new SetPrAutofixExecutor(),
});

registerBuiltinTuiTool({
  tool: {
    ...setWorkstreamPrAutofixTool,
    isToolEnabled: isPrAutofixToolEnabled,
  },
  executorFactory: () => new SetWorkstreamPrAutofixExecutor(),
});

registerBuiltinTuiTool({
  tool: askUserTool,
  executorFactory: () => new AskUserExecutor(),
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
  tool: {
    ...decisionModelTool,
    // Decision models are Factory-managed inference.
    isToolEnabled: () =>
      getFlag(FactoryFeatureFlags.DecisionModels) &&
      !isByokOnlyPolicy(getSettingsService().getModelPolicy()),
  },
  executorFactory: () => new DecisionModelCliExecutor(),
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
  tool: listSettingsTool,
  executorFactory: () => new ListSettingsCliExecutor(),
});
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

async function hydrateTuiTools(
  state: TuiToolsState,
  flagsReady?: Promise<unknown>
): Promise<void> {
  await waitForE2EToolsReadyGate();
  if (state.disposed) return;
  const flagFetchPromise = flagsReady ?? fetchFeatureFlags();

  try {
    await flagFetchPromise;
  } catch (error) {
    logException(
      error,
      '[Tool] Failed to fetch feature flags before hydration'
    );
  }

  // Register Task after the flag commit.
  if (state.disposed) return;
  const taskCatalogPromise = initializeTaskToolManager().catch((error) => {
    logException(error, '[Tool] Failed to hydrate the Task tool catalog');
  });

  if (!getRuntimeAuthConfig().airgapEnabled) {
    registerConnectorsTools();
    const { registerConnectorsSlashCommand } = await import('@/commands');
    if (state.disposed) return;
    registerConnectorsSlashCommand();
  }
  const { registerFlagGatedSlashCommands } = await import('@/commands');
  if (state.disposed) return;
  registerFlagGatedSlashCommands();
  registerImageTools();

  const { loadDroidCommandTools } = await import('@/droid-commands/tool');
  const droidCommandTools = await loadDroidCommandTools();
  if (state.disposed) return;
  for (const tool of droidCommandTools) getTUIToolRegistry().register(tool);
  // Airgap keeps local automations: the daemon schedules and runs them
  // without the backend; remote ones fail on the airgap veto.
  const { registerAutomationTools } = await import('@/tools/automation-tools');
  if (state.disposed) return;
  registerAutomationTools();
  // Available by their own flag, read live; the file tools exist only
  // where the automation tools do.
  const { registerAutomationFileTools } =
    await import('@/tools/automation-file-tools');
  if (state.disposed) return;
  registerAutomationFileTools();
  // Inbox messages are delivered by Prem, which an airgapped install cannot
  // reach and an organization served by the hosted backend alone does not
  // have. The inbox itself is gated per session, so the tool is registered
  // here and enabled live, once the Prem host is known. A mission session
  // and an automation run report to an inbox whether or not the flag is on
  // for the organization, as nobody is watching those sessions.
  if (!getRuntimeAuthConfig().airgapEnabled) {
    const { registerInboxMessageTools } =
      await import('@/tools/inbox-message-tools');
    if (state.disposed) return;
    registerInboxMessageTools({
      isToolEnabled: () => {
        if (
          !(
            getCustomerPremOrigin(getRuntimeAuthConfig()) ??
            getCachedPremBaseHost()
          )
        ) {
          return false;
        }
        if (getFlag(FactoryFeatureFlags.GlobalInbox)) return true;
        const tags = getSessionService().getCurrentSessionTags();
        return (
          (isMissionsV2FlagEnabled() &&
            getMissionV2SessionTagMetadata(tags) !== undefined) ||
          isAutomationRunSession(tags)
        );
      },
    });
  }

  await taskCatalogPromise;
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
