import { logException } from '@factory/logging';

import { rejectUnsupportedCliSurface } from '@/commands/deploymentAvailability';
import { SlashCommandSource } from '@/commands/enums';
import {
  extractSlashCommandName,
  parseCommandText,
} from '@/commands/parseCommandText';
import {
  CommandContext,
  CommandResult,
  SlashCommand,
  SlashCommandRegistry,
} from '@/commands/types';
import type {
  DeferredPromptResolveContext,
  RegisteredSlashCommand,
} from '@/commands/types';
import { getRuntimeAuthConfig } from '@/environment';
import { getI18n } from '@/i18n';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import { AttributeName, MetricName } from '@/telemetry/customer/enums';

const SLASH_COMMAND_SOURCE_RESOLUTION_ORDER = [
  SlashCommandSource.Builtin,
  SlashCommandSource.Custom,
  SlashCommandSource.Skill,
] as const;

const SLASH_COMMAND_SOURCE_ENUMERATION_ORDER = [
  SlashCommandSource.Builtin,
  SlashCommandSource.Custom,
  SlashCommandSource.Skill,
] as const;

interface SlashCommandSourceLayer<T> {
  source: SlashCommandSource;
  commands: readonly T[];
}

/**
 * Resolves source-layered slash command metadata with the executable registry's
 * canonical Builtin > Custom > Skill precedence.
 *
 * Use for cached presentation layers so display and execution choose the same
 * winner without registering non-executable cache entries. Builtins retain
 * authority over workspace-controlled names.
 */
export function resolveSlashCommandSourceLayers<T>(
  layers: readonly SlashCommandSourceLayer<T>[],
  getName: (command: T) => string
): Array<{ source: SlashCommandSource; command: T }> {
  const commandsBySource = new Map(
    layers.map(({ source, commands }) => [
      source,
      new Map(
        commands.map((command) => [getName(command).toLowerCase(), command])
      ),
    ])
  );
  const names = new Set<string>();
  const registrations: Array<{ source: SlashCommandSource; command: T }> = [];

  for (const source of SLASH_COMMAND_SOURCE_ENUMERATION_ORDER) {
    for (const name of commandsBySource.get(source)?.keys() ?? []) {
      if (names.has(name)) continue;
      names.add(name);

      for (const candidateSource of SLASH_COMMAND_SOURCE_RESOLUTION_ORDER) {
        const command = commandsBySource.get(candidateSource)?.get(name);
        if (command) {
          registrations.push({ source: candidateSource, command });
          break;
        }
      }
    }
  }

  return registrations;
}

/**
 * Preserve the raw argument text (everything after the first token) so commands
 * accepting free-form prose can bypass shell-quote's operator stringification
 * (e.g. `?` → `[object Object]`). Uses any-whitespace (not just space) so
 * tabs/newlines between the command and its arguments don't produce empty
 * rawArgs.
 */
function extractRawArgs(commandText: string): string {
  const trimmed = commandText.trim();
  const firstWhitespace = trimmed.search(/\s/);
  return firstWhitespace === -1 ? '' : trimmed.slice(firstWhitespace + 1);
}

class CommandRegistryImpl implements SlashCommandRegistry {
  private readonly commandsBySource = new Map<
    SlashCommandSource,
    Map<string, SlashCommand>
  >();

  register(source: SlashCommandSource, command: SlashCommand): void {
    const commands = this.commandsBySource.get(source) ?? new Map();
    commands.set(command.name.toLowerCase(), command);
    this.commandsBySource.set(source, commands);
  }

  unregister(source: SlashCommandSource, commandName: string): void {
    this.commandsBySource.get(source)?.delete(commandName.toLowerCase());
  }

  replaceSource(
    source: SlashCommandSource,
    commands: readonly SlashCommand[]
  ): void {
    this.commandsBySource.set(
      source,
      new Map(
        commands.map(
          (command) => [command.name.toLowerCase(), command] as const
        )
      )
    );
  }

  private getRegisteredCommand(
    commandName: string
  ): RegisteredSlashCommand | undefined {
    for (const source of SLASH_COMMAND_SOURCE_RESOLUTION_ORDER) {
      const command = this.commandsBySource.get(source)?.get(commandName);
      if (command) {
        return { source, command };
      }
    }
    return undefined;
  }

  async execute(
    commandText: string,
    context: CommandContext
  ): Promise<CommandResult> {
    const commandName = extractSlashCommandName(commandText);
    if (!commandName) {
      return { handled: false, shouldRunAgent: true };
    }

    const registration = this.getRegisteredCommand(commandName);
    if (!registration) {
      return { handled: false, shouldRunAgent: true };
    }

    if (
      rejectUnsupportedCliSurface(
        registration.command.name,
        getRuntimeAuthConfig,
        context.addEphemeralSystemMessage
      )
    ) {
      return { handled: true, shouldRunAgent: false };
    }

    const parsedCommandText = parseCommandText(commandText);
    if (!parsedCommandText) {
      return { handled: false, shouldRunAgent: true };
    }

    const { args } = parsedCommandText;
    const rawArgs = extractRawArgs(commandText);

    // Skill resolvers own their metrics across execute, deferred and embedded
    // paths, and only count a successfully activated skill.
    if (registration.source !== SlashCommandSource.Skill) {
      CustomerMetrics.addToCounter(MetricName.SLASH_COMMAND_INVOCATIONS, 1, {
        [AttributeName.SLASH_COMMAND_NAME]: commandName,
      });
    }

    try {
      const result = await registration.command.execute(args, context, rawArgs);
      return result;
    } catch (error) {
      logException(error, 'Error executing command');
      return { handled: true, shouldRunAgent: false };
    }
  }

