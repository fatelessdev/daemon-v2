import {
  CLIENT_CAPABILITIES_META_KEY,
  Client,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
} from '@modelcontextprotocol/client';
import { z } from 'zod';

import { logWarn } from '@factory/logging';
import { assertNever } from '@factory/utils/errors';
import { sleep } from '@factory/utils/time';

import {
  MCP_CORE_TASKS_PROTOCOL_VERSION,
  MCP_TASK_POLL_FLOOR_MS,
  MCP_TASKS_EXTENSION,
} from '@/mcp/constants';
import { liftMcpRequestDeadline, mcpToolDispatchGuard } from '@/mcp/utils';

import type {
  CallToolRequest,
  CallToolRequestOptions,
  CallToolResult,
  ClientCapabilities,
  ConnectOptions,
  RequestOptions,
  Transport,
} from '@modelcontextprotocol/client';

// The driver validates observation payloads that the wire codec accepts.
const AnyResult = z.object({}).passthrough();

/** What both eras' `tasks/get` replies carry. */
const TaskProgress = z
  .object({
    taskId: z.string(),
    status: z.enum([
      'working',
      'input_required',
      'completed',
      'failed',
      'cancelled',
    ]),
    statusMessage: z.string().optional(),
  })
  .passthrough();

/** A 2026-07-28 progress reply carries the outcome of a task that stopped. */
const ExtensionOutcome = z.discriminatedUnion('status', [
  z
    .object({ status: z.literal('completed'), result: z.record(z.unknown()) })
    .passthrough(),
  z
    .object({
      status: z.literal('failed'),
      error: z
        .object({
          code: z.number().int(),
          message: z.string(),
          data: z.unknown().optional(),
        })
        .passthrough(),
    })
    .passthrough(),
  z.object({ status: z.literal('cancelled') }).passthrough(),
  z
    .object({
      status: z.literal('input_required'),
      inputRequests: z.record(z.unknown()),
    })
    .passthrough(),
]);

type TaskFlow = Parameters<Client['_resolveNonCompleteResult']>[1];

const TERMINAL_STATUSES: ReadonlySet<unknown> = new Set([
  'completed',
  'failed',
  'cancelled',
]);

// setTimeout fires at once for any delay above 2^31 - 1 ms.
const MAX_TIMER_MS = 2 ** 31 - 1;

function invalidResult(reason: string): SdkError {
  return new SdkError(
    SdkErrorCode.InvalidResult,
    `Invalid result for tools/call: ${reason}`
  );
}

function deferredTaskId(seed: Record<string, unknown>): string {
  const { taskId } = seed;
  if (typeof taskId !== 'string' || taskId === '') {
    throw invalidResult('the deferred reply carries no id');
  }
  return taskId;
}

/** The delay a reply asks for before the next poll, if it names a valid one. */
function pollDelay(value: unknown): number | undefined {
  return typeof value === 'number' && value >= 0 ? value : undefined;
}

/**
 * Options for one observation leg: the call's signal and per-request
 * timeout, and no total budget, since a task has none. No headers and no
 * `beforeSend`, so a leg mirrors no `Mcp-Param-*` header and skips the
 * business-send checks. `allowInputRequired` hands an `input_required`
 * reply back to the driver, which rejects it, instead of letting the SDK
 * resend the leg.
 */
function observationLeg(flow: TaskFlow): RequestOptions {
  const { signal, timeout } = flow.options ?? {};
  return { signal, timeout, allowInputRequired: true };
}

/** In the core Tasks protocol, the live tool definition decides whether to opt in. */
export function supportsCoreTaskCalls(client: Client): boolean {
  return (
    client.getNegotiatedProtocolVersion() === MCP_CORE_TASKS_PROTOCOL_VERSION &&
    client.getServerCapabilities()?.tasks?.requests?.tools?.call !== undefined
  );
}

