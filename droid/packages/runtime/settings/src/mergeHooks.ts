import { isDeepStrictEqual } from 'node:util';

import { DroidHookEventSchema } from '@factory/droid-sdk-core/protocol/droid';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';

import { HOOK_PREFERENCE_KEYS } from './constants';

import type {
  HookPreferences,
  SettingsHookFile,
  SettingsUpdate,
} from './types';
import type { HookSettings, Settings } from '@factory/common/settings';

/**
 * Concatenates hook entries per event, `higher` first, as Claude Code merges
 * hooks across settings files. `hooksDisabled` and `showHookOutput` take the
 * highest value that is set. Identical handlers are collapsed when matched
 * (`matchHookCommands`), not here, because they can sit under different
 * matchers.
 */
export function mergeHooks(
  higher: HookSettings | undefined,
  lower: HookSettings | undefined
): HookSettings | undefined {
  if (!higher) return lower;
  if (!lower) return higher;

  const result: HookSettings = { ...lower, ...higher };
  for (const event of DroidHookEventSchema.options) {
    if (higher[event] && lower[event]) {
      result[event] = [...higher[event], ...lower[event]];
    }
  }
  result.hooksDisabled = higher.hooksDisabled ?? lower.hooksDisabled;
  result.showHookOutput = higher.showHookOutput ?? lower.showHookOutput;
  if (result.hooksDisabled === undefined) delete result.hooksDisabled;
  if (result.showHookOutput === undefined) delete result.showHookOutput;
  return result;
}

/** The hooks of a settings folder's hook files, given in precedence order. */
export function mergeHookFiles(
  files: readonly SettingsHookFile[]
): HookSettings | undefined {
  return files.reduceRight<HookSettings | undefined>(
    (lower, file) => mergeHooks(file.hooks, lower),
    undefined
  );
}

type HookScopeLevel = {
  readonly level: SettingsLevel;
  readonly settings: Pick<Settings, 'general' | 'hooks'>;
};

/**
 * The level whose `hooksDisabled` decides whether user, project and plugin
 * hooks run: an org `true`, or else the highest non-org level that sets it.
 * The org controls only org hooks, so an org `false` leaves the choice to
 * members. `levels` must be in precedence order.
 */
export function findHooksDisabledLevel<Level extends HookScopeLevel>(
  levels: readonly Level[]
): Level | undefined {
  const isSet = (level: Level) =>
    level.settings.hooks?.hooksDisabled !== undefined;
  const org = levels.find(
    (level) => level.level === SettingsLevel.Org && isSet(level)
  );
  return org?.settings.hooks?.hooksDisabled === true
    ? org
    : levels.find((level) => level.level !== SettingsLevel.Org && isSet(level));
}

/**
 * Returns whether a settings level's hooks run, as in Claude Code:
 * `allowManagedHooksOnly` keeps only org hooks, `findHooksDisabledLevel`
 * decides for the other levels, and only an org `true` disables org hooks.
 * `levels` must be in precedence order.
 */
export function createHookScopeFilter(
  levels: readonly HookScopeLevel[]
): (level: HookScopeLevel) => boolean {
  const managedOnly = levels.some(
    (level) =>
      level.level === SettingsLevel.Org &&
      level.settings.general?.allowManagedHooksOnly === true
  );
  const decider = findHooksDisabledLevel(levels);
  const disabled = decider?.settings.hooks?.hooksDisabled === true;
  const orgDisabled = disabled && decider?.level === SettingsLevel.Org;
  return (level) =>
    level.level === SettingsLevel.Org
      ? !orgDisabled
      : !managedOnly && !disabled;
}

/**
 * Returns the hooks a level keeps once scopes apply: a level whose hooks run
 * (`createHookScopeFilter`) keeps its entries, and a dropped level keeps only
 * `showHookOutput`. Only the deciding level (`findHooksDisabledLevel`)
 * keeps `hooksDisabled`, so an org `false` does not mask a member `true`
 * in the merged value. `levels` must be in precedence order.
 */
export function createHookScopeProjection(
  levels: readonly HookScopeLevel[]
): (level: HookScopeLevel, hooks: Readonly<HookSettings>) => HookSettings {
  const isActive = createHookScopeFilter(levels);
  const decider = findHooksDisabledLevel(levels);
  return (level, { hooksDisabled, ...hooks }) => {
    const preference = level === decider ? { hooksDisabled } : {};
    if (isActive(level)) {
      return { ...hooks, ...preference };
    }
    const { showHookOutput } = hooks;
    return {
      ...preference,
      ...(showHookOutput !== undefined && { showHookOutput }),
    };
  };
}

/**
 * Splits off from `updates` the hook preferences that settings.local.json sets,
 * because the local value wins over one saved in the folder's other files.
 */
export function splitLocalHookPreferences(
  updates: Readonly<SettingsUpdate>,
  localHooks: Readonly<HookSettings> | undefined
): { updates: SettingsUpdate; localPreferences?: HookPreferences } {
  const { hooks } = updates;
  if (!hooks || !localHooks) return { updates };
  const localKeys = HOOK_PREFERENCE_KEYS.filter(
    (key) => hooks[key] !== undefined && localHooks[key] !== undefined
  );
  if (localKeys.length === 0) return { updates };
  const rest: HookSettings = { ...hooks };
  const localPreferences: HookPreferences = {};
  for (const key of localKeys) {
    localPreferences[key] = hooks[key];
    delete rest[key];
  }
  return {
    updates: { ...updates, hooks: Object.keys(rest).length ? rest : undefined },
    localPreferences,
  };
}

/**
 * The settings.json events a hooks-file write copies: those settings.json
 * defines and the hooks file does not. The hooks file's event replaces
 * settings.json's, so a write to one of these events holds its settings.json
 * entries, as they load, plus the edit, and settings.json keeps its own.
 */
export function settingsHookCopies(
  settingsHooks: Readonly<HookSettings> | undefined,
  hooksFile: Readonly<HookSettings> | undefined
): HookSettings {
  return Object.fromEntries(
    DroidHookEventSchema.options.flatMap((event) => {
      const entries = settingsHooks?.[event];
      return entries === undefined || hooksFile?.[event] !== undefined
        ? []
        : [[event, entries]];
    })
  );
}

/**
 * The entries of `copies` that `written` still holds, per event: what a
 * hooks-file write copied from settings.json and kept. An entry the edit
 * deleted or changed was not copied.
 */
export function keptHookCopies(
  copies: Readonly<HookSettings>,
  written: Readonly<HookSettings> | undefined
): HookSettings {
  return Object.fromEntries(
    DroidHookEventSchema.options.flatMap((event) => {
      const unclaimed = (written?.[event] ?? []).flatMap(
        ({ hooks, ...group }) => hooks.map((hook) => ({ group, hook }))
      );
      const kept = (copies[event] ?? []).flatMap(({ hooks, ...group }) => {
        const held: typeof hooks = [];
        for (const hook of hooks) {
          const index = unclaimed.findIndex((entry) =>
            isDeepStrictEqual(entry, { group, hook })
          );
          if (index === -1) continue;
          unclaimed.splice(index, 1);
          held.push(hook);
        }
        return held.length > 0 ? [{ ...group, hooks: held }] : [];
      });
      return kept.length > 0 ? [[event, kept]] : [];
    })
  );
}
