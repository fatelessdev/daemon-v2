import {
  SLASH_COMMAND_METADATA,
  SlashCommandName,
} from '@factory/common/slash-commands';
import { subscribeFeatureFlagChanges } from '@factory/runtime/feature-flags';

import { getBuiltinCommands } from '@/commands/builtins';
import { syncSlashCommandCatalogFromRegistry } from '@/commands/commandCatalog';
import { SlashCommandSource } from '@/commands/enums';
import { commandRegistry } from '@/commands/registry';
import { getBuiltInSlashCommandMenuGroup } from '@/commands/slashCommandMenuGroups';
import { areMissionsHidden } from '@/feature-flags/service';
import { isMissionsV2TuiFlagEnabled } from '@/services/mission/missionV2Access';

const builtinCommands = getBuiltinCommands();

function registerBuiltinCommand(name: SlashCommandName): void {
  commandRegistry.register(SlashCommandSource.Builtin, {
    ...builtinCommands[name],
    suggestionKind: 'internal-menu',
    menuGroup: getBuiltInSlashCommandMenuGroup(name),
  });
}

/**
 * Commands that ship behind a feature flag. Flags are not primed at module
 * load, so these are registered by the entrypoints once the flag values are
 * known (see {@link registerConnectorsSlashCommand},
 * {@link registerExperimentsSlashCommand}, and
 * {@link registerMissionsSlashCommand}).
 */
const FLAG_GATED_COMMANDS = new Set<SlashCommandName>([
  SlashCommandName.Connectors,
  SlashCommandName.Experiments,
  SlashCommandName.Missions,
  SlashCommandName.Workstreams,
]);

for (const name of Object.keys(builtinCommands) as SlashCommandName[]) {
  if (
    SLASH_COMMAND_METADATA[name].envGated === 'non-production' &&
    process.env.FACTORY_ENV === 'production'
  ) {
    continue;
  }
  if (FLAG_GATED_COMMANDS.has(name)) {
    continue;
  }
  registerBuiltinCommand(name);
}
syncSlashCommandCatalogFromRegistry();

/**
 * Expose `/connectors` after tool hydration confirms that airgap mode is off.
 */
export function registerConnectorsSlashCommand(): void {
  registerBuiltinCommand(SlashCommandName.Connectors);
  syncSlashCommandCatalogFromRegistry();
}

/** Expose `/experiments` after tool hydration confirms its rollout flag. */
export function registerExperimentsSlashCommand(): void {
  registerBuiltinCommand(SlashCommandName.Experiments);
  syncSlashCommandCatalogFromRegistry();
}

const registeredMissionsCommands = new Set<SlashCommandName>();
let missionsGateSubscribed = false;

/** Returns whether the registry changed. */
function syncMissionsCommand(
  name: SlashCommandName,
  shouldRegister: boolean
): boolean {
  if (shouldRegister === registeredMissionsCommands.has(name)) return false;
  if (shouldRegister) {
    registerBuiltinCommand(name);
    registeredMissionsCommands.add(name);
  } else {
    commandRegistry.unregister(
      SlashCommandSource.Builtin,
      builtinCommands[name].name
    );
    registeredMissionsCommands.delete(name);
  }
  return true;
}

function syncMissionsSlashCommands(): void {
  const missionsShown = !areMissionsHidden();
  const missionsChanged = syncMissionsCommand(
    SlashCommandName.Missions,
    missionsShown
  );
  const workstreamsChanged = syncMissionsCommand(
    SlashCommandName.Workstreams,
    missionsShown && isMissionsV2TuiFlagEnabled()
  );
  if (missionsChanged || workstreamsChanged) {
    syncSlashCommandCatalogFromRegistry();
  }
}

/**
 * Expose `/missions` after tool hydration resolves flags, unless the
 * `hide_missions` gate removes it, and `/workstreams` (the same picker) while
 * the Workstreams tab is also on (`missions_v2_tui`). Keep both in step with
 * the gates as later flag commits (the background refresh, an organization
 * switch) change them. Left unregistered, a name resolves like any unknown
 * command in autocomplete, `/help`, and submission.
 */
export function registerMissionsSlashCommand(): void {
  syncMissionsSlashCommands();
  if (missionsGateSubscribed) return;
  missionsGateSubscribed = true;
  subscribeFeatureFlagChanges(syncMissionsSlashCommands);
}
