import os from 'os';
import path from 'path';

import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { formatMarketplaceSourceForDisplay } from '@factory/runtime/plugins';

import {
  PLUGIN_SEARCH_ROWS,
  PLUGIN_TABS_OUTER_CHROME_ROWS,
} from '@/components/plugin/constants';
import type { PluginTabsChrome } from '@/components/plugin/types';
import type { InstalledPluginInfo } from '@/hooks/types';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type { MarketplaceSource } from '@factory/common/settings';
import type { TFunction } from 'i18next';

/** Collapse newlines (incl. U+2028/U+2029) and surrounding whitespace to a single space. */
export function toSingleLinePluginText(text: string): string {
  return text.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ');
}

/** Strip terminal control/SGR sequences and collapse to one line for list rows. */
export function sanitizePluginText(text: string): string {
  return toSingleLinePluginText(
    sanitizeTerminalDisplayText(text, { stripSgr: true })
  );
}

/**
 * Marketplace source for a terminal surface. The runtime formatter redacts
 * credentials; the source string itself still comes from settings or a
 * manifest, so it needs the same escape stripping as any other plugin text.
 */
export function sanitizedMarketplaceSource(source: MarketplaceSource): string {
  return sanitizePluginText(formatMarketplaceSourceForDisplay(source));
}

/** Short, exceptional install-scope label (Org/Project/Personal). */
export function scopeShortLabel(scope: SettingsLevel, t: TFunction): string {
  if (scope === SettingsLevel.Org) return t('common:plugins.scopeOrgShort');
  if (scope === SettingsLevel.Project) {
    return t('common:plugins.scopeProjectShort');
  }
  if (scope === SettingsLevel.User) {
    return t('common:plugins.scopePersonalShort');
  }
  // Remaining SettingsLevel members (runtime/folder/dynamic/builtin) have no
  // dedicated short label; plugins are not installable there today.
  return scope.charAt(0).toUpperCase() + scope.slice(1);
}

/** Org installs default to managed unless the runtime says otherwise. */
export function isPluginManaged(
  managed: boolean | undefined,
  installScope: SettingsLevel
): boolean {
  return managed ?? installScope === SettingsLevel.Org;
}

/**
 * Who turned an inactive plugin off: org management (an explicit org entry
 * or an org strict policy), a project strict policy, or nobody but the user.
 * `'unknown'` wins first and reads as a plain user disable: when the runtime
 * could not read enablement no attribution is trustworthy, and enabling
 * re-reads settings before it applies. Owns the precedence between the runtime
 * signals so every surface attributes disables the same way. Label tables
 * key on the return union (via `ReturnType`) so a new attribution fails to
 * compile until every surface names it.
 */
export function pluginDisabledAttribution(
  reason: InstalledPluginInfo['reason'],
  managed: boolean | undefined,
  installScope: SettingsLevel,
  blockedByPolicyLevel: SettingsLevel | undefined
): 'org' | 'project' | 'none' {
  if (reason === 'unknown') return 'none';
  if (isPluginManaged(managed, installScope)) return 'org';
  if (blockedByPolicyLevel === SettingsLevel.Project) return 'project';
  return 'none';
}

// Locale-independent i18n keys, hoisted so per-row calls stay one lookup.
const DISABLED_STATUS_KEYS: Record<
  ReturnType<typeof pluginDisabledAttribution>,
  string
> = {
  org: 'common:plugins.statusDisabledByOrg',
  project: 'common:plugins.statusDisabledByProject',
  none: 'common:plugins.statusDisabled',
};

/** Localized disabled-status label for the shared attribution. */
export function pluginDisabledStatusLabel(
  t: TFunction,
  reason: InstalledPluginInfo['reason'],
  managed: boolean | undefined,
  installScope: SettingsLevel,
  blockedByPolicyLevel: SettingsLevel | undefined
): string {
  return t(
    DISABLED_STATUS_KEYS[
      pluginDisabledAttribution(
        reason,
        managed,
        installScope,
        blockedByPolicyLevel
      )
    ]
  );
}

/** Org enablement is centrally managed; local overrides write at User scope. */
export function pluginToggleWriteScope(
  installScope: SettingsLevel
): SettingsLevel {
  return installScope === SettingsLevel.Org ? SettingsLevel.User : installScope;
}

/** Contract a home-directory prefix to ~ for display. */
export function shortenHomePath(fullPath: string): string {
  const home = os.homedir();
  return fullPath === home || fullPath.startsWith(home + path.sep)
    ? `~${fullPath.slice(home.length)}`
    : fullPath;
}

/** Sanitized marketplace display names keyed by marketplace name. */
export function buildMarketplaceDisplayNames(
  marketplaces: Array<{ name: string; displayName?: string }>
): Map<string, string> {
  return new Map(
    marketplaces.map(({ name, displayName }) => [
      name,
      sanitizePluginText(displayName ?? name),
    ])
  );
}

/**
 * The plugin tabs frame for a pane of `paneHeight` rows. `bodyHeaderRows` are
 * the fixed rows a tab body draws above its list (the search input). A pane
 * without room for the full frame, those rows, and one list row drops the
 * title and its gap, then the top margin, then the footer, then the tab row
 * and its gap: Yoga would otherwise collapse the body to zero rows and draw
 * it over the tab bar or the bottom border.
 */
export function getPluginTabsChrome(
  paneHeight: number | undefined,
  bodyHeaderRows = 0
): PluginTabsChrome {
  const full = {
    rows: PLUGIN_TABS_OUTER_CHROME_ROWS,
    showTitle: true,
    marginTop: 1,
    showHelp: true,
    showTabs: true,
  };
  const fits = (frame: PluginTabsChrome) =>
    paneHeight === undefined || paneHeight > frame.rows + bodyHeaderRows;
  if (fits(full)) return full;
  const untitled = { ...full, rows: full.rows - 2, showTitle: false };
  if (fits(untitled)) return untitled;
  const flush = { ...untitled, rows: untitled.rows - 1, marginTop: 0 };
  if (fits(flush)) return flush;
  const helpless = { ...flush, rows: flush.rows - 1, showHelp: false };
  if (fits(helpless)) return helpless;
  return { ...helpless, rows: helpless.rows - 2, showTabs: false };
}

/** Rows around the Available or Installed list: the frame plus the search input. */
export function getPluginSearchTabChromeRows(
  paneHeight: number | undefined
): number {
  return (
    getPluginTabsChrome(paneHeight, PLUGIN_SEARCH_ROWS).rows +
    PLUGIN_SEARCH_ROWS
  );
}
