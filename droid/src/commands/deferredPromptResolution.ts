import { SlashCommandName } from '@factory/common/slash-commands';
import { stripHiddenUserTextTags } from '@factory/daemon-sdk';
import { logException } from '@factory/logging';

import { customCommandsLoader } from '@/commands/custom/CustomCommandsLoader';
import { SlashCommandSource } from '@/commands/enums';
import { commandRegistry } from '@/commands/registry';
import { resolveEmbeddedSkillCommands } from '@/commands/skills/BuildSlashCommandsForSkills';
import { skillCommandsLoader } from '@/commands/skills/SkillCommandsLoader';
import { isSkillSlashCommand } from '@/commands/slashCommandMenuGroups';
import type {
  DeferredPromptResolveContext,
  DeferredPromptResolutionResult,
  SlashCommand,
} from '@/commands/types';
import {
  bindAgentRuntimeScope,
  captureAgentLiveness,
  getAgentRuntimeScope,
  getAgentScopedService,
} from '@/runtime/agent/AgentRuntimeScope';
import { getAgentSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { DynamicContextDiscovery } from '@/utils/dynamicContextDiscovery';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';

interface DeferredPromptCommandDiscovery {
  skillsCount?: number;
}

interface DeferredPromptCommandState {
  /** Newest generation: refreshes chain behind it and the catalog joins it. */
  readyPromise: Promise<DeferredPromptCommandDiscovery> | null;
  /**
   * The generation prompt resolution waits for: the first registration and
   * explicit refreshes, never a background settings refresh.
   */
  executablePromise: Promise<DeferredPromptCommandDiscovery> | null;
  /** A refresh chained behind the running generation that has not started. */
  queuedRefresh: Promise<DeferredPromptCommandDiscovery> | null;
}

function createDeferredPromptCommandState(): DeferredPromptCommandState {
  return {
    readyPromise: null,
    executablePromise: null,
    queuedRefresh: null,
  };
}

const processDeferredPromptCommandState = createDeferredPromptCommandState();
const deferredPromptCommandStateDescriptor = createAgentServiceDescriptor({
  name: 'DeferredPromptCommandState',
  lifecycle: 'agent',
  create: createDeferredPromptCommandState,
});

function getDeferredPromptCommandState(): DeferredPromptCommandState {
  return (
    getAgentScopedService(deferredPromptCommandStateDescriptor) ??
    processDeferredPromptCommandState
  );
}

/**
 * Deferred (steer-or-queue) prompts resolve in whichever process hosts the agent
 * session — for the interactive TUI that is the spawned `droid exec` worker, in
 * both the same-process-core and worker daemon topologies. That worker never
 * imports `@/commands` (the TUI-only side-effect that registers builtins), so
 * the six steer-or-queue builtins would be missing from its registry and their
 * mid-run steer/queue text would reach the model unresolved.
 *
 * Fill that gap here (the single choke point every `resolveDeferredPromptFromRawText`
 * caller awaits). Imports are dynamic so the lean worker only loads these
 * modules when a deferred prompt is actually resolved. They occupy the builtin
 * layer, which remains authoritative over workspace-controlled collisions.
 */
async function loadSteerOrQueueBuiltinCommands(): Promise<SlashCommand[]> {
  const [
    { readinessReportCommand },
    { readinessFixCommand },
    { agentEffectivenessReportCommand },
    { statuslineCommand },
    { setupIncidentResponseCommand },
    { loopCommand },
  ] = await Promise.all([
    import('@/commands/readiness-report'),
    import('@/commands/readiness-fix'),
    import('@/commands/agent-effectiveness-report'),
    import('@/commands/statusline'),
    import('@/commands/setup-incident-response'),
    import('@/commands/loop'),
  ]);

  return [
    readinessReportCommand,
    readinessFixCommand,
    agentEffectivenessReportCommand,
    statuslineCommand,
    setupIncidentResponseCommand,
    loopCommand,
  ];
}

function registerSteerOrQueueBuiltins(commands: SlashCommand[]): void {
  for (const command of commands) {
    if (
      commandRegistry.getSourceCommand(SlashCommandSource.Builtin, command.name)
    ) {
      continue;
    }
    commandRegistry.register(SlashCommandSource.Builtin, {
      ...command,
      busyBehavior: 'steer-or-queue',
    });
  }
}

async function registerDeferredPromptCommands(): Promise<DeferredPromptCommandDiscovery> {
  // The three sources are independent reads, so discovery runs concurrently;
  // the skills resolution is the long pole and now overlaps the other two.
  // Source replacement is synchronous and registry precedence is independent
  // of completion or cwd refresh order.
  const isCurrentDirectory =
    getAgentRuntimeScope()?.captureWorkingDirectoryGeneration();
  const [steerBuiltins, customCommands, invocableSkills] =
    await Promise.allSettled([
      loadSteerOrQueueBuiltinCommands(),
      customCommandsLoader.getCommands(),
      skillCommandsLoader.getUserInvocableSkills(),
    ]);
  // Discovery read the previous directory; the refresh queued by the cwd
  // change publishes the current one.
  if (isCurrentDirectory && !isCurrentDirectory()) {
    return {};
  }

  if (steerBuiltins.status === 'fulfilled') {
    registerSteerOrQueueBuiltins(steerBuiltins.value);
  } else {
    logException(
      steerBuiltins.reason,
      '[Commands] Failed to register steer-or-queue builtin slash commands'
    );
  }

  if (customCommands.status === 'fulfilled') {
    try {
      customCommandsLoader.registerCommands(customCommands.value);
    } catch (error) {
      logException(
        error,
        '[Commands] Failed to register custom slash commands'
      );
    }
  } else {
    logException(
      customCommands.reason,
      '[Commands] Failed to discover custom slash commands'
    );
  }

  let skillsCount: number | undefined;
  if (invocableSkills.status === 'fulfilled') {
    try {
      skillCommandsLoader.registerSkills(invocableSkills.value.skills);
      skillsCount = invocableSkills.value.skillsCount;
    } catch (error) {
      logException(error, '[Commands] Failed to register skill slash commands');
    }
  } else {
    logException(
      invocableSkills.reason,
      '[Commands] Failed to discover skill slash commands'
    );
  }

  return { skillsCount };
}

function trackDeferredPromptCommandGeneration(
  state: DeferredPromptCommandState,
  generation: Promise<DeferredPromptCommandDiscovery>
): Promise<DeferredPromptCommandDiscovery> {
  const trackedGeneration = generation.catch((error) => {
    if (state.readyPromise === trackedGeneration) {
      state.readyPromise = null;
    }
    if (state.executablePromise === trackedGeneration) {
      state.executablePromise = null;
    }
    throw error;
  });
  return trackedGeneration;
}

/**
 * Requests that arrive before the queued generation starts discovery share it,
 * so a burst of file events costs one discovery pass, not one per event.
 */
function startRefreshGeneration(
  state: DeferredPromptCommandState
): Promise<DeferredPromptCommandDiscovery> {
  if (state.queuedRefresh) {
    return state.queuedRefresh;
  }
  const previousGeneration = state.readyPromise ?? Promise.resolve();
  const generation = trackDeferredPromptCommandGeneration(
    state,
    previousGeneration
      .catch(() => ({}))
      .then(async () => {
        // The slot holds this generation: no other starts while it is set.
        state.queuedRefresh = null;
        return await registerDeferredPromptCommands();
      })
  );
  state.queuedRefresh = generation;
  state.readyPromise = generation;
  return generation;
}

interface DeferredPromptSettingsSubscription {
  invalidationListeners: Set<() => void>;
  stopDynamicSkillsListener: () => void;
}

/**
 * The executable registry owns the settings subscription in every process that
 * resolves prompts, including the exec worker. The subscription shares the
 * settings manager's cwd lifecycle, so a cwd change subscribes to the
 * replacement manager. The presentation catalog, also cwd-scoped, follows
 * through `onDeferredPromptCommandsInvalidated` so it joins the generation
 * started here instead of starting a second one.
 *
 * Skills that join the dynamic registry later, such as a plugin whose install
 * outlasted the first discovery's wait, start an executable generation: a
 * listing reads the registry afresh, so a command it shows must expand too.
 */
function subscribeToSettingsChanges(): DeferredPromptSettingsSubscription {
  const state = getDeferredPromptCommandState();
  const isAgentLive = captureAgentLiveness();
  const subscription: DeferredPromptSettingsSubscription = {
    invalidationListeners: new Set(),
    stopDynamicSkillsListener: () => {},
  };
  subscription.stopDynamicSkillsListener =
    DynamicContextDiscovery.getInstance().onDynamicSkillsAdded(
      bindAgentRuntimeScope(() => {
        if (!isAgentLive()) return;
        const generation = startRefreshGeneration(state);
        state.executablePromise = generation;
        void generation.catch((error: unknown) => {
          logException(
            error,
            '[Commands] Failed to refresh commands after skills were discovered'
          );
        });
        for (const listener of subscription.invalidationListeners) {
          listener();
        }
      })
    );
  getAgentSettingsManager().on(
    'settings-changed',
    bindAgentRuntimeScope(() => {
      // A disposing scope retires the command state before its settings
      // manager, which can still report a change in between.
      if (!isAgentLive()) return;
      void startRefreshGeneration(state).catch((error: unknown) => {
        logException(
          error,
          '[Commands] Failed to refresh commands after a settings change'
        );
      });
      for (const listener of subscription.invalidationListeners) {
        listener();
      }
    })
  );
  return subscription;
}

let processSettingsSubscription: DeferredPromptSettingsSubscription | null =
  null;
const settingsSubscriptionDescriptor = createAgentServiceDescriptor({
  name: 'DeferredPromptSettingsSubscription',
  lifecycle: 'cwd',
  create: subscribeToSettingsChanges,
  dispose: (subscription) => subscription.stopDynamicSkillsListener(),
});

function getSettingsSubscription(): DeferredPromptSettingsSubscription {
  const scopedSubscription = getAgentScopedService(
    settingsSubscriptionDescriptor
  );
  if (scopedSubscription) {
    return scopedSubscription;
  }
  processSettingsSubscription ??= subscribeToSettingsChanges();
  return processSettingsSubscription;
}

/**
 * Forgets the process-level generations and settings subscription. Listeners
 * the old subscription registered stay on their settings manager.
 */
export function resetDeferredPromptCommandsForTesting(): void {
  Object.assign(
    processDeferredPromptCommandState,
    createDeferredPromptCommandState()
  );
  processSettingsSubscription?.stopDynamicSkillsListener();
  processSettingsSubscription = null;
}

/** Runs `listener` after a settings change has started a new command generation. */
export function onDeferredPromptCommandsInvalidated(
  listener: () => void
): void {
  getSettingsSubscription().invalidationListeners.add(listener);
}

export function ensureDeferredPromptCommandsReady(): Promise<DeferredPromptCommandDiscovery> {
  getSettingsSubscription();
  const state = getDeferredPromptCommandState();
  state.readyPromise ??= trackDeferredPromptCommandGeneration(
    state,
    registerDeferredPromptCommands()
  );
  state.executablePromise ??= state.readyPromise;
  return state.readyPromise;
}

/**
 * Replaces dynamic command registrations after cwd, settings, or plugin changes.
 *
 * Refreshes serialize behind the current readiness promise so every caller joins
 * one executable registry generation.
 */
export function refreshDeferredPromptCommands(): Promise<DeferredPromptCommandDiscovery> {
  getSettingsSubscription();
  const state = getDeferredPromptCommandState();
  const generation = startRefreshGeneration(state);
  state.executablePromise = generation;
  return generation;
}

/** The generation prompt resolution reads, not a newer background refresh. */
function joinExecutableGeneration(): Promise<DeferredPromptCommandDiscovery> {
  getSettingsSubscription();
  // A background settings refresh replaces each source atomically, so the
  // current registry stays executable and submission never waits on discovery.
  return (
    getDeferredPromptCommandState().executablePromise ??
    ensureDeferredPromptCommandsReady()
  );
}

/**
 * Whether the command a prompt opens with is registered now. Only the leading
 * name is checked, so long trailing text cannot hide a registered skill.
 */
export function isLeadingPromptCommandInRegistry(text: string): boolean {
  const name = /^\/(\S+)/.exec(text.trim())?.[1];
  return name !== undefined && commandRegistry.getCommand(name) !== undefined;
}

/**
 * Whether the command a prompt opens with is registered in the generation
 * resolution reads.
 */
export async function isLeadingPromptCommandRegistered(
  text: string
): Promise<boolean> {
  await joinExecutableGeneration();
  return isLeadingPromptCommandInRegistry(text);
}

// TUI-only builtins that open an interactive overlay in the TUI but have a
// same-named builtin skill for exec, Desktop, and embedded prompt resolution.
const TUI_ONLY_BUILTINS_WITH_SKILL_FALLBACK = new Set<string>([
  SlashCommandName.Review,
]);

async function resolveEmbeddedSkillPrompts(
  rawText: string,
  context: DeferredPromptResolveContext
): Promise<DeferredPromptResolutionResult> {
  const registrations = commandRegistry.getCommands();
  const skillCommands = registrations
    .map((registration) => registration.command)
    .filter(
      (command) => command.resolveDeferredPrompt && isSkillSlashCommand(command)
    );
  for (const registration of registrations) {
    if (
      registration.source !== SlashCommandSource.Builtin ||
      registration.command.resolveDeferredPrompt ||
      !TUI_ONLY_BUILTINS_WITH_SKILL_FALLBACK.has(
        registration.command.name.toLowerCase()
      )
    ) {
      continue;
    }
    const skillFallback = commandRegistry.getSourceCommand(
      SlashCommandSource.Skill,
      registration.command.name
    )?.command;
    if (
      skillFallback?.resolveDeferredPrompt &&
      isSkillSlashCommand(skillFallback)
    ) {
      skillCommands.push(skillFallback);
    }
  }
  const resolution = await resolveEmbeddedSkillCommands({
    commands: skillCommands,
    context,
    promptText: rawText,
  });
  if (resolution.status === 'unresolved') {
    return { status: 'unresolved' };
  }
  if (resolution.status === 'failed') {
    return {
      status: 'failed',
      message: `Failed to resolve embedded skill command: /${resolution.commandName}`,
    };
  }

  return {
    status: 'resolved',
    result: {
      handled: true,
      shouldRunAgent: resolution.shouldRunAgent,
      messageText: resolution.messageText,
    },
  };
}

export async function resolveDeferredPromptFromRawText(
  text: string,
  context: DeferredPromptResolveContext
): Promise<DeferredPromptResolutionResult> {
  const rawText = text.trim();
  if (!/(^|\s)\//.test(rawText)) {
    return { status: 'unresolved' };
  }

  await joinExecutableGeneration();
  // Skill tokens resolve in place wherever they appear, including a leading
  // skill; any other leading command owns the whole prompt.
  const skillResolution = await resolveEmbeddedSkillPrompts(rawText, context);
  if (skillResolution.status !== 'unresolved' || !rawText.startsWith('/')) {
    return skillResolution;
  }

  if (!commandRegistry.hasDeferredPromptResolver(rawText.slice(1))) {
    return { status: 'unresolved' };
  }

  const result = await commandRegistry.resolveDeferredPrompt(
    rawText.slice(1),
    context
  );

  if (!result.handled) {
    return { status: 'unresolved' };
  }

  if (!result.messageText) {
    return {
      status: 'failed',
      message: `Failed to resolve queued slash prompt: ${rawText}`,
    };
  }

  // The resolved text replaces the stored prompt, and chat hides its hidden
  // blocks, so an expansion made only of them keeps the typed prompt ahead of
  // it, as skills do, or the prompt vanishes from the transcript.
  const messageText = stripHiddenUserTextTags(result.messageText).trim()
    ? result.messageText
    : `${escapeUserMessageSystemTags(rawText)}\n\n${result.messageText}`;
  return {
    status: 'resolved',
    result: { ...result, messageText },
  };
}
