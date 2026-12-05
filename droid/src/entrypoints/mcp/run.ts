import chalk from 'chalk';

import { McpSettingsManager } from '@factory/runtime/settings';

import { handleAddCommand } from '@/commands/mcp/add';
import {
  handleClearPermissionsCommand,
  handleListPermissionsCommand,
  handleRevokePermissionCommand,
} from '@/commands/mcp/permissions';
import { handleRemoveCommand } from '@/commands/mcp/remove';
import {
  AddCommandOptions,
  type McpAuthSkipSource,
} from '@/commands/mcp/types';
import { handleAuthAllCommand, handleListCommand } from '@/commands/mcp/utils';
import { getI18n } from '@/i18n';
import { exitWithCode } from '@/utils/exitWithCode';
import { makeHyperlink } from '@/utils/hyperlinks';
import { promptLine } from '@/utils/prompt';
import { sanitizeInlineText } from '@/utils/sanitizeInlineText';
import { createSpinner, type TerminalSpinner } from '@/utils/terminalSpinner';

const MAX_DISPLAYED_SERVER_NAME_LENGTH = 64;
const CYAN = '\x1b[36m';
const SHOW_CURSOR = '\x1b[?25h';
const ESCAPE_KEY = '\x1b';
const CTRL_C = '\x03';

function print(message: string): void {
  process.stdout.write(`${message}\n`);
}

function printError(message: string, detail?: unknown): void {
  process.stderr.write(`${message}\n`);
  if (detail) {
    process.stderr.write(`${String(detail)}\n`);
  }
}

export async function runAdd(
  name: string,
  urlOrCommandParts: string[],
  options: AddCommandOptions
): Promise<void> {
  try {
    const urlOrCommand = urlOrCommandParts.join(' ');
    const result = await handleAddCommand(name, urlOrCommand, options);

    if (result.success) {
      if (result.message) {
        print(result.message);
      }
      return;
    }
    printError(
      getI18n().t('commands:mcp.errorPrefix', {
        message: result.error,
      })
    );
    await exitWithCode(1);
  } catch (error) {
    printError(getI18n().t('commands:mcp.unexpectedAddError'), error);
    await exitWithCode(1);
  }
}

export async function runRemove(name: string | undefined): Promise<void> {
  try {
    const t = getI18n().t;
    let selectedName = name;

    if (!selectedName) {
      const removableServers =
        await McpSettingsManager.getInstance().getRemovableMcpServerNames();
      if (removableServers.length === 0) {
        print(t('commands:mcp.remove.noRemovableServers'));
        return;
      }

      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        printError(t('commands:mcp.remove.interactiveTerminalRequired'));
        await exitWithCode(1);
        return;
      }

      print(t('commands:mcp.remove.selectHeading'));
      for (const [index, serverName] of removableServers.entries()) {
        print(`  ${index + 1}. ${serverName}`);
      }

      while (!selectedName) {
        const answer = await promptLine(
          t('commands:mcp.remove.selectionPrompt')
        );
        if (answer === '' || answer.toLowerCase() === 'q') {
          print(t('commands:mcp.remove.cancelled'));
          return;
        }

        const selectedIndex = Number.parseInt(answer, 10) - 1;
        if (!/^\d+$/u.test(answer) || !removableServers[selectedIndex]) {
          printError(t('commands:mcp.remove.invalidSelection'));
          continue;
        }

        selectedName = removableServers[selectedIndex];
      }
    }

    const result = await handleRemoveCommand(selectedName);

    if (result.success) {
      if (result.message) {
        print(result.message);
      }
      return;
    }
    printError(
      getI18n().t('commands:mcp.errorPrefix', { message: result.error })
    );
    await exitWithCode(1);
  } catch (error) {
    printError(getI18n().t('commands:mcp.unexpectedRemoveError'), error);
    await exitWithCode(1);
  }
}

/**
 * Connects to configured MCP servers and prints their connection and
 * authentication status.
 */
