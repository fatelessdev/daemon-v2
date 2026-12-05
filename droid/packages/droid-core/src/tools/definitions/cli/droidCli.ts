import {
  droidCommandLlmId,
  ToolExecutionLocation,
} from '@factory/droid-sdk-core/protocol/tools';
import { MetaError } from '@factory/logging/errors';

import { createTool } from '../../create-tool';
import { Toolkit, ToolUIGroupId } from '../../enums';

import type { FactoryTool } from '../../types';
import type {
  DroidCliToolCommand,
  DroidCommandTool,
  DroidCommandToolNames,
} from './types';

/**
 * Whether `tool` was built by {@link buildDroidCommandTool} and so carries
 * its command as `droidCommand`: the confirmation and read-only declarations
 * that the approval and sandbox policies read. Policy code narrows with this
 * rather than matching ids or names, which say nothing about the command
 * behind a tool. The check is structural, so it is meant for tools taken from
 * the registry, not for validating arbitrary objects.
 */
export function isDroidCommandTool(
  tool: Pick<FactoryTool, 'id'> | undefined
): tool is DroidCommandTool {
  return tool !== undefined && 'droidCommand' in tool;
}

/** The tool id, tool name and Script path of the `droid` subcommand `name`. */
export function droidCommandToolNames(name: string): DroidCommandToolNames {
  const [group, ...rest] = name.split(' ');
  if (group === undefined || rest.length === 0) {
    throw new MetaError('A droid command needs a group and a subcommand', {
      name,
    });
  }
  return {
    id: `droid-${name.replaceAll(' ', '-')}`,
    llmId: droidCommandLlmId(name),
    scriptPath: [droidCommandLlmId(group), droidCommandLlmId(rest.join(' '))],
  };
}

/** How the CLI takes the fields: positionals by place, others as flags. */
function cliFields(positionals: readonly string[] = []): string {
  if (positionals.length === 0) {
    return 'Each field is one of its flags';
  }
  const names = positionals.map((name) => `\`${name}\``).join(' and ');
  const place =
    positionals.length === 1
      ? 'follows the command name as its argument'
      : 'follow the command name as its arguments, in that order';
  return `${names} ${place}, and each other field is one of its flags`;
}

/**
 * The tool that runs one `droid` subcommand, deferred unless the command
 * says otherwise. Its fields are the command's flags and arguments and its
 * result is the command's data, so the CLI (`droid evals runs read`), the
 * tool (`evals_runs_read`), and Script (`tools.evals.runs_read`) share one
 * schema. `isToolEnabled` is read on every turn, so a group whose flag turns
 * on mid-session appears then.
 */
export function buildDroidCommandTool(
  command: DroidCliToolCommand,
  isToolEnabled: () => boolean
): DroidCommandTool {
  const tool = createTool({
    ...droidCommandToolNames(command.name),
    backendOnly: command.backendOnly,
    replaces: command.replaces,
    displayName: `droid ${command.name}`,
    description: `${command.description}\n\n${
      command.sessionOnly
        ? 'Runs only as this tool or in Script, never at a terminal.'
        : `Runs \`droid ${command.name}\` in-process. ${cliFields(command.positionals)}, spelled in kebab case on the CLI (\`targetDatasets\` is \`--target-datasets\`).`
    }`,
    // The execute group keeps a tool out of read-only exec mode.
    uiGroupId: command.readOnly
      ? ToolUIGroupId.Planning
      : ToolUIGroupId.ExecuteTerminalCommand,
    executionLocation: ToolExecutionLocation.Client,
    // zod-to-json-schema closes strip and strict objects alike, so the
    // command's own schema decides whether a stray key fails the call.
    inputSchema: command.input,
    outputSchemas: { result: command.result },
    isVisibleToUser: true,
    isTopLevelTool: true,
    requiresConfirmation: false,
    toolkit: Toolkit.Base,
    deferred: command.deferred ?? true,
    sideEffects: command.sideEffects,
    isToolEnabled,
  });
  // Assigned rather than spread so the lazy JSON-schema getter survives.
  return Object.assign(tool, { droidCommand: command });
}
