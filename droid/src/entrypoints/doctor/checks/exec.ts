import { randomUUID } from 'crypto';

import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';

import { readCliTool } from '@factory/droid-core/tools/definitions';
import {
  AddUserMessageResultSchema,
  AgentTurnCompletionReason,
  DroidClientMethod,
  DroidServerMethod,
  FACTORY_PROTOCOL_VERSION,
  InitializeSessionResultSchema,
  SessionNotificationSchema,
  SessionNotificationType,
  type AddUserMessageRequest,
  type InitializeSessionRequest,
} from '@factory/droid-sdk-core/protocol/droid';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import {
  AutonomyLevel,
  DroidInteractionMode,
  JSONRPC_VERSION,
  LEGACY_FACTORY_API_VERSION,
  JsonRpcMessageSchema,
} from '@factory/droid-sdk-core/protocol/shared';
import { MetaError } from '@factory/logging/errors';
import {
  DiagnosticStatus,
  type DiagnosticContext,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';
import { ANTHROPIC_DIAGNOSTIC_MODEL } from '@factory/utils/llm';

import { DoctorCategory, WorkerCleanup } from '@/entrypoints/doctor/enums';
import { monotonicMillis } from '@/entrypoints/doctor/probe';
import { ExecWorker } from '@/entrypoints/doctor/services';
import type { DiagnosticWorker, WorkerEvent } from '@/entrypoints/doctor/types';

type ExecPhase =
  | 'spawn'
  | 'initialize_session'
  | 'first_text'
  | 'turn_completion';

interface ExecVerdict {
  readonly status: DiagnosticStatus;
  readonly detail: string;
}

const failed = (detail: string): ExecVerdict => ({
  status: DiagnosticStatus.Fail,
  detail,
});

const WORKER_FAILURE_DETAIL: Record<
  Extract<WorkerEvent, { type: 'failed' }>['source'],
  string
> = {
  process: 'Worker failed',
  stdin: 'Worker stdin failed',
  stdout: 'Worker stdout failed',
  stderr: 'Worker stderr failed',
};

function withCleanup(
  verdict: ExecVerdict,
  cleanup: WorkerCleanup
): ExecVerdict {
  switch (cleanup) {
    case WorkerCleanup.Confirmed:
      return verdict;
    case WorkerCleanup.TimedOut:
      return failed(`${verdict.detail} Process-tree cleanup timed out.`);
    case WorkerCleanup.Unconfirmed:
      return failed(
        `${verdict.detail} Could not confirm process-tree cleanup.`
      );
    default: {
      const exhaustive: never = cleanup;
      throw new MetaError('unhandled worker cleanup', { value: exhaustive });
    }
  }
}

/**
 * Runs a small real agent turn, not a direct provider request. Normal session
 * context, hooks, and MCP initialization are preserved; agent tools are
 * denied. The deadline belongs to this process, so it holds even when the
 * worker's event loop blocks.
 */
export const probeExecWorker = Effect.fnUntraced(function* (timeoutMs: number) {
  const execWorker = yield* ExecWorker;
  const started = yield* monotonicMillis;
  const elapsedMs = Effect.map(monotonicMillis, (now) =>
    Math.round(now - started)
  );
  const sessionId = randomUUID();
  const state: {
    phase: ExecPhase;
    workerPid?: number;
    initializedMs?: number;
    firstTextMs?: number;
    completionMs?: number;
    messageAcknowledged: boolean;
  } = { phase: 'spawn', messageAcknowledged: false };

  const initializeId = randomUUID();
  const messageId = randomUUID();
  const envelope = {
    type: 'request',
    jsonrpc: JSONRPC_VERSION,
    factoryApiVersion: LEGACY_FACTORY_API_VERSION,
    factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
  } as const;
  const initializeRequest = (cwd: string): InitializeSessionRequest => ({
    ...envelope,
    id: initializeId,
    method: DroidServerMethod.INITIALIZE_SESSION,
    params: {
      machineId: randomUUID(),
      sessionId,
      cwd,
      modelId: ANTHROPIC_DIAGNOSTIC_MODEL,
      reasoningEffort: ReasoningEffort.None,
      interactionMode: DroidInteractionMode.Auto,
      autonomyLevel: AutonomyLevel.Off,
      autoRejectPermissionRequests: true,
      // Empty restrictToolIds means unrestricted in the production policy.
      // Intersect with one known tool, then disable it, to keep a genuinely
      // empty ceiling even as MCP/deferred tools register later.
      restrictToolIds: [readCliTool.id],
      disabledToolIds: [readCliTool.id],
    },
  });
  const messageRequest: AddUserMessageRequest = {
    ...envelope,
    id: messageId,
    method: DroidServerMethod.ADD_USER_MESSAGE,
    params: {
      text: 'This is a connectivity diagnostic. Reply only OK. Do not use tools.',
    },
  };

  const turnFinished = (): ExecVerdict | undefined =>
    state.messageAcknowledged && state.completionMs !== undefined
      ? {
          status: DiagnosticStatus.Pass,
          detail:
            'Haiku session initialized; assistant text and successful agent-turn completion received. Cleanup covers observed processes only.',
        }
      : undefined;

  /** Returns a verdict once the line settles the probe. */
  const onLine = Effect.fnUntraced(function* (
    worker: DiagnosticWorker,
    line: string
  ) {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return failed(`Invalid JSON-RPC data during ${state.phase}.`);
    }
    const message = JsonRpcMessageSchema.safeParse(json);
    if (!message.success) {
      return failed(`Invalid JSON-RPC envelope during ${state.phase}.`);
    }
    if (message.data.type === 'request') {
      return failed(
        `Worker requested interaction during ${state.phase}; no interaction was approved.`
      );
    }
    if (message.data.type === 'notification') {
      if (message.data.method !== DroidClientMethod.SESSION_NOTIFICATION) {
        return undefined;
      }
      const parsed = SessionNotificationSchema.safeParse(message.data);
      if (!parsed.success) {
        return failed(`Invalid session notification during ${state.phase}.`);
      }
      if (parsed.data.params.sessionId !== sessionId) return undefined;
      const notification = parsed.data.params.notification;
      if (notification.type === SessionNotificationType.ERROR) {
        return failed(`Worker reported a session error during ${state.phase}.`);
      }
      if (state.initializedMs === undefined) return undefined;
      if (
        notification.type === SessionNotificationType.ASSISTANT_TEXT_DELTA &&
        notification.textDelta.trim()
      ) {
        state.firstTextMs ??= yield* elapsedMs;
        state.phase = 'turn_completion';
      }
      if (notification.type === SessionNotificationType.AGENT_TURN_COMPLETED) {
        if (notification.reason !== AgentTurnCompletionReason.Completed) {
          return failed(`Agent turn ended with ${notification.reason}.`);
        }
        if (state.firstTextMs === undefined) {
          return failed('Agent turn completed without assistant text.');
        }
        state.completionMs = yield* elapsedMs;
        return turnFinished();
      }
      return undefined;
    }

    const isInitialize = message.data.id === initializeId;
    if (!isInitialize && message.data.id !== messageId) {
      return undefined;
    }
    if (message.data.error) {
      return failed(
        `Worker returned JSON-RPC error ${message.data.error.code} during ${state.phase}.`
      );
    }
    if (!isInitialize) {
      if (!AddUserMessageResultSchema.safeParse(message.data.result).success) {
        return failed('Worker returned an invalid add-message response.');
      }
      state.messageAcknowledged = true;
      return turnFinished();
    }
    if (state.initializedMs !== undefined) return undefined;
    const initialized = InitializeSessionResultSchema.safeParse(
      message.data.result
    );
    if (!initialized.success || initialized.data.sessionId !== sessionId) {
      return failed(
        'Worker returned an invalid session initialization response.'
      );
    }
    if (initialized.data.settings.modelId !== ANTHROPIC_DIAGNOSTIC_MODEL) {
      return failed('Worker did not select the diagnostic Haiku model.');
    }
    state.initializedMs = yield* elapsedMs;
    state.phase = 'first_text';
    yield* worker.send(JSON.stringify(messageRequest));
    return undefined;
  });

  const converse = Effect.fnUntraced(function* (worker: DiagnosticWorker) {
    while (true) {
      const event = yield* worker.next;
      switch (event.type) {
        case 'spawned':
          if (state.phase === 'spawn') {
            state.phase = 'initialize_session';
            yield* worker.send(JSON.stringify(initializeRequest(worker.cwd)));
          }
          break;
        case 'exit':
          return failed(
            `Worker exited during ${state.phase} (code ${event.code ?? 'none'}, signal ${event.signal ?? 'none'}).`
          );
        case 'failed':
          return failed(
            `${WORKER_FAILURE_DETAIL[event.source]} during ${state.phase}.`
          );
        case 'output-limit':
          return failed('Worker exceeded the diagnostic output limit.');
        case 'line': {
          if (!event.line.trim()) break;
          const verdict = yield* onLine(worker, event.line);
          if (verdict) return verdict;
          break;
        }
        default: {
          const exhaustive: never = event;
          throw new MetaError('unhandled worker event', { value: exhaustive });
        }
      }
    }
  });

  const verdict = yield* Effect.scoped(
    Effect.gen(function* () {
      const worker = yield* execWorker.spawn;
      state.workerPid = worker.pid;
      const outcome = yield* converse(worker).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(timeoutMs),
          orElse: () =>
            Effect.succeed(
              failed(
                `Timed out during ${state.phase} after ${timeoutMs}ms; diagnostic worker terminated.`
              )
            ),
        })
      );
      // The worker may have launched hook and MCP children. Its own process
      // tree is killed, never the user's daemon, and the kill is bounded.
      return withCleanup(outcome, yield* worker.terminate);
    })
  ).pipe(
    Effect.catchTag('WorkerSpawnError', () =>
      Effect.succeed(
        failed(`Could not spawn the diagnostic worker during ${state.phase}.`)
      )
    )
  );

  return {
    id: 'exec.worker',
    category: DoctorCategory.Exec,
    label: 'Exec full turn (Haiku)',
    status: verdict.status,
    detail: verdict.detail,
    durationMs: yield* elapsedMs,
    data: {
      phase: state.phase,
      sessionId,
      modelId: ANTHROPIC_DIAGNOSTIC_MODEL,
      receivedText: state.firstTextMs !== undefined,
      ...(state.initializedMs === undefined
        ? {}
        : { initializedMs: state.initializedMs }),
      ...(state.firstTextMs === undefined
        ? {}
        : { firstTextMs: state.firstTextMs }),
      ...(state.completionMs === undefined
        ? {}
        : { completionMs: state.completionMs }),
      ...(state.workerPid === undefined ? {} : { workerPid: state.workerPid }),
      scope: 'exec-full-turn',
      limitation:
        'Tests a short Haiku turn with agent tools disabled, not other models, tool execution, sustained streaming, or TUI rendering.',
    },
    ...(verdict.status === DiagnosticStatus.Fail
      ? {
          remediation:
            'Share this report and the matching parent/worker logs with Factory support. The session ID and last phase identify the diagnostic attempt.',
        }
      : {}),
  } satisfies DiagnosticResult;
});

export const runExecChecks = Effect.fn('runExecChecks')(function* (
  ctx: DiagnosticContext
) {
  return [yield* probeExecWorker(ctx.timeoutMs)];
});
