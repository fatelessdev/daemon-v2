import { ZodIssueCode } from 'zod';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { SCRIPT_CLI_TOOL_ID } from '@factory/droid-core/tools/definitions/cli/constants';
import { boundModelResult } from '@factory/droid-core/tools/utils/large-output';
import { logWarn, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import { getFlag } from '@factory/runtime/feature-flags';
import { toolResultErrorMessage } from '@factory/utils/messages';

import { PolicyInputCheck } from '@/agent/enums';
import { repairToolInput } from '@/agent/toolInputValidation';
import {
  findPolicyInputDenial,
  getDispatchableTool,
  isSideChatCall,
} from '@/agent/tools';
import type { PolicyInputDenial, ToolInputIssue } from '@/agent/types';
import { getScriptCatalogBindings } from '@/repl/bindings';
import { UNKNOWN_BINDING_TEXT } from '@/repl/constants';
import { PreflightRun, ProgramProblemKind, UnboundReason } from '@/repl/enums';
import { boundBinding, getScriptOracle } from '@/repl/scriptOracle';
import type {
  ProgramProblem,
  ScriptBinding,
  ScriptOracleCall,
  ScriptOracleResult,
  ScriptProgram,
} from '@/repl/types';
import { inputPath } from '@/repl/worker/dryRun';
import { formatProgramDiagnostic, scriptLines } from '@/repl/worker/transpiler';
import { getDeferredToolsService } from '@/services/deferredTools/DeferredToolsService';
import { getSessionService } from '@/services/SessionService';
import { getDeferredToolsForSearch } from '@/tools/executors/client/tool-search-cli';
import type { CliClientToolDependencies } from '@/tools/types';

const NOT_RUN = 'The program did not run; no tool was called.';

const hasPrefix = (whole: readonly string[], prefix: readonly string[]) =>
  prefix.every((segment, index) => whole[index] === segment);

const within = (path: string, ancestor: string) =>
  ancestor === '' ||
  path === ancestor ||
  path.startsWith(`${ancestor}.`) ||
  path.startsWith(`${ancestor}[`);

/**
 * Whether an issue holds in every real run of `call`: the value it is about
 * carries no taint, nor does any value holding it. Union and refinement
 * issues are judged over the whole input, so any taint can change them.
 */
function holdsInEveryRun(
  call: ScriptOracleCall
): (issue: ToolInputIssue) => boolean {
  const taints = call.taint.map((taint) => taint.path);
  return (issue) => {
    if (
      issue.code === ZodIssueCode.invalid_union ||
      issue.code === ZodIssueCode.custom
    ) {
      return taints.length === 0;
    }
    const path = issue.path.reduce<string>(inputPath, '');
    // A sent key reaches the tool only if its value is not undefined, which
    // any taint in or around the value leaves open.
    const unknownKey = issue.code === ZodIssueCode.unrecognized_keys;
    return !taints.some(
      (taint) => within(path, taint) || (unknownKey && within(taint, path))
    );
  };
}

/**
 * The denial nested dispatch is certain to give `call`. The blocklist reads
 * the command whole, and an unobserved call's string command is the one
 * every real run sends: an unknown in it would have encoded it as gaps.
 */
function certainDenial(
  call: ScriptOracleCall,
  binding: ScriptBinding,
  dependencies: CliClientToolDependencies
): PolicyInputDenial | undefined {
  const tool = getDispatchableTool(
    binding.toolName,
    { baseDependencies: dependencies },
    binding
  );
  return (
    tool &&
    findPolicyInputDenial(
      binding.toolName,
      repairToolInput(call.input, tool),
      tool,
      { counts: holdsInEveryRun(call) }
    )
  );
}

/**
 * The refusal for an unbound read: the worker's own text, then what only
 * the host can add. The worker sees the run's bindings alone; the host also
 * holds the session's catalog, so it can tell a deferred tool the session
 * has not loaded from a typo. A call of exactly one deferred tool names it
 * for the host to load, so the model's retry needs no ToolSearch. The read
 * stops at the first segment the run lacks, so the call's whole path is
 * what names the tool under a namespace the run has not bound yet.
 */
function unboundProblem(
  { site, path, callee }: NonNullable<ScriptOracleResult['unbound']>,
  catalog: readonly ScriptBinding[]
): ProgramProblem {
  const message = UNKNOWN_BINDING_TEXT;
  const called = callee && hasPrefix(callee, path) ? callee : path;
  const tool = catalog.find(
    (entry) =>
      entry.path.length === called.length && hasPrefix(entry.path, called)
  );
  if (tool) {
    const binding = `tools.${called.join('.')}`;
    return {
      site,
      message: `${message} ${binding} is a deferred tool this session has not loaded: load it with ToolSearch first, then call it from a later Script.`,
      kind: ProgramProblemKind.Unbound,
      reason: UnboundReason.DeferredBinding,
      load: {
        selector: tool.selector,
        path: tool.path,
        message: `${binding} is a deferred tool this session had not loaded. It is loaded now, so call it from your next Script.`,
      },
    };
  }
  const binding = `tools.${path.join('.')}`;
  if (catalog.some((entry) => hasPrefix(entry.path, path))) {
    return {
      site,
      message: `${message} ${binding} holds deferred tools this session has not loaded: load the one you need with ToolSearch first, then call it from a later Script.`,
      kind: ProgramProblemKind.Unbound,
      reason: UnboundReason.DeferredBinding,
    };
  }
  return {
    site,
    message,
    kind: ProgramProblemKind.Unbound,
    reason: UnboundReason.UnknownBinding,
  };
}

/**
 * Every call or read in a dry run that the runtime would refuse and the run
 * made before its horizon, in source order: a native call whose input fails
 * the checks nested dispatch runs, on issues that hold whatever the unknown
 * values it carries are, and an uncaught read of a path the run's
 * `bindings` lack. A call's settlement crosses the horizon unless its
 * promise went straight into an await only the end of the run follows on a
 * rejection, so up to the horizon every real run that goes on computes what
 * the dry run did. `catalog` holds the binding each deferred tool this
 * session has not loaded would get, so a read of one can be told from a typo.
 */
export function findProgramProblems(
  result: ScriptOracleResult,
  { bindings, dependencies }: Pick<ScriptProgram, 'bindings' | 'dependencies'>,
  catalog: readonly ScriptBinding[]
): ProgramProblem[] {
  const bindingAt = boundBinding(bindings);
  // A loop repeats one site's problem; the program needs it said once.
  const problems = new Map<string, ProgramProblem>();
  // The first call dispatch is certain to deny. A call it unobserved
  // settled before is one that awaits only the end of the run on a
  // rejection, so its denial ends every real run before anything the run
  // makes after it settled.
  let first: number | undefined;
  const behindFirst = (settled = 0) => first !== undefined && first < settled;
  for (const [index, call] of result.calls.entries()) {
    if (behindFirst(call.settled)) break;
    const { site } = call;
    if (call.observed || site === undefined) continue;
    const binding = bindingAt(call.path);
    if (binding === undefined) continue;
    const denied = certainDenial(call, binding, dependencies);
    if (!denied) continue;
    first ??= index;
    // The runtime explains a blocked command itself.
    if (denied.check === PolicyInputCheck.Blocklist) continue;
    const message = `tools.${call.path.join('.')}: ${denied.problem.problem}`;
    problems.set(`${site}\u0000${message}`, {
      site,
      message,
      kind: ProgramProblemKind.Contract,
      toolName: binding.toolName,
      reason: denied.problem.issueKinds.join('; '),
    });
  }
  return [
    ...problems.values(),
    ...(result.unbound && !behindFirst(result.unbound.settled)
      ? [unboundProblem(result.unbound, catalog)]
      : []),
  ].sort((a, b) => a.site - b.site);
}

/**
 * Loads the deferred tool `selector` names and records the load, as
 * ToolSearch would, so the next Script binds it and the next request
 * declares it. Only a tool the session's request snapshot advertised
 * deferred under that same selector at that same path is loaded: a catalog
 * refresh can pass a path or a name to another tool. Whether it is loaded
 * now: a load whose record cannot be appended leaves the tool deferred.
 */
function loadDeferredTool(
  sessionId: string,
  { selector, path }: { selector: string; path: readonly string[] }
): boolean {
  const held = getDeferredToolsForSearch(sessionId).some(
    (tool) =>
      tool.deferred &&
      tool.selector === selector &&
      tool.scriptPath.length === path.length &&
      hasPrefix(tool.scriptPath, path)
  );
  if (!held) return false;
  getSessionService().preloadDeferredTools(sessionId, [selector]);
  return getDeferredToolsService().isLoaded(sessionId, selector);
}

/**
 * `problems` with each call of one deferred tool loaded, worded for the
 * loaded tool and counted apart from a refusal that sends the model to
 * ToolSearch. A stopped call loads nothing, so a Stop during the dry run
 * leaves the session as it was.
 */
function loadCalledTools(
  problems: readonly ProgramProblem[],
  { sessionId, dependencies }: ScriptProgram
): ProgramProblem[] {
  return problems.map((problem) =>
    problem.kind === ProgramProblemKind.Unbound &&
    problem.load &&
    !dependencies.abortSignal.aborted &&
    loadDeferredTool(sessionId, problem.load)
      ? {
          ...problem,
          message: problem.load.message,
          reason: UnboundReason.DeferredLoaded,
        }
      : problem
  );
}

/** A problem's labels on the preflight's counters. */
function problemLabels(problem: ProgramProblem) {
  return problem.kind === ProgramProblemKind.Contract
    ? { kind: problem.kind, reason: problem.reason, toolName: problem.toolName }
    : { kind: problem.kind, reason: problem.reason };
}

function refusalText(
  text: string,
  problems: readonly ProgramProblem[]
): string | undefined {
  if (problems.length === 0) return undefined;
  const lines = scriptLines(text);
  // No line excerpt: the model holds its own program, and one line repeated
  // for every problem would crowd the locations out of a bounded result.
  const diagnostics = problems.map(({ site, message }) => {
    const { line, column } = lines.position(site);
    return formatProgramDiagnostic(message, { line, column: column + 1 });
  });
  return [...diagnostics, NOT_RUN].join('\n\n');
}

/**
 * The refusal this Script call gets before its approval prompt when the dry
 * run of its program over the bindings it was admitted with proves a call
 * or read the runtime will refuse, listing every such problem a real run
 * meets so one retry can fix them all. The run binds the same set, so the
 * dry run is that run up to its horizon. The prompt's own dry run is the
 * same evaluation, memoized by text and bindings, so a program the prompt
 * lists costs no second run; its problems depend on the input policy of the
 * session checking it, so every check finds them anew. Undefined without a
 * problem or without a verdict (no dry run in time, a fault, or the kill
 * switch), and the program runs with the runtime checking each call. Outside
 * a side chat, a refusal for a call of one deferred tool the session has not
 * loaded also loads it, unless the call was stopped, so the unchanged retry
 * binds it.
 * The refusal is the call's direct result, so it crosses the direct-result
 * seam within the error envelope it is stored under.
 */
export async function refuseScriptBeforePrompt(
  program: ScriptProgram
): Promise<string | undefined> {
  if (getFlag(FactoryFeatureFlags.ScriptContractPreflightDisabled)) return;
  const startedAt = performance.now();
  let run = PreflightRun.Fault;
  let problems: ProgramProblem[] = [];
  let refusal: string | undefined;
  try {
    const result = await getScriptOracle().evaluate(
      program.text,
      program.bindings,
      {
        sessionId: program.sessionId,
        cwd: program.dependencies.workingDirectoryFullPath,
      }
    );
    if (!result || result.truncated) {
      run = PreflightRun.NoDryRun;
      return undefined;
    }
    problems = loadCalledTools(
      findProgramProblems(
        result,
        program,
        // A side chat can load nothing (ToolSearch is refused there) and its
        // pinned request declares no MCP tool, so no later Script of it
        // binds what the catalog would propose.
        result.unbound &&
          !isSideChatCall({ baseDependencies: program.dependencies })
          ? await getScriptCatalogBindings(program.sessionId)
          : []
      ),
      program
    );
    run = problems.length === 0 ? PreflightRun.Ran : PreflightRun.Refused;
    refusal = refusalText(result.program, problems);
  } catch (error) {
    // The error itself may quote the program.
    logWarn('[Script] Contract preflight failed; running the program', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return undefined;
  } finally {
    for (const problem of problems) {
      Metrics.addToCounter(
        Metric.CLI_SCRIPT_PREFLIGHT_BLOCK,
        1,
        problemLabels(problem)
      );
    }
    Metrics.recordHistogram(
      Metric.CLI_SCRIPT_PREFLIGHT_LATENCY,
      performance.now() - startedAt,
      { outcome: run }
    );
  }
  return (
    refusal &&
    (await boundModelResult(refusal, {
      toolId: SCRIPT_CLI_TOOL_ID,
      toolCallId: program.dependencies.toolCallId,
      reservedBytes: Buffer.byteLength(toolResultErrorMessage('')),
    }))
  );
}
