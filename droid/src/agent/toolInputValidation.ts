import {
  getErrorMap,
  ZodArray,
  ZodBoolean,
  ZodDefault,
  ZodEffects,
  ZodEnum,
  ZodLiteral,
  ZodNativeEnum,
  ZodNullable,
  ZodNumber,
  ZodObject,
  ZodOptional,
  ZodRecord,
  ZodString,
  ZodTuple,
  ZodUnion,
} from 'zod';

import { EXECUTE_LENIENT_INPUT_KEYS } from '@factory/droid-core/tools/definitions/cli/schema';
import {
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_EXIT_SPEC_MODE,
  TOOL_LLM_ID_GREP,
} from '@factory/droid-sdk-core/protocol/tools';
import { logInfo, logWarnOnce, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import { isRecord, tryParseJson } from '@factory/utils/json';

import { ToolInputSource } from '@/agent/enums';
import type {
  PreToolUsePreflightDenial,
  ToolInputIssue,
  ToolInputProblem,
} from '@/agent/types';
import {
  EXECUTE_INVALID_COMMAND_REJECTION,
  EXIT_SPEC_MODE_EMPTY_PLAN_REJECTION,
  HOOK_INVALID_TOOL_INPUT_REJECTION_PREFIX,
} from '@/constants/constants';
import { getI18n } from '@/i18n';
import { ToolDecisionSource } from '@/telemetry/agent/enums';
import type { ToolExecutionSurface } from '@/utils/toolAvailability/enums';

import type { FactoryTool } from '@factory/droid-core/tools/types';
import type { SafeParseReturnType, ZodIssue, ZodTypeAny } from 'zod';

/**
 * Fields whose invalid values do not deny a call. An omitted Execute risk
 * level is still denied, with its own guidance, by
 * `findExecuteRiskParamsProblem`.
 */
const LENIENT_TOOL_INPUT_FIELDS: Readonly<Record<string, ReadonlySet<string>>> =
  {
    [TOOL_LLM_ID_EXECUTE]: new Set(EXECUTE_LENIENT_INPUT_KEYS),
  };

const RECEIVED_KEYS_SHOWN = 10;
const RECEIVED_KEY_MAX_CHARS = 64;

/**
 * A union failure is one opaque "Invalid input" issue. The branch with the
 * fewest issues is the shape the caller most likely meant, so its issues are
 * the ones that say what to fix.
 */
function closestUnionBranchIssues(issues: ZodIssue[]): ZodIssue[] {
  return issues.flatMap((issue) => {
    if (issue.code !== 'invalid_union' || issue.unionErrors.length === 0) {
      return [issue];
    }
    const closest = issue.unionErrors.reduce((best, error) =>
      error.issues.length < best.issues.length ? error : best
    );
    return closestUnionBranchIssues(closest.issues);
  });
}

/**
 * `issue` cut down to what `counts` keeps. An unknown-keys issue is judged
 * one key at a time, at the key's own path, and names only the keys kept.
 */
function countedIssues(
  issue: ZodIssue,
  counts: (counted: ToolInputIssue) => boolean
): ZodIssue[] {
  if (issue.code !== 'unrecognized_keys') return counts(issue) ? [issue] : [];
  const keys = issue.keys.filter((key) =>
    counts({ code: issue.code, path: [...issue.path, key] })
  );
  if (keys.length === issue.keys.length) return [issue];
  if (keys.length === 0) return [];
  const narrowed = { ...issue, keys };
  const { message } = getErrorMap()(narrowed, {
    defaultError: issue.message,
    data: undefined,
  });
  return [{ ...narrowed, message }];
}

function describeIssueKind(issue: ZodIssue): string {
  return issue.code === 'invalid_type'
    ? `${issue.code}(expected ${issue.expected}, received ${issue.received})`
    : issue.code;
}

/**
 * Why a tool input cannot run, or `undefined` when it passes. Providers do
 * not enforce a tool schema without strict tool use, so a model call (or a
 * hook rewrite) can arrive malformed.
 *
 * `tool` is the registered tool dispatch would run for `toolName`, or
 * `undefined` when there is none: dispatch tells the model a disabled tool
 * is unavailable, which no input fix can change. Only native tools are
 * checked, because MCP and connector servers validate their own arguments
 * and may accept what the advertised schema rejects. This is a gate, not a
 * transform: executors receive the exact input that policy and confirmation
 * saw.
 *
 * `counts` keeps only the issues a caller can vouch for; it sees each issue
 * before a union failure is narrowed to its closest branch.
 */
export function findToolInputProblem(
  toolName: string,
  toolInput: Record<string, unknown>,
  tool: FactoryTool,
  counts: (issue: ToolInputIssue) => boolean = () => true
): ToolInputProblem | undefined {
  if (toolName === TOOL_LLM_ID_EXECUTE) {
    const { command } = toolInput;
    if (
      (typeof command !== 'string' || command.length === 0) &&
      counts({ code: 'invalid_type', path: ['command'] })
    ) {
      return {
        problem: EXECUTE_INVALID_COMMAND_REJECTION,
        fields: ['command'],
        issueKinds: ['invalid_type'],
      };
    }
  }

  // The schema accepts any string, but a blank plan has nothing to approve or
  // save. Rejecting it here keeps it from the executor's error path, which
  // posts a "Failed to finish spec" notice, and from the exec path, which
  // leaves spec mode before the executor runs.
  if (toolName === TOOL_LLM_ID_EXIT_SPEC_MODE) {
    const { plan } = toolInput;
    if (
      typeof plan === 'string' &&
      plan.trim().length === 0 &&
      counts({ code: 'too_small', path: ['plan'] })
    ) {
      return {
        problem: EXIT_SPEC_MODE_EMPTY_PLAN_REJECTION,
        fields: ['plan'],
        issueKinds: ['too_small'],
      };
    }
  }

  if (tool.source !== 'native' || !tool.inputZodSchema) {
    return undefined;
  }
  let parsed: SafeParseReturnType<unknown, unknown>;
  try {
    parsed = tool.inputZodSchema.safeParse(toolInput);
  } catch (error) {
    // A schema that throws is a bug in the tool definition; skip validation
    // rather than make the tool unusable.
    logWarnOnce(
      `tool-input-schema-skipped:${tool.id}`,
      '[Tool] Tool input schema threw; skipped input validation',
      { toolId: tool.id, cause: error }
    );
    return undefined;
  }
  if (parsed.success) {
    return undefined;
  }

  const lenientFields = LENIENT_TOOL_INPUT_FIELDS[toolName];
  const issues = closestUnionBranchIssues(
    parsed.error.issues.flatMap((issue) => countedIssues(issue, counts))
  ).filter(({ path: [field] }) =>
    typeof field === 'string' ? !lenientFields?.has(field) : true
  );
  if (issues.length === 0) {
    return undefined;
  }
  const problems = issues.map(
    (issue) => `${issue.path.join('.') || '(input)'}: ${issue.message}`
  );
  // The model learns which keys it sent (an empty object and a garbled one
  // read the same otherwise), bounded because the denial is replayed into
  // its context: an enormous key or a flood of them would otherwise come
  // straight back. Keys are cut by code point so a surrogate pair is never
  // split, and JSON-encoded so a key containing a newline keeps the text on
  // one line; values never appear.
  const keys = Object.keys(toolInput);
  const receivedKeys = [
    ...keys.slice(0, RECEIVED_KEYS_SHOWN).map((key) => {
      const codePoints = Array.from(key);
      return JSON.stringify(
        codePoints.length > RECEIVED_KEY_MAX_CHARS
          ? `${codePoints.slice(0, RECEIVED_KEY_MAX_CHARS).join('')}…`
          : key
      );
    }),
    ...(keys.length > RECEIVED_KEYS_SHOWN
      ? [`+${keys.length - RECEIVED_KEYS_SHOWN} more`]
      : []),
  ].join(', ');
  return {
    problem: `Invalid ${toolName} input: ${problems.join('; ')}; received keys: ${receivedKeys || 'none'}`,
    fields: issues.map(({ path: [field] }) => String(field ?? '(input)')),
    issueKinds: issues.map(describeIssueKind),
  };
}

const DENIAL_BY_SOURCE: Record<
  ToolInputSource,
  (
    problem: string
  ) => Pick<PreToolUsePreflightDenial, 'reason' | 'userReason' | 'notifyUser'>
> = {
  // The model self-corrects from the tool result; the user did nothing
  // wrong, so a separate error notice is only noise.
  [ToolInputSource.Model]: (problem) => ({
    reason: problem,
    notifyUser: false,
  }),
  // The model's call was valid, so re-sending it cannot help; only the
  // user can fix the hook.
  [ToolInputSource.Hook]: (problem) => ({
    reason: `${HOOK_INVALID_TOOL_INPUT_REJECTION_PREFIX} (${problem}). Re-sending the same call will not help; the hook needs fixing.`,
    userReason: getI18n().t('common:toolExecution.hookInvalidInput', {
      problem,
    }),
  }),
};

/** The preflight denial for `problem`, blaming whoever produced the input. */
export function toolInputProblemDenial(
  problem: ToolInputProblem,
  source: ToolInputSource
): PreToolUsePreflightDenial {
  return {
    kind: 'deny',
    ...DENIAL_BY_SOURCE[source](problem.problem),
    source: ToolDecisionSource.Policy,
  };
}

/**
 * Breadcrumb and counter for a denial the preflight acts on. Call once per
 * denied call so the counter matches the denials users see. `surface` says
 * whether the model sent the call directly or a Script program issued it.
 */
export function reportToolInputProblem(
  toolName: string,
  source: ToolInputSource,
  surface: ToolExecutionSurface,
  problem: ToolInputProblem
): void {
  const reason = problem.issueKinds.join('; ');
  logInfo('[Tool] Tool input failed schema validation', {
    toolName,
    source,
    surface,
    keys: problem.fields,
    reason,
  });
  Metrics.addToCounter(Metric.TOOL_INPUT_SCHEMA_DENIAL_COUNT, 1, {
    toolName,
    source,
    surface,
    reason,
  });
}

/**
 * Values another harness's tool takes for a field this tool spells
 * differently, keyed `tool.field`. Exact matches only, and applied only when
 * the sent value fails the field's schema.
 */
const TOOL_INPUT_VALUE_ALIASES: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  // ripgrep's flag and other harnesses' Grep call file-paths output this.
  [`${TOOL_LLM_ID_GREP}.output_mode`]: { files_with_matches: 'file_paths' },
};

