import {
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
} from '@modelcontextprotocol/client';

import type { ILogger } from '@/mcp/types';

import type { Client, McpSubscription } from '@modelcontextprotocol/client';

// A stream that stayed open this long ends the run of failures: the next
// open waits only the base delay.
const STABLE_STREAM_MS = 60 * 1000;
const BASE_REOPEN_DELAY_MS = 1000;
const MAX_REOPEN_DELAY_MS = 30 * 1000;

/**
 * The wait before the next open after `streak` failed opens and short-lived
 * streams in a row. Never zero, so a server that acknowledges and then drops
 * every stream cannot spin the client.
 */
function reopenDelayMs(streak: number): number {
  return Math.min(
    BASE_REOPEN_DELAY_MS * 2 ** Math.max(streak - 1, 0),
    MAX_REOPEN_DELAY_MS
  );
}

/** A refusal that no retry can change on this connection. */
function isDefinitiveRefusal(error: unknown): boolean {
  if (error instanceof SdkError) {
    return (
      error.code === SdkErrorCode.MethodNotSupportedByProtocolVersion ||
      error.code === SdkErrorCode.CapabilityNotSupported
    );
  }
  return (
    error instanceof ProtocolError &&
    error.code === ProtocolErrorCode.MethodNotFound
  );
}

/**
 * What a listen-stream failure is logged with: the SDK's own error code or
 * the JSON-RPC error code, and nothing else. A message, `data`, or cause can
 * quote what the server sent, and logging ships the whole cause chain.
 */
function failureLogMetadata(error: unknown): { code?: SdkErrorCode | number } {
  if (error instanceof SdkError) {
    return { code: error.code };
  }
  if (error instanceof ProtocolError && Number.isSafeInteger(error.code)) {
    return { code: error.code };
  }
  return {};
}

/**
 * Owns a 2026-07-28 server's `subscriptions/listen` stream for tools
 * list-changed notifications. Modern servers deliver them only on a stream
 * the client opens (2025 servers send them unsolicited), and they dispatch to
 * the client's existing notification handler. The filter never changes, so
 * there is only ever one stream: a stream the server ends is reopened with
 * backoff for as long as this object lives, unless the server refuses the
 * stream outright.
 */
export class McpListenStream {
  /**
   * Settles once the first open is acknowledged or fails, or the stream is
   * closed first. Never rejects; read {@link live} after it settles.
   */
  readonly firstAttempt: Promise<void>;

  private readonly settleFirstAttempt: () => void;

  private subscription: McpSubscription | undefined;

  private opened = false;

  /** Failed opens and streams that ended before {@link STABLE_STREAM_MS}, in a row. */
  private streak = 0;

  /** Whether a run of failures was reported and its recovery is not yet. */
  private degraded = false;

  /** When `subscription` opened, by `performance.now()`. */
  private openedAt = 0;

  private reopenTimer: NodeJS.Timeout | undefined;

  private readonly abort = new AbortController();

  private readonly client: Client;

  private readonly serverName: string;

  private readonly logger: ILogger | undefined;

  private readonly onOpened: ((reopened: boolean) => void) | undefined;

  /**
   * `onOpened` runs whenever a stream starts delivering (the first open, or
   * a reopen after the server ended one): notifications sent before then are
   * never replayed, so a tools list taken earlier may be stale.
   */
  constructor(
    client: Client,
    serverName: string,
    logger?: ILogger,
    onOpened?: (reopened: boolean) => void
  ) {
    this.client = client;
    this.serverName = serverName;
    this.logger = logger;
    this.onOpened = onOpened;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.firstAttempt = promise;
    this.settleFirstAttempt = resolve;
  }

  /** Whether a stream is open and delivering. */
  get live(): boolean {
    return this.subscription !== undefined;
  }

  start(): void {
    void this.open();
  }

  close(): void {
    this.stop();
  }

  private stop(): void {
    clearTimeout(this.reopenTimer);
    this.reopenTimer = undefined;
    this.abort.abort();
    const subscription = this.subscription;
    this.subscription = undefined;
    this.release(subscription);
    this.settleFirstAttempt();
  }

  /**
   * Cancels `subscription` without waiting for it. The SDK stops its
   * delivery before it sends `notifications/cancelled`, and that send can
   * stay pending as long as the transport does, so the server's shutdown
   * never waits on it.
   */
  private release(subscription: McpSubscription | undefined): void {
    subscription?.close().catch((error: unknown) => {
      this.logger?.warn('Failed to cancel MCP notification stream', {
        name: this.serverName,
        ...failureLogMetadata(error),
      });
    });
  }

  private async open(): Promise<void> {
    if (this.abort.signal.aborted) {
      return;
    }
    let next: McpSubscription;
    try {
      next = await this.client.listen(
        { toolsListChanged: true },
        { signal: this.abort.signal }
      );
    } catch (error) {
      if (this.abort.signal.aborted) {
        return;
      }
      this.settleFirstAttempt();
      if (isDefinitiveRefusal(error)) {
        this.logger?.warn(
          'MCP server refused the notification stream; not reopening',
          { name: this.serverName, ...failureLogMetadata(error) }
        );
        this.stop();
        return;
      }
      this.backOff(error);
      return;
    }
    if (this.abort.signal.aborted) {
      this.release(next);
      return;
    }
    if (next.honoredFilter.toolsListChanged !== true) {
      this.logger?.warn(
        'MCP server declined tools list-changed notifications; not reopening',
        { name: this.serverName }
      );
      this.release(next);
      this.stop();
      return;
    }
    this.subscription = next;
    this.openedAt = performance.now();
    if (this.degraded) {
      this.degraded = false;
      this.logger?.info('MCP notification stream recovered', {
        name: this.serverName,
        attempt: this.streak,
      });
    }
    this.watch(next);
    const reopened = this.opened;
    this.opened = true;
    this.onOpened?.(reopened);
    this.settleFirstAttempt();
  }

  /**
   * Reopens a stream the server ended, whether it dropped (`remote`) or
   * closed it deliberately (`graceful`): either way the hub still wants the
   * notifications. An acknowledgment alone never ends a run of failures;
   * only a stream that stayed open long enough does.
   */
  private watch(subscription: McpSubscription): void {
    void subscription.closed.then((cause) => {
      if (
        cause === 'local' ||
        this.abort.signal.aborted ||
        this.subscription !== subscription
      ) {
        return;
      }
      this.subscription = undefined;
      if (performance.now() - this.openedAt >= STABLE_STREAM_MS) {
        this.streak = 0;
        this.scheduleReopen(reopenDelayMs(this.streak));
        return;
      }
      this.backOff(undefined);
    });
  }

  private backOff(error: unknown): void {
    this.streak += 1;
    if (this.streak === 1) {
      this.degraded = true;
      this.logger?.warn('MCP notification stream unavailable; reopening', {
        name: this.serverName,
        attempt: this.streak,
        ...failureLogMetadata(error),
      });
    }
    this.scheduleReopen(reopenDelayMs(this.streak));
  }

  private scheduleReopen(delayMs: number): void {
    clearTimeout(this.reopenTimer);
    this.reopenTimer = setTimeout(() => {
      this.reopenTimer = undefined;
      if (this.abort.signal.aborted || this.subscription !== undefined) {
        return;
      }
      void this.open();
    }, delayMs);
    this.reopenTimer.unref?.();
  }
}
