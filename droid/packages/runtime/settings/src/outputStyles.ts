import { OutputStyle } from '@factory/common/cli';

import { SettingsOrigin } from './enums';

import type { AttributedOutputStyle, SettingsAttributionLevel } from './types';

export function isBuiltInOutputStyle(value: string): value is OutputStyle {
  return Object.values(OutputStyle).some((style) => style === value);
}

/**
 * Whether styles from this origin come from the working folder, so they apply
 * only once that folder is trusted.
 */
export function outputStyleOriginRequiresFolderTrust(
  origin: SettingsOrigin
): boolean {
  return (
    origin === SettingsOrigin.Automation ||
    origin === SettingsOrigin.Folder ||
    origin === SettingsOrigin.ProjectSettings ||
    origin === SettingsOrigin.ProjectAgentDir ||
    origin === SettingsOrigin.ProjectPlugin
  );
}

/**
 * Custom output styles in settings precedence order. Built-in ids stay
 * reserved even when a file or plugin declares the same id.
 */
export function buildOutputStyleCatalog(
  hierarchy: readonly Pick<
    SettingsAttributionLevel,
    'origin' | 'level' | 'label' | 'folderPath' | 'settings'
  >[]
): AttributedOutputStyle[] {
  const catalog: AttributedOutputStyle[] = [];
  const seenIds = new Set<string>(Object.values(OutputStyle));

  for (const entry of hierarchy) {
    const outputStyles = entry.settings.outputStyles;
    if (!outputStyles) continue;

    const attribution = {
      origin: entry.origin,
      level: entry.level,
      sourceLabel: entry.label ?? entry.origin,
      folderPath: entry.folderPath,
    };
    const candidates: AttributedOutputStyle[] = [
      ...outputStyles.definitions.map((definition): AttributedOutputStyle => ({
        kind: 'definition',
        definition,
        ...attribution,
      })),
      ...outputStyles.issues.map((issue): AttributedOutputStyle => ({
        kind: 'issue',
        issue,
        ...attribution,
      })),
    ].sort((left, right) => {
      const leftStyle =
        left.kind === 'definition' ? left.definition : left.issue;
      const rightStyle =
        right.kind === 'definition' ? right.definition : right.issue;
      return (
        leftStyle.name.localeCompare(rightStyle.name) ||
        leftStyle.id.localeCompare(rightStyle.id)
      );
    });
    for (const candidate of candidates) {
      const id =
        candidate.kind === 'definition'
          ? candidate.definition.id
          : candidate.issue.id;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      catalog.push(candidate);
    }
  }

  return catalog;
}
