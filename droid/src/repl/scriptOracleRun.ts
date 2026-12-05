import { ScriptFailureCategory } from '@factory/common/session';
import { raceWithAbort } from '@factory/daemon-sdk';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  parsePartialScriptCall,
  parseScriptCall,
  ScriptCallError,
} from '@factory/utils/messages';

import {
  ORACLE_COMPLETE_DEADLINE_MS,
  ORACLE_PREFIX_DEADLINE_MS,
} from '@/repl/constants';
import { ScriptOracleStatus } from '@/repl/protocol/enums';
import { encodePayload } from '@/repl/protocol/frame';
import type { ReplWorkerClient } from '@/repl/protocol/types';
import type {
  ParsedScript,
  ScriptOracleCall,
  ScriptOracleFrame,
  ScriptOracleResult,
  ScriptOracleRunParams,
} from '@/repl/types';
import { DryRunValuation } from '@/repl/worker/enums';
import { ScriptRunError } from '@/repl/worker/errors';
import {
  executablePrefix,
  parseScriptProgram,
  ScriptTranspiler,
} from '@/repl/worker/transpiler';
import {
  acquireReplWorker,
  takeReplWorker,
  warmReplWorker,
} from '@/repl/worker/workerPool';

/**
 * The worker a dry run evaluates on. A complete run acquires one as a Script
 * run does, until its signal aborts. A prefix run never waits for a worker
 * to start: it takes the session's parked worker, or starts one for a later
 * run.
 */
async function acquireWorker(
  sessionId: string,
  cwd: string,
  signal: AbortSignal,
  { complete }: { complete: boolean }
): Promise<ReplWorkerClient | undefined> {
  if (complete) {
    return await acquireReplWorker({
      sessionId,
      cwd,
      signal,
      source: 'oracle',
    });
  }
  const parked = takeReplWorker({ sessionId, cwd });
  if (!parked) void warmReplWorker({ sessionId, cwd, source: 'oracle' });
  return parked;
}

/**
 * How one evaluation of the instrumented program ended: its program returned
 * or threw, both of which reach the terminal frame, or the run was cut short
 * by the deadline or a worker that broke.
 */
type DryRunEnd = 'returned' | 'threw' | 'cut';

/** What one evaluation of the instrumented program flushed, and how it ended. */
interface DryRunEvaluation {
  frames: ScriptOracleFrame[];
  end: DryRunEnd;
  /** The prelude shadows every binding; a tool call frame is a defect and the run is thrown away rather than trusted. */
  defect?: Error;
}

async function evaluateDryRun(
  client: ReplWorkerClient,
  code: string,
  inputs: Record<string, string> | undefined,
  controller: AbortController
): Promise<DryRunEvaluation> {
  const evaluation: DryRunEvaluation = { frames: [], end: 'cut' };
  const run = client.evaluate({
    code,
    bindings: [],
    ...(inputs === undefined ? {} : { inputs }),
    abortSignal: controller.signal,
    dryRun: true,
    onToolCall: async () => {
      evaluation.defect = new MetaError(
        'Script oracle dry run attempted a tool call'
      );
      controller.abort();
      return { isError: true, payload: encodePayload('dry run') };
    },
    onContent: async () => {},
    onOracle: async (frame) => {
      evaluation.frames.push(frame);
    },
  });
  const end = run.result.then(
    (): DryRunEnd => 'returned',
    (error: unknown): DryRunEnd =>
      error instanceof ScriptRunError &&
      error.category !== ScriptFailureCategory.WorkerRuntime
        ? 'threw'
        : 'cut'
  );
  evaluation.end = await raceWithAbort(end, controller.signal).catch(
    (): DryRunEnd => 'cut'
  );
  return evaluation;
}

/**
 * The result the frames one evaluation of `program` flushed make, `settled`
 * when the run reached its terminal frame. Whatever was flushed before a
 * deadline or an unflushed exit stands, and every call it did not reach
 * asks at runtime.
 */
export function oracleResult(
  program: string,
  frames: readonly ScriptOracleFrame[],
  settled: boolean
): ScriptOracleResult {
  const last = frames.at(-1);
  const status =
    last === undefined || last.status === ScriptOracleStatus.Running
      ? ScriptOracleStatus.Budget
      : last.status;
  const calls: ScriptOracleCall[] = frames.flatMap((frame) => frame.calls);
  return {
    program,
    status,
    calls,
    ...(last?.undecided ? { undecided: true } : {}),
    ...(settled ? {} : { truncated: true }),
    ...(last?.unbound ? { unbound: last.unbound } : {}),
  };
}

/**
 * Dry-run one program (or the executable prefix of a streaming one) once,
 * under the taint valuation, and return what it observed. Undefined when the
 * text has no program to run yet, when it does not parse, or when no worker
 * answered within the deadline, which covers acquiring the worker as well
 * as the run.
 */
export async function runScriptOracle(
  params: ScriptOracleRunParams
): Promise<ScriptOracleResult | undefined> {
  const { text, complete, bindings, sessionId, cwd } = params;
  let call;
  try {
    call = complete ? parseScriptCall(text) : parsePartialScriptCall(text);
  } catch (error) {
    if (error instanceof ScriptCallError) return undefined;
    throw error;
  }
  if (!call) return undefined;
  const source = complete ? call.script : executablePrefix(call.script);
  if (source === undefined) return undefined;
  let script: ParsedScript;
  let code: string;
  try {
    script = parseScriptProgram(source);
    code = new ScriptTranspiler().transpileDryRun(script, bindings, {
      complete,
      valuation: DryRunValuation.Taint,
    });
  } catch (error) {
    // A program Bun refuses, like one acorn rejects, has no run to observe.
    if (!(error instanceof SyntaxError) && !(error instanceof ScriptRunError))
      logWarn('[Script] Oracle dry run did not compile', { cause: error });
    return undefined;
  }
  const controller = new AbortController();
  const deadline = setTimeout(
    () => controller.abort(),
    complete ? ORACLE_COMPLETE_DEADLINE_MS : ORACLE_PREFIX_DEADLINE_MS
  );
  deadline.unref?.();
  const { inputs } = call;
  let client: ReplWorkerClient | undefined;
  let run: DryRunEvaluation | undefined;
  try {
    client = await acquireWorker(sessionId, cwd, controller.signal, {
      complete,
    });
    if (!client) return undefined;
    run = await evaluateDryRun(client, code, inputs, controller);
  } catch (error) {
    // A run its deadline cut short while it waited for a worker is not one
    // whose worker failed to start.
    if (!controller.signal.aborted) {
      logWarn('[Script] Oracle dry run did not start', { cause: error });
    }
    return undefined;
  } finally {
    clearTimeout(deadline);
    // Only a program that returned hands its worker back, as a Script run's
    // does: one that threw, out of memory included, is let go.
    void client
      ?.dispose(run?.end === 'returned' && !run.defect ? 'complete' : 'abort')
      .catch((error: unknown) => {
        logWarn('[Script] Oracle worker did not stop', { cause: error });
      });
  }
  if (run.defect) {
    logWarn('[Script] Oracle dry run rejected', { cause: run.defect });
    return undefined;
  }
  return oracleResult(script.program, run.frames, run.end !== 'cut');
}
