import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { ApiResponseType } from './enums';

import type {
  InitialLoadPrincipal,
  OfferedLoad,
  SseJsonRecordReaderOptions,
} from './types';

/**
 * API response wrapper with metadata
 * Provides structured access to response data, status, headers, and request tracking
 */
export class ApiResponse<TData = unknown> {
  readonly url: string;

  readonly status: number;

  readonly statusText: string;

  readonly ok: boolean;

  readonly headers: Headers;

  readonly vercelId?: string;

  readonly body: string;

  readonly data: TData;

  constructor(
    url: string,
    status: number,
    statusText: string,
    headers: Headers,
    vercelId: string | undefined,
    body: string,
    data: TData
  ) {
    this.url = url;
    this.status = status;
    this.statusText = statusText;
    this.ok = status >= 200 && status < 300;
    this.headers = headers;
    this.vercelId = vercelId;
    this.body = body;
    this.data = data;
  }

  getHeader(name: string): string | null {
    return this.headers.get(name);
  }

  hasHeader(name: string): boolean {
    return this.headers.has(name);
  }

  static withData<TCurrent, TNext>(
    response: ApiResponse<TCurrent>,
    data: TNext
  ): ApiResponse<TNext> {
    return new ApiResponse(
      response.url,
      response.status,
      response.statusText,
      response.headers,
      response.vercelId,
      response.body,
      data
    );
  }

  toJSON() {
    const headersObj: Record<string, string> = {};
    this.headers.forEach((value, key) => {
      headersObj[key] = value;
    });

    return {
      url: this.url,
      status: this.status,
      statusText: this.statusText,
      ok: this.ok,
      headers: headersObj,
      vercelId: this.vercelId,
      body: this.body,
      data: this.data,
    };
  }

  /**
   * Wraps a fetch response. A JSON body is parsed into `data`; asked for
   * bytes, a successful response's body is read as a `Uint8Array` instead,
   * while a failed one is still parsed as JSON, so the error it names stays
   * readable.
   */
  static async fromResponse<T = unknown>(
    response: Response,
    responseType: ApiResponseType = ApiResponseType.Json
  ): Promise<ApiResponse<T>> {
    if (responseType === ApiResponseType.Bytes && response.ok) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      return new ApiResponse<T>(
        response.url,
        response.status,
        response.statusText,
        response.headers,
        response.headers.get('x-vercel-id') || undefined,
        '',
        bytes as T
      );
    }
    const body = await response.text();
    let data: T;

    try {
      data = body ? (JSON.parse(body) as T) : ({} as T);
    } catch (err) {
      logWarn('Failed to parse API response body as JSON', { cause: err });
      data = body as T;
    }

    return new ApiResponse<T>(
      response.url,
      response.status,
      response.statusText,
      response.headers,
      response.headers.get('x-vercel-id') || undefined,
      body,
      data
    );
  }
}

const DATA_FIELD = 'data';

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function parseRecord(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    // The parser's own message quotes the offending text, which may be
    // anything the server sent; only its size and the failure kind are kept.
    throw new MetaError('SSE record is not valid JSON', {
      size: text.length,
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
}

/**
 * Reads a Server-Sent Events body as JSON records: each event's `data` lines
 * are joined with newlines and parsed as one JSON value once the event's
 * blank-line terminator arrives. Comments and other fields are ignored. Ends
 * cleanly only at an end of stream that falls on an event boundary; a body
 * that ends inside a line or inside an event is a truncated stream and
 * throws, as does an oversized event or one whose payload is not JSON.
 *
 * The generator owns the body's reader: every exit (completion, early
 * return, abort, a thrown record error) releases the lock, and every exit
 * before the end of the body cancels it.
 */
export async function* readSseJsonRecords(
  body: ReadableStream<Uint8Array>,
  { maxPendingBytes, signal }: SseJsonRecordReaderOptions
): AsyncGenerator<unknown, void, undefined> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let ended = false;
  const cancel = (reason: unknown): Promise<void> => {
    if (ended) return Promise.resolve();
    ended = true;
    return reader.cancel(reason);
  };
  const onAbort = (): void => {
    // A cancel racing the reader's own rejection replays that same error,
    // which the pending read() already surfaces to the consumer.
    void cancel(signal.reason).catch(() => undefined);
  };

  // The line in progress, as the decoded text of each chunk it spans. Each
  // chunk is searched for a line break once: rescanning the joined line as
  // every chunk lands costs time quadratic in its length, and one event's
  // payload can be a single line of many megabytes.
  let partialLine: string[] = [];
  // Bytes of the line in progress (including any the decoder still holds)
  // and of the completed lines of the event in progress.
  let pendingBytes = 0;
  let eventBytes = 0;
  let dataLines: string[] = [];

  const refuse = (size: number): never => {
    throw new MetaError('SSE event exceeds the buffered-bytes bound', {
      limit: maxPendingBytes,
      size,
    });
  };

  function* drainLines(text: string): Generator<unknown, void, undefined> {
    let start = 0;
    let newline = text.indexOf('\n');
    while (newline !== -1) {
      partialLine.push(text.slice(start, newline));
      const rawLine = partialLine.join('');
      partialLine = [];
      start = newline + 1;
      const lineBytes = utf8Length(rawLine) + 1;
      pendingBytes -= lineBytes;
      eventBytes += lineBytes;
      if (eventBytes > maxPendingBytes) refuse(eventBytes);
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line === '') {
        eventBytes = 0;
        if (dataLines.length > 0) {
          const record = dataLines.join('\n');
          dataLines = [];
          if (signal.aborted) throw signal.reason;
          yield parseRecord(record);
        }
      } else if (!line.startsWith(':')) {
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        if (field === DATA_FIELD) {
          const rawValue = colon === -1 ? '' : line.slice(colon + 1);
          dataLines.push(
            rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue
          );
        }
      }
      newline = text.indexOf('\n', start);
    }
    if (start < text.length) partialLine.push(text.slice(start));
    if (eventBytes + pendingBytes > maxPendingBytes) {
      refuse(eventBytes + pendingBytes);
    }
  }

  try {
    if (signal.aborted) throw signal.reason;
    signal.addEventListener('abort', onAbort, { once: true });
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        ended = true;
        throw error;
      }
      if (signal.aborted) throw signal.reason;
      const { done, value } = chunk;
      if (done) {
        ended = true;
        if (
          decoder.decode() !== '' ||
          partialLine.length > 0 ||
          dataLines.length > 0
        ) {
          throw new MetaError('SSE stream ended inside an event', {
            size: eventBytes + pendingBytes,
          });
        }
        return;
      }
      pendingBytes += value.byteLength;
      yield* drainLines(decoder.decode(value, { stream: true }));
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    // The body is cancelled with the abort reason by `onAbort`; every other
    // early exit cancels without one. Completion has nothing to cancel. The
    // lock is released even when the source's cancel rejects, and that
    // rejection still reaches the consumer.
    try {
      await cancel(signal.aborted ? signal.reason : undefined);
    } finally {
      reader.releaseLock();
    }
  }
}

