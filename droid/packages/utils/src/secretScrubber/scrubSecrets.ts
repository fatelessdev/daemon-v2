import { stripQueryAndFragment } from '../settings/marketplaceSource';
import { SOURCE_CONTEXT_FIELDS } from './constants';
import { findSecrets } from './matchSecrets';

import type {
  DatabaseErrorSummary,
  ErrorScrubOptions,
  SecretRange,
  SecretScrubOptions,
  SecretScrubResult,
} from './types';

// Credentials whose format no detection pattern knows (custom gateways,
// self-hosted endpoints). Insertion order lets the oldest fall out first.
const registeredSecretValues = new Set<string>();
const MAX_REGISTERED_SECRET_VALUES = 256;
// Shorter values are not plausible credentials, and masking them would hide
// ordinary words in logs.
const MIN_REGISTERED_SECRET_LENGTH = 4;

// Providers echo a rejected header value with or without its scheme.
const AUTH_SCHEME_PREFIX = /^(?:Bearer|Basic|Token)\s+(\S+)$/i;

function addRegisteredSecret(secret: string): void {
  if (secret.length < MIN_REGISTERED_SECRET_LENGTH) return;
  registeredSecretValues.delete(secret);
  registeredSecretValues.add(secret);
  if (registeredSecretValues.size <= MAX_REGISTERED_SECRET_VALUES) return;
  const oldest = registeredSecretValues.values().next().value;
  if (oldest !== undefined) registeredSecretValues.delete(oldest);
}

/**
 * Masks later occurrences of `value` in telemetry (logs, metrics, error
 * reports), whatever its format. Tool results and other model-visible output
 * are untouched. A value carrying an auth scheme (`Bearer <token>`) also
 * registers the bare credential. Registration outlives the request that
 * carried the credential, so a later error is still redacted, but only the
 * 256 most recently registered values are kept: registering again refreshes
 * a value, and the least recently registered one is evicted past the cap.
 */
export function registerSecretValue(value: string | undefined): void {
  const secret = value?.trim();
  if (!secret) return;
  addRegisteredSecret(secret);
  const credential = AUTH_SCHEME_PREFIX.exec(secret)?.[1];
  if (credential) addRegisteredSecret(credential);
}

// Opaque bearer tokens have no recognizable format of their own; the scheme
// in front of them is the only signal.
const BEARER_TOKEN_PATTERN = /\bBearer\s+([A-Za-z0-9._~+/-]{16,}=*)/gi;

const NOT_LINE_BREAK = /[^\n]/g;

/**
 * `text` with every code unit in `ranges` replaced by `*`, except line
 * breaks. Built from the unmasked gaps, so text with nothing to mask is
 * returned as is, without a copy.
 */
function maskRanges(text: string, ranges: SecretRange[]): string {
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0]);
  let masked = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (end <= cursor) continue;
    const from = Math.max(start, cursor);
    const secret = text.slice(from, end);
    masked +=
      text.slice(cursor, from) +
      (secret.includes('\n')
        ? secret.replace(NOT_LINE_BREAK, '*')
        : '*'.repeat(secret.length));
    cursor = end;
  }
  return masked + text.slice(cursor);
}

function maskTelemetryCredentials(text: string): string {
  const ranges: SecretRange[] = [];
  for (const match of text.matchAll(BEARER_TOKEN_PATTERN)) {
    const token = match[1];
    if (token === undefined) continue;
    const start = match.index + match[0].length - token.length;
    ranges.push([start, start + token.length]);
  }
  for (const secret of registeredSecretValues) {
    for (
      let start = text.indexOf(secret);
      start !== -1;
      start = text.indexOf(secret, start + secret.length)
    ) {
      ranges.push([start, start + secret.length]);
    }
  }
  return maskRanges(text, ranges);
}

// Telemetry has a stricter policy than user-visible output. Keep these rules
// separate from findSecrets: value echoes, home paths, bearer placeholders and
// registered values are not Git findings, and tool results must show them as
// they are or the model copies masked text back into files.
export function scrubTelemetryContent(text: string): string {
  return maskTelemetryCredentials(text)
    .replace(/\. Received [\s\S]*$/, '. Received [redacted]')
    .replace(
      /(?:file:\/\/)?(?:\/(?:Users|home)\/|\/root\/|[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/))[\s\S]*/gi,
      '[redacted path]'
    );
}

