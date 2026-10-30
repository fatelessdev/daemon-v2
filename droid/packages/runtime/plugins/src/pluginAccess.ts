import { PluginComponentAccess, PluginInstallOrigin } from './enums';

import type { InstalledPluginEntry } from '@factory/common/settings';

/** Normalize the legacy on-disk flag at the policy boundary. */
export function pluginComponentAccess(
  entry: Pick<InstalledPluginEntry, 'portableOnly'>
): PluginComponentAccess {
  return entry.portableOnly === true
    ? PluginComponentAccess.Portable
    : PluginComponentAccess.Full;
}

/** Run inside the registry update lock; reinstalls never widen an existing restricted grant. */
export function pluginAccessAfterInstall({
  previous,
  origin,
  locallyEnabled,
}: {
  previous: InstalledPluginEntry | undefined;
  origin: PluginInstallOrigin;
  locallyEnabled: boolean;
}): PluginComponentAccess {
  if (
    previous &&
    pluginComponentAccess(previous) === PluginComponentAccess.Portable
  )
    return PluginComponentAccess.Portable;
  if (
    origin === PluginInstallOrigin.CloudSync &&
    (!previous || !locallyEnabled)
  )
    return PluginComponentAccess.Portable;
  return PluginComponentAccess.Full;
}

/** Preserve the disk format understood by older loaders; authority is explicit before serialization. */
export function withPluginAccess(
  entry: InstalledPluginEntry,
  access: PluginComponentAccess
): InstalledPluginEntry {
  return { ...entry, portableOnly: access === PluginComponentAccess.Portable };
}
