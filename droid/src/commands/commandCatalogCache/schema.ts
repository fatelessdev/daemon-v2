import { SlashCommandMenuGroup, SlashCommandSource } from '@/commands/enums';

export const COMMAND_CATALOG_CACHE_VERSION = 2;

const CACHE_KEYS = new Set(['version', 'cwd', 'skillsCount', 'commands']);
const STARTUP_METADATA_KEYS = new Set(['version', 'cwd', 'skillsCount']);
const COMMAND_KEYS = new Set([
  'source',
  'name',
  'description',
  'suggestionKind',
  'menuGroup',
]);
const SOURCE_VALUES = new Set(Object.values(SlashCommandSource));
const MENU_GROUP_VALUES = new Set(Object.values(SlashCommandMenuGroup));

interface CachedSlashCommandPresentation {
  source: SlashCommandSource;
  name: string;
  description: string;
  suggestionKind?: 'internal-menu';
  menuGroup?: SlashCommandMenuGroup;
}

export interface SlashCommandCatalogCache {
  version: typeof COMMAND_CATALOG_CACHE_VERSION;
  cwd: string;
  skillsCount: number;
  commands: CachedSlashCommandPresentation[];
}

export interface SlashCommandCatalogStartupMetadata {
  version: typeof COMMAND_CATALOG_CACHE_VERSION;
  cwd: string;
  skillsCount: number;
}

function isStrictRecord(
  value: unknown,
  allowedKeys: ReadonlySet<string>
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => allowedKeys.has(key))
  );
}

function parseCachedPresentation(
  value: unknown
): CachedSlashCommandPresentation | null {
  if (!isStrictRecord(value, COMMAND_KEYS)) return null;
  if (!SOURCE_VALUES.has(value.source as SlashCommandSource)) return null;
  if (typeof value.name !== 'string' || value.name.length === 0) return null;
  if (typeof value.description !== 'string') return null;
  if (
    value.suggestionKind !== undefined &&
    value.suggestionKind !== 'internal-menu'
  ) {
    return null;
  }
  if (
    value.menuGroup !== undefined &&
    !MENU_GROUP_VALUES.has(value.menuGroup as SlashCommandMenuGroup)
  ) {
    return null;
  }
  return {
    source: value.source as SlashCommandSource,
    name: value.name,
    description: value.description,
    ...(value.suggestionKind !== undefined
      ? { suggestionKind: value.suggestionKind }
      : {}),
    ...(value.menuGroup !== undefined
      ? { menuGroup: value.menuGroup as SlashCommandMenuGroup }
      : {}),
  };
}

export function parseSlashCommandCatalogCache(
  value: unknown
): SlashCommandCatalogCache | null {
  if (!isStrictRecord(value, CACHE_KEYS)) return null;
  if (value.version !== COMMAND_CATALOG_CACHE_VERSION) return null;
  if (typeof value.cwd !== 'string' || value.cwd.length === 0) return null;
  if (
    typeof value.skillsCount !== 'number' ||
    !Number.isInteger(value.skillsCount) ||
    value.skillsCount < 0
  ) {
    return null;
  }
  if (!Array.isArray(value.commands)) return null;

  const commands: CachedSlashCommandPresentation[] = [];
  const identities = new Set<string>();
  for (const commandValue of value.commands) {
    const command = parseCachedPresentation(commandValue);
    if (!command) return null;
    const identity = `${command.source}:${command.name.toLowerCase()}`;
    if (identities.has(identity)) return null;
    identities.add(identity);
    commands.push(command);
  }

  return {
    version: COMMAND_CATALOG_CACHE_VERSION,
    cwd: value.cwd,
    skillsCount: value.skillsCount,
    commands,
  };
}

export function parseSlashCommandCatalogStartupMetadata(
  value: unknown
): SlashCommandCatalogStartupMetadata | null {
  if (!isStrictRecord(value, STARTUP_METADATA_KEYS)) return null;
  if (value.version !== COMMAND_CATALOG_CACHE_VERSION) return null;
  if (typeof value.cwd !== 'string' || value.cwd.length === 0) return null;
  if (
    typeof value.skillsCount !== 'number' ||
    !Number.isInteger(value.skillsCount) ||
    value.skillsCount < 0
  ) {
    return null;
  }
  return {
    version: COMMAND_CATALOG_CACHE_VERSION,
    cwd: value.cwd,
    skillsCount: value.skillsCount,
  };
}