export function tryScrubSecrets(
  text: string | (() => string | undefined),
  options: SecretScrubOptions = {}
): SecretScrubResult {
  try {
    // Serialization and credential detection share this fallible boundary.
    const value = typeof text === 'function' ? text() : text;
    if (typeof value !== 'string') return { success: false };
    if (!value) return { success: true, value };
    const masked = maskRanges(
      value,
      findSecrets(value).map(({ start, end }): SecretRange => [start, end])
    );
    return {
      success: true,
      value: options.redactTelemetryContent
        ? scrubTelemetryContent(masked)
        : masked,
    };
    // eslint-disable-next-line factory/require-catch-handling -- cannot import @factory/logging here; it pulls in pino/node:async_hooks which breaks workflow bundles
  } catch {
    return { success: false };
  }
}

export function scrubSecrets(
  text: string,
  options: SecretScrubOptions = {}
): string {
  const result = tryScrubSecrets(text, options);
  if (result.success) return result.value;
  if (typeof text !== 'string') return '[unserializable]';
  return options.redactTelemetryContent ? scrubTelemetryContent(text) : text;
}

// A Drizzle query error's message embeds the statement and its parameter
// values, and a pg error's message can quote row data. They are matched by
// class name because this package depends on neither driver, and their
// `name` is the generic "Error" / "error". The match therefore needs a
// bundle that keeps class names, as Prem's esbuild builds do with
// `keepNames`. A bundle that renames a class leaves that class's messages
// unreduced, without any error: the backend's Next.js server build mangles
// the names of the classes it bundles, drizzle-orm's among them, so there
// most likely only pg's `DatabaseError` matches, because pg stays external.
const DATABASE_ERROR_TYPES: ReadonlySet<string> = new Set([
  'DrizzleQueryError',
  'DatabaseError',
]);
const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;

function getSqlState(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || !('code' in value)) {
    return undefined;
  }
  // A Node system error (socket, DNS) carries `errno`/`syscall`, and its code
  // can still look like a SQLSTATE: EPIPE is five capitals.
  if ('errno' in value || 'syscall' in value) return undefined;
  return typeof value.code === 'string' && SQLSTATE_PATTERN.test(value.code)
    ? value.code
    : undefined;
}

/**
 * A database error's type and SQLSTATE, the only parts kept in telemetry.
 * Undefined for an error that is not a database error.
 */
export function getDatabaseErrorSummary(
  error: unknown
): DatabaseErrorSummary | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const type: unknown = error.constructor?.name;
  if (typeof type !== 'string' || !DATABASE_ERROR_TYPES.has(type)) {
    return undefined;
  }
  const sqlState =
    getSqlState(error) ??
    getSqlState('cause' in error ? error.cause : undefined);
  return sqlState ? { type, sqlState } : { type };
}

function describeDatabaseError(error: object): string | undefined {
  const summary = getDatabaseErrorSummary(error);
  if (!summary) return undefined;
  return summary.sqlState
    ? `${summary.type} (SQLSTATE ${summary.sqlState})`
    : `${summary.type} (message omitted)`;
}

/**
 * The text telemetry records in place of a message that is someone else's
 * content: a SyntaxError quotes its input, an error whose message is
 * another party's text (a daemon's refusal) names its own replacement in
 * `telemetryMessage`, and a database error's message carries the statement,
 * its parameter values or row data. Undefined for every other error.
 */
export function getOmittedMessage(error: unknown): string | undefined {
  if (error instanceof SyntaxError) return 'JSON parse failed (input omitted)';
  if (typeof error !== 'object' || error === null) return undefined;
  return 'telemetryMessage' in error &&
    typeof error.telemetryMessage === 'string'
    ? error.telemetryMessage
    : describeDatabaseError(error);
}

