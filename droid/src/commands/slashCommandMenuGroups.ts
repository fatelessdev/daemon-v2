import {
  SLASH_COMMAND_METADATA,
  SlashCommandName,
} from '@factory/common/slash-commands';
import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';

import { SlashCommandMenuGroup } from '@/commands/enums';
import type { SlashCommandPresentation } from '@/commands/types';

import type { Skill } from '@factory/common/settings';

type SlashCommandMenuPresentation = Pick<SlashCommandPresentation, 'name'> &
  Partial<Pick<SlashCommandPresentation, 'menuGroup' | 'suggestionKind'>>;

const MENU_GROUP_ORDER: SlashCommandMenuGroup[] = [
  SlashCommandMenuGroup.Configs,
  SlashCommandMenuGroup.Info,
  SlashCommandMenuGroup.Session,
  SlashCommandMenuGroup.FactorySkills,
  SlashCommandMenuGroup.CustomSkills,
  SlashCommandMenuGroup.BuiltInCommands,
  SlashCommandMenuGroup.CustomCommands,
  SlashCommandMenuGroup.PluginCommands,
];

const MENU_GROUP_LABELS: Record<SlashCommandMenuGroup, string> = {
  [SlashCommandMenuGroup.Configs]: '── Configs ──',
  [SlashCommandMenuGroup.Info]: '── Info ──',
  [SlashCommandMenuGroup.Session]: '── Session ──',
  [SlashCommandMenuGroup.FactorySkills]: '── Factory Skills ──',
  [SlashCommandMenuGroup.CustomSkills]: '── Custom Skills ──',
  [SlashCommandMenuGroup.BuiltInCommands]: '── Built-in Commands ──',
  [SlashCommandMenuGroup.CustomCommands]: '── Custom Commands ──',
  [SlashCommandMenuGroup.PluginCommands]: '── Plugin Commands ──',
};

const MENU_GROUP_SHORT_LABELS: Record<SlashCommandMenuGroup, string> = {
  [SlashCommandMenuGroup.Configs]: 'configs',
  [SlashCommandMenuGroup.Info]: 'info',
  [SlashCommandMenuGroup.Session]: 'session',
  [SlashCommandMenuGroup.FactorySkills]: 'factory skill',
  [SlashCommandMenuGroup.CustomSkills]: 'custom skill',
  [SlashCommandMenuGroup.BuiltInCommands]: 'built-in',
  [SlashCommandMenuGroup.CustomCommands]: 'custom',
  [SlashCommandMenuGroup.PluginCommands]: 'plugin',
};

// Keyword lists are curated rather than derived from the display labels:
// matching is prefix-only (never fuzzy) so a query cannot flip between
// groups as it grows, and the word "commands" is deliberately absent
// because it appears in three labels and would fire on common command
// prefixes like "com".
const MENU_GROUP_KEYWORDS: Record<SlashCommandMenuGroup, readonly string[]> = {
  [SlashCommandMenuGroup.Configs]: ['configs'],
  [SlashCommandMenuGroup.Info]: ['info'],
  [SlashCommandMenuGroup.Session]: ['sessions'],
  [SlashCommandMenuGroup.FactorySkills]: ['factory', 'skills'],
  [SlashCommandMenuGroup.CustomSkills]: ['custom', 'skills'],
  [SlashCommandMenuGroup.BuiltInCommands]: ['built-in', 'builtin'],
  [SlashCommandMenuGroup.CustomCommands]: ['custom'],
  [SlashCommandMenuGroup.PluginCommands]: ['plugins'],
};

const MENU_GROUP_KEYWORD_MIN_QUERY_LENGTH = 2;

const BUILT_IN_COMMAND_NAMES = new Set<string>(Object.values(SlashCommandName));

const BUILT_IN_MENU_GROUP_OVERRIDES: Partial<
  Record<SlashCommandName, SlashCommandMenuGroup>
> = {
  [SlashCommandName.Account]: SlashCommandMenuGroup.Configs,
  [SlashCommandName.Billing]: SlashCommandMenuGroup.Configs,
  [SlashCommandName.Login]: SlashCommandMenuGroup.Configs,
  [SlashCommandName.Logout]: SlashCommandMenuGroup.Configs,
  [SlashCommandName.Settings]: SlashCommandMenuGroup.Configs,
  [SlashCommandName.Sessions]: SlashCommandMenuGroup.Session,
  [SlashCommandName.Resume]: SlashCommandMenuGroup.Session,
  [SlashCommandName.Quit]: SlashCommandMenuGroup.Session,
  [SlashCommandName.Exit]: SlashCommandMenuGroup.Session,
};

