import { readFileSync } from 'fs';

import { InvalidArgumentError, Option, type Command } from 'commander';
import { dump } from 'js-yaml';
import { z } from 'zod';

import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { toError } from '@factory/utils/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { JSON_OPTION } from '@/droid-commands/constants';
import { DroidCommandError } from '@/droid-commands/errors';
import { commanderErrors, readsJson } from '@/droid-commands/output';
import {
  inProcessCommandFailure,
  runDroidCommand,
} from '@/droid-commands/runner';
import type {
  DroidCommand,
  DroidCommandApprover,
  DroidCommandGroup,
  DroidCommandRespondent,
} from '@/droid-commands/types';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getSettingsService } from '@/services/SettingsService';
import { exitWithCode } from '@/utils/exitWithCode';

function kebabCase(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

/**
 * The schema a flag value is first checked against: without optionality,
 * refinements, or transforms, and at the input end of a pipe.
 */
function baseSchema(schema: z.ZodTypeAny): z.ZodTypeAny {
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault
  ) {
    return baseSchema(schema._def.innerType);
  }
  if (schema instanceof z.ZodEffects) return baseSchema(schema.innerType());
  if (schema instanceof z.ZodPipeline) return baseSchema(schema._def.in);
  return schema;
}

/**
 * The values a flag of enum `schema` can name, or undefined when `schema` is
 * not an enum whose members are all strings: a numeric member spelled on the
 * command line is a string the schema rejects, so such an enum takes JSON.
 */
function enumChoices(schema: z.ZodTypeAny): readonly string[] | undefined {
  if (schema instanceof z.ZodEnum) return schema.options;
  if (!(schema instanceof z.ZodNativeEnum)) return undefined;
  const values: unknown[] = z.util.getValidEnumValues(schema.enum);
  return values.every((value): value is string => typeof value === 'string')
    ? values
    : undefined;
}

/** Whether one flag word can spell a value of `schema`. */
function isScalar(schema: z.ZodTypeAny): boolean {
  const base = baseSchema(schema);
  return (
    base instanceof z.ZodString ||
    base instanceof z.ZodNumber ||
    enumChoices(base) !== undefined
  );
}

/**
 * Parses a JSON flag value, inline or read from the file `@path` names, since
 * one argument is capped at 128 KiB on Linux. Text that is not JSON passes
 * through only when `schema` accepts it as a string.
 */
function parseJson(schema: z.ZodTypeAny): (value: string) => unknown {
  return (value) => {
    let text = value;
    if (value.startsWith('@')) {
      const file = value.slice(1);
      try {
        text = readFileSync(file, 'utf8');
      } catch (error) {
        // Commander prefixes the flag and the value, which names the file;
        // the errno code says why it cannot be read.
        throw new InvalidArgumentError(
          getErrorCode(error) ?? toError(error).message
        );
      }
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      if (schema.safeParse(text).success) return text;
      // The SyntaxError message names JSON and the position that broke it.
      throw new InvalidArgumentError(error.message);
    }
  };
}

function parseScalar(schema: z.ZodTypeAny): (value: string) => unknown {
  return baseSchema(schema) instanceof z.ZodNumber
    ? (value) => (value.trim() ? Number(value) : Number.NaN)
    : (value) => value;
}

/**
 * Parses one `name=value` flag value of `valueSchema` into `pairs`. A number
 * never holds `=`, so a numeric pair splits at the last one and its name may
 * hold one; other values may (base64, query strings), so their pair splits
 * at the first. A malformed value becomes NaN or an empty name so the schema
 * rejects it with a structured error.
 */
export function parseNamedValue(
  pair: string,
  valueSchema: z.ZodTypeAny,
  pairs: Readonly<Record<string, unknown>> = {}
): Record<string, unknown> {
  const separator =
    baseSchema(valueSchema) instanceof z.ZodNumber
      ? pair.lastIndexOf('=')
      : pair.indexOf('=');
  const [name, value] =
    separator <= 0
      ? [pair, Number.NaN]
      : [
          pair.slice(0, separator),
          parseScalar(valueSchema)(pair.slice(separator + 1)),
        ];
  return { ...pairs, [name]: value };
}