function scrubErrorMessage(
  error: unknown,
  message: string,
  options: SecretScrubOptions
): string {
  const replacement =
    options.redactTelemetryContent && message
      ? getOmittedMessage(error)
      : undefined;
  return scrubSecrets(replacement ?? message, options);
}

/**
 * Where the frames of `error.stack` begin: right after its `name: message`
 * header, when the stack starts with exactly that header and a frame or
 * nothing follows it. Undefined otherwise, so no line of a message, however
 * it is shaped, is read as a frame.
 */
export function stackFramesStart(error: {
  name?: unknown;
  message?: unknown;
  stack?: unknown;
}): number | undefined {
  if (typeof error.stack !== 'string' || typeof error.message !== 'string') {
    return undefined;
  }
  const name = typeof error.name === 'string' ? error.name : undefined;
  const header = error.message
    ? `${name === undefined ? '' : `${name}: `}${error.message}`
    : (name ?? '');
  if (!error.stack.startsWith(header)) return undefined;
  const rest = error.stack.slice(header.length);
  return rest === '' || /^\r?\n[ \t]+at /.test(rest)
    ? header.length
    : undefined;
}

/** Scrub the actual error message separately so value echoes cannot fake frames. */
export function scrubErrorStack(
  error: unknown,
  options: ErrorScrubOptions = {}
): string {
  if (
    error === null ||
    typeof error !== 'object' ||
    !('stack' in error) ||
    typeof error.stack !== 'string'
  ) {
    return '';
  }
  const stack = scrubSecrets(error.stack);
  if ('message' in error && typeof error.message === 'string') {
    // Only the header owns this message. Splitting a matching frame path
    // could splice a scrubbed prefix back together with its private suffix.
    const messageEnd = stackFramesStart(error);
    if (messageEnd !== undefined) {
      const messageStart = messageEnd - error.message.length;
      const frames = stack.slice(messageEnd);
      const scrubbedFrames =
        options.preserveStackFrames && options.redactTelemetryContent
          ? maskTelemetryCredentials(frames)
          : scrubSecrets(frames, options);
      return `${scrubSecrets(stack.slice(0, messageStart), options)}${scrubErrorMessage(error, stack.slice(messageStart, messageEnd), options)}${scrubbedFrames}`;
    }
  }
  if (
    options.redactTelemetryContent &&
    error instanceof Error &&
    error.message &&
    getOmittedMessage(error) !== undefined
  ) {
    return `${scrubSecrets(error.name, options)}: ${scrubErrorMessage(error, error.message, options)}`;
  }
  return scrubSecrets(stack, options);
}

function scrubValue(value: unknown, options: SecretScrubOptions): string {
  if (typeof value === 'string') return scrubSecrets(value, options);
  if (typeof value === 'number') return String(value);
  const result = tryScrubSecrets(
    () =>
      JSON.stringify(value, (_key, item: unknown) => {
        if (!(item instanceof Error)) return item;
        const header = scrubSecrets(`${item.name}: ${item.message}`);
        return {
          name: scrubSecrets(header.slice(0, item.name.length), options),
          message: scrubErrorMessage(
            item,
            header.slice(item.name.length + 2),
            options
          ),
          stack: item.stack && scrubErrorStack(item, options),
        };
      }),
    options
  );
  return result.success ? result.value : '[unserializable]';
}

export function scrubbed(
  value: unknown,
  options: SecretScrubOptions = {}
): string | undefined | string[] {
  if (value === undefined) return undefined;
  if (Array.isArray(value))
    return value.map((item) => scrubValue(item, options));
  return scrubValue(value, options);
}

/** Make a bounded, sanitized snapshot without modifying a caught Error. */
export function scrubError(
  error: Error,
  options: ErrorScrubOptions = {}
): Error {
  function snapshot(current: Error, depth: number): Error {
    // A native Error snapshot, not an application failure; importing logging
    // here would introduce a cycle and break universal/workflow consumers.
    const header = scrubSecrets(`${current.name}: ${current.message}`);
    const result = new Error(
      scrubErrorMessage(current, header.slice(current.name.length + 2), options)
    );
    result.name = scrubSecrets(header.slice(0, current.name.length), options);
    result.stack = scrubErrorStack(current, options);
    if (depth < (options.maxCauses ?? 3) && current.cause !== undefined) {
      result.cause =
        current.cause instanceof Error
          ? snapshot(current.cause, depth + 1)
          : scrubbed(current.cause, options);
    }
    return result;
  }
  return snapshot(error, 0);
}

