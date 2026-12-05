import { z } from 'zod';
import zodToJsonSchema from 'zod-to-json-schema';

import {
  applyPatchCliTool,
  createCliTool,
  grepSearchCliTool,
  readCliTool,
  TaskResultSchema,
  todoWriteTool,
  toolSearchCliTool,
  toolSearchQueryGuidance,
} from '@factory/droid-core/tools/definitions';
import {
  EXECUTE_BACKGROUND_NO_POLL,
  EXECUTE_QUOTING_AND_ARTIFACTS,
  EXECUTE_REPO_TARGETING,
  SCRIPT_ENTRY_LISTING_WORDING,
} from '@factory/droid-core/tools/definitions/cli/constants';
import { ExecuteRiskAudience } from '@factory/droid-core/tools/definitions/cli/enums';
import {
  executeCliTool,
  gitGuidance,
  readToolGuidance,
  runtimeGuidance,
} from '@factory/droid-core/tools/definitions/cli/executeCli';
import { renderExecuteRiskSummary } from '@factory/droid-core/tools/definitions/cli/executeRiskCriteria';
import {
  grepContentResultSchema,
  grepFilePathsResultSchema,
  toolSearchQueryDoc,
} from '@factory/droid-core/tools/definitions/cli/schema';
import { taskCliTool } from '@factory/droid-core/tools/definitions/cli/taskCli';
import {
  TODO_WRITE_INPUT_FORMAT,
  TODO_WRITE_LIST_RULES,
  TODO_WRITE_PURPOSE,
} from '@factory/droid-core/tools/definitions/todo';
import { isRecord } from '@factory/utils/json';

import type { ReplToolBinding } from '@/repl/protocol/types';
import type {
  NestedDeclarationContext,
  NestedExecuteGuidance,
} from '@/repl/types';

import type {
  FactoryTool,
  LLMToolDescriptor,
} from '@factory/droid-core/tools/types';

// Render Script declarations without registry or session state. The bridge
// supplies registry lookups and the session's shell values.

// A built-in's override states what a program needs that its direct
// description does not say, and nothing a parameter doc already states.

const SCRIPT_READ_DESCRIPTION =
  'Resolves with the whole text file by default, with no character or line cap; a file or slice too large to return rejects, so read it in slices with `offset` and `limit`. Images return an image block, PDFs content blocks.';

const SCRIPT_APPLY_PATCH_DESCRIPTION =
  'Create, edit, delete, or move files with one apply_patch diff. The patch is an input block, passed as the bare argument: `tools.ApplyPatch(inputs.patch)`. Use absolute paths, and Read an existing file before updating it.';

const SCRIPT_CREATE_DESCRIPTION =
  'Writes a file to the local filesystem, overwriting if one exists. The file body is an input block: `tools.Create({ file_path, content: inputs.body })`; to end the file with a newline, leave an empty line before the tag line.\n\nWhen to use: creating a new file, or fully replacing one you have already Read. For partial changes, use Edit instead.';

const SCRIPT_TODO_WRITE_DESCRIPTION = `${TODO_WRITE_PURPOSE}\n\n${TODO_WRITE_INPUT_FORMAT}\n\n${TODO_WRITE_LIST_RULES}`;

// Direct mode's closing rule says to call a loaded tool directly; a program
// calls it through its binding, which a later Script receives, at the
// `tools.<path>` its entry spells. An entry without `tools.` is a tool
// Script mode keeps at top level.
const SCRIPT_TOOL_SEARCH_DESCRIPTION = `${toolSearchQueryGuidance(SCRIPT_ENTRY_LISTING_WORDING)} A \`tools.<path>\` entry is not on \`tools\` until it is loaded and stays bound once it is, so call it as listed from a later Script instead of loading it again; any other entry is a top-level tool, called directly once loaded.`;

const SCRIPT_EXECUTE_SHELL_STATE =
  "Run one shell command per call. A command of more than one line is an input block that is the whole command: `tools.Execute({ command: inputs.cmd, ... })`; an inline program is a heredoc inside it (`python3 - <<'PY' … PY`), under a block tag no body line uses. Each call is a fresh process in the session working directory (`% pwd`); cd, exports, sourced files, and shell functions do not reach the next call, so a setup-only call does nothing. Chain dependent steps that need no decision in between, such as build then test, with the chain operator the shell notes below give. Independent commands are separate calls in one `Promise.allSettled`, never joined into one command: they run concurrently, and each resolves with its own `exitCode` and `output`.";