  getCommand(commandText: string): RegisteredSlashCommand | undefined {
    const commandName = extractSlashCommandName(commandText);
    if (!commandName) {
      return undefined;
    }

    return this.getRegisteredCommand(commandName);
  }

  rejectUnsupportedCommand(
    commandText: string,
    addMessage: CommandContext['addEphemeralSystemMessage']
  ): boolean {
    const command = this.getCommand(commandText)?.command;
    if (!command) return false;
    return rejectUnsupportedCliSurface(
      command.name,
      getRuntimeAuthConfig,
      addMessage
    );
  }

  getSourceCommands(source: SlashCommandSource): RegisteredSlashCommand[] {
    return Array.from(
      this.commandsBySource.get(source)?.values() ?? [],
      (command) => ({ source, command })
    );
  }

  getSourceCommand(
    source: SlashCommandSource,
    commandText: string
  ): RegisteredSlashCommand | undefined {
    const commandName = extractSlashCommandName(commandText);
    if (!commandName) {
      return undefined;
    }
    const command = this.commandsBySource.get(source)?.get(commandName);
    return command ? { source, command } : undefined;
  }

  hasDeferredPromptResolver(commandText: string): boolean {
    const commandName = extractSlashCommandName(commandText);
    if (!commandName) {
      return false;
    }

    const command = this.getRegisteredCommand(commandName)?.command;
    if (!command?.resolveDeferredPrompt) {
      return false;
    }

    // Arg-dependent commands (e.g. `/loop`) decide per-invocation whether the
    // deferred-prompt resolver applies; only then does the busy dispatch route
    // through the steer/queue path instead of executing the command.
    const guard = command.resolvesDeferredPromptForArgs;
    if (!guard) {
      return true;
    }

    const parsedCommandText = parseCommandText(commandText);
    if (!parsedCommandText) {
      return false;
    }
    return guard(parsedCommandText.args, extractRawArgs(commandText));
  }

  async resolveDeferredPrompt(
    commandText: string,
    context: DeferredPromptResolveContext
  ): Promise<CommandResult> {
    const commandName = extractSlashCommandName(commandText);
    if (!commandName) {
      return { handled: false, shouldRunAgent: true };
    }

    const command = this.getRegisteredCommand(commandName)?.command;
    if (!command) {
      return { handled: false, shouldRunAgent: true };
    }
    if (
      rejectUnsupportedCliSurface(
        command.name,
        getRuntimeAuthConfig,
        context.addEphemeralSystemMessage
      )
    ) {
      return {
        handled: true,
        shouldRunAgent: false,
        messageText: getI18n().t(
          'commands:slashMessages.unavailableForDeployment'
        ),
      };
    }
    if (!command.resolveDeferredPrompt) {
      return { handled: false, shouldRunAgent: true };
    }

    const parsedCommandText = parseCommandText(commandText);
    if (!parsedCommandText) {
      return { handled: false, shouldRunAgent: true };
    }

    const { args } = parsedCommandText;
    const rawArgs = extractRawArgs(commandText);

    try {
      return await command.resolveDeferredPrompt(args, context, rawArgs);
    } catch (error) {
      context.signal?.throwIfAborted();
      logException(error, 'Error resolving deferred command');
      return { handled: true, shouldRunAgent: false };
    }
  }

  getCommands(): RegisteredSlashCommand[] {
    return resolveSlashCommandSourceLayers(
      SLASH_COMMAND_SOURCE_ENUMERATION_ORDER.map((source) => ({
        source,
        commands: Array.from(this.commandsBySource.get(source)?.values() ?? []),
      })),
      (command) => command.name
    );
  }
}

const processCommandRegistry = new CommandRegistryImpl();
const commandRegistryDescriptor = createAgentServiceDescriptor({
  name: 'CommandRegistry',
  lifecycle: 'agent',
  create: () => {
    const registry = new CommandRegistryImpl();
    for (const { command } of processCommandRegistry.getSourceCommands(
      SlashCommandSource.Builtin
    )) {
      registry.register(SlashCommandSource.Builtin, command);
    }
    return registry;
  },
});

function getCommandRegistry(): CommandRegistryImpl {
  return (
    getAgentScopedService(commandRegistryDescriptor) ?? processCommandRegistry
  );
}

/** Empties the process registry; agent-scoped registries end with their scope. */
export function resetCommandRegistryForTesting(): void {
  for (const source of Object.values(SlashCommandSource)) {
    processCommandRegistry.replaceSource(source, []);
  }
}

export const commandRegistry = new Proxy(processCommandRegistry, {
  get: (_target, property) => {
    const target = getCommandRegistry();
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});