/**
 * HTTP breadcrumb data with the request URL's query and fragment removed:
 * `http.query` and `http.fragment` are deleted and a string `url` keeps only
 * what comes before its first `?` or `#`. Every other field is kept. Returns
 * a copy; `data` is not changed.
 */
export function scrubHttpBreadcrumbUrlData(
  data: Record<string, unknown>
): Record<string, unknown> {
  const scrubbedData = { ...data };
  delete scrubbedData['http.query'];
  delete scrubbedData['http.fragment'];
  if (typeof scrubbedData.url === 'string') {
    scrubbedData.url = stripQueryAndFragment(scrubbedData.url);
  }
  return scrubbedData;
}

/**
 * Deletes a stack frame's source lines in place, keeping its file, function,
 * line and every other field. The fields are removed, not set to
 * `undefined`, so serialized frames carry no trace of them.
 */
export function stripFrameSourceContext(frame: {
  pre_context?: unknown;
  context_line?: unknown;
  post_context?: unknown;
}): void {
  for (const field of SOURCE_CONTEXT_FIELDS) delete frame[field];
}

type SourceContextFrame = {
  filename?: string;
  abs_path?: string;
  lineno?: number;
  colno?: number;
  pre_context?: string[];
  context_line?: string;
  post_context?: string[];
};
type SourceContextStacks = {
  values?: { stacktrace?: { frames?: SourceContextFrame[] } }[];
};
type SourceContextEvent = {
  exception?: SourceContextStacks;
  threads?: SourceContextStacks;
  stacktrace?: { frames?: SourceContextFrame[] };
};

/** Every frame of an event: its exceptions', its threads' and its own. */
function framesWithSourceContext(
  event: SourceContextEvent
): SourceContextFrame[] {
  return [
    ...(event.exception?.values ?? []),
    ...(event.threads?.values ?? []),
    { stacktrace: event.stacktrace },
  ].flatMap(({ stacktrace }) => stacktrace?.frames ?? []);
}

function sourceContextKey(frame: SourceContextFrame): string {
  return JSON.stringify(SOURCE_CONTEXT_FIELDS.map((field) => frame[field]));
}

type SourceContextWarning = (kind: 'Error' | 'Unknown') => void;

function sourceContextSnapshot(
  frame: SourceContextFrame,
  logWarn: SourceContextWarning
): {
  value?: string;
  error?: unknown;
} {
  try {
    const fields: readonly (keyof SourceContextFrame)[] = [
      ...SOURCE_CONTEXT_FIELDS,
      'filename',
      'abs_path',
      'lineno',
      'colno',
    ];
    return {
      value: JSON.stringify(
        fields.map((field) => [
          Object.hasOwn(frame, field),
          frame[field] === undefined ? ['undefined'] : ['value', frame[field]],
        ])
      ),
    };
  } catch (error) {
    // A partial snapshot is an unavailable answer, not telemetry data.
    logWarn(error instanceof Error ? 'Error' : 'Unknown');
    return { error };
  }
}

/**
 * Runs a code-line reader (such as Sentry's ContextLines integration) on an
 * event so it sees only the frames `readablePath` returns a path for, each
 * under that path and without any code lines it arrived with, then copies the
 * code lines the reader wrote back onto the event's own frames. Returns the
 * event's frames that received code lines from the reader.
 */
