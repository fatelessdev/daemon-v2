import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';

export const KNOWN_MARKETPLACES_FILE = 'known_marketplaces.json';
export const INSTALLED_PLUGINS_FILE = 'installed_plugins.json';
/** Per-entry marketplace registry directory; the legacy file above still reads. */
export const KNOWN_MARKETPLACES_DIR = 'known_marketplaces';
/** Per-entry installed-plugin registry directory; the legacy file above still reads. */
export const INSTALLED_PLUGINS_DIR = 'installed_plugins';
/**
 * Subdirectories of plugins/ holding hot-reloaded settings files. The
 * settings watcher descends exactly one level into these and nowhere
 * else under plugins/; a directory absent from this set is unwatched
 * by design.
 */
export const PLUGIN_SETTINGS_SUBDIRS: ReadonlySet<string> = new Set([
  KNOWN_MARKETPLACES_DIR,
  INSTALLED_PLUGINS_DIR,
]);
export const PLUGINS_DIR = 'plugins';

/**
 * Plugin scope precedence, highest authority first. Single ordering shared by
 * install-entry picking, status ordering, and enablement resolution so the
 * org > project > user semantics cannot drift between surfaces.
 */
export const PLUGIN_SCOPE_PRECEDENCE: readonly SettingsLevel[] = [
  SettingsLevel.Org,
  SettingsLevel.Project,
  SettingsLevel.User,
];

/** Sort ranks derived from {@link PLUGIN_SCOPE_PRECEDENCE}; treat absent scopes as lowest precedence. */
export const PLUGIN_SCOPE_PRECEDENCE_RANK: ReadonlyMap<SettingsLevel, number> =
  new Map(PLUGIN_SCOPE_PRECEDENCE.map((scope, index) => [scope, index]));

/** Prefix of every Agent Plugins schema identifier, across versions. */
export const AGENT_PLUGIN_SCHEMA_PREFIX = 'https://agent-plugins.org/schemas/';