/**
 * A flag value its parser rejected, held until parsing ends. Commander fails a
 * rejected value the moment it reads it, before it reaches a later `--json`,
 * so the error would ignore the format its caller asked for.
 */
class RejectedFlagValue extends InvalidArgumentError {}

/** `option`, with each value its parser rejects held as a RejectedFlagValue. */
function holdRejections(option: Option): Option {
  const parse = option.parseArg;
  if (!parse) return option;
  // Commander keeps `argChoices`, which help lists, when the parser changes.
  return option.argParser((value: string, previous: unknown) => {
    if (previous instanceof RejectedFlagValue) return previous;
    try {
      return parse(value, previous);
    } catch (error) {
      if (!(error instanceof InvalidArgumentError)) throw error;
      // Commander's own wording for a rejected value.
      return new RejectedFlagValue(
        `error: option '${option.flags}' argument '${value}' is invalid. ${error.message}`
      );
    }
  });
}

function describe(field: z.ZodTypeAny): string {
  return field.description ?? baseSchema(field).description ?? '';
}

/**
 * The CLI flags for one input field; the field name is the flag in kebab case.
 * A boolean takes `--<flag>` for true and `--no-<flag>` for false, and with
 * neither Commander leaves the field out, so omission stays distinct from
 * false. A field no flag word converts to its type (a literal, an object, or
 * a list or map of them) takes JSON. No flag carries null: Commander stores
 * a parser's null as an empty string. No flag or positional is mandatory to
 * Commander: the input schema is the one required-field check, so a session's
 * refusal comes before it and a missing field fails as invalid_input.
 */
function fieldOptions(name: string, field: z.ZodTypeAny): Option[] {
  const flag = `--${kebabCase(name)}`;
  const schema = baseSchema(field);
  const choices = enumChoices(schema);
  if (schema instanceof z.ZodBoolean) {
    return [
      new Option(flag, describe(field)),
      new Option(`--no-${kebabCase(name)}`, `Set ${flag} to false`),
    ];
  }
  let option: Option;
  if (schema instanceof z.ZodArray && isScalar(schema.element)) {
    const parseElement = parseScalar(schema.element);
    const parseList = parseJson(schema);
    // Repeating the flag appends; a value starting with `[` must be a JSON
    // array, which replaces the list, so `[]` clears it.
    option = new Option(`${flag} <values...>`, describe(field)).argParser(
      (value: string, previous: unknown[] | undefined) => {
        const list = value.trimStart().startsWith('[')
          ? parseList(value)
          : undefined;
        return Array.isArray(list)
          ? list
          : [...(previous ?? []), parseElement(value)];
      }
    );
  } else if (schema instanceof z.ZodRecord && isScalar(schema.valueSchema)) {
    const valueSchema: z.ZodTypeAny = schema.valueSchema;
    option = new Option(`${flag} <name=value...>`, describe(field)).argParser(
      (value: string, previous: Record<string, unknown> | undefined) =>
        parseNamedValue(value, valueSchema, previous)
    );
  } else if (choices) {
    option = new Option(`${flag} <value>`, describe(field)).choices(choices);
  } else if (isScalar(schema)) {
    option = new Option(`${flag} <value>`, describe(field)).argParser(
      parseScalar(schema)
    );
  } else {
    option = new Option(`${flag} <json|@file>`, describe(field)).argParser(
      parseJson(schema)
    );
  }
  return [holdRejections(option)];
}

/**
 * The person at this terminal answers a command's asks, and Ctrl+R has the
 * runner reload the choices. Loaded on first use, so a command that never
 * asks does not pay for the picker's UI.
 */
