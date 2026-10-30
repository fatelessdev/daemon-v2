import { z } from 'zod';

import { parseScriptCall, ScriptCallError } from '@factory/utils/messages';

import type { ScriptCall } from '@factory/utils/messages';

/**
 * How long one Script or WaitForScript call observes its run before it hands
 * back `running` and a progress line. The run itself is not bounded: it ends
 * when the program ends, and its result then reaches the model as a message.
 */
export const SCRIPT_OBSERVATION_WINDOW_MS = 300_000;

/**
 * The window as prose. Every description, notice, and reminder that names the
 * window renders it from here, so the constant is the only place it is set.
 */
export function describeScriptObservationWindow(): string {
  const minutes = SCRIPT_OBSERVATION_WINDOW_MS / 60_000;
  return Number.isInteger(minutes)
    ? `${minutes} minute${minutes === 1 ? '' : 's'}`
    : `${SCRIPT_OBSERVATION_WINDOW_MS / 1000} seconds`;
}

/** Maximum nested calls launched but not yet settled in one Script. */
export const REPL_MAX_OUTSTANDING_TOOL_CALLS = 128;

/** Aggregate encoded input of the nested calls not yet settled in one Script. */
export const REPL_MAX_OUTSTANDING_TOOL_INPUT_BYTES = 1024 * 1024;

/** Maximum text(), image(), and notify() events in one Script. */
export const REPL_OUTPUT_MAX_ITEMS = 1024;

/**
 * How to treat a Script that has not reported a terminal status, shared by the
 * Script tool description and the running-Script reminder after compaction.
 */
export function stillRunningScriptGuidance(subject: string): string {
  return `${subject} is still going; never report that work as finished.`;
}

const replScriptSchema = z
  .string()
  .describe('The Script call text: optional directives, then the program.');

const SCRIPT_CONTROL_KEYS_RULE = `accepts only startInBackground: true; a call observes its run for up to ${describeScriptObservationWindow()} by default`;

/**
 * Whether the call returns as soon as the run is launched instead of
 * observing it: the whole grammar of the `// @script:` control line, the only
 * place a model sets it.
 */
const scriptControlsSchema = z
  .object({ startInBackground: z.literal(true).optional() })
  .strict();

/** The canonical object the executor, approval, and worker plumbing consume. */
type DecodedScriptCall = z.infer<typeof scriptControlsSchema> & {
  script: string;
  inputs?: Record<string, string>;
};

/**
 * The model-facing schema on function wires: the one call text, the same
 * bytes a custom-tool wire carries raw. Directives travel inside it, so no
 * other field exists for the model to set.
 */
export const scriptCliLlmSchema = z
  .object({ script: replScriptSchema })
  .strict('Script input has one field, `script`: the call text');

/**
 * Execution accepts exactly the model-facing input and decodes the call text
 * into the canonical object, so every input passes through the parser's size
 * limit and name rule.
 */
export const scriptCliSchema = scriptCliLlmSchema.transform(
  ({ script }, context): DecodedScriptCall => {
    // Every issue is fatal so zod adds no unrelated errors to the
    // model-facing message.
    let call: ScriptCall;
    try {
      call = parseScriptCall(script);
    } catch (error) {
      if (error instanceof ScriptCallError) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: error.message,
          fatal: true,
        });
        return z.NEVER;
      }
      throw error;
    }
    const controls = scriptControlsSchema.safeParse(call.control ?? {});
    if (!controls.success) {
      for (const issue of controls.error.issues) {
        context.addIssue({
          ...issue,
          fatal: true,
          // Zod's own message names the keys but not the rule they break.
          ...(issue.code === z.ZodIssueCode.unrecognized_keys && {
            message: `Script control comment has unknown key(s) ${issue.keys.map((key) => JSON.stringify(key)).join(', ')}; it ${SCRIPT_CONTROL_KEYS_RULE}`,
          }),
        });
      }
      return z.NEVER;
    }
    if (call.script.trim() === '') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['script'],
        message: 'Script must not be empty',
        fatal: true,
      });
      return z.NEVER;
    }
    return {
      script: call.script,
      ...(call.inputs && { inputs: call.inputs }),
      ...controls.data,
    };
  }
);

/** Whether one insertion, deletion, substitution, or adjacent swap turns `a` into `b`. */
export function isOneEditApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const restMatches = (skipA: number, skipB: number) =>
    a.slice(i + skipA) === b.slice(i + skipB);
  if (a.length > b.length) return restMatches(1, 0);
  if (a.length < b.length) return restMatches(0, 1);
  return (
    restMatches(1, 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && restMatches(2, 2))
  );
}

/**
 * The Script run a WaitForScript `toolCallId` names: the id itself, or else
 * the only Script id one edit away, since models occasionally mistype one
 * character of an opaque id. The executor and every transcript reader that
 * attributes a WaitForScript call to a run resolve through here, so the run a
 * call observed and the run its transcript proves it published agree.
 */
export function resolveWaitForScriptTarget(
  toolCallId: string,
  scriptToolCallIds: Iterable<string>
): string {
  const requested = toolCallId.trim();
  const near: string[] = [];
  for (const id of scriptToolCallIds) {
    if (id === requested) return requested;
    if (isOneEditApart(requested, id)) near.push(id);
  }
  const [only, ...others] = near;
  return only === undefined || others.length > 0 ? requested : only;
}

/** Execution and provider schema for WaitForScript; it has no freeform wire form. */
export const waitForScriptCliSchema = z
  .object({
    toolCallId: z
      .string({
        required_error:
          'Required: pass the tool call ID of the Script run to observe or stop',
      })
      .trim()
      .min(1)
      .describe('Tool call ID of the Script evaluation to observe or stop'),
    action: z
      .enum(['wait', 'status', 'kill'])
      .optional()
      .describe(
        `\`wait\` (the default) observes the run until it ends or ${describeScriptObservationWindow()} pass, then returns its terminal result or \`running\` with a progress line. \`status\` returns that answer at once, without waiting. \`kill\` permanently stops the run and every nested call it started, without replaying them; side effects already committed stay.`
      ),
  })
  .strict(
    'WaitForScript accepts toolCallId and action: "wait" | "status" | "kill"'
  );