async function readSourceContextWhere<E extends SourceContextEvent>(
  event: E,
  readablePath: (
    filename: string | undefined,
    frame: SourceContextFrame
  ) => string | undefined,
  readSourceContext: (projected: E) => Promise<unknown>
): Promise<SourceContextFrame[]> {
  const reads: [frame: SourceContextFrame, read: SourceContextFrame][] = [];
  const restore: (() => void)[] = [];
  for (const exception of event.exception?.values ?? []) {
    const stacktrace = exception.stacktrace;
    const frames = stacktrace?.frames;
    if (!stacktrace || !frames) continue;
    restore.push(() => {
      stacktrace.frames = frames;
    });
    stacktrace.frames = frames.flatMap((frame) => {
      const filename = readablePath(frame.filename, frame);
      if (!filename) return [];
      stripFrameSourceContext(frame);
      const read = { ...frame, filename };
      reads.push([frame, read]);
      return [read];
    });
  }
  try {
    await readSourceContext(event);
  } finally {
    for (const undo of restore) undo();
  }
  return reads.flatMap(([frame, read]) => {
    let copied = false;
    for (const field of SOURCE_CONTEXT_FIELDS) {
      if (read[field] === undefined) continue;
      Object.assign(frame, { [field]: read[field] });
      copied = true;
    }
    return copied ? [frame] : [];
  });
}

const EVENT_ITEM_TYPES = new Set([
  'event',
  'transaction',
  'feedback',
  'profile',
  'replay_event',
]);

function isEventItemHeader(header: unknown): header is { type: string } {
  return (
    typeof header === 'object' &&
    header !== null &&
    'type' in header &&
    typeof header.type === 'string' &&
    EVENT_ITEM_TYPES.has(header.type)
  );
}

function parseJsonObject(text: string): object | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * `value` as `serializeEnvelope` writes it, or `undefined` when
 * `JSON.stringify` fails (a cycle, a BigInt, a throwing `toJSON`, nesting too
 * deep). The SDK then writes a normalized copy instead, whose length is not
 * known here.
 */
function jsonText(value: object): string | undefined {
  try {
    return JSON.stringify(value);
  } catch (error) {
    if (error instanceof Error) return undefined;
    throw error;
  }
}

function hasItemLength(header: unknown): header is { length: number } {
  return (
    typeof header === 'object' &&
    header !== null &&
    'length' in header &&
    typeof header.length === 'number'
  );
}

/**
 * Keeps an item header's declared byte length true to its new body, which
 * `parseEnvelope` reads by that length. Without a body to measure, the
 * length is removed and the item is read to the end of its line instead.
 */
function updateItemLength(
  header: { length?: number },
  body: string | Uint8Array | undefined
): void {
  if (body === undefined) {
    delete header.length;
    return;
  }
  header.length =
    typeof body === 'string'
      ? new TextEncoder().encode(body).length
      : body.length;
}

/**
 * Calls `visit` on every event in a Sentry envelope, so a check on outgoing
 * events cannot be skipped by how an item is stored. An event serialized as
 * JSON text or bytes is parsed, visited and, when the visit changed it,
 * written back in the same form; an event-bearing item that does not parse
 * is removed from the envelope. A changed item's declared length is updated,
 * and unchanged items and other items, such as attachments, are left as
 * they are.
 */
type EnvelopeEvent = {
  event: SourceContextEvent;
  readable: boolean;
  commit: (keepObject?: boolean) => void;
};

function eventsInEnvelope(
  envelope: readonly [unknown, [unknown, unknown][]]
): EnvelopeEvent[] {
  const items = envelope[1];
  const events: EnvelopeEvent[] = [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!item) continue;
    const [header, payload] = item;
    const readable =
      isEventItemHeader(header) &&
      (header.type === 'event' || header.type === 'transaction');
    const isBytes = payload instanceof Uint8Array;
    if (typeof payload === 'object' && payload !== null && !isBytes) {
      const before = hasItemLength(header) ? jsonText(payload) : undefined;
      events.push({
        event: payload,
        readable,
        commit: () => {
          if (
            item[0] !== header ||
            item[1] !== payload ||
            !hasItemLength(header)
          )
            return;
          const after = jsonText(payload);
          if (after !== before || after === undefined) {
            updateItemLength(header, after);
          }
        },
      });
      continue;
    }
    if (!isEventItemHeader(header)) continue;
    const text =
      typeof payload === 'string'
        ? payload
        : isBytes
          ? new TextDecoder().decode(payload)
          : undefined;
    const event = text === undefined ? undefined : parseJsonObject(text);
    if (!event) {
      items.splice(index, 1);
      continue;
    }
    const before = JSON.stringify(event);
    events.push({
      event,
      readable,
      commit: (keepObject = false) => {
        if (item[0] !== header || item[1] !== payload) return;
        const after = JSON.stringify(event);
        if (keepObject) {
          item[1] = event;
          if (hasItemLength(header)) updateItemLength(header, after);
          return;
        }
        if (after === before) return;
        const body = isBytes ? new TextEncoder().encode(after) : after;
        item[1] = body;
        if (hasItemLength(header)) updateItemLength(header, body);
      },
    });
  }
  return events;
}

