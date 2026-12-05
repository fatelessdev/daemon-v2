import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { droidCommandToolNames } from '@factory/droid-core/tools/definitions/cli';
import { logException, logWarn } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import { getFlag } from '@factory/runtime/feature-flags';
import { toError } from '@factory/utils/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { stackFramesStart } from '@factory/utils/secretScrubber';

import { refusalOf } from '@/api/schemas';
import { isArmActive } from '@/core/compressArms';
import {
  DROID_COMMAND_GROUPS,
  INPUT_REQUIRED_ROW_LIMIT,
} from '@/droid-commands/constants';
import { DroidCommandFailureCode } from '@/droid-commands/enums';
import { DroidCommandError } from '@/droid-commands/errors';
import type {
  DroidCommand,
  DroidCommandContext,
  DroidCommandGroup,
  DroidCommandPicker,
  DroidCommandQuestion,
  DroidCommandSurfaceContext,
  LoadedDroidCommand,
} from '@/droid-commands/types';
import { InvalidInputError } from '@/utils/errors';

import type { DroidCliCommandConfirmation } from '@factory/droid-core/tools/definitions/cli';
import type { PickOptionsResult } from '@factory/droid-sdk-core/protocol/droid';
import type { z } from 'zod';

function inputRequired(
  { field, search }: Pick<DroidCommandQuestion, 'field' | 'search'>,
  picker: DroidCommandPicker
): DroidCommandError {
  // Narrowed the way the picker would show it, so the caller sees the same
  // choices a person would have.
  const query = picker.initialSearch?.trim().toLowerCase();
  const matching = query
    ? picker.rows.filter((row) => row.label.toLowerCase().includes(query))
    : picker.rows;
  const rows = matching.slice(0, INPUT_REQUIRED_ROW_LIMIT);
  const truncated =
    rows.length < matching.length
      ? ` Showing ${rows.length} of ${matching.length}${search ? `; pass ${search} to narrow` : ''}.`
      : '';
  return new DroidCommandError(
    DroidCommandFailureCode.InputRequired,
    `${picker.title}: pass ${field}.${truncated}`,
    {
      details: {
        field,
        ...(search !== undefined && { search }),
        title: picker.title,
        ...(picker.hint !== undefined && { hint: picker.hint }),
        multi: picker.multi,
        preselectedIds: picker.preselectedIds,
        rows,
        total: matching.length,
      },
    }
  );
}

function invalidInput(
  command: DroidCommand,
  error: z.ZodError
): DroidCommandError {
  const issues = error.issues.map(({ path, message }) => ({ path, message }));
  return new DroidCommandError(
    DroidCommandFailureCode.InvalidInput,
    `Invalid input for droid ${command.name}: ${issues
      .map(({ path, message }) =>
        path.length > 0 ? `${path.join('.')}: ${message}` : message
      )
      .join('; ')}`,
    { details: issues }
  );
}

/** The tool and Script path that run `command` in a session. */
function commandToolDetails(command: DroidCommand): {
  tool: string;
  scriptPath: string;
} {
  const { llmId, scriptPath } = droidCommandToolNames(command.name);
  return { tool: llmId, scriptPath: `tools.${scriptPath.join('.')}` };
}

/**
 * The refusal of a droid command a session's shell runs, or of a
 * session-only command any shell runs, so its confirmation and typed result
 * stay on the one path the tool takes.
 */
export function inProcessCommandFailure(
  command: DroidCommand
): DroidCommandError {
  const details = commandToolDetails(command);
  return new DroidCommandError(
    DroidCommandFailureCode.InProcessCommand,
    `droid ${command.name} runs in-process: call the ${details.tool} tool (load it with ToolSearch if deferred) or ${details.scriptPath}() in Script; its flags are the tool's fields. A session that offers neither has the command disabled.`,
    { details }
  );
}

/**
 * A session-only command's refusal of a tool call that carries no session:
 * what the command creates or links belongs to the session that calls it.
 */
export function noSessionFailure(): DroidCommandError {
  return new DroidCommandError(
    DroidCommandFailureCode.Unavailable,
    'This command acts for the session that calls it, and this call has none.'
  );
}

function confirmationRequired(
  command: DroidCommand,
  { impactLevel }: DroidCliCommandConfirmation
): DroidCommandError {
  const details = commandToolDetails(command);
  return new DroidCommandError(
    DroidCommandFailureCode.ConfirmationRequired,
    `droid ${command.name} needs approval: run it at a terminal, or from an agent session call the ${details.tool} tool or ${details.scriptPath}() in Script.`,
    { details: { ...details, impactLevel } }
  );
}

/**
 * The error as telemetry may carry it: its name, errno code and stack frames.
 * Its message can quote the command's input, such as a directory or a dataset
 * name, which is user content, and can span lines shaped like frames, so the
 * frames are only what follows the stack's exact name and message.
 */
function withoutMessage(error: Error): Error {
  const code = getErrorCode(error);
  const logged = new Error(code ?? '');
  logged.name = error.name;
  const framesStart = stackFramesStart(error);
  const frames =
    framesStart === undefined ? '' : (error.stack ?? '').slice(framesStart);
  logged.stack = `${code ? `${error.name}: ${code}` : error.name}${frames}`;
  return logged;
}

/**
 * A defect or I/O failure, not a refusal: its one-line error drops the stack
 * that reporting needs, so it is logged. The caller gets the message.
 */
function unexpectedFailure(
  command: DroidCommand,
  error: unknown
): DroidCommandError {
  const failure = toError(error);
  logException(
    withoutMessage(failure),
    '[Tool] Droid command failed unexpectedly',
    { command: command.name }
  );
  return new DroidCommandError(
    DroidCommandFailureCode.UnexpectedError,
    failure.message
  );
}

