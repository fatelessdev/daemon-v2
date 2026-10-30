import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import {
  SettingsManager,
  isPluginOrigin,
  mergeHierarchyWithChain,
} from '@factory/runtime/settings';

import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { HOOK_MANAGER_EVENTS } from '@/services/constants';
import { getSettingsService } from '@/services/SettingsService';
import type {
  EditableHooksScope,
  HookCommandRecord,
  HooksManagerScope,
  HooksScopeData,
  SaveHookInput,
} from '@/services/types';

import type { HookConfig, HookSettings } from '@factory/common/settings';
import type { SettingsHierarchyLevel } from '@factory/runtime/settings';

function displayScope(scope: SettingsLevel | 'plugins' | 'effective'): string {
  if (scope === SettingsLevel.User) return 'User';
  if (scope === SettingsLevel.Project) return 'Project';
  if (scope === SettingsLevel.Org) return 'Organization';
  if (scope === SettingsLevel.Runtime) return 'Runtime';
  if (scope === SettingsLevel.Folder) return 'Folder';
  if (scope === SettingsLevel.Dynamic) return 'Dynamic config';
  if (scope === SettingsLevel.BuiltIn) return 'Built-in';
  if (scope === 'plugins') return 'Plugins';
  if (scope === 'effective') return 'Effective';
  return scope;
}

function flattenHooks(params: {
  hooks: HookSettings | undefined;
  scope: HooksManagerScope;
  idPrefix?: string;
  sourceLabel?: string;
}): HookCommandRecord[] {
  const { hooks, scope, idPrefix = scope, sourceLabel } = params;
  if (!hooks) return [];

  return HOOK_MANAGER_EVENTS.flatMap((eventName) =>
    (hooks[eventName] ?? []).flatMap((config, configIndex) =>
      config.hooks.map((hook, commandIndex) => ({
        id: `${idPrefix}:${eventName}:${configIndex}:${commandIndex}`,
        scope,
        sourceLabel: sourceLabel ?? displayScope(scope),
        eventName,
        matcher: config.matcher,
        commandRegex: config.commandRegex,
        command: hook.command,
        timeout: hook.timeout,
        configIndex,
        commandIndex,
        readOnly:
          scope !== SettingsLevel.User && scope !== SettingsLevel.Project,
      }))
    )
  );
}

function displayHooksLevelSource(level: SettingsHierarchyLevel): string {
  const scope = displayScope(level.level);
  if (isPluginOrigin(level.origin)) return `${scope} plugin`;
  return scope;
}

function getEffectiveHooksHierarchy(
  hierarchy: SettingsHierarchyLevel[]
): SettingsHierarchyLevel[] {
  const managedHooksOnly = hierarchy.some(
    (level) =>
      level.level === SettingsLevel.Org &&
      level.settings.general?.allowManagedHooksOnly === true
  );
  if (!managedHooksOnly) return hierarchy;
  return hierarchy.filter(
    (level) =>
      level.level === SettingsLevel.Org || level.settings.hooks === undefined
  );
}

function flattenAttributedHooks(params: {
  hierarchy: SettingsHierarchyLevel[];
  scope: HooksManagerScope;
  pluginOnly?: boolean;
}): HookCommandRecord[] {
  const { hierarchy, scope, pluginOnly = false } = params;
  return hierarchy.flatMap((level, levelIndex) => {
    if (
      !level.settings.hooks ||
      (pluginOnly && !isPluginOrigin(level.origin))
    ) {
      return [];
    }
    return flattenHooks({
      hooks: level.settings.hooks,
      scope,
      idPrefix: `${scope}:${levelIndex}`,
      sourceLabel: displayHooksLevelSource(level),
    });
  });
}

function getDefinedPreferenceSource(
  hierarchy: SettingsHierarchyLevel[],
  preference: keyof Pick<HookSettings, 'hooksDisabled' | 'showHookOutput'>
): string | undefined {
  const source = hierarchy.find(
    (level) => level.settings.hooks?.[preference] !== undefined
  );
  return source ? displayHooksLevelSource(source) : undefined;
}