const respondInTerminal: DroidCommandRespondent = async (picker) => {
  const { pickInTerminal } = await import('@/droid-commands/terminalPicker');
  const answer = await pickInTerminal(picker, { reloads: true });
  if (!answer) throw new ToolAbortError();
  return answer;
};

const APPROVE_ROW_ID = 'approve';

/**
 * The person who typed the command approves it in a one-row picker, whatever
 * its impact level: no autonomy setting applies outside a session. The
 * picker takes no Ctrl+R: a refresh carries the highlighted row, which here
 * is the approval.
 */
const confirmInTerminal: DroidCommandApprover = async (confirmation) => {
  const [prompt, { pickInTerminal }, { getI18n }] = await Promise.all([
    confirmation.describe(),
    import('@/droid-commands/terminalPicker'),
    import('@/i18n'),
  ]);
  const answer = await pickInTerminal(
    {
      title: prompt.summary,
      hint: prompt.riskLevelReason,
      rows: [
        {
          id: APPROVE_ROW_ID,
          label: getI18n().t('common:confirmation.yesAllow'),
        },
      ],
      multi: false,
      preselectedIds: [],
    },
    { reloads: false }
  );
  if (!answer) throw new ToolAbortError();
  return answer.selectedIds.includes(APPROVE_ROW_ID) ? prompt : undefined;
};

/** Without a person at the terminal, nobody can approve. */
const refuseApproval: DroidCommandApprover = async () => undefined;

/**
 * What a person reads of a successful run: the command's view of its data,
 * YAML for a command without one, since YAML reads as an outline and escapes
 * control characters.
 */
function humanView(
  command: DroidCommand,
  data: Record<string, unknown>
): string {
  if (command.render) return command.render(data);
  return dump(data, {
    lineWidth: -1,
    noRefs: true,
    skipInvalid: true,
  }).trimEnd();
}

/**
 * Run a command for a shell caller and print its result: as JSON to a caller
 * that reads it, otherwise as a person reads it. A failure goes to stderr
 * and exits 1, a failure's one-line error being what a person reads.
 */
async function runDroidCommandFromCli(
  command: DroidCommand,
  input: Record<string, unknown>,
  jsonFlag: boolean
): Promise<void> {
  const json = readsJson(jsonFlag);
  let data: Record<string, unknown>;
  try {
    // Execute exports FACTORY_SESSION_ID to everything a session's shell
    // runs, pipes, lists and scripts included, so an agent's call takes the
    // tool. A session-only command's state lives in a session's process, out
    // of any shell's reach.
    if (process.env.FACTORY_SESSION_ID || command.sessionOnly) {
      throw inProcessCommandFailure(command);
    }
    // A pipe on either end means no person is here: an ask ends the run as
    // input_required, and a command needing approval as
    // confirmation_required.
    const personAtTerminal = process.stdin.isTTY && process.stdout.isTTY;
    // A session initializes settings at startup; a CLI run starts none, so
    // custom models and the model policy would read as empty.
    await getSettingsService().initialize();
    data = await runDroidCommand(command, input, {
      sessionId: undefined,
      toolCallId: undefined,
      signal: undefined,
      workingDirectory: getAgentWorkingDirectory(),
      requestPermission: undefined,
      ...(personAtTerminal
        ? { respond: respondInTerminal, confirm: confirmInTerminal }
        : { confirm: refuseApproval }),
    });
  } catch (error) {
    if (error instanceof ToolAbortError) {
      // The person cancelled, as with Ctrl+C at a shell prompt.
      await exitWithCode(130);
      return;
    }
    if (!(error instanceof DroidCommandError)) throw error;
    process.stderr.write(
      `${json ? JSON.stringify(error, null, 2) : error.message}\n`
    );
    await exitWithCode(1);
    return;
  }
  process.stdout.write(
    `${json ? JSON.stringify(data, null, 2) : humanView(command, data)}\n`
  );
  await exitWithCode(0);
}