const SCRIPT_EXECUTE_RESULT = `Resolves for any exit code with \`output\` and \`exitCode\`. Emit \`text(r)\` for an exit-code header, other result fields, then raw output. Filter, slice, or count \`output\` in JavaScript first when its size is unknown, keeping the exit code and other result fields in what you emit. When output may be large, redirect it to a file in the same command (\`cmd > <file> 2>&1\`) and Read or search that file in the same Script; do not pipe it into \`head\`, \`tail\`, or \`grep\`, which hides the command's exit code. Commands are killed at \`timeout\`; raise it for long builds and test suites. Set \`timeout\` to about twice the expected duration, not a blanket maximum; for suites that may hang, prefer per-case time limits and progress output over one long timeout. A timeout resolves with \`exitCode: null\`, \`signal: 'TIMEOUT'\`, and the output captured before the kill. Output too large to return resolves without \`output\`, with \`outputBytes\` and \`outputFile\`, the kept log to Read in slices.`;

const SCRIPT_EXECUTE_BACKGROUND_LAUNCH =
  'To keep a job running after the call or Script ends, use `fireAndForget: true`, not shell `&` or a `setsid`/`$!` recipe. A running job returns launch text in `output`, `exitCode: null`, and `pid`/`outputFile`; actual command output goes to `outputFile`, not the launch text. If the command finishes during launch, the result instead returns real command output and exit status inline.';

// Models in Script mode that skip polling still block on the job, e.g. an
// awaited `tail --pid`, often because they assume `droid exec` ends at
// their reply. Its root session drains owed completions as further turns.
// The still-running reminder's blocking wait is the one exception.
const SCRIPT_EXECUTE_BACKGROUND_COMPLETION_WAKE = `A command that finishes during launch gets no later completion wake. Otherwise, a system reminder names the job, its exit status, and log path when it finishes, and this holds in \`droid exec\` too: unlike a running Script, a background Execute job keeps the session open after your reply until the reminder arrives. ${EXECUTE_BACKGROUND_NO_POLL}. Do not block on the job either, with \`tail --pid\`, \`wait\`, or a \`setTimeout\` sleep in a program; end the Script instead, unless the still-running reminder tells you to block on it.`;

const SCRIPT_EXECUTE_BACKGROUND_MANUAL_CHECK =
  'Read the returned log and check the returned PID as needed.';

const SCRIPT_EXECUTE_BACKGROUND_CLEANUP =
  'Stop long-running jobs by the returned PID when done. The Script closing line counts managed background Execute jobs still running in this session. Processes a normal command leaves running, such as `cmd &`, are stopped when the call returns; `stoppedProcesses` in the result counts them for programs. Do not use `pgrep -f` or `pkill -f`: they can match the shell running the command.';

const SCRIPT_EXECUTE_RISK_LEVEL_REQUIRED =
  '`riskLevel` is required; a call without it is rejected.';

// Inside Script, Task is declared (see nestedToolSignatures) as
//   tools.Task(input): Promise<string>
//   tools.Task<S extends z.AnyZodObject>(input & { output: S }): Promise<z.infer<S>>
// The guest's invokeTask (script-runtime/src/bootstrap.js) returns a thenable
// that picks the mode itself: `then`, `catch`, or `finally` within one
// microtask of the call keeps it in the foreground.
const SCRIPT_TASK_INTRO = `Launch a subagent for a bounded multi-step task; the \`subagent_type\` values come from the Available subagents message. Its report is returned only to you, so relay what matters.`;

const SCRIPT_TASK_REPORT_OF_RECORD = `Treat the returned report as your source of record; do not re-read files it covered unless you are about to edit them or the report is incomplete.`;

const SCRIPT_TASK_WHEN_TO_USE = `When to use the Task tool:
Default to handling the task yourself in the main thread. Delegating to subagents adds latency and token cost and moves the work off the thread the user is following, so reserve it for when the user or the project has asked for it. If a request is not clearly covered by a trigger below, do the work inline rather than fanning out into subagents on your own.

Even when a trigger below permits delegation, apply these checks before spawning:

- Do the work inline when it is a small, bounded sub-task — a few file reads, one search, a short edit, a single check. Do not spawn a subagent for work you could finish yourself in a handful of tool calls.
- Do not fan out multiple subagents on a single small task. Parallel subagents are for genuinely independent, sizeable tracks (unrelated modules, a wide multi-file investigation), not for splitting one modest job into pieces.
- Do not spawn a subagent to review, re-verify, or double-check work you can verify inline. Verification that fits in your own loop belongs in your own loop.
- Keep spawn counts low. One well-briefed subagent for a large independent chunk is worth more than several loosely-briefed ones; brief it precisely the first time rather than launching, waiting, and re-briefing.

Be cautious with parallel write-heavy work, since agents editing code at once can conflict and add coordination overhead. Delegate only a genuinely independent, sizeable scope or one that benefits from natural parallelism.

Delegate only when one of these triggers applies:
- The user explicitly asks for it: e.g. "spawn subagents", "run these in parallel", "use one agent per point", or otherwise requesting parallel or delegated work.
- Project or skill instructions request delegation: an AGENTS.md file or an active skill directs you to delegate this work or defines an agent for it.`;