/**
 * A backend request a command's result needs: a refused request fails as the
 * request, with its status. Anything else stays the runner's to report.
 */
export async function backendRequest<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    const refusal = refusalOf(error);
    if (!refusal) throw error;
    throw new DroidCommandError(
      DroidCommandFailureCode.RequestFailed,
      refusal.error,
      { status: refusal.status }
    );
  }
}

/** What a command's run threw, as the failure its caller reads. */
function thrownFailure(
  command: DroidCommand,
  error: unknown
): DroidCommandError {
  if (error instanceof DroidCommandError) return error;
  if (error instanceof InvalidInputError) {
    return new DroidCommandError(
      DroidCommandFailureCode.InvalidInput,
      error.message
    );
  }
  return unexpectedFailure(command, error);
}

/**
 * Validate, confirm, and run one command, resolving to its data. Every
 * failure throws DroidCommandError, and a cancelled call ToolAbortError. The
 * runner owns execution and the codes of what a command's run throws; each
 * surface keeps its admission. A session builds and asks the approval in its
 * own layer before calling the runner without `confirm`, so an error building
 * that prompt reaches the session uncoded; a terminal passes `confirm`, and
 * the runner asks.
 */
export async function runDroidCommand(
  command: DroidCommand,
  rawInput: Record<string, unknown>,
  { respond, confirm, ...surface }: DroidCommandSurfaceContext
): Promise<Record<string, unknown>> {
  // The runner's own copy: an answer completes the input the caller passed,
  // not whatever the caller's object holds by the time someone answers.
  const input = structuredClone(rawInput);
  const parsed = command.input.safeParse(input);
  if (!parsed.success) throw invalidInput(command, parsed.error);
  const answers: Record<string, string[]> = {};
  const ask: DroidCommandContext['ask'] = async ({ field, search, load }) => {
    let picker = await load();
    if (!respond) throw inputRequired({ field, search }, picker);
    for (let reopened = false; ; reopened = true) {
      let result: PickOptionsResult;
      try {
        result = await respond(picker, { reopened });
      } catch (error) {
        if (error instanceof ToolAbortError) throw error;
        logWarn('[Tool] Droid command picker round trip failed', {
          sessionId: surface.sessionId,
          toolCallId: surface.toolCallId,
          cause: error,
        });
        throw inputRequired({ field, search }, picker);
      }
      if (!result.refresh) {
        // An answer fills its field as a passed value would, and the run
        // continues on the parse, which holds the parser's own copies.
        const completed = command.input.safeParse({
          ...input,
          ...answers,
          [field]: result.selectedIds,
        });
        if (!completed.success) throw invalidInput(command, completed.error);
        answers[field] = result.selectedIds;
        return completed.data;
      }
      // A reload starts over from the command's own panel: an emptied pick
      // carried as its preselection would read as none, and Enter on an
      // untouched picker takes the highlighted row, which nobody chose.
      picker = await load();
    }
  };
  try {
    const confirmation = command.confirmation?.(parsed.data);
    let { approved } = surface;
    if (confirmation && confirm) {
      const prompt = await confirm(confirmation);
      if (!prompt) throw confirmationRequired(command, confirmation);
      approved = prompt.approved;
    }
    return await command.run(parsed.data, { ...surface, approved, ask });
  } catch (error) {
    // A cancelled call ends the turn; reporting it as a failure would let
    // the agent carry on as if the run had merely failed. Whatever failure
    // a run throws once its call is cancelled is that cancellation.
    if (error instanceof ToolAbortError) throw error;
    if (surface.signal?.aborted) throw new ToolAbortError();
    const failure = thrownFailure(command, error);
    // A person's answer outlives the failure that followed it, so the retry
    // passes it instead of asking again.
    if (Object.keys(answers).length === 0) throw failure;
    throw new DroidCommandError(failure.code, failure.message, {
      status: failure.status,
      details: failure.details,
      answers,
    });
  }
}

function isGroupEnabled(group: DroidCommandGroup): boolean {
  return (
    isArmActive(group.arm) &&
    (group.flag === undefined ||
      getFlag(group.flag(FactoryFeatureFlags)) === true)
  );
}

/**
 * Commands, each beside the live check of its group: that the acting agent's
 * eval arm still runs it, and its flag. Its tool is offered only while the
 * check passes, and the command checks it again when it runs, so an arm that
 * is unset or a flag turning on or off applies mid-session.
 */
export async function loadDroidCommands(): Promise<LoadedDroidCommand[]> {
  const groups = DROID_COMMAND_GROUPS.filter(({ arm }) => isArmActive(arm));
  const loaded = await Promise.all(
    groups.map(async (group) => {
      const enabled = () => isGroupEnabled(group);
      return (await group.load()).map((command): LoadedDroidCommand => ({
        enabled,
        command: {
          ...command,
          async run(input, context) {
            if (!enabled())
              throw new DroidCommandError(
                DroidCommandFailureCode.Unavailable,
                `droid ${group.name} is not available in this session.`
              );
            return await command.run(input, context);
          },
        },
      }));
    })
  );
  return loaded.flat();
}
/**
 * The enabled command that `droid <words>` runs, matched on its leading
 * words; undefined for help (`--help`/`-h` anywhere runs nothing), an
 * unknown or hand-written subcommand, or a group whose flag is off.
 */
export async function findDroidCommand(
  words: readonly string[]
): Promise<DroidCommand | undefined> {
  if (words.some((word) => word === '--help' || word === '-h'))
    return undefined;
  const group = DROID_COMMAND_GROUPS.find(({ name }) => name === words[0]);
  if (!group || !isGroupEnabled(group)) return undefined;
  return (await group.load()).find(({ name }) =>
    name.split(' ').every((word, index) => words[index] === word)
  );
}