function recordMatchesStoredHook(
  record: HookCommandRecord,
  config: HookConfig | undefined
): boolean {
  const hook = config?.hooks[record.commandIndex];
  return (
    config?.matcher === record.matcher &&
    config?.commandRegex === record.commandRegex &&
    hook?.command === record.command &&
    hook?.timeout === record.timeout
  );
}

export class HooksManagerService {
  private readonly manager: SettingsManager;

  constructor(manager: SettingsManager = SettingsManager.getInstance()) {
    this.manager = manager;
  }

  async loadScope(scope: HooksManagerScope): Promise<HooksScopeData> {
    const projectAvailable = this.manager.getProjectPath() !== null;
    if (scope === 'plugins') {
      const hierarchy =
        await this.manager.getSettingsHierarchyWithAttribution();
      return {
        scope,
        records: flattenAttributedHooks({
          hierarchy,
          scope,
          pluginOnly: true,
        }),
        projectAvailable,
      };
    }

    if (scope !== 'effective') {
      const settings = await this.manager.getLevelSettings(scope);
      const preferences =
        scope === SettingsLevel.User
          ? {
              hooksDisabled: settings.hooks?.hooksDisabled ?? false,
              showHookOutput: settings.hooks?.showHookOutput ?? true,
            }
          : undefined;
      return {
        scope,
        records: flattenHooks({ hooks: settings.hooks, scope }),
        preferences,
        projectAvailable,
      };
    }

    const hierarchy = await this.manager.getSettingsHierarchyWithAttribution();
    const effectiveHierarchy = getEffectiveHooksHierarchy(hierarchy);
    const { settings } = mergeHierarchyWithChain(effectiveHierarchy);
    const disabledSource = getDefinedPreferenceSource(
      effectiveHierarchy,
      'hooksDisabled'
    );
    const outputSource = getDefinedPreferenceSource(
      effectiveHierarchy,
      'showHookOutput'
    );
    return {
      scope,
      records: flattenAttributedHooks({
        hierarchy: effectiveHierarchy,
        scope,
      }),
      preferences: {
        hooksDisabled: settings.hooks?.hooksDisabled ?? false,
        showHookOutput: settings.hooks?.showHookOutput ?? true,
        hooksDisabledSourceLabel: disabledSource,
        showHookOutputSourceLabel: outputSource,
      },
      projectAvailable,
    };
  }

  async addHook(
    scope: EditableHooksScope,
    input: SaveHookInput
  ): Promise<void> {
    await this.mutateHooks(scope, (hooks) => {
      const configs = [...(hooks[input.eventName] ?? [])];
      const configIndex = configs.findIndex(
        (config) =>
          config.matcher === input.matcher &&
          config.commandRegex === input.commandRegex
      );
      const command = {
        type: 'command' as const,
        command: input.command,
        ...(input.timeout !== undefined && { timeout: input.timeout }),
      };

      if (configIndex === -1) {
        configs.push({
          ...(input.matcher !== undefined && { matcher: input.matcher }),
          ...(input.commandRegex !== undefined && {
            commandRegex: input.commandRegex,
          }),
          hooks: [command],
        });
      } else {
        configs[configIndex] = {
          ...configs[configIndex],
          hooks: [...configs[configIndex].hooks, command],
        };
      }
      return { ...hooks, [input.eventName]: configs };
    });
  }