const SCRIPT_TASK_MODES = `Foreground or background: a bare \`tools.Task(...)\` statement launches a detached background subagent that survives foreground interruption (for example, Escape); awaiting the returned promise, calling \`.then/.catch/.finally\` on it, or passing it to a Promise combinator keeps the Task in the Script foreground. The mode is fixed once the Script awaits a tool call or a timer after the launch (\`await null\` and \`await Promise.resolve()\` are too soon): the Task then runs in the background, and awaiting the saved promise later does not change that. A refused bare Task fails the Script unless the program calls \`.catch\` on it once its mode is fixed. Prefer Promise.allSettled for independent foreground Tasks so one failure does not fail the Script; use Promise.all only when every Task must succeed. Killing the Script stops both kinds, and a killed Script reports the taskId of each interrupted foreground Task so you can resume it later. When the Script finishes while a detached Task is still running, the result's \`backgroundTasks\` list hands that Task to this session; its report is not written to the Script log. Pass \`output: z.object(...)\` (\`z\` is the Zod global, and the one input that is not a JSON value) to request and validate a structured result. Use \`resume\` to continue prior context, and pass relevant user-provided image paths through \`image_paths\`.`;

const SCRIPT_TASK_DESCRIPTION = [
  SCRIPT_TASK_INTRO,
  SCRIPT_TASK_REPORT_OF_RECORD,
  SCRIPT_TASK_WHEN_TO_USE,
  SCRIPT_TASK_MODES,
].join('\n\n');

// The Fusion lead prompt decides what to delegate and how to check each
// report, so its Task declaration leaves out the guidance that contradicts it.
const SCRIPT_TASK_PARALLEL_GUIDANCE =
  'Prefer Promise.allSettled for independent foreground Tasks so one failure does not fail the Script; use Promise.all only when every Task must succeed. ';

const SCRIPT_TASK_FUSION_DESCRIPTION = [
  SCRIPT_TASK_INTRO.replace(
    'Its report is returned only to you, so relay what matters.',
    'Its report is returned only to you.'
  ).replace(
    'Launch a subagent for a bounded multi-step task;',
    'Launch a subagent for a bounded piece of work, one step or several;'
  ),
  SCRIPT_TASK_MODES.replace(SCRIPT_TASK_PARALLEL_GUIDANCE, ''),
  'A worker Task here must be awaited from the start: write `await tools.Task(...)`, call `.then`, `.catch` or `.finally` on it, or pass it to a Promise combinator, with nothing else awaited between starting it and awaiting it. A worker Task started any other way runs in the background and is rejected, and the Script result shows only that error.',
].join('\n\n');

type NestedToolJsonSchemaType =
  | 'null'
  | 'boolean'
  | 'integer'
  | 'number'
  | 'string'
  | 'array'
  | 'object';

interface NestedToolJsonSchema {
  type?: NestedToolJsonSchemaType | NestedToolJsonSchemaType[];
  description?: string;
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, NestedToolJsonSchema>;
  required?: string[];
  items?: NestedToolJsonSchema;
  anyOf?: NestedToolJsonSchema[];
  oneOf?: NestedToolJsonSchema[];
  allOf?: NestedToolJsonSchema[];
  additionalProperties?: boolean | NestedToolJsonSchema;
  not?: unknown;
  $ref?: string;
  $defs?: Record<string, unknown>;
  definitions?: Record<string, unknown>;
}

const nestedToolJsonSchemaType = z.enum([
  'null',
  'boolean',
  'integer',
  'number',
  'string',
  'array',
  'object',
]);
const nestedToolJsonSchema: z.ZodType<NestedToolJsonSchema> = z.lazy(() =>
  z
    .object({
      type: z
        .union([nestedToolJsonSchemaType, z.array(nestedToolJsonSchemaType)])
        .optional(),
      description: z.string().optional(),
      enum: z.array(z.unknown()).optional(),
      const: z.unknown().optional(),
      properties: z.record(nestedToolJsonSchema).optional(),
      required: z.array(z.string()).optional(),
      items: nestedToolJsonSchema.optional(),
      anyOf: z.array(nestedToolJsonSchema).optional(),
      oneOf: z.array(nestedToolJsonSchema).optional(),
      allOf: z.array(nestedToolJsonSchema).optional(),
      additionalProperties: z
        .union([z.boolean(), nestedToolJsonSchema])
        .optional(),
      not: z.unknown().optional(),
      $ref: z.string().optional(),
      // Kept, and parsed only once a reference reaches them, so a
      // `#/$defs/...` or `#/definitions/...` reference resolves.
      $defs: z.record(z.unknown()).optional(),
      definitions: z.record(z.unknown()).optional(),
    })
    .strip()
);