export async function runList(): Promise<void> {
  try {
    const result = await handleListCommand();

    if (result.success) {
      if (result.message) {
        print(result.message);
      }
      // Listing starts MCP connections (stdio child processes, sockets), so
      // exit explicitly instead of waiting for lingering handles to drain.
      await exitWithCode(0);
      return;
    }
    printError(
      getI18n().t('commands:mcp.errorPrefix', { message: result.error })
    );
    await exitWithCode(1);
  } catch (error) {
    printError(getI18n().t('commands:mcp.unexpectedError'), error);
    await exitWithCode(1);
  }
}

/**
 * Authenticates every MCP server that needs it, one at a time, with live
 * per-server progress.
 */
export async function runAuth(): Promise<void> {
  const t = getI18n().t;
  const interactive = process.stdout.isTTY === true;
  let spinner: TerminalSpinner | undefined;
  let activeStep = '';

  const displayName = (name: string): string =>
    chalk.bold(sanitizeInlineText(name, MAX_DISPLAYED_SERVER_NAME_LENGTH));
  const step = (index: number, total: number): string =>
    chalk.dim(`[${index}/${total}]`);
  const showActivity = (message: string): void => {
    if (!interactive) {
      print(`… ${message}`);
      return;
    }
    if (spinner) {
      spinner.updateMessage(message);
      return;
    }
    spinner = createSpinner({ message, color: CYAN });
    spinner.start();
  };
  const clearActivity = (): void => {
    spinner?.stop();
    spinner = undefined;
  };

  const skipListeners = new Set<() => void>();
  const skipSource: McpAuthSkipSource = {
    subscribe: (listener) => {
      skipListeners.add(listener);
      return () => {
        skipListeners.delete(listener);
      };
    },
  };
  const stdin = process.stdin;
  const canSkip =
    interactive &&
    stdin.isTTY === true &&
    typeof stdin.setRawMode === 'function';
  let stopListeningForKeys = (): void => {};

  // The spinner hides the cursor, and a pending browser sign-in can wait for
  // minutes, so Ctrl+C must restore the cursor before exiting.
  const handleInterrupt = (): void => {
    stopListeningForKeys();
    clearActivity();
    process.stdout.write(`${SHOW_CURSOR}\n`);
    void exitWithCode(130);
  };
  // Raw mode delivers Ctrl+C as input instead of SIGINT. A lone ESC byte
  // skips; longer sequences that start with ESC (arrow keys) are ignored.
  const handleKeypress = (chunk: Buffer | string): void => {
    const input = chunk.toString();
    if (input.includes(CTRL_C)) {
      handleInterrupt();
      return;
    }
    if (input === ESCAPE_KEY) {
      for (const listener of [...skipListeners]) {
        listener();
      }
    }
  };
  if (interactive) {
    process.once('SIGINT', handleInterrupt);
  }
  if (canSkip) {
    stdin.setRawMode(true);
    stdin.on('data', handleKeypress);
    stdin.resume();
    stopListeningForKeys = () => {
      stopListeningForKeys = () => {};
      stdin.off('data', handleKeypress);
      stdin.setRawMode(false);
      stdin.pause();
    };
  }

  try {
    const result = await handleAuthAllCommand(
      {
        onChecking: (count) => {
          showActivity(t('commands:mcp.authAll.checking', { count }));
        },
        onPlan: (serverNames) => {
          clearActivity();
          if (serverNames.length === 0) {
            print(chalk.green(`✓ ${t('commands:mcp.authAll.nothingToDo')}`));
            return;
          }
          print(t('commands:mcp.authAll.plan', { count: serverNames.length }));
          for (const name of serverNames) {
            print(`  ${chalk.dim('•')} ${displayName(name)}`);
          }
          print('');
        },
        onServerStart: ({ name, index, total }) => {
          activeStep = step(index, total);
          showActivity(
            `${activeStep} ${t('commands:mcp.authAll.authenticating', {
              name: displayName(name),
            })}`
          );
        },
        onAuthUrl: ({ name, url }) => {
          clearActivity();
          print(`  ${chalk.dim(t('commands:mcp.authAll.openUrl'))}`);
          print(
            `  ${chalk.cyan.underline(makeHyperlink(sanitizeInlineText(url), url))}`
          );
          showActivity(
            `${activeStep} ${t(
              canSkip
                ? 'commands:mcp.authAll.waitingForBrowserOrSkip'
                : 'commands:mcp.authAll.waitingForBrowser',
              { name: displayName(name) }
            )}`
          );
        },
        onServerDone: ({ name, index, total, error, skipped }) => {
          clearActivity();
          if (skipped) {
            print(
              `${chalk.yellow('↷')} ${step(index, total)} ${t(
                'commands:mcp.authAll.skipped',
                { name: displayName(name) }
              )}`
            );
            return;
          }
          if (error === undefined) {
            print(
              `${chalk.green('✓')} ${step(index, total)} ${t(
                'commands:mcp.authAll.succeeded',
                { name: displayName(name) }
              )}`
            );
            return;
          }
          print(
            `${chalk.red('✗')} ${step(index, total)} ${t(
              'commands:mcp.authAll.failed',
              { name: displayName(name), message: chalk.red(error) }
            )}`
          );
        },
      },
      skipSource
    );
    clearActivity();

    if (!result.success) {
      printError(result.error);
      await exitWithCode(1);
      return;
    }

    if (
      result.authenticated.length +
        result.failed.length +
        result.skipped.length >
      0
    ) {
      const counts = {
        authenticated: result.authenticated.length,
        failed: result.failed.length,
        skipped: result.skipped.length,
      };
      const summary =
        counts.skipped > 0
          ? t('commands:mcp.authAll.summaryWithSkipped', counts)
          : t('commands:mcp.authAll.summary', counts);
      print('');
      if (result.failed.length === 0) {
        print(chalk.green(`✓ ${summary}`));
      } else {
        print(chalk.yellow(`! ${summary}`));
        print(chalk.dim(t('commands:mcp.authAll.retryHint')));
      }
    }
    // Authentication opens MCP connections and an OAuth callback listener,
    // so exit explicitly instead of waiting for lingering handles to drain.
    await exitWithCode(result.failed.length > 0 ? 1 : 0);
  } catch (error) {
    clearActivity();
    printError(getI18n().t('commands:mcp.unexpectedError'), error);
    await exitWithCode(1);
  } finally {
    stopListeningForKeys();
    process.off('SIGINT', handleInterrupt);
  }
}