// A decimal as a model quotes one: no exponent, radix prefix, padding or
// separators (the grammar #37721's recoverToolInput uses too).
const PLAIN_NUMBER = /^-?\d+(?:\.\d+)?$/;

// Field types that never hold an object, so `{}` sent for one is a placeholder.
const NEVER_OBJECT_SCHEMAS = [
  ZodArray,
  ZodTuple,
  ZodNumber,
  ZodBoolean,
  ZodString,
  ZodEnum,
  ZodNativeEnum,
  ZodLiteral,
] as const;

/** A field repair's result that removes the field. */
const DROP_FIELD = Symbol('dropField');

/** The schema under the optional, nullable, default and effects wrappers. */
function unwrapSchema(schema: ZodTypeAny): ZodTypeAny {
  if (schema instanceof ZodOptional || schema instanceof ZodNullable) {
    return unwrapSchema(schema._def.innerType);
  }
  if (schema instanceof ZodDefault) return unwrapSchema(schema._def.innerType);
  if (schema instanceof ZodEffects) return unwrapSchema(schema.innerType());
  return schema;
}

/** Whether `schema`, a union of such types included, never holds an object. */
function neverHoldsObject(schema: ZodTypeAny): boolean {
  return schema instanceof ZodUnion
    ? (schema.options as ZodTypeAny[]).every((option) =>
        neverHoldsObject(unwrapSchema(option))
      )
    : NEVER_OBJECT_SCHEMAS.some((type) => schema instanceof type);
}