// The tool whose direct form is freeform takes its text as the bare argument
// inside Script too, `tools.ApplyPatch(patch)`, the way its direct call takes
// the patch and not JSON. The host wraps the argument into this field before
// the guest, which only forwards object arguments, sees the call. A `Map`,
// because an editor tool can be named `constructor` or `toString`, which an
// object literal would answer with an `Object.prototype` member.
const SCRIPT_BARE_ARGUMENT_FIELDS: ReadonlyMap<string, string> = new Map([
  [applyPatchCliTool.llmId, 'input'],
]);

/** The input field a bare Script argument fills, for a tool declared to take one. */
export function scriptBareArgumentField(toolName: string): string | undefined {
  return SCRIPT_BARE_ARGUMENT_FIELDS.get(toolName);
}

/**
 * The schema without `type` as a top-level alternative, dropped from a union
 * or from a `type` list; a single remaining alternative stands alone. A null
 * nested deeper (an array's items) stays.
 */
function withoutType(
  schema: NestedToolJsonSchema,
  type: NestedToolJsonSchemaType
): NestedToolJsonSchema {
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) {
    const kept = variants.filter((variant) => variant.type !== type);
    if (kept.length === variants.length) return schema;
    if (kept.length === 1) return kept[0]!;
    return schema.anyOf
      ? { ...schema, anyOf: kept }
      : { ...schema, oneOf: kept };
  }
  if (Array.isArray(schema.type) && schema.type.includes(type)) {
    const types = schema.type.filter((candidate) => candidate !== type);
    return { ...schema, type: types.length === 1 ? types[0] : types };
  }
  return schema;
}

/**
 * The role decides what an optional field's `| null` means. An input's
 * optional field is already omittable, and a `| null` beside the `?` reads
 * as an invitation to pass null for every field left out, so it goes. A
 * result's optional field keeps it: a server that models `Optional[T] =
 * None` declares `anyOf: [T, null]` and serializes the null, so the program
 * receives it.
 */
type SchemaRole = 'input' | 'result';

/** `{ not: {} }`, which no value matches: how Zod's `never` converts. */
function isNeverSchema(schema: NestedToolJsonSchema): boolean {
  return (
    typeof schema.not === 'object' &&
    schema.not !== null &&
    Object.keys(schema.not).length === 0
  );
}

/** The schema a local JSON pointer such as `#/properties/a/items` names in `root`. */
function resolveLocalRef(
  root: NestedToolJsonSchema,
  ref: string
): NestedToolJsonSchema | undefined {
  if (!ref.startsWith('#')) return undefined;
  let node: unknown = root;
  for (const segment of ref.slice(1).split('/').slice(1)) {
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(node)) node = node[Number(key)];
    else if (isRecord(node)) node = node[key];
    else return undefined;
  }
  const parsed = nestedToolJsonSchema.safeParse(node);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The schema `ref` names within `root`, and the references followed to
 * reach it; undefined for one that leads back into itself or can't be found.
 */
function followLocalRef(
  ref: string,
  root: NestedToolJsonSchema | undefined,
  resolving: ReadonlySet<string>
):
  | { schema: NestedToolJsonSchema; resolving: ReadonlySet<string> }
  | undefined {
  if (!root || resolving.has(ref)) return undefined;
  const schema = resolveLocalRef(root, ref);
  return schema && { schema, resolving: new Set([...resolving, ref]) };
}

/**
 * Zod's converter writes a schema used twice as a `$ref` to its first use,
 * so a reference is followed within `root`; one that leads back into itself
 * is `unknown`.
 */