const BUILT_IN_CATEGORY_MENU_GROUPS: Record<string, SlashCommandMenuGroup> = {
  navigation: SlashCommandMenuGroup.Configs,
  session: SlashCommandMenuGroup.Session,
  tools: SlashCommandMenuGroup.BuiltInCommands,
  config: SlashCommandMenuGroup.Configs,
  diagnostics: SlashCommandMenuGroup.Info,
  meta: SlashCommandMenuGroup.BuiltInCommands,
};

function getMenuGroupSortIndex(group: SlashCommandMenuGroup): number {
  const index = MENU_GROUP_ORDER.indexOf(group);
  return index === -1 ? MENU_GROUP_ORDER.length : index;
}

function getBuiltInCommandName(name: string): SlashCommandName | undefined {
  const normalized = name.toLowerCase();
  return BUILT_IN_COMMAND_NAMES.has(normalized)
    ? (normalized as SlashCommandName)
    : undefined;
}

export function getSlashCommandMenuGroup(
  command: SlashCommandMenuPresentation
): SlashCommandMenuGroup {
  if (command.menuGroup) {
    return command.menuGroup;
  }

  const builtInName = getBuiltInCommandName(command.name);
  if (builtInName) {
    return (
      BUILT_IN_MENU_GROUP_OVERRIDES[builtInName] ??
      BUILT_IN_CATEGORY_MENU_GROUPS[
        SLASH_COMMAND_METADATA[builtInName].category
      ]
    );
  }

  if (command.suggestionKind === 'internal-menu') {
    return SlashCommandMenuGroup.BuiltInCommands;
  }

  return SlashCommandMenuGroup.CustomCommands;
}

export function getBuiltInSlashCommandMenuGroup(
  name: SlashCommandName
): SlashCommandMenuGroup {
  return (
    BUILT_IN_MENU_GROUP_OVERRIDES[name] ??
    BUILT_IN_CATEGORY_MENU_GROUPS[SLASH_COMMAND_METADATA[name].category]
  );
}

export function getSkillSlashCommandMenuGroup(
  skill: Pick<Skill, 'location'>
): SlashCommandMenuGroup {
  return skill.location === SkillLocation.Builtin
    ? SlashCommandMenuGroup.FactorySkills
    : SlashCommandMenuGroup.CustomSkills;
}

export function isSkillSlashCommand(
  command: SlashCommandMenuPresentation
): boolean {
  const group = getSlashCommandMenuGroup(command);
  return (
    group === SlashCommandMenuGroup.FactorySkills ||
    group === SlashCommandMenuGroup.CustomSkills
  );
}

/**
 * Whether the command comes from a custom command file of this machine or a
 * plugin. Read from the group its loader sets, since the fallback group of a
 * command without one is also Custom Commands.
 */
export function isCustomSlashCommand(
  command: SlashCommandMenuPresentation
): boolean {
  return (
    command.menuGroup === SlashCommandMenuGroup.CustomCommands ||
    command.menuGroup === SlashCommandMenuGroup.PluginCommands
  );
}

export function getSlashCommandMenuGroupLabel(
  group: SlashCommandMenuGroup
): string {
  return MENU_GROUP_LABELS[group];
}

export function getSlashCommandMenuGroupShortLabel(
  group: SlashCommandMenuGroup
): string {
  return MENU_GROUP_SHORT_LABELS[group];
}

export function matchSlashCommandMenuGroupKeyword(
  query: string
): SlashCommandMenuGroup | undefined {
  const normalized = query.toLowerCase();
  if (normalized.length < MENU_GROUP_KEYWORD_MIN_QUERY_LENGTH) {
    return undefined;
  }
  return MENU_GROUP_ORDER.find((group) =>
    MENU_GROUP_KEYWORDS[group].some((keyword) => keyword.startsWith(normalized))
  );
}

export function compareSlashCommandMenuGroups(
  a: SlashCommandMenuPresentation,
  b: SlashCommandMenuPresentation
): number {
  return (
    getMenuGroupSortIndex(getSlashCommandMenuGroup(a)) -
    getMenuGroupSortIndex(getSlashCommandMenuGroup(b))
  );
}

export function orderSlashCommandsForMenu(
  commands: readonly SlashCommandPresentation[]
): SlashCommandPresentation[] {
  return [...commands].sort(compareSlashCommandMenuGroups);
}
