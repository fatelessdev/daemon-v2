import { basename } from 'node:path';

import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logException, logInfo } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  HOOKS_FILE_NAME,
  INVALID_HOOKS_FILE_REASON,
  INVALID_SETTINGS_FILE_REASON,
  RawSettingsMutationRejection,
  SettingsFileLayerErrorCode,
  SettingsHookFileKind,
  SettingsManager,
  createHookScopeFilter,
  findHooksDisabledLevel,
  isPluginOrigin,
} from '@factory/runtime/settings';

import { sanitizeHookDisplayText } from '@/components/hooks/sanitizeHookDisplayText';
import { areSettingsWritesProhibited } from '@/environment';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { HOOK_MANAGER_EVENTS } from '@/services/constants';
import { HookAvailability } from '@/services/enums';
import { getSettingsService } from '@/services/SettingsService';
import type {
  EditableHookCommandRecord,
  EditableHooksScope,
  HookCommandRecord,
  HooksManagerScope,
  HooksScopeData,
  ReadOnlyHookCommandRecord,
  SaveHookInput,
} from '@/services/types';

import type { HookConfig, HookSettings } from '@factory/common/settings';
import type {
  HookPreferences,
  SettingsHierarchyLevel,
} from '@factory/runtime/settings';
import type { TFunction } from 'i18next';

const SETTINGS_WRITES_PROHIBITED_REASON = 'settings-writes-prohibited';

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

type HookRecordOrigin =
  | Pick<EditableHookCommandRecord, 'scope' | 'readOnly' | 'settingsFile'>
  | Pick<
      ReadOnlyHookCommandRecord,
      'scope' | 'readOnly' | 'settingsFile' | 'shadowed'
    >;

function flattenHooks(
  params: {
    hooks: HookSettings | undefined;
    idPrefix: string;
    sourceLabel: string;
  } & HookRecordOrigin
): HookCommandRecord[] {
  const { hooks, idPrefix, sourceLabel, ...origin } = params;
  if (!hooks) return [];

  return HOOK_MANAGER_EVENTS.flatMap((eventName) =>
    (hooks[eventName] ?? []).flatMap((config, configIndex) =>
      config.hooks.map((hook, commandIndex) => ({
        ...origin,
        id: `${idPrefix}:${eventName}:${configIndex}:${commandIndex}`,
        sourceLabel,
        eventName,
        matcher: config.matcher,
        commandRegex: config.commandRegex,
        command: hook.command,
        ...(hook.args && { args: hook.args }),
        timeout: hook.timeout,
        configIndex,
        commandIndex,
      }))
    )
  );
}

function displayHooksLevelSource(level: SettingsHierarchyLevel): string {
  const scope = displayScope(level.level);
  if (isPluginOrigin(level.origin)) return `${scope} plugin`;
  return scope;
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
      readOnly: true,
      shadowed: false,
    });
  });
}