function jsonSchemaToTypeScript(
  schema: NestedToolJsonSchema | undefined,
  role: SchemaRole,
  root: NestedToolJsonSchema | undefined = schema,
  resolving: ReadonlySet<string> = new Set()
): string {
  if (!schema) return 'unknown';
  if (schema.$ref !== undefined) {
    const followed = followLocalRef(schema.$ref, root, resolving);
    return followed
      ? jsonSchemaToTypeScript(followed.schema, role, root, followed.resolving)
      : 'unknown';
  }
  if (isNeverSchema(schema)) return 'never';
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum)
    return schema.enum.map((item) => JSON.stringify(item)).join(' | ');
  const render = (nested: NestedToolJsonSchema | undefined) =>
    jsonSchemaToTypeScript(nested, role, root, resolving);
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) {
    return variants.map(render).join(' | ');
  }
  if (schema.allOf) {
    return schema.allOf.map(render).join(' & ');
  }
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.length > 1) {
    return types.map((type) => render({ ...schema, type })).join(' | ');
  }
  switch (types[0]) {
    case 'null':
      return 'null';
    case 'boolean':
      return 'boolean';
    case 'integer':
    case 'number':
      return 'number';
    case 'string':
      return 'string';
    case 'array':
      return `Array<${render(schema.items)}>`;
    case 'object': {
      const required = new Set(schema.required ?? []);
      // An optional field that takes no value only marks another variant's
      // field, so it is left out rather than declared `?: never`.
      const fields = Object.entries(schema.properties ?? {})
        .filter(([name, field]) => required.has(name) || !isNeverSchema(field))
        .map(([name, field]) => {
          const key = /^[A-Za-z_$][\w$]*$/.test(name)
            ? name
            : JSON.stringify(name);
          if (required.has(name) || role === 'result') {
            return `${key}${required.has(name) ? '' : '?'}: ${render(field)};`;
          }
          // A referenced schema's `null` is dropped once the reference is
          // followed, as an inline one's is.
          const followed =
            field.$ref === undefined
              ? undefined
              : followLocalRef(field.$ref, root, resolving);
          return `${key}?: ${jsonSchemaToTypeScript(
            withoutType(followed?.schema ?? field, 'null'),
            role,
            root,
            followed?.resolving ?? resolving
          )};`;
        });
      if (schema.additionalProperties && schema.additionalProperties !== true) {
        fields.push(`[key: string]: ${render(schema.additionalProperties)};`);
      } else if (schema.additionalProperties === true) {
        fields.push('[key: string]: unknown;');
      }
      return `{ ${fields.join(' ')} }`;
    }
    default:
      return 'unknown';
  }
}

function zodJsonSchema(schema: z.ZodTypeAny): NestedToolJsonSchema {
  return nestedToolJsonSchema.parse(
    zodToJsonSchema(schema, { $refStrategy: 'none' })
  );
}

const TEXT_BLOCK_TYPE = "{ type: 'text'; text: string }";
const IMAGE_BLOCK_TYPE =
  "{ type: 'image'; source: { type: 'base64'; mediaType: string; data: string }; generated?: boolean }";
const OUTPUT_BLOCKS_TYPE = `Array<${TEXT_BLOCK_TYPE} | ${IMAGE_BLOCK_TYPE}>`;
// An MCP tool without an output schema hands a program what formatMcpResult
// produced: the text as sent, or content blocks when the server returned
// an image.
const MCP_TEXT_RESULT_TYPE = `string | ${OUTPUT_BLOCKS_TYPE}`;

function nestedInputSchema(
  descriptor: LLMToolDescriptor,
  context: NestedDeclarationContext
): NestedToolJsonSchema {
  const parsed = nestedToolJsonSchema.safeParse(descriptor.spec.input_schema);
  if (!parsed.success) return {};
  const schema = parsed.data;
  if (descriptor.spec.name === readCliTool.llmId && schema.properties?.limit) {
    schema.properties.limit.description =
      'Maximum number of lines to read. Omit to read through the end of the file.';
  }
  // Only a Fusion session's Task takes a time limit.
  if (
    descriptor.spec.name === taskCliTool.llmId &&
    !context.fusionActive &&
    !context.fusionHelper
  ) {
    delete schema.properties?.time_limit_minutes;
  }
  if (
    descriptor.spec.name === toolSearchCliTool.llmId &&
    schema.properties?.query
  ) {
    schema.properties.query.description = toolSearchQueryDoc(
      SCRIPT_ENTRY_LISTING_WORDING
    );
  }
  return schema;
}

// A server's text, printed by `text()`, is indistinguishable from an object;
// the declaration is where the program learns which one it holds.
const SCRIPT_SERVER_TEXT_RESULT_NOTE =
  "Resolves with the server's text as sent, often JSON to `JSON.parse`.";
const SCRIPT_MCP_TEXT_RESULT_NOTE =
  "Resolves with the server's text as sent, often JSON to `JSON.parse`, or with content blocks when the server returned an image.";
const SCRIPT_SERVER_STRUCTURED_RESULT_NOTE =
  "Resolves with the server's structured result as an object of the declared type.";