  async updateHook(
    scope: EditableHooksScope,
    record: HookCommandRecord,
    input: SaveHookInput
  ): Promise<void> {
    await this.mutateHooks(scope, (hooks) => {
      const oldConfigs = [...(hooks[record.eventName] ?? [])];
      const oldConfig = oldConfigs[record.configIndex];
      if (!recordMatchesStoredHook(record, oldConfig)) {
        throw new Error('Selected hook no longer exists.');
      }

      // The editor only exposes command/timeout; keep config-only flags.
      const oldCommand = oldConfig.hooks[record.commandIndex];
      const command = {
        type: 'command' as const,
        command: input.command,
        ...(input.timeout !== undefined && { timeout: input.timeout }),
        ...(oldCommand?.preserveRiskLevel !== undefined && {
          preserveRiskLevel: oldCommand.preserveRiskLevel,
        }),
      };
      const staysInBucket =
        record.eventName === input.eventName &&
        oldConfig.matcher === input.matcher &&
        oldConfig.commandRegex === input.commandRegex;
      if (staysInBucket) {
        const updatedCommands = [...oldConfig.hooks];
        updatedCommands[record.commandIndex] = command;
        oldConfigs[record.configIndex] = {
          ...oldConfig,
          hooks: updatedCommands,
        };
        return { ...hooks, [record.eventName]: oldConfigs };
      }

      const oldHooks = [...oldConfig.hooks];
      oldHooks.splice(record.commandIndex, 1);
      if (oldHooks.length === 0) oldConfigs.splice(record.configIndex, 1);
      else oldConfigs[record.configIndex] = { ...oldConfig, hooks: oldHooks };

      const nextHooks: HookSettings = {
        ...hooks,
        [record.eventName]: oldConfigs,
      };
      const targetConfigs = [...(nextHooks[input.eventName] ?? [])];
      const targetIndex = targetConfigs.findIndex(
        (config) =>
          config.matcher === input.matcher &&
          config.commandRegex === input.commandRegex
      );
      if (targetIndex === -1) {
        targetConfigs.push({
          ...(input.matcher !== undefined && { matcher: input.matcher }),
          ...(input.commandRegex !== undefined && {
            commandRegex: input.commandRegex,
          }),
          hooks: [command],
        });
      } else {
        targetConfigs[targetIndex] = {
          ...targetConfigs[targetIndex],
          hooks: [...targetConfigs[targetIndex].hooks, command],
        };
      }

      return { ...nextHooks, [input.eventName]: targetConfigs };
    });
  }

  async deleteHook(
    scope: EditableHooksScope,
    record: HookCommandRecord
  ): Promise<void> {
    await this.mutateHooks(scope, (hooks) => {
      const configs = [...(hooks[record.eventName] ?? [])];
      const config = configs[record.configIndex];
      if (!recordMatchesStoredHook(record, config)) {
        throw new Error('Selected hook no longer exists.');
      }
      const commands = [...config.hooks];
      commands.splice(record.commandIndex, 1);
      if (commands.length === 0) configs.splice(record.configIndex, 1);
      else configs[record.configIndex] = { ...config, hooks: commands };
      return { ...hooks, [record.eventName]: configs };
    });
  }

  async setPreferences(
    preferences: Partial<Pick<HookSettings, 'hooksDisabled' | 'showHookOutput'>>
  ): Promise<void> {
    await this.manager.updateLevelSettings(SettingsLevel.User, {
      hooks: preferences,
    });
    await getSettingsService().refreshFromSettingsManager();
  }

  private async mutateHooks(
    scope: EditableHooksScope,
    update: (hooks: HookSettings) => HookSettings
  ): Promise<void> {
    await this.manager.updateLevelSettings(scope, (settings) => ({
      hooks: update(settings.hooks ?? {}),
    }));
    await getSettingsService().refreshFromSettingsManager();
  }
}

let hooksManagerService: HooksManagerService | undefined;
const hooksManagerServiceDescriptor = createAgentServiceDescriptor({
  name: 'HooksManagerService',
  lifecycle: 'cwd',
  create: () => new HooksManagerService(getSettingsService().getManager()),
});

export function getHooksManagerService(): HooksManagerService {
  const scoped = getAgentScopedService(hooksManagerServiceDescriptor);
  if (scoped) {
    return scoped;
  }
  hooksManagerService ??= new HooksManagerService();
  return hooksManagerService;
}
