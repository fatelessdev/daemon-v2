import {
  HOOK_DEFAULT_TIMEOUT_SECONDS,
  HOOK_EVENT_MATCHING,
} from '@factory/common/settings';
import { TOOL_LLM_ID_EXECUTE } from '@factory/droid-sdk-core/protocol/tools';
import { logException } from '@factory/logging';
import { getHookMatcherExactNames } from '@factory/utils/settings';
import { getClaudeCodeToolNames } from '@factory/utils/skills';

import type { HookMatchInput } from '@/hooks/types';
import { getSubmittedExecuteCommand } from '@/utils/command-utils';

import type { HookConfig } from '@factory/common/cli';
import type { HookCommand } from '@factory/common/settings';
import type { FactoryTool } from '@factory/droid-core/tools/types';
import type { DroidHookEvent } from '@factory/droid-sdk-core/protocol/droid';

/**
 * A Droid tool's Claude Code names: the one an MCP tool's registration was
 * assigned, otherwise its names in the Claude Code tool map.
 */
export function getHookToolAliases(
  toolName: string,
  mcpIdentity?: FactoryTool['mcpIdentity']
): readonly string[] {
  if (!mcpIdentity) return getClaudeCodeToolNames(toolName);
  return mcpIdentity.claudeCodeName ? [mcpIdentity.claudeCodeName] : [];
}

function matchesEverything(
  configuredMatcher: string | undefined
): configuredMatcher is undefined | '' | '*' {
  return !configuredMatcher || configuredMatcher === '*';
}

/**
 * Whether a matcher selects `name`. An exact-name list also selects it by one
 * of its `aliases`; a regex tests `name` alone.
 */
export function matchesHookMatcher(
  configuredMatcher: string | undefined,
  name: string,
  aliases: readonly string[],
  options: { logInvalidRegex?: boolean } = {}
): boolean {
  if (matchesEverything(configuredMatcher)) {
    return true;
  }

  const exactNames = getHookMatcherExactNames(configuredMatcher);
  if (exactNames) {
    return [name, ...aliases].some((candidate) =>
      exactNames.includes(candidate)
    );
  }

  try {
    // Testing aliases too would widen existing regexes: `^(?!Execute$).*`
    // would select Execute through `Bash`, and its hook's allow decision
    // would skip the confirmation the exclusion kept.
    return new RegExp(configuredMatcher).test(name);
  } catch (error) {
    if (options.logInvalidRegex !== false) {
      logException(error, '[Agent] Invalid hook matcher regex', {
        value: configuredMatcher.length,
      });
    }
    return false;
  }
}

/** The input value the event's matchers filter on, if the event has one. */
export function getHookMatchTarget(input: HookMatchInput): string | undefined {
  const field = HOOK_EVENT_MATCHING[input.hook_event_name].matcherField;
  const target = field && input[field];
  return typeof target === 'string' ? target : undefined;
}

/** Only tool events carry a command, so commandRegex is inert elsewhere. */
function appliedCommandRegex(
  event: DroidHookEvent,
  { commandRegex }: Readonly<Pick<HookConfig, 'commandRegex'>>
): string | undefined {
  return HOOK_EVENT_MATCHING[event].matcherField === 'tool_name'
    ? commandRegex
    : undefined;
}

/**
 * The filters dispatch applies to `group` on `event`, leaving out those
 * that match everything, or undefined when dispatch never runs the group.
 */
export function hookGroupFilters(
  event: DroidHookEvent,
  group: Readonly<Pick<HookConfig, 'matcher' | 'commandRegex'>>
): { matcher?: string; commandRegex?: string } | undefined {
  const { matcher } = group;
  const { matcherField } = HOOK_EVENT_MATCHING[event];
  const commandRegex = appliedCommandRegex(event, group);
  if (
    commandRegex &&
    !matchesHookMatcher(
      matcher,
      TOOL_LLM_ID_EXECUTE,
      getHookToolAliases(TOOL_LLM_ID_EXECUTE),
      { logInvalidRegex: false }
    )
  ) {
    return undefined;
  }
  return {
    ...(matcherField && !matchesEverything(matcher) && { matcher }),
    ...(commandRegex && { commandRegex }),
  };
}

/**
 * What a handler runs. Its timeout does not change that; a plugin's copy stays
 * separate, as in Claude Code.
 */
export function handlerKey({ timeout: _timeout, ...hook }: HookCommand) {
  const fields: Record<string, unknown> = hook;
  return JSON.stringify(
    Object.keys(fields)
      .sort()
      .map((key) => [key, fields[key]])
  );
}

/**
 * The commands of every group that matches `input`, each distinct handler
 * once: Claude Code runs a handler defined in several settings files once.
 * Each copy's timeout is how long its source lets the handler finish, so the
 * one run keeps the longest, at its first copy's position. `mcpIdentity` is
 * the MCP registration a tool event dispatched to, which names its Claude
 * Code alias.
 */
export function matchHookCommands(
  hooks: HookConfig[],
  input: HookMatchInput,
  mcpIdentity?: FactoryTool['mcpIdentity']
): Omit<HookCommand, 'pluginId'>[] {
  const isToolEvent =
    HOOK_EVENT_MATCHING[input.hook_event_name].matcherField === 'tool_name';
  const target = getHookMatchTarget(input);
  const aliases =
    isToolEvent && target !== undefined
      ? getHookToolAliases(target, mcpIdentity)
      : [];
  const command = getSubmittedExecuteCommand(input.tool_name, input.tool_input);
  const commands = new Map<string, Omit<HookCommand, 'pluginId'>>();

  // Entries arrive admitted by the settings loader, which drops malformed
  // groups and uncompilable patterns before they get here. As in Claude Code,
  // matchers are ignored on events without a matcher field and on inputs that
  // lack the field's value.
  for (const config of hooks) {
    const commandRegex = appliedCommandRegex(input.hook_event_name, config);
    const matches =
      (target === undefined ||
        matchesHookMatcher(config.matcher, target, aliases)) &&
      (!commandRegex ||
        (command !== undefined && new RegExp(commandRegex).test(command)));
    if (!matches) continue;

    for (const hook of config.hooks) {
      const key = handlerKey(hook);
      const existing = commands.get(key);
      if (
        existing &&
        (existing.timeout ?? HOOK_DEFAULT_TIMEOUT_SECONDS) >=
          (hook.timeout ?? HOOK_DEFAULT_TIMEOUT_SECONDS)
      ) {
        continue;
      }
      // The plugin id only tells copies apart; the handler is shown and
      // recorded in the session without it.
      const { pluginId: _pluginId, ...handler } = hook;
      commands.set(key, handler);
    }
  }

  return [...commands.values()];
}