/** What a server-backed tool's declaration says its call resolves with. */
interface ServerResultDeclaration {
  type: string;
  note: string;
}

/**
 * The declaration for a server-backed tool, `undefined` for a built-in. A
 * declared output schema is structured whether or not this printer can read
 * it, as the executor hands a program `structuredContent` on the same
 * condition; a schema it cannot read declares `Record<string, unknown>`.
 */
function serverResultDeclaration(
  tool: FactoryTool | undefined
): ServerResultDeclaration | undefined {
  if (!tool) return undefined;
  const source = tool.source;
  if (source !== 'mcp' && source !== 'connector') return undefined;
  const outputSchema = tool.mcpIdentity?.outputSchema;
  if (outputSchema) {
    const parsed = nestedToolJsonSchema.safeParse(outputSchema);
    return {
      type: parsed.success
        ? jsonSchemaToTypeScript(parsed.data, 'result')
        : 'Record<string, unknown>',
      note: SCRIPT_SERVER_STRUCTURED_RESULT_NOTE,
    };
  }
  return source === 'mcp'
    ? { type: MCP_TEXT_RESULT_TYPE, note: SCRIPT_MCP_TEXT_RESULT_NOTE }
    : { type: 'string', note: SCRIPT_SERVER_TEXT_RESULT_NOTE };
}

// Parameter guidance (formats, valid values, ID shapes) lives in property
// descriptions, which the declaration types cannot carry. Each is cut to its
// first paragraph and, past the cap, to a sentence boundary, marked with an
// ellipsis. The cut depends only on the schema text, so the Script description
// stays byte-stable from turn to turn.
const NESTED_PARAMETER_DOC_MAX_CHARS = 320;

function nestedParameterDoc(description: string): string | undefined {
  const [lead = '', ...rest] = description.trim().split(/\n\s*\n/u);
  const paragraph = lead.replace(/\s+/gu, ' ').trim();
  if (!paragraph) return undefined;
  if (paragraph.length <= NESTED_PARAMETER_DOC_MAX_CHARS) {
    return rest.length > 0 ? `${paragraph} …` : paragraph;
  }
  const window = paragraph.slice(0, NESTED_PARAMETER_DOC_MAX_CHARS);
  const sentenceEnd = Math.max(
    window.lastIndexOf('. '),
    window.lastIndexOf('? '),
    window.lastIndexOf('! ')
  );
  const cut =
    sentenceEnd >= NESTED_PARAMETER_DOC_MAX_CHARS / 2
      ? sentenceEnd + 1
      : window.lastIndexOf(' ');
  return `${window.slice(0, cut > 0 ? cut : window.length).trimEnd()} …`;
}

/** One `- path: doc` line per described property, nested ones by dotted path. */
function nestedParameterDocLines(
  schema: NestedToolJsonSchema,
  prefix = ''
): string[] {
  const fieldLines = (field: NestedToolJsonSchema, path: string): string[] => [
    ...nestedParameterDocLines(field, path),
    ...(field.items ? fieldLines(field.items, `${path}[]`) : []),
    ...[
      ...(field.anyOf ?? []),
      ...(field.oneOf ?? []),
      ...(field.allOf ?? []),
    ].flatMap((variant) => fieldLines(variant, path)),
  ];
  const lines = Object.entries(schema.properties ?? {}).flatMap(
    ([name, field]) => {
      const path = prefix ? `${prefix}.${name}` : name;
      const doc =
        field.description === undefined
          ? undefined
          : nestedParameterDoc(field.description);
      return [
        ...(doc ? [`- ${path}: ${doc}`] : []),
        ...fieldLines(field, path),
      ];
    }
  );
  return [...new Set(lines)];
}

// The direct description's shell, repository, quoting, Git and Read paragraphs,
// with the program-side facts in place of the direct-only ones. The risk
// rubric rides along only when the advertised schema carries `riskLevel`,
// which is the same condition that strips it from the direct schema. As in
// the direct description, completion wake selects between the no-poll rule
// and manual log checks.
function scriptExecuteDescription(
  inputSchema: NestedToolJsonSchema,
  guidance: NestedExecuteGuidance
): string {
  return [
    SCRIPT_EXECUTE_SHELL_STATE,
    EXECUTE_REPO_TARGETING,
    EXECUTE_QUOTING_AND_ARTIFACTS,
    SCRIPT_EXECUTE_RESULT,
    [
      SCRIPT_EXECUTE_BACKGROUND_LAUNCH,
      guidance.enableBackgroundCompletionWake
        ? SCRIPT_EXECUTE_BACKGROUND_COMPLETION_WAKE
        : SCRIPT_EXECUTE_BACKGROUND_MANUAL_CHECK,
      SCRIPT_EXECUTE_BACKGROUND_CLEANUP,
    ].join(' '),
    runtimeGuidance(guidance.runtimeShell, { forScript: true }),
    gitGuidance(guidance.includeCoAuthoredByDroid, {
      pushIsMedium: guidance.pushIsMedium,
    }),
    readToolGuidance({ forScript: true }),
    ...(inputSchema.properties?.riskLevel
      ? [
          `${SCRIPT_EXECUTE_RISK_LEVEL_REQUIRED}\n${renderExecuteRiskSummary(ExecuteRiskAudience.Agent, { pushIsMedium: guidance.pushIsMedium })}`,
        ]
      : []),
  ].join('\n\n');
}