/**
 * The value to send for a field in place of `value`, {@link DROP_FIELD} to
 * omit it, or `undefined` to send it as is.
 */
function repairFieldValue(
  value: unknown,
  schema: ZodTypeAny,
  aliases: Readonly<Record<string, string>> | undefined
): unknown {
  // A value the field accepts is never a mistake, "undefined" included: it
  // can be the text a field matches on, as a webhook's payloadRegex.
  if (schema.safeParse(value).success) return undefined;
  if (typeof value === 'string' && aliases && Object.hasOwn(aliases, value)) {
    return aliases[value];
  }
  const base = unwrapSchema(schema);
  if (
    schema.isOptional() &&
    (value === null ||
      value === 'undefined' ||
      (isRecord(value) &&
        Object.keys(value).length === 0 &&
        neverHoldsObject(base)))
  ) {
    return DROP_FIELD;
  }
  if (typeof value !== 'string') return undefined;
  // Only complete, strict JSON of the container the field takes is parsed.
  if (base instanceof ZodObject || base instanceof ZodRecord) {
    const parsed = tryParseJson(value);
    return isRecord(parsed) ? parsed : undefined;
  }
  if (base instanceof ZodArray || base instanceof ZodTuple) {
    const parsed = tryParseJson(value);
    return Array.isArray(parsed) ? parsed : undefined;
  }
  if (base instanceof ZodNumber) {
    return PLAIN_NUMBER.test(value) && Number.isFinite(Number(value))
      ? Number(value)
      : undefined;
  }
  if (base instanceof ZodBoolean && (value === 'true' || value === 'false')) {
    return value === 'true';
  }
  return undefined;
}