export async function runListPermissions(): Promise<void> {
  try {
    const result = await handleListPermissionsCommand();

    if (result.success) {
      if (result.message) {
        print(result.message);
      }
      return;
    }
    printError(
      getI18n().t('commands:mcp.errorPrefix', { message: result.error })
    );
    await exitWithCode(1);
  } catch (error) {
    printError(getI18n().t('commands:mcp.unexpectedError'), error);
    await exitWithCode(1);
  }
}

export async function runRevokePermission(
  server: string,
  tool?: string
): Promise<void> {
  try {
    const result = await handleRevokePermissionCommand(server, tool);

    if (result.success) {
      if (result.message) {
        print(result.message);
      }
      return;
    }
    printError(
      getI18n().t('commands:mcp.errorPrefix', { message: result.error })
    );
    await exitWithCode(1);
  } catch (error) {
    printError(getI18n().t('commands:mcp.unexpectedError'), error);
    await exitWithCode(1);
  }
}

export async function runClearPermissions(confirm: boolean): Promise<void> {
  try {
    const result = await handleClearPermissionsCommand(confirm);

    if (result.success) {
      if (result.message) {
        print(result.message);
      }
      return;
    }
    printError(result.error);
    await exitWithCode(1);
  } catch (error) {
    printError(getI18n().t('commands:mcp.unexpectedError'), error);
    await exitWithCode(1);
  }
}