function nestedToolDescription(
  descriptor: LLMToolDescriptor,
  inputSchema: NestedToolJsonSchema,
  server: ServerResultDeclaration | undefined,
  context: NestedDeclarationContext
): string {
  const name = descriptor.spec.name;
  if (name === taskCliTool.llmId) {
    return context.fusionActive
      ? SCRIPT_TASK_FUSION_DESCRIPTION
      : SCRIPT_TASK_DESCRIPTION;
  }
  if (name === executeCliTool.llmId) {
    return scriptExecuteDescription(inputSchema, context);
  }
  if (name === readCliTool.llmId) {
    return SCRIPT_READ_DESCRIPTION;
  }
  if (name === applyPatchCliTool.llmId) {
    return SCRIPT_APPLY_PATCH_DESCRIPTION;
  }
  if (name === createCliTool.llmId) {
    return SCRIPT_CREATE_DESCRIPTION;
  }
  if (name === todoWriteTool.llmId) {
    return SCRIPT_TODO_WRITE_DESCRIPTION;
  }
  if (name === toolSearchCliTool.llmId) {
    return SCRIPT_TOOL_SEARCH_DESCRIPTION;
  }
  // A server's own description runs to paragraphs the declaration is not
  // the place for; the result note is what a program cannot learn elsewhere.
  if (server) {
    return [nestedParameterDoc(descriptor.spec.description), server.note]
      .filter(Boolean)
      .join(' ');
  }
  return descriptor.spec.description;
}

/**
 * `server / tool` as configured, for an MCP tool whose Script path spells
 * either differently. Sanitizing and collision suffixes can leave two
 * servers' segments alike (`my-server` binds at `my_server_ae348bd0` beside
 * `my_server`), and only the configured names say which one a call reaches.
 */
function configuredMcpName(
  tool: FactoryTool | undefined,
  path: readonly string[]
): string | undefined {
  const identity = tool?.mcpIdentity;
  if (!identity) return undefined;
  const [serverSegment, toolSegment] = path.slice(-2);
  return serverSegment === identity.serverName &&
    toolSegment === identity.toolName
    ? undefined
    : `${identity.serverName} / ${identity.toolName}`;
}

/**
 * The type a program's call resolves with: a server-backed tool's
 * declaration; the summary of a tool with an `outputTransform`, which the
 * dispatcher applies to a program's result as request assembly does to the
 * model's; otherwise the data the built-in's result schema declares (its
 * executor yields that data, with the text a direct call reads beside it);
 * and `unknown` for a tool the registry does not hold.
 */
function nestedResultType(
  tool: FactoryTool | undefined,
  server: ServerResultDeclaration | undefined
): string {
  if (server) return server.type;
  if (!tool) return 'unknown';
  if (tool.outputTransform) return 'string';
  return jsonSchemaToTypeScript(
    zodJsonSchema(tool.outputSchemas.result),
    'result'
  );
}

/**
 * Signatures one result schema cannot say: Grep's two modes from the two
 * members of its result schema, and Task's structured output.
 */
function nestedToolSignatures(
  tool: FactoryTool | undefined,
  toolName: string,
  input: string,
  server: ServerResultDeclaration | undefined
): string[] {
  if (toolName === grepSearchCliTool.llmId) {
    // The more specific overload comes first so it is matched first.
    return [
      `(input: ${input} & { output_mode: 'content' }): Promise<${jsonSchemaToTypeScript(zodJsonSchema(grepContentResultSchema), 'result')}>;`,
      `(input: ${input}): Promise<${jsonSchemaToTypeScript(zodJsonSchema(grepFilePathsResultSchema), 'result')}>;`,
    ];
  }
  const signatures = [
    `(input: ${input}): Promise<${nestedResultType(tool, server)}>;`,
  ];
  if (toolName === taskCliTool.llmId) {
    signatures.push(
      `<S extends z.AnyZodObject>(input: ${input} & { output: S }): Promise<z.infer<S>>;`
    );
  }
  return signatures;
}