/**
 * `toolInput` with each field `shape` declares repaired, skipping the fields
 * the gate is lenient about. The gate never denies those, and Execute
 * confirmation reads a provided-but-invalid risk level as HIGH; dropping one
 * would turn it into an omission the risk-params check denies.
 */
function repairFields(
  toolInput: Record<string, unknown>,
  shape: Record<string, ZodTypeAny>,
  llmId: string
): Record<string, unknown> {
  const lenientFields = LENIENT_TOOL_INPUT_FIELDS[llmId];
  let input: Record<string, unknown> | undefined;
  for (const [field, value] of Object.entries(toolInput)) {
    if (lenientFields?.has(field) || !Object.hasOwn(shape, field)) continue;
    const repaired = repairFieldValue(
      value,
      shape[field],
      TOOL_INPUT_VALUE_ALIASES[`${llmId}.${field}`]
    );
    if (repaired === undefined) continue;
    input ??= { ...toolInput };
    if (repaired === DROP_FIELD) delete input[field];
    else input[field] = repaired;
  }
  return input ?? toolInput;
}

/**
 * `toolInput` with unambiguous value mistakes repaired, field by field,
 * against a native tool's object schema: a value alias from
 * {@link TOOL_INPUT_VALUE_ALIASES}; `null`, `"undefined"` or `{}` dropped
 * from an optional field that rejects it; strict JSON parsed for an object
 * or array field; a plain decimal for a number field; `"true"`/`"false"`
 * for a boolean field. A union of objects takes the repairs of the one
 * branch whose repairs make the input valid for that branch, and none when
 * no single branch's do. Input the schema accepts, and fields the gate is lenient about, are
 * left as sent; a field is never added and a required one never removed.
 * Only already-parsed input reaches this, and {@link findToolInputProblem}
 * still validates the result. Returns the same object when nothing changes.
 */
export function repairToolInput(
  toolInput: Record<string, unknown>,
  tool: FactoryTool
): Record<string, unknown> {
  const { inputZodSchema: schema, llmId } = tool;
  if (tool.source !== 'native' || !schema) {
    return toolInput;
  }
  try {
    const objectSchema = unwrapSchema(schema);
    if (schema.safeParse(toolInput).success) return toolInput;
    if (objectSchema instanceof ZodObject) {
      return repairFields(toolInput, objectSchema.shape, llmId);
    }
    if (!(objectSchema instanceof ZodUnion)) return toolInput;
    const valid = (objectSchema.options as ZodTypeAny[]).flatMap((option) => {
      const branch = unwrapSchema(option);
      if (!(branch instanceof ZodObject)) return [];
      const repaired = repairFields(toolInput, branch.shape, llmId);
      return repaired !== toolInput && option.safeParse(repaired).success
        ? [repaired]
        : [];
    });
    return valid.length === 1 ? valid[0]! : toolInput;
  } catch (error) {
    // As in findToolInputProblem: a throwing schema is a tool definition
    // bug, so the call goes on unrepaired rather than failing here.
    logWarnOnce(
      `tool-input-repair-skipped:${tool.id}`,
      '[Tool] Tool input schema threw; skipped input repair',
      { toolId: tool.id, cause: error }
    );
    return toolInput;
  }
}