/** The first sentence of a description: what a list of commands shows. */
function firstSentence(description: string): string {
  return /^.*?[.!?](?=\s|$)/s.exec(description)?.[0] ?? description;
}

function findSubcommand(parent: Command, name: string): Command | undefined {
  return parent.commands.find((command) => command.name() === name);
}

/**
 * The intermediate subcommand for the word path `subgroup` under `parent`,
 * added with the group's line for it when missing.
 */
function subcommandOf(
  parent: Command,
  subgroup: string,
  subgroups: DroidCommandGroup['subgroups']
): Command {
  const name = subgroup.slice(subgroup.lastIndexOf(' ') + 1);
  const existing = findSubcommand(parent, name);
  if (existing) return existing;
  const description = subgroups?.[subgroup];
  if (description === undefined) {
    throw new MetaError('A droid command group gives a subgroup no line', {
      value: subgroup,
    });
  }
  return parent
    .command(name)
    .description(description)
    .configureOutput(commanderErrors());
}

/**
 * Add each command under its group, one Commander level per word after the
 * group name (`evals runs list` mounts `runs`, then `list`), with flags
 * from its input (none for a session-only command) and the group's
 * `subgroups` lines on the words between.
 */
export function mountDroidCommands(
  group: Command,
  commands: readonly DroidCommand[],
  subgroups?: DroidCommandGroup['subgroups']
): void {
  for (const droidCommand of commands) {
    const { input } = droidCommand;
    const shape: Record<string, z.ZodTypeAny> = (
      input instanceof z.ZodEffects ? input.innerType() : input
    ).shape;
    if (JSON_OPTION in shape) {
      throw new MetaError('A droid command field cannot be named json', {
        value: droidCommand.name,
      });
    }
    const positionals = droidCommand.positionals ?? [];
    const [, ...path] = droidCommand.name.split(' ');
    const leaf = path.pop()!;
    let parent = group;
    for (let depth = 1; depth <= path.length; depth++) {
      parent = subcommandOf(parent, path.slice(0, depth).join(' '), subgroups);
    }
    // A hand-written subcommand of the same name would keep its options and
    // silently lose its action.
    if (findSubcommand(parent, leaf)) {
      throw new MetaError('A droid command collides with a subcommand', {
        value: droidCommand.name,
      });
    }
    const subcommand = parent
      .command(leaf)
      .summary(firstSentence(droidCommand.description))
      .description(droidCommand.description)
      .addOption(new Option(`--${JSON_OPTION}`, 'Print the result as JSON'));
    const jsonFlag = () => subcommand.opts()[JSON_OPTION] === true;
    subcommand.configureOutput(commanderErrors(jsonFlag));
    if (droidCommand.sessionOnly) {
      // No terminal runs it, so nothing after its name is parsed: a word or
      // flag that would fail parsing gets the refusal naming its tool too.
      subcommand
        .allowUnknownOption()
        .allowExcessArguments()
        .action(() => runDroidCommandFromCli(droidCommand, {}, jsonFlag()));
      continue;
    }
    for (const name of positionals) {
      subcommand.argument(`[${kebabCase(name)}]`, describe(shape[name]!));
    }
    for (const [name, field] of Object.entries(shape)) {
      if (!positionals.includes(name)) {
        for (const option of fieldOptions(name, field)) {
          subcommand.addOption(option);
        }
      }
    }
    subcommand.action(async (...args: unknown[]) => {
      // Commander passes the positionals first.
      const { [JSON_OPTION]: json, ...options } = subcommand.opts();
      const rejected = Object.values(options).find(
        (value) => value instanceof RejectedFlagValue
      );
      if (rejected) {
        subcommand.error(rejected.message, {
          code: 'commander.invalidArgument',
        });
      }
      await runDroidCommandFromCli(
        droidCommand,
        {
          ...options,
          ...Object.fromEntries(
            positionals.map((name, index) => [name, args[index]])
          ),
        },
        json === true
      );
    });
  }
}
