import { logException, logWarn } from '@factory/logging';

import type { HookConfig, HookCommand } from '@factory/common/cli';

export function matchesHookMatcher(
  configuredMatcher: string | undefined,
  matcher: string | undefined,
  options: { logInvalidRegex?: boolean } = {}
): boolean {
  if (
    !configuredMatcher ||
    configuredMatcher === '*' ||
    configuredMatcher === ''
  ) {
    return true;
  }

  if (!matcher) {
    return true;
  }

  if (configuredMatcher === matcher) {
    return true;
  }

  try {
    return new RegExp(configuredMatcher).test(matcher);
  } catch (error) {
    if (options.logInvalidRegex !== false) {
      logException(error, '[Agent] Invalid hook matcher regex', {
        value: configuredMatcher.length,
      });
    }
    return false;
  }
}

export function matchHookCommands(
  hooks: HookConfig[],
  matcher?: string,
  command?: string
): HookCommand[] {
  const commands: HookCommand[] = [];

  for (const config of hooks) {
    if (!config || typeof config !== 'object') {
      logWarn('[Agent] Skipping non-object HookConfig entry', {
        type: typeof config,
      });
      continue;
    }
    if (!Array.isArray(config.hooks)) {
      logWarn(
        '[Agent] Skipping HookConfig with missing or invalid hooks array',
        {
          matcher: config.matcher,
        }
      );
      continue;
    }

    const toolMatches = matchesHookMatcher(config.matcher, matcher);

    if (!toolMatches) {
      continue;
    }

    if (config.commandRegex) {
      if (!command) {
        continue;
      }

      try {
        const commandRegex = new RegExp(config.commandRegex);
        if (!commandRegex.test(command)) {
          continue;
        }
      } catch (error) {
        logException(error, '[Agent] Invalid hook command regex', {
          pattern: config.commandRegex,
        });
        continue;
      }
    }

    commands.push(...config.hooks);
  }

  return commands;
}
