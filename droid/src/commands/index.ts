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
import {
  areMissionsHidden,
  isTuiFullscreenAvailable,
} from '@/feature-flags/service';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { isMissionsV2TuiEnabled } from '@/services/mission/missionV2Access';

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
 * known (see {@link registerConnectorsSlashCommand}
 * and {@link registerFlagGatedSlashCommands}).
 */
const FLAG_GATED_COMMANDS = new Set<SlashCommandName>([
  SlashCommandName.Connectors,
  SlashCommandName.Missions,
  SlashCommandName.Tui,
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

/** Returns whether the registry changed. */
function syncFlagGatedCommand(
  name: SlashCommandName,
  shouldRegister: boolean
): boolean {
  const { name: commandName } = builtinCommands[name];
  const registered =
    commandRegistry.getSourceCommand(
      SlashCommandSource.Builtin,
      commandName
    ) !== undefined;
  if (shouldRegister === registered) return false;
  if (shouldRegister) {
    registerBuiltinCommand(name);
  } else {
    commandRegistry.unregister(SlashCommandSource.Builtin, commandName);
  }
  return true;
}

function syncFlagGatedSlashCommands(): void {
  const missionsShown = !areMissionsHidden();
  const missionsChanged = syncFlagGatedCommand(
    SlashCommandName.Missions,
    missionsShown
  );
  const workstreamsChanged = syncFlagGatedCommand(
    SlashCommandName.Workstreams,
    isMissionsV2TuiEnabled()
  );
  const tuiChanged = syncFlagGatedCommand(
    SlashCommandName.Tui,
    isTuiFullscreenAvailable()
  );
  if (missionsChanged || workstreamsChanged || tuiChanged) {
    syncSlashCommandCatalogFromRegistry();
  }
}

/**
 * One flag subscription per command registry, created in the registry
 * owner's context so each commit reaches that owner's registry. It shares the
 * scoped registry's 'agent' lifecycle: a folder change re-hydrates without a
 * second subscription, and disposal releases it with the registry. The host
 * process subscribes for the process registry on its first hydration, not at
 * load, so a commit before hydration cannot expose a gated command.
 */
const flagGateSubscriptionDescriptor = createAgentServiceDescriptor({
  name: 'FlagGatedSlashCommandSubscription',
  lifecycle: 'agent',
  create: () => subscribeFeatureFlagChanges(syncFlagGatedSlashCommands),
  dispose: (unsubscribe) => unsubscribe(),
});
let hostFlagGateSubscription: (() => void) | undefined;

/**
 * Expose `/missions` after tool hydration resolves flags, unless the
 * `hide_missions` gate removes it. `/workstreams` uses `missions_v2_tui`
 * independently, and `/tui` the fullscreen gate as read at startup. Keep
 * these in step with later flag commits (the background refresh, an organization switch). Left unregistered, a name resolves like any unknown
 * command in autocomplete, `/help`, and submission.
 */
export function registerFlagGatedSlashCommands(): void {
  syncFlagGatedSlashCommands();
  if (!getAgentScopedService(flagGateSubscriptionDescriptor)) {
    hostFlagGateSubscription ??= flagGateSubscriptionDescriptor.create();
  }
}