function visitEnvelopeEvents(
  envelope: readonly [unknown, [unknown, unknown][]],
  visit: (event: SourceContextEvent) => void
): void {
  for (const item of eventsInEnvelope(envelope)) {
    visit(item.event);
    item.commit();
  }
}
/**
 * Keeps code lines on outgoing events only where a code-line reader (such as
 * Sentry's ContextLines integration) read them from files the caller
 * approves. `read` runs the reader for an event; `keepRead`, run on the
 * outgoing event (from `beforeSend` and `beforeSendTransaction`), removes
 * every other code line, whether the event arrived with it or a later
 * processor added it. Reads are matched to the outgoing event by its hint,
 * and an event without one keeps no code lines. `keepReadInEnvelope`, run on
 * every envelope (the client's `beforeEnvelope` hook), applies the same rule
 * to each item: event types those hooks skip (feedback, profiles, replay
 * events) and envelopes sent directly keep no code lines.
 */
export function createSourceContextGuard() {
  const readByHint = new WeakMap<object, Set<string>>();
  // What `keepRead` allowed on each outgoing event, so the envelope check
  // keeps those lines and strips any added after it.
  const readByEvent = new WeakMap<object, Set<string>>();
  function keepOnly(event: SourceContextEvent, read: Set<string>): void {
    for (const frame of framesWithSourceContext(event)) {
      const hasLines = SOURCE_CONTEXT_FIELDS.some(
        (field) => frame[field] !== undefined
      );
      if (hasLines && !read.has(sourceContextKey(frame))) {
        stripFrameSourceContext(frame);
      }
    }
  }
  function checkEnvelope(
    envelope: readonly [unknown, [unknown, unknown][]],
    verification?: {
      frames: Map<
        object,
        Map<SourceContextFrame, { snapshot: string; path: string }>
      >;
      readablePath: (filename: string | undefined) => string | undefined;
      logWarn: SourceContextWarning;
    }
  ): void {
    if (!verification) {
      visitEnvelopeEvents(envelope, (event) => {
        keepOnly(event, readByEvent.get(event) ?? new Set<string>());
      });
      return;
    }
    const { frames: replayed, readablePath, logWarn } = verification;
    for (const item of eventsInEnvelope(envelope)) {
      const known = readByEvent.get(item.event);
      if (known) {
        keepOnly(item.event, known);
      } else {
        const read = item.readable ? replayed.get(item.event) : undefined;
        for (const frame of framesWithSourceContext(item.event)) {
          const expected = read?.get(frame);
          if (
            expected === undefined ||
            sourceContextSnapshot(frame, logWarn).value !== expected.snapshot
          ) {
            stripFrameSourceContext(frame);
            continue;
          }
          let path: { value?: string; error?: unknown };
          try {
            path = { value: readablePath?.(frame.filename) };
          } catch (error) {
            logWarn(error instanceof Error ? 'Error' : 'Unknown');
            path = { error };
          }
          if ('error' in path) {
            keepOnly(item.event, new Set<string>());
            break;
          }
          if (path.value !== expected.path) stripFrameSourceContext(frame);
        }
      }
      item.commit();
    }
  }
  return {
    async read<E extends SourceContextEvent>(
      event: E,
      hint: object | undefined,
      readablePath: (filename: string | undefined) => string | undefined,
      readSourceContext: (projected: E) => Promise<unknown>
    ): Promise<void> {
      if (!hint) {
        for (const frame of framesWithSourceContext(event)) {
          stripFrameSourceContext(frame);
        }
        return;
      }
      const frames = await readSourceContextWhere(
        event,
        readablePath,
        readSourceContext
      );
      readByHint.set(hint, new Set(frames.map(sourceContextKey)));
    },
    keepRead<E extends SourceContextEvent>(
      event: E,
      hint: object | undefined
    ): E {
      const read = (hint && readByHint.get(hint)) || new Set<string>();
      keepOnly(event, read);
      readByEvent.set(event, read);
      return event;
    },
    keepReadInEnvelope(
      envelope: readonly [unknown, [unknown, unknown][]]
    ): void {
      checkEnvelope(envelope);
    },
    /**
     * Revalidates events whose identity may have been lost on disk. Payload
     * lines survive only if all three fields match a trusted current-source
     * read on that same frame. A reader failure strips lines, not the event.
     * Verification is local to this send, never an approval cache. Decode and
     * malformed-item removal finish before any await; write-back and the
     * synchronous final check finish before calling send on the same stack.
     */
    async withReadInReplayedEnvelope<T>(
      envelope: readonly [unknown, [unknown, unknown][]],
      readablePath: (filename: string | undefined) => string | undefined,
      readSourceContext: (projected: SourceContextEvent) => Promise<unknown>,
      send: () => PromiseLike<T>,
      reportWarning: SourceContextWarning
    ): Promise<T> {
      // Diagnostic sinks can fail too. Settle that one closed-category
      // notification independently; never reject or recursively log it.
      const logWarn: SourceContextWarning = (kind) => {
        void Promise.allSettled([
          Promise.resolve().then(() => reportWarning(kind)),
        ]);
      };
      const items = eventsInEnvelope(envelope);
      const replayed = new Map<
        object,
        Map<SourceContextFrame, { snapshot: string; path: string }>
      >();
      for (const item of items) {
        const { event } = item;
        if (readByEvent.has(event) || !item.readable) continue;
        const originals = new Map<SourceContextFrame, SourceContextFrame>();
        const arriving = new Map<SourceContextFrame, string>();
        const projected: SourceContextEvent = {
          ...event,
          exception: event.exception && {
            ...event.exception,
            values: event.exception.values?.map((exception) => ({
              ...exception,
              stacktrace: exception.stacktrace && {
                ...exception.stacktrace,
                frames: exception.stacktrace.frames?.flatMap((frame) => {
                  const copy = { ...frame };
                  const snapshot = sourceContextSnapshot(frame, logWarn).value;
                  if (
                    snapshot !== undefined &&
                    SOURCE_CONTEXT_FIELDS.some(
                      (field) => frame[field] !== undefined
                    )
                  ) {
                    originals.set(copy, frame);
                    arriving.set(frame, snapshot);
                    return [copy];
                  }
                  return [];
                }),
              },
            })),
          },
        };
        if (!arriving.size) continue;
        const read = new Map<
          SourceContextFrame,
          { snapshot: string; path: string }
        >();
        const paths = new Map<SourceContextFrame, string>();
        let result: { frames: SourceContextFrame[] } | { error: unknown };
        try {
          result = {
            frames: await readSourceContextWhere(
              projected,
              (filename, frame) => {
                const path = readablePath(filename);
                if (path) paths.set(frame, path);
                return path;
              },
              readSourceContext
            ),
          };
        } catch (error) {
          // Keep the failure local: raw reader errors must not enter telemetry.
          logWarn(error instanceof Error ? 'Error' : 'Unknown');
          result = { error };
        }
        if ('frames' in result) {
          for (const frame of result.frames) {
            const original = originals.get(frame);
            const expected = original && arriving.get(original);
            const path = paths.get(frame);
            if (
              original &&
              path !== undefined &&
              expected !== undefined &&
              sourceContextSnapshot(frame, logWarn).value === expected &&
              sourceContextSnapshot(original, logWarn).value === expected
            ) {
              read.set(original, { snapshot: expected, path });
            }
          }
        }
        replayed.set(event, read);
      }
      for (const item of items)
        item.commit(Boolean(replayed.get(item.event)?.size));
      checkEnvelope(envelope, { frames: replayed, readablePath, logWarn });
      return send();
    },
  };
}