/** The level whose `showHookOutput` wins: the highest that sets it. */
function findShowHookOutputLevel(
  hierarchy: SettingsHierarchyLevel[]
): SettingsHierarchyLevel | undefined {
  return hierarchy.find(
    (level) => level.settings.hooks?.showHookOutput !== undefined
  );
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

const INVALID_SETTINGS_FILE_MESSAGES = {
  [SettingsFileLayerErrorCode.InvalidJson]:
    'common:hooksManager.invalidSettingsJson',
  [SettingsFileLayerErrorCode.NotObject]:
    'common:hooksManager.settingsNotObject',
  [SettingsFileLayerErrorCode.DuplicateProperty]:
    'common:hooksManager.settingsDuplicateKey',
  [SettingsFileLayerErrorCode.Unreadable]:
    'common:hooksManager.settingsUnreadable',
} as const;

/** A repository-controlled path as one plain line: no escape sequences or line breaks. */
function displayPath(filePath: string): string {
  return sanitizeHookDisplayText(filePath).replaceAll('\n', ' ');
}

/** The message for a hooks save refused over expected user state, naming the blocking file. */
function describeHooksSaveRefusal(
  { metadata }: MetaError,
  t: TFunction
): string | undefined {
  const { reason, path, code } = metadata ?? {};
  if (reason === INVALID_HOOKS_FILE_REASON && typeof path === 'string') {
    return t('common:hooksManager.invalidHooksFile', {
      path: displayPath(path),
    });
  }
  if (
    reason === RawSettingsMutationRejection.SettingsChanged &&
    typeof path === 'string' &&
    // A hooks save writes hooks.json alone, so its conflict leaves every file
    // as it was; a settings.local.json conflict names the folder instead.
    basename(path) === HOOKS_FILE_NAME
  ) {
    return t('common:hooksManager.settingsChanged', {
      path: displayPath(path),
    });
  }
  if (
    reason === INVALID_SETTINGS_FILE_REASON &&
    typeof path === 'string' &&
    (code === SettingsFileLayerErrorCode.InvalidJson ||
      code === SettingsFileLayerErrorCode.NotObject ||
      code === SettingsFileLayerErrorCode.DuplicateProperty ||
      code === SettingsFileLayerErrorCode.Unreadable)
  ) {
    return t(INVALID_SETTINGS_FILE_MESSAGES[code], { path: displayPath(path) });
  }
  if (reason === SETTINGS_WRITES_PROHIBITED_REASON) {
    return t('common:hooksManager.persistenceDisabled');
  }
  return undefined;
}

/**
 * The one-line message for a failed hooks save. A refusal over expected user
 * state (invalid hook entries, a hooks file that changed during the save, a
 * settings.json that cannot be read strictly, or a process that may not
 * persist settings) is not a fault: it is described, naming the blocking
 * file, and logged at info. Any other failure is logged as an exception
 * under `logContext` and described generically.
 */
export function describeHooksSaveError(
  error: unknown,
  t: TFunction,
  logContext: string
): string {
  if (error instanceof MetaError) {
    const refusal = describeHooksSaveRefusal(error, t);
    if (refusal !== undefined) {
      logInfo('Hooks save refused', { reason: error.metadata?.reason });
      return refusal;
    }
  }
  logException(error, logContext);
  return t('common:hooksManager.failedToSave');
}

/** One line per event whose settings.json commands a save copied into the hooks file. */
export function describeCopiedHooks(
  copies: HookSettings,
  t: TFunction
): string[] {
  return HOOK_MANAGER_EVENTS.flatMap((event) => {
    const count =
      copies[event]?.reduce(
        (total, config) => total + config.hooks.length,
        0
      ) ?? 0;
    return count > 0
      ? [t('common:hooksManager.copiedHooks', { count, event })]
      : [];
  });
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
      const [settings, hookFiles] = await Promise.all([
        this.manager.getLevelSettings(scope),
        this.manager.getLevelHookFiles(scope),
      ]);
      const preferences =
        scope === SettingsLevel.User
          ? {
              availability: settings.hooks?.hooksDisabled
                ? HookAvailability.Disabled
                : HookAvailability.Enabled,
              showHookOutput: settings.hooks?.showHookOutput ?? true,
            }
          : undefined;
      const records = hookFiles.flatMap((file) => {
        if (file.kind === SettingsHookFileKind.Hooks) {
          return flattenHooks({
            hooks: file.hooks,
            scope,
            readOnly: false,
            idPrefix: scope,
            sourceLabel: displayScope(scope),
          });
        }
        const origin = {
          scope,
          idPrefix: `${scope}:${file.kind}`,
          sourceLabel: displayScope(scope),
          settingsFile: basename(file.filePath),
        };
        // settings.local.json is not the editor's file.
        if (file.kind !== SettingsHookFileKind.Settings) {
          return flattenHooks({
            ...origin,
            hooks: file.hooks,
            readOnly: true,
            shadowed: false,
          });
        }
        // A save to one of these events copies it into the hooks file, so
        // its rows are editable; settings.json itself is never rewritten.
        return [
          ...flattenHooks({ ...origin, hooks: file.hooks, readOnly: false }),
          ...flattenHooks({
            ...origin,
            hooks: file.shadowed,
            readOnly: true,
            shadowed: true,
          }),
        ];
      });
      return {
        scope,
        // Grouped by event; within one, in precedence order.
        records: records.sort(
          (a, b) =>
            HOOK_MANAGER_EVENTS.indexOf(a.eventName) -
            HOOK_MANAGER_EVENTS.indexOf(b.eventName)
        ),
        preferences,
        projectAvailable,
      };
    }

    const hierarchy = await this.manager.getSettingsHierarchyWithAttribution();
    const effectiveHierarchy = hierarchy.filter(
      createHookScopeFilter(hierarchy)
    );
    const disabledLevel = findHooksDisabledLevel(hierarchy);
    const outputLevel = findShowHookOutputLevel(hierarchy);
    const records = flattenAttributedHooks({
      hierarchy: effectiveHierarchy,
      scope,
    });
    // Only an org value disables org hooks, so a user or project value leaves
    // them running.
    const disabled = disabledLevel?.settings.hooks?.hooksDisabled === true;
    return {
      scope,
      records,
      preferences: {
        availability: !disabled
          ? HookAvailability.Enabled
          : records.length > 0
            ? HookAvailability.OrganizationOnly
            : HookAvailability.Disabled,
        showHookOutput: outputLevel?.settings.hooks?.showHookOutput ?? true,
        hooksDisabledSourceLabel:
          disabledLevel && displayHooksLevelSource(disabledLevel),
        showHookOutputSourceLabel:
          outputLevel && displayHooksLevelSource(outputLevel),
      },
      projectAvailable,
    };
  }

  async addHook(
    scope: EditableHooksScope,
    input: SaveHookInput
  ): Promise<HookSettings> {
    return await this.mutateHooks(scope, (hooks) => {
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
    record: EditableHookCommandRecord,
    input: SaveHookInput
  ): Promise<HookSettings> {
    return await this.mutateHooks(record.scope, (hooks) => {
      const oldConfigs = [...(hooks[record.eventName] ?? [])];
      const oldConfig = oldConfigs[record.configIndex];
      if (!recordMatchesStoredHook(record, oldConfig)) {
        throw new Error('Selected hook no longer exists.');
      }

      // The editor only exposes command/timeout; keep every other option.
      const { timeout: _timeout, ...options } =
        oldConfig.hooks[record.commandIndex];
      const command = {
        ...options,
        type: 'command' as const,
        command: input.command,
        ...(input.timeout !== undefined && { timeout: input.timeout }),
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

      const nextHooks = { ...hooks, [record.eventName]: oldConfigs };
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

  async deleteHook(record: EditableHookCommandRecord): Promise<HookSettings> {
    return await this.mutateHooks(record.scope, (hooks) => {
      const configs = [...(hooks[record.eventName] ?? [])];
      const config = configs[record.configIndex];
      if (!recordMatchesStoredHook(record, config)) {
        throw new Error('Selected hook no longer exists.');
      }
      const commands = [...config.hooks];
      commands.splice(record.commandIndex, 1);
      if (commands.length === 0) configs.splice(record.configIndex, 1);
      else configs[record.configIndex] = { ...config, hooks: commands };
      // An emptied event stays as `[]`: the hooks file shadows the same event
      // in settings.json, so dropping the key would start those handlers.
      return { ...hooks, [record.eventName]: configs };
    });
  }

  async setPreferences(preferences: HookPreferences): Promise<void> {
    await this.write(SettingsLevel.User, { hooks: preferences });
  }

  private async mutateHooks(
    scope: EditableHooksScope,
    update: (hooks: HookSettings) => HookSettings
  ): Promise<HookSettings> {
    return await this.write(scope, (settings) => {
      // Preferences are carried as read from hooks.json; returning them would
      // save that value over one settings.local.json sets.
      const {
        hooksDisabled: _hooksDisabled,
        showHookOutput: _showHookOutput,
        ...events
      } = update(settings.hooks ?? {});
      return { hooks: events };
    });
  }

  private async write(
    scope: EditableHooksScope,
    updates: Parameters<SettingsManager['updateLevelHooks']>[1]
  ): Promise<HookSettings> {
    // Every write here is explicit user intent, so it honors only the external
    // prohibition, as Allow-always grants do, not exec's automatic suppression.
    if (areSettingsWritesProhibited()) {
      throw new MetaError('Settings persistence is disabled', {
        reason: SETTINGS_WRITES_PROHIBITED_REASON,
      });
    }
    const copies = await this.manager.updateLevelHooks(scope, updates);
    await getSettingsService().refreshFromSettingsManager();
    return copies;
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