/**
 * The SDK client Droid connects with. A server that advertises MCP Tasks
 * runs a tool call as a task: the call opts in, and the task handle it gets
 * back is polled until the task stops, then finished through the
 * originating request's own completion step. To `Client.callTool` the call
 * looks direct, so output validation, header mirroring, and `beforeSend`
 * apply unchanged. The call's deadline holds until the handle arrives; the
 * task then runs until it ends, a poll goes unanswered, the connection
 * closes, or the caller aborts.
 */
export class McpClient extends Client {
  #connection = new AbortController();

  override async connect(
    transport: Transport,
    options?: ConnectOptions
  ): Promise<void> {
    await super.connect(transport, options);
    this.#connection = new AbortController();
  }

  protected override _onclose(): void {
    this.#connection.abort(
      new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed')
    );
    super._onclose();
  }

  override callTool(
    params: CallToolRequest['params'],
    options?: CallToolRequestOptions
  ): Promise<CallToolResult> {
    return super.callTool(this.#withTaskOptIn(params, options), options);
  }

  protected override _resolveNonCompleteResult(
    decoded: Parameters<Client['_resolveNonCompleteResult']>[0],
    flow: TaskFlow
  ): Promise<unknown> {
    if (decoded.kind !== 'task') {
      return super._resolveNonCompleteResult(decoded, flow);
    }
    // Lifted before anything yields, so the deadline cannot expire between
    // the handle's arrival and the lift.
    liftMcpRequestDeadline(flow.options?.signal);
    // Keep an admitted call's per-hop network policy, but do not recheck
    // the catalog for a call the server already ran, even on cancel.
    return mcpToolDispatchGuard.run(
      mcpToolDispatchGuard.getStore() && (() => {}),
      () => this.#observeTask(decoded.task, flow)
    );
  }

  #withTaskOptIn(
    params: CallToolRequest['params'],
    options: CallToolRequestOptions | undefined
  ): CallToolRequest['params'] {
    if (this.getProtocolEra() === 'modern') {
      return this.getServerCapabilities()?.extensions?.[MCP_TASKS_EXTENSION] ===
        undefined
        ? params
        : {
            ...params,
            _meta: {
              ...params._meta,
              [CLIENT_CAPABILITIES_META_KEY]: this.#taskOptIn(),
            },
          };
    }
    return supportsCoreTaskCalls(this) &&
      options?.toolDefinition?.execution?.taskSupport === 'required'
      ? { ...params, task: {} }
      : params;
  }

  #taskOptIn(): ClientCapabilities {
    // This envelope entry is the SDK's registered ClientCapabilities.
    const capabilities = this._outboundMetaEnvelope()?.[
      CLIENT_CAPABILITIES_META_KEY
    ] as ClientCapabilities | undefined;
    return {
      ...capabilities,
      extensions: {
        ...capabilities?.extensions,
        [MCP_TASKS_EXTENSION]: {},
      },
    };
  }

  /**
   * Polls `tasks/get` until the task stops working. The eras differ only in
   * what each task request sends, the field naming the next poll's delay,
   * whether an abandoned task may be cancelled, and where the outcome of a
   * stopped task comes from.
   */
  async #observeTask(
    seed: Record<string, unknown>,
    flow: TaskFlow
  ): Promise<unknown> {
    const taskId = deferredTaskId(seed);
    const modern = this.getProtocolEra() === 'modern';
    const params = modern
      ? { taskId, _meta: { [CLIENT_CAPABILITIES_META_KEY]: this.#taskOptIn() } }
      : { taskId };
    const intervalKey = modern ? 'pollIntervalMs' : 'pollInterval';
    const cancels =
      modern || this.getServerCapabilities()?.tasks?.cancel !== undefined;
    let reported: string | undefined;
    const report = (message: unknown) => {
      if (typeof message !== 'string' || message === reported) return;
      reported = message;
      flow.options?.onStatus?.(message);
    };
    const callSignal = flow.options?.signal;
    const wake = callSignal
      ? AbortSignal.any([callSignal, this.#connection.signal])
      : this.#connection.signal;
    let interval = pollDelay(seed[intervalKey]) ?? MCP_TASK_POLL_FLOOR_MS;
    // The create response is never authoritative: even a terminal one is
    // fetched for its outcome. A task last seen terminal is never cancelled.
    let wait = seed.status === 'working';
    if (wait) report(seed.statusMessage);
    let terminal = TERMINAL_STATUSES.has(seed.status);
    try {
      for (;;) {
        if (wait) {
          await sleep(
            Math.min(Math.max(MCP_TASK_POLL_FLOOR_MS, interval), MAX_TIMER_MS),
            wake
          );
          wake.throwIfAborted();
        }
        wait = true;
        const reply = await this.request(
          { method: 'tasks/get', params },
          AnyResult,
          observationLeg(flow)
        );
        const parsed = TaskProgress.safeParse(reply);
        if (!parsed.success) {
          throw invalidResult('the progress reply is malformed');
        }
        const task = parsed.data;
        if (task.taskId !== taskId) {
          throw invalidResult('the progress reply names another call');
        }
        interval = pollDelay(task[intervalKey]) ?? interval;
        terminal = TERMINAL_STATUSES.has(task.status);
        if (task.status === 'working') {
          report(task.statusMessage);
          continue;
        }
        if (modern) return await this.#settleExtensionTask(reply, flow);
        // `tasks/result` answers exactly what the call would have once the
        // task is terminal. For `input_required` the spec has the client ask
        // anyway: the server sends its input requests on that exchange, and
        // they meet the handlers a direct call's would.
        let result: unknown;
        try {
          result = await this.request(
            { method: 'tasks/result', params },
            AnyResult,
            observationLeg(flow)
          );
        } catch (error) {
          // A JSON-RPC error reply is the server's terminal answer.
          terminal ||= error instanceof ProtocolError;
          throw error;
        }
        terminal = true;
        return await flow.complete(result);
      }
    } finally {
      if (!terminal && cancels) void this.#cancel(params);
    }
  }

  async #settleExtensionTask(
    reply: Record<string, unknown>,
    flow: TaskFlow
  ): Promise<unknown> {
    const parsed = ExtensionOutcome.safeParse(reply);
    if (!parsed.success) {
      throw invalidResult('the progress reply is malformed');
    }
    const task = parsed.data;
    switch (task.status) {
      case 'completed': {
        const { resultType } = task.result;
        if (resultType !== undefined && resultType !== 'complete') {
          throw invalidResult('the final reply is not a complete result');
        }
        return await flow.complete({ ...task.result, resultType: 'complete' });
      }
      case 'failed':
        throw ProtocolError.fromError(
          task.error.code,
          task.error.message,
          task.error.data
        );
      case 'cancelled':
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          'The MCP server cancelled the tool call'
        );
      case 'input_required': {
        if (Object.keys(task.inputRequests).length === 0) {
          throw invalidResult('the server asked for input it did not name');
        }
        const retryUnsupported = invalidResult(
          'the server asked for input mid-call'
        );
        return await super._resolveNonCompleteResult(
          { kind: 'input_required', inputRequests: task.inputRequests },
          { ...flow, retry: () => Promise.reject(retryUnsupported) }
        );
      }
      default:
        return assertNever(task);
    }
  }

  async #cancel(params: Record<string, unknown>): Promise<void> {
    if (this.#connection.signal.aborted) return;
    try {
      // No signal: an aborted call signal would block the send itself.
      await this.request({ method: 'tasks/cancel', params }, AnyResult, {
        allowInputRequired: true,
      });
    } catch (error) {
      logWarn('[McpClient] tasks/cancel failed', {
        code:
          error instanceof ProtocolError || error instanceof SdkError
            ? error.code
            : undefined,
      });
    }
  }
}
