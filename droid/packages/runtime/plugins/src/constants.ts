import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';

import type { ArchiveLimits } from './types';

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
/** Manifest directories that mark a plugin root, in Factory and Claude Code layouts. */
export const FACTORY_PLUGIN_DIR = '.factory-plugin';
export const CLAUDE_PLUGIN_DIR = '.claude-plugin';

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

/** Results carrying this also set `PluginFailureReason.OrgPolicyDenied`, which callers branch on. */
export const MARKETPLACE_NOT_APPROVED_ERROR =
  'This marketplace is not approved by your organization. Ask an administrator to approve it.';

/** One wording for every marketplace update failure that has no more specific cause. */
export const MARKETPLACE_UPDATE_ERROR =
  'Could not update marketplace. Check your network connection and access to its repository, then try again.';

/** How a settings level reads in a sentence such as "in your user settings". */
export const SETTINGS_LEVEL_LABELS: Readonly<Record<SettingsLevel, string>> = {
  [SettingsLevel.Org]: 'organization settings',
  [SettingsLevel.Runtime]: 'session settings',
  [SettingsLevel.User]: 'user settings',
  [SettingsLevel.Project]: 'project settings',
  [SettingsLevel.Folder]: 'folder settings',
  [SettingsLevel.Dynamic]: 'session settings',
  [SettingsLevel.BuiltIn]: 'built-in settings',
};

/** Shared by git and npm plugin sources so a failed download reads the same either way. */
export const PLUGIN_DOWNLOAD_ERROR =
  'Could not download plugin. Check that the source exists and that you can access it.';

/** Prefix of every Agent Plugins schema identifier, across versions. */
export const AGENT_PLUGIN_SCHEMA_PREFIX = 'https://agent-plugins.org/schemas/';

/**
 * `archive` plugin source limits. They match Claude Code's published limits so
 * a marketplace that installs there installs here, and a hostile one fails
 * the same way.
 */
export const ARCHIVE_LIMITS: ArchiveLimits = {
  maxDownloadBytes: 256 * 1024 * 1024,
  downloadTimeoutMs: 120_000,
  maxRedirects: 5,
  maxEntries: 100_000,
  maxFileBytes: 512 * 1024 * 1024,
  maxTotalBytes: 1024 * 1024 * 1024,
  maxCompressionRatio: 50,
};

/**
 * A rejected or changed SSH host key, anchored to an ssh diagnostic line start
 * (or `: `) so a repository name in a URL cannot match.
 */
export const SSH_HOST_KEY_FAILURE_PATTERN =
  /(?:^|:\s+)host key verification failed|warning: remote host identification has changed/im;

/**
 * GitHub's 403 for a token that cannot read the repository, worded as a write
 * denial even on a fetch. A GitHub App token whose installation was not
 * granted the repository gets this, as does a fine-grained token without it.
 * Anchored to the `remote:` line git prints, so a URL cannot match.
 */
export const GITHUB_REPOSITORY_ACCESS_DENIED_PATTERN =
  /^remote:\s*write access to repository not granted/im;