type OfferedOutcome<T> =
  | { kind: 'answer'; value: T | undefined }
  | { kind: 'failure'; reason: unknown };

/**
 * A response's schema issues as `path: code` only, for error metadata: a
 * body may carry user-authored content, and a Zod message can quote the
 * value it refused, so neither goes into a log.
 */
export function redactedZodIssues(error: {
  issues: ReadonlyArray<{ path: ReadonlyArray<string | number>; code: string }>;
}): string[] {
  return error.issues.map(
    (issue) => `${issue.path.join('.') || '<root>'}: ${issue.code}`
  );
}

/** Whether two principals name the same user, organization, and deployment. */
export function isSamePrincipal(
  a: InitialLoadPrincipal | null,
  b: InitialLoadPrincipal | null
): boolean {
  return (
    a === b ||
    (a?.userId === b?.userId &&
      a?.orgId === b?.orgId &&
      a?.origin === b?.origin)
  );
}

export function offerInitialLoad<T>(validity: AbortSignal): OfferedLoad<T> {
  // The whole lifecycle: what the root delivered (once), whom the request
  // was answered for, whether the single owner has claimed and is still
  // waiting, and whether that owner is done.
  let outcome: OfferedOutcome<T> | undefined;
  let answered: InitialLoadPrincipal | undefined;
  let claimant: InitialLoadPrincipal | null = null;
  let deliver: ((delivered: OfferedOutcome<T>) => void) | undefined;
  let claimed = false;
  let waiting = false;
  let finished = false;
  const forAnother = (): boolean =>
    answered !== undefined && !isSamePrincipal(answered, claimant);
  const withdrawn: OfferedOutcome<T> = { kind: 'answer', value: undefined };

  let resolveReleased!: () => void;
  const released = new Promise<void>((resolve) => {
    resolveReleased = resolve;
  });
  const checkReleased = (): void => {
    if (outcome !== undefined || (!waiting && (claimed || finished))) {
      resolveReleased();
    }
  };
  const settle = (next: OfferedOutcome<T>): void => {
    if (outcome !== undefined) return;
    outcome = next;
    deliver?.(next);
    checkReleased();
  };

  return {
    initial: {
      validity,
      claim(signal, principal) {
        if (claimed) {
          return Promise.reject(
            new MetaError('An initial load is claimed by one owner once')
          );
        }
        claimed = true;
        claimant = principal;
        return new Promise<T | undefined>((resolve, reject) => {
          // An ended validity or owner budget wins over a delivered outcome,
          // however early it was delivered: validity first, then the owner's
          // own reason, then whom the request was answered for.
          const listeners = new AbortController();
          const conclude = (delivered: OfferedOutcome<T> | undefined): void => {
            waiting = false;
            deliver = undefined;
            listeners.abort();
            if (validity.aborted) reject(validity.reason);
            else if (signal.aborted || delivered === undefined) {
              reject(signal.reason);
            } else if (forAnother()) resolve(undefined);
            else if (delivered.kind === 'answer') resolve(delivered.value);
            else reject(delivered.reason);
            checkReleased();
          };
          if (
            validity.aborted ||
            signal.aborted ||
            outcome !== undefined ||
            forAnother()
          ) {
            conclude(outcome ?? withdrawn);
            return;
          }
          waiting = true;
          deliver = conclude;
          const abandon = (): void => {
            conclude(undefined);
          };
          const options = { once: true, signal: listeners.signal };
          signal.addEventListener('abort', abandon, options);
          validity.addEventListener('abort', abandon, options);
        });
      },
      finish() {
        finished = true;
        checkReleased();
      },
    },
    released,
    answeredFor(principal) {
      if (outcome !== undefined || answered !== undefined) return;
      answered = principal;
      if (forAnother()) deliver?.(withdrawn);
    },
    resolve(value) {
      settle({ kind: 'answer', value });
    },
    reject(reason) {
      settle({ kind: 'failure', reason });
    },
    withdraw() {
      settle(withdrawn);
    },
  };
}