/**
 * Result types that several tools return, declared once by name above the
 * tools so each signature that returns one names it instead of spelling it out.
 */
const SHARED_RESULT_TYPES: readonly (readonly [string, z.ZodTypeAny])[] = [
  ['WorkstreamTask', TaskResultSchema.shape.task],
];

let sharedResultTypeTexts: readonly (readonly [string, string])[] | undefined;

function getSharedResultTypeTexts(): readonly (readonly [string, string])[] {
  sharedResultTypeTexts ??= SHARED_RESULT_TYPES.map(([name, schema]) => [
    name,
    jsonSchemaToTypeScript(zodJsonSchema(schema), 'result'),
  ]);
  return sharedResultTypeTexts;
}

/**
 * Render the `declare const tools` reference for `bound`, each descriptor
 * with the binding the binder gave it, nesting each tool under the
 * namespaces of its declared path.
 */
export function buildNestedToolReference(
  bound: readonly (readonly [LLMToolDescriptor, ReplToolBinding])[],
  context: NestedDeclarationContext
): string {
  type DeclarationNode = {
    children: Map<string, DeclarationNode>;
    description?: string;
    parameterDocs?: string[];
    signatures?: string[];
  };
  const root: DeclarationNode = { children: new Map() };
  const declared: DeclarationNode[] = [];
  for (const [descriptor, binding] of bound) {
    let node = root;
    for (const segment of binding.path) {
      const child = node.children.get(segment) ?? { children: new Map() };
      node.children.set(segment, child);
      node = child;
    }
    const inputSchema = nestedInputSchema(descriptor, context);
    const bareField = scriptBareArgumentField(binding.toolName);
    // A bare-argument tool declares its one field as the parameter; its
    // description carries what the field's doc would have said.
    const input = jsonSchemaToTypeScript(
      bareField === undefined
        ? inputSchema
        : inputSchema.properties?.[bareField],
      'input',
      inputSchema
    );
    const tool = context.registryTool(binding.toolName);
    const server = serverResultDeclaration(tool);
    node.description = [
      configuredMcpName(tool, binding.path),
      nestedToolDescription(descriptor, inputSchema, server, context),
    ]
      .filter(Boolean)
      .join('\n');
    node.parameterDocs =
      bareField === undefined ? nestedParameterDocLines(inputSchema) : [];
    node.signatures = nestedToolSignatures(
      tool,
      binding.toolName,
      input,
      server
    );
    declared.push(node);
  }

  const sharedTypes = getSharedResultTypeTexts().flatMap(([name, type]) => {
    const users = declared.filter((node) =>
      node.signatures?.some((signature) => signature.includes(type))
    );
    for (const node of users) {
      node.signatures = node.signatures?.map((signature) =>
        signature.replaceAll(type, name)
      );
    }
    return users.length > 0 ? [`type ${name} = ${type};`] : [];
  });

  const render = (node: DeclarationNode, depth: number): string[] => {
    const indent = '  '.repeat(depth);
    return [...node.children.entries()].flatMap(([name, child]) => {
      if (child.signatures) {
        return [
          ...(child.description ?? '')
            .split('\n')
            .map((line) => `${indent}// ${line}`),
          ...(child.parameterDocs?.length
            ? ['Parameters:', ...child.parameterDocs].map(
                (line) => `${indent}// ${line}`
              )
            : []),
          ...child.signatures.map(
            (signature) => `${indent}${name}${signature}`
          ),
        ];
      }
      return [
        `${indent}${name}: {`,
        ...render(child, depth + 1),
        `${indent}};`,
      ];
    });
  };
  return [
    ...sharedTypes,
    'declare const tools: {',
    ...render(root, 1),
    '};',
  ].join('\n');
}

/**
 * Whether the reference in a sent Script description gives top-level
 * `toolName` an input field for every one of `fields`, or undefined when it
 * declares no such tool. Reads the signature lines
 * {@link buildNestedToolReference} renders, for a host that holds only the
 * description it sent.
 */
export function nestedToolInputDeclaresFields(
  scriptDescription: string,
  toolName: string,
  fields: readonly string[]
): boolean | undefined {
  const lines = scriptDescription.split('\n');
  const start = lines.indexOf('declare const tools: {');
  if (start === -1) return undefined;
  const prefix = `  ${toolName}(input: `;
  const signature = lines
    .slice(start + 1)
    .find((line) => line.startsWith(prefix));
  if (signature === undefined) return undefined;
  return fields.every((field) =>
    new RegExp(`[{;] ${field}\\??: `).test(signature)
  );
}
