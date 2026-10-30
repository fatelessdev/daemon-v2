import { ROOT_CONTEXT, trace } from '@opentelemetry/api';

import { logException } from '@factory/logging';
import {
  SpanAttribute,
  SpanName,
  SpanStatusCode,
} from '@factory/logging/tracing';
import { getStartupTraceRecorder } from '@factory/logging/tracing/startup';

import type { BaseOtelTracingClient } from '@factory/logging/tracing';
import type { Attributes, Context, Span } from '@opentelemetry/api';

let execSpan: Span | null = null;
let execContext: Context | undefined;

/** Ends the process envelope before the Factory trace provider flushes. */
export function endCliExecTrace(exitCode: number): void {
  const span = execSpan;
  execSpan = null;
  execContext = undefined;
  if (!span) return;
  try {
    if (exitCode !== 0) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      span.setAttributes({
        [SpanAttribute.ERROR_TYPE]: 'process_exit_nonzero',
      });
    }
  } catch (error) {
    logException(error, '[CliExecTrace] Failed to annotate exec trace');
  } finally {
    try {
      span.end(getStartupTraceRecorder().monotonicToUnixMs(performance.now()));
    } catch (error) {
      logException(error, '[CliExecTrace] Failed to end exec trace');
    }
  }
}

/** Starts the top-level Factory trace for a user-facing `droid exec`. */
export function startCliExecTrace(
  client: BaseOtelTracingClient,
  startTime: number,
  attributes: Attributes
): Context | undefined {
  endCliExecTrace(0);
  try {
    const span = client.startSpan(SpanName.CLI_EXEC, ROOT_CONTEXT, attributes, {
      startTime,
    });
    if (!span) return undefined;
    execSpan = span;
    execContext = trace.setSpan(ROOT_CONTEXT, span);
    return execContext;
  } catch (error) {
    logException(error, '[CliExecTrace] Failed to start exec trace');
    return undefined;
  }
}

/** Parent context shared by startup and Factory-owned agent spans. */
export function getCliExecTraceContext(): Context | undefined {
  return execContext;
}
