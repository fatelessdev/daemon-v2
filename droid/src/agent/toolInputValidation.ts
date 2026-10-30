import { EXECUTE_LENIENT_INPUT_KEYS } from '@factory/droid-core/tools/definitions/cli/schema';
import {
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_EXIT_SPEC_MODE,
} from '@factory/droid-sdk-core/protocol/tools';
import { logInfo, logWarnOnce, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';

import { ToolInputSource } from '@/agent/enums';
import type {
  PreToolUsePreflightDenial,
  ToolInputProblem,
} from '@/agent/types';
import {
  EXECUTE_INVALID_COMMAND_REJECTION,
  EXIT_SPEC_MODE_EMPTY_PLAN_REJECTION,
  HOOK_INVALID_TOOL_INPUT_REJECTION_PREFIX,
} from '@/constants/constants';
import { getI18n } from '@/i18n';
import { ToolDecisionSource } from '@/telemetry/agent/enums';

import type { FactoryTool } from '@factory/droid-core/tools/types';
import type { SafeParseReturnType, ZodIssue } from 'zod';

/**
 * Fields whose invalid values do not deny a call. An omitted Execute risk
 * level is still denied, with its own guidance, by
 * `denyExecuteMissingRiskParams`.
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
 */
export function findToolInputProblem(
  toolName: string,
  toolInput: Record<string, unknown>,
  tool: FactoryTool
): ToolInputProblem | undefined {
  if (toolName === TOOL_LLM_ID_EXECUTE) {
    const { command } = toolInput;
    if (typeof command !== 'string' || command.length === 0) {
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
    if (typeof plan === 'string' && plan.trim().length === 0) {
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
  const issues = closestUnionBranchIssues(parsed.error.issues).filter(
    ({ path: [field] }) =>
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
 * denied call so the counter matches the denials users see.
 */
export function reportToolInputProblem(
  toolName: string,
  source: ToolInputSource,
  problem: ToolInputProblem
): void {
  const reason = problem.issueKinds.join('; ');
  logInfo('[Tool] Tool input failed schema validation', {
    toolName,
    source,
    keys: problem.fields,
    reason,
  });
  Metrics.addToCounter(Metric.TOOL_INPUT_SCHEMA_DENIAL_COUNT, 1, {
    toolName,
    source,
    reason,
  });
}
