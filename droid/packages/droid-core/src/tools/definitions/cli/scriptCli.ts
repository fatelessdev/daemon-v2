import {
  ScriptRunResultSchema,
  ScriptWaitResultSchema,
  ToolExecutionLocation,
  TOOL_LLM_ID_SCRIPT,
  TOOL_LLM_ID_WAIT_FOR_SCRIPT,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import {
  MODEL_RESULT_BUDGET_BYTES,
  MODEL_TEXT_BUDGET_BYTES,
} from '../../utils/constants';
import { SCRIPT_CLI_TOOL_ID, WAIT_FOR_SCRIPT_CLI_TOOL_ID } from './constants';
import {
  describeScriptObservationWindow,
  REPL_MAX_OUTSTANDING_TOOL_CALLS,
  REPL_MAX_OUTSTANDING_TOOL_INPUT_BYTES,
  REPL_OUTPUT_MAX_BYTES,
  REPL_OUTPUT_MAX_ITEMS,
  REPL_RESULT_MAX_BYTES,
  scriptCliLlmSchema,
  scriptCliSchema,
  stillRunningScriptGuidance,
  waitForScriptCliSchema,
} from './script';

/** Run one isolated script that orchestrates nested tool calls. */
export const scriptCliTool = createTool({
  id: SCRIPT_CLI_TOOL_ID,
  llmId: TOOL_LLM_ID_SCRIPT,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Script',
  description: `Run JavaScript that calls tools, with loops, conditions, and parallelism. The source is raw JavaScript with top-level \`await\`, not JSON or a Markdown fence. Each Script is a fresh, isolated evaluation: no imports, \`require\`, Node globals, or direct filesystem or network access; every external action goes through \`tools\`.

Working rules:
- One nested call per command or file, as many per Script as the work needs: a fused call hides which part failed, a Script per call wastes turns. Start independent calls (reads, searches, shell commands alike) together in one \`Promise.allSettled\` so they overlap, check every result, and label what you emit:
    const paths = ['/abs/a.ts', '/abs/b.ts'];
    const results = await Promise.allSettled(paths.map((file_path) => tools.Read({ file_path })));
    results.forEach((r, i) => text(\`## \${paths[i]}\\n\${r.status === 'fulfilled' ? r.value : String(r.reason)}\`));
- Calls are not independent when one writes a file another reads or writes, when they use the same port or drive the same process, or when either is a timing or performance measurement; run those one at a time.
- Lead each block of the program with one short, action-oriented comment line on a line of its own (\`// Read the three configs\`, \`// Run the unit tests per package\`); the transcript groups the block's calls under it.
- Await dependent calls in order and every call whose outcome matters: an unawaited call can fail unseen.
- At most ${REPL_MAX_OUTSTANDING_TOOL_CALLS} nested calls may be in flight, with inputs under ${REPL_MAX_OUTSTANDING_TOOL_INPUT_BYTES / (1024 * 1024)} MiB in total. A call over either limit throws where it is written, so \`Promise.allSettled(paths.map(...))\` does not catch it: batch fan-outs past either limit.
- Keep intermediate data in the program and emit what you need to decide or report (lines, fields, paths, exit codes, errors), in full when the details matter; filter, slice, or count output of unknown size first, but never filter away what could change the conclusion.

Invocation:
- \`tools\` holds exactly the tools the nested tool reference and any "Script bindings loaded" reminder declare, called as \`tools.<path>(input)\`; call your top-level tools directly, never through \`tools\`.
- Bindings are fixed when a Script starts; a tool added later is callable from the next Script.
- Any text of more than one line that a call takes (a file body, a patch, replacement text, a multi-line command) goes in an input block before the program, and the program reads it as the string \`inputs.<name>\`. A body is the exact text between its opener line and the first line that equals its tag: pick a tag no body line uses, and leave an empty line before the tag line when the body must end in a newline. Input blocks and the \`// @script:\` line lead the source, in any order:
// @input: note <<'EOF'
\`\${name}\` said "it's done" in C:\\temp
EOF
text(inputs.note)
- A nested result over ${REPL_RESULT_MAX_BYTES / (1024 * 1024)} MiB of text, or of JSON when it is many small records, rejects unless its declaration says otherwise; the declaration says how to ask for less.

Outputs:
- Only \`text()\`, \`image()\`, and \`notify()\` reach you; every other value stays in the program. None are shown to the user.
- \`text()\` and \`console.*\` show an Execute result as \`exit N\`, its other fields, then raw output (code gets the object); other objects and arrays are JSON-encoded on one line; strings pass through and other values are stringified.
- \`image(value)\` sends you one image, e.g. \`image(await tools.Read({ file_path: '/abs/shot.png' }))\`; image data in \`text()\` becomes a placeholder.
- At most ${REPL_OUTPUT_MAX_ITEMS} output events (\`text()\`, \`image()\`, \`notify()\`) and ${REPL_OUTPUT_MAX_BYTES / (1024 * 1024)} MiB per Script, images included; a nested result larger than the budget left cannot be echoed whole, so emit a slice of it.
- All \`text()\` in one Script share a ${MODEL_TEXT_BUDGET_BYTES / 1024} KiB budget; a nested result echoed verbatim is also cut to its tool's budget (${MODEL_RESULT_BUDGET_BYTES / 1024} KiB or more), except Read text, which is limited only by the shared ${MODEL_TEXT_BUDGET_BYTES / 1024} KiB. A cut keeps head and tail around a notice naming its log section (\`## text N\` or \`## rN\`); once the budget is spent, later \`text()\` goes only to the log, so emit conclusions before bulk data.
- Output reaches you with the next Script or WaitForScript result (\`running\` ones included) or the message reporting the Script's end; \`notify(message)\` also arrives alone while no call waits on the Script.
- The result ends with a status line (status, elapsed time, log file if any), then any failure or cancellation details. The log keeps every nested result except Reads; read or search it in a later Script instead of rerunning a slow command.

Lifecycle:
- A Script call returns when the Script finishes, or after ${describeScriptObservationWindow()} (sooner when a user message is waiting) with \`status: "running"\` while the Script keeps going; a running result may add a progress line before its status.
- Put \`// @script: {"startInBackground": true}\` before the program to get the toolCallId back at launch when the next step does not need the result yet (a long build, server, test suite, or slow MCP call); collect it with WaitForScript.
- ${stillRunningScriptGuidance('`running` means the Script')} What to do next depends on this session, below.

Errors:
- A nested call's rejection starts with the call as written (\`tools.Read: ...\`). Wrap calls that may fail (optional-file reads) in \`Promise.allSettled\` or try/catch so one failure does not end the Script.
- An uncaught error fails the Script, quoting the failing statement; the status line names the last nested call that settled and any calls still in flight. Throw when a precondition fails instead of reporting success.`,
  executionLocation: ToolExecutionLocation.Client,
  // The run composes its output to its own budget (ScriptRuns admits text()
  // within MODEL_TEXT_BUDGET_BYTES and appends the status line), and it
  // acknowledges publication only when the stored blocks equal the ones it
  // reserved, so the seam must pass the observation through unchanged.
  modelResultBudgetBytes: Number.POSITIVE_INFINITY,
  inputSchema: scriptCliSchema,
  llmInputSchema: scriptCliLlmSchema,
  outputSchemas: {
    result: ScriptRunResultSchema,
  },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.Process],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

/** Wait for, inspect, or permanently kill one script evaluation. */
export const waitForScriptCliTool = createTool({
  id: WAIT_FOR_SCRIPT_CLI_TOOL_ID,
  llmId: TOOL_LLM_ID_WAIT_FOR_SCRIPT,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Wait for Script',
  description: `Wait for, read, or stop a Script by its tool call ID: one that returned \`status: "running"\`, or one a notice sent you here for. Kill a Script that should already have finished or that is no longer needed.`,
  executionLocation: ToolExecutionLocation.Client,
  // The run composes its output to its own budget (ScriptRuns admits text()
  // within MODEL_TEXT_BUDGET_BYTES and appends the status line), and it
  // acknowledges publication only when the stored blocks equal the ones it
  // reserved, so the seam must pass the observation through unchanged.
  modelResultBudgetBytes: Number.POSITIVE_INFINITY,
  inputSchema: waitForScriptCliSchema,
  outputSchemas: {
    result: ScriptWaitResultSchema,
  },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.Process],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});
