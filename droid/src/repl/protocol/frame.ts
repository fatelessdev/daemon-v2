import { types } from 'node:util';

import { isRawJson, isRecord, type RawJson } from '@factory/utils/json';

import { REPL_SLOT_MIN_BYTES } from '@/repl/protocol/constants';
import type { FramePayload, FrameSlot, SlotPath } from '@/repl/protocol/types';
import {
  ScriptFrameTooLargeError,
  ScriptProtocolMismatchError,
} from '@/repl/worker/errors';

// The wire protocol (frame layout, slot rules, frame types, limits) is
// specified once, in the "Wire protocol" section of script-runtime/README.md;
// the golden frames in fixtures.json pin it at the byte level.
// `script-runtime/src/protocol.rs` is the other end.

type SlotHeader = { path: SlotPath; bytes: number };

const LEFT_BRACE = 0x7b;

function frameBuffers(json: Buffer, slots: readonly FrameSlot[]): Buffer[] {
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32LE(json.length);
  return [length, json, ...slots.map((slot) => slot.data)];
}

// JSON.stringify writes a boxed primitive as the value it holds. The
// wrapper's internal slot decides (`util.types`): instanceof and a toString
// tag can be faked, a probe that throws costs every container an exception,
// and a property read invokes a Proxy's traps where JSON.stringify would not.
// A Number wrapper converts by ToNumber (unary plus), as SerializeJSONProperty
// does, so a conversion answering a BigInt throws; Number() would round it.
const unboxed = (value: object): unknown =>
  types.isNumberObject(value)
    ? +value
    : types.isStringObject(value)
      ? String(value)
      : types.isBooleanObject(value)
        ? Boolean.prototype.valueOf.call(value)
        : types.isBoxedPrimitive(value) && !types.isSymbolObject(value)
          ? BigInt.prototype.valueOf.call(value)
          : value;
// A slot holds at least `REPL_SLOT_MIN_BYTES` of UTF-8. A string's UTF-8 is
// at least its code units and at most three times them, so only a string
// between a third of the slot size and the slot size is measured.
const slotSized = (text: string): boolean =>
  text.length >= REPL_SLOT_MIN_BYTES ||
  (text.length * 3 >= REPL_SLOT_MIN_BYTES &&
    Buffer.byteLength(text) >= REPL_SLOT_MIN_BYTES);
// What JSON.stringify leaves out of an object and writes as null in an array.
const serializable = (value: unknown): boolean =>
  value !== undefined &&
  typeof value !== 'function' &&
  typeof value !== 'symbol';
// The value JSON.stringify would write for `value` under `key`
// (SerializeJSONProperty): the serializer of an object, a function or a
// BigInt read and called once, here and never again, so a getter that
// answers differently on a second read cannot change what the header holds,
// and called as the intrinsic does, so an own `call` property of the
// serializer is not consulted; then a boxed primitive unwrapped.
const serialized = (value: unknown, key: string): unknown => {
  if (
    value === null ||
    (typeof value !== 'object' &&
      typeof value !== 'function' &&
      typeof value !== 'bigint')
  ) {
    return value;
  }
  const { toJSON } = value as { toJSON?: unknown };
  const answer =
    typeof toJSON === 'function' ? Reflect.apply(toJSON, value, [key]) : value;
  return typeof answer === 'object' && answer !== null
    ? unboxed(answer)
    : answer;
};

type Lifting = {
  slots: FrameSlot[];
  inlineBytes: number;
  heldBytes: number;
  /** Bytes of the slot entries in the frame header (`{"path":[…],"bytes":n}` each), commas between them included. */
  headerBytes: number;
  /** Bytes a key takes in a slot path, escaped as JSON writes it, measured once per distinct key. */
  partBytes: Map<string, number>;
  /** The containers being entered, as JSON.stringify keeps its stack. */
  ancestors: object[];
};

/** The bytes of `"slots":[…]` in a frame header with the slot entries given, or 0 with none. */
const slotsFieldBytes = (entryBytes: number, count: number): number =>
  count === 0 ? 0 : ',"slots":[]'.length + entryBytes;

// The bytes one slot entry adds to the header: `{"path":[…],"bytes":n}`,
// its parts as JSON writes them, a comma before it when it is not the first.
// A key's escaped length is measured once: an object with a wide key over a
// list of many strings repeats that key in every entry, and the cap must see
// the repetition without writing it.
function slotEntryBytes(
  path: readonly (string | number)[],
  bytes: number,
  lifting: Lifting
): number {
  let total =
    '{"path":[],"bytes":}'.length +
    String(bytes).length +
    Math.max(0, path.length - 1) +
    (lifting.slots.length === 0 ? 0 : 1);
  for (const part of path) {
    if (typeof part === 'number') {
      total += String(part).length;
      continue;
    }
    let measured = lifting.partBytes.get(part);
    if (measured === undefined) {
      measured = Buffer.byteLength(JSON.stringify(part));
      lifting.partBytes.set(part, measured);
    }
    total += measured;
  }
  return total;
}

// Each value is serialized as JSON.stringify would, in its order and once:
// `serialized` first, then a container entered by its own enumerable keys
// and rebuilt from the values read, so the skeleton serializes exactly what
// was counted. Under `inline`, strings are counted but none is lifted: the
// worker reads a slot path as Unicode scalar strings, so a key with a lone
// surrogate names no slot and the value under it stays in the skeleton,
// whose JSON escape keeps the key.
function lift(
  value: unknown,
  path: (string | number)[],
  lifting: Lifting,
  inline: boolean
): unknown {
  // The fields of a container with their strings lifted. Each property is
  // read once: a second read of an accessor could return something else,
  // leaving a slot registered for text the skeleton no longer holds, or text
  // in the skeleton the cap never counted. A container met again inside
  // itself is refused as the circular structure it is, as JSON.stringify
  // refuses it, before any field of it is read a second time or a slot
  // copied a second time.
  const liftFields = (
    owner: Record<string, unknown> | unknown[],
    keys: readonly (string | number)[]
  ): unknown[] => {
    if (lifting.ancestors.includes(owner)) {
      throw new TypeError('Converting circular structure to JSON');
    }
    lifting.ancestors.push(owner);
    const items = keys.map((key) => {
      const current = (owner as Record<string | number, unknown>)[key];
      path.push(key);
      const lifted = lift(
        current,
        path,
        lifting,
        inline || (typeof key === 'string' && !key.isWellFormed())
      );
      path.pop();
      return lifted;
    });
    lifting.ancestors.pop();
    return items;
  };
  // Under its own key, as JSON.stringify passes it to a serializer: the
  // property name, the index as a string, or '' at the root.
  let current = serialized(
    value,
    path.length === 0 ? '' : String(path[path.length - 1])
  );
  // A function or a symbol serializes to nothing, and nothing reads its own
  // serializer: JSON.stringify consults one serializer per value, the one
  // of the value it was given.
  if (!serializable(current)) return undefined;
  // A raw JSON value (`JSON.rawJSON`) is the JSON its text denotes. A string
  // crosses as the string it denotes, counted and lifted like any other; any
  // other value keeps its text, which the frame reader reads back as it was
  // (a double holds neither 12345678901234567890 nor 1e400), counted as the
  // text it is.
  if (isRawJson(current)) {
    const text = current.rawJSON;
    if (text[0] !== '"') {
      lifting.inlineBytes += text.length;
      return current;
    }
    current = JSON.parse(text);
  }
  if (typeof current === 'string') {
    // A lone surrogate has no UTF-8: a slot would carry U+FFFD where the
    // header's JSON escape keeps the code unit, so the string stays inline.
    if (inline || !slotSized(current) || !current.isWellFormed()) {
      lifting.inlineBytes += Buffer.byteLength(current);
      return current;
    }
    const data = Buffer.from(current, 'utf8');
    lifting.headerBytes += slotEntryBytes(path, data.length, lifting);
    lifting.slots.push({ path: [...path], data });
    // What the worker's external string holds (`held::Prepared::new`): a
    // well-formed string's UTF-8 is as long as its code units only when it is
    // ASCII, which the worker keeps as bytes; anything else it keeps as UTF-16.
    lifting.heldBytes +=
      data.length === current.length ? data.length : 2 * current.length;
    return null;
  }
  // A BigInt here is one a serializer answered with, or one whose own
  // serializer did not answer: JSON.stringify throws for it rather than read
  // BigInt.prototype.toJSON again, and the skeleton's own JSON.stringify
  // would, writing a second answer nothing counted.
  if (typeof current === 'bigint') {
    throw new TypeError('Do not know how to serialize a BigInt');
  }
  if (typeof current !== 'object' || current === null) return current;
  if (Array.isArray(current)) {
    // By length and index, as JSON.stringify walks it: an own `keys` method
    // is the array's business, not the codec's.
    return liftFields(
      current,
      Array.from({ length: current.length }, (_, index) => index)
    ).map((item) => (serializable(item) ? item : null));
  }
  const keys = Object.keys(current);
  const items = liftFields(current as Record<string, unknown>, keys);
  // Only what JSON.stringify would write, so the rebuilt object carries no
  // serializer of its own for JSON.stringify to call. Defined, not assigned,
  // so an own `__proto__` key stays a field.
  return Object.fromEntries(
    keys.flatMap((key, index) =>
      serializable(items[index]) ? [[key, items[index]]] : []
    )
  );
}

/**
 * Lift every string of at least `REPL_SLOT_MIN_BYTES` of UTF-8 out of
 * `value` and serialize what remains. Throws as `JSON.stringify` does for a
 * value it cannot serialize. `headerBytes` is what the header's slot
 * entries add to the frame, which `encodeToolResultFrame` writes, to the
 * byte.
 */
export function encodePayload(value: unknown): FramePayload {
  const lifting: Lifting = {
    slots: [],
    inlineBytes: 0,
    heldBytes: 0,
    headerBytes: 0,
    partBytes: new Map(),
    ancestors: [],
  };
  const skeleton: string | undefined = JSON.stringify(
    lift(value, [], lifting, false)
  );
  const slotBytes = lifting.slots.reduce(
    (total, slot) => total + slot.data.length,
    0
  );
  return {
    skeleton,
    slots: lifting.slots,
    bytes:
      slotBytes + (skeleton === undefined ? 0 : Buffer.byteLength(skeleton)),
    textBytes: slotBytes + lifting.inlineBytes,
    heldBytes: lifting.heldBytes,
    headerBytes: slotsFieldBytes(lifting.headerBytes, lifting.slots.length),
  };
}

/**
 * The buffers of one `tool_result` frame. The skeleton is spliced in as the
 * JSON text it already is, so the value is serialized exactly once.
 */
export function encodeToolResultFrame(
  header: { toolUseId: string; isError: boolean; heldElsewhere: number },
  payload: FramePayload
): Buffer[] {
  const fields = [
    '"type":"tool_result"',
    `"toolUseId":${JSON.stringify(header.toolUseId)}`,
    `"isError":${header.isError}`,
    `"heldElsewhere":${header.heldElsewhere}`,
  ];
  if (payload.skeleton !== undefined) {
    fields.push(`"content":${payload.skeleton}`);
  }
  if (payload.slots.length > 0) {
    fields.push(
      `"slots":${JSON.stringify(
        payload.slots.map(({ path, data }) => ({ path, bytes: data.length }))
      )}`
    );
  }
  return frameBuffers(
    Buffer.from(`{${fields.join(',')}}`, 'utf8'),
    payload.slots
  );
}

/** The buffers of one control frame, in write order: length prefix, then the header. */
export function encodeFrame(header: Record<string, unknown>): Buffer[] {
  return frameBuffers(Buffer.from(JSON.stringify(header), 'utf8'), []);
}

const isPathPart = (part: unknown): part is string | number =>
  typeof part === 'string' ||
  (typeof part === 'number' && Number.isInteger(part) && part >= 0);

function slotHeaders(header: Record<string, unknown>): SlotHeader[] {
  if (!('slots' in header)) return [];
  const { slots } = header;
  if (
    !Array.isArray(slots) ||
    !slots.every(
      (slot: unknown): slot is SlotHeader =>
        isRecord(slot) &&
        Array.isArray(slot.path) &&
        slot.path.length > 0 &&
        slot.path.every(isPathPart) &&
        typeof slot.bytes === 'number' &&
        Number.isInteger(slot.bytes) &&
        slot.bytes >= 0
    )
  ) {
    throw new TypeError('Invalid Script protocol frame');
  }
  return slots;
}

const ownValue = (owner: unknown, key: string | number): unknown =>
  isRecord(owner) || Array.isArray(owner)
    ? Reflect.getOwnPropertyDescriptor(owner, key)?.value
    : undefined;

/**
 * Put each slot's text where its path names an own property holding null.
 * Defined rather than assigned, so an own `__proto__` key never reaches a
 * setter. The returned frame has no `slots` entry.
 */
function installSlots(
  header: Record<string, unknown>,
  slots: readonly SlotHeader[],
  data: readonly Buffer[]
): Record<string, unknown> {
  const { slots: _declared, ...frame } = header;
  slots.forEach(({ path }, index) => {
    let owner: unknown = frame;
    for (let depth = 0; depth < path.length - 1; depth++) {
      owner = ownValue(owner, path[depth]!);
    }
    const key = path[path.length - 1]!;
    if (ownValue(owner, key) !== null) {
      throw new TypeError('Invalid Script protocol frame');
    }
    Reflect.defineProperty(owner as object, key, {
      value: data[index]!.toString('utf8'),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  });
  return frame;
}

/**
 * A raw JSON value of `text`. The host runs on Node, whose V8 ships the raw
 * JSON API; the shared declaration leaves it optional for the browsers that
 * module also serves, so the host's reliance on it is stated here, once.
 */
function rawJson(text: string): RawJson {
  if (JSON.rawJSON === undefined) {
    throw new TypeError('The Script host needs JSON.rawJSON');
  }
  return JSON.rawJSON(text);
}

// A number as the worker wrote it. A double holds neither 12345678901234567890
// nor 1e400, so a number whose text its value would not give back stays its
// text (`JSON.rawJSON`), which JSON.stringify writes as it is. The text comes
// from the source-text reviver (TC39 "JSON.parse source text access", stage
// 3, shipped by V8 and JavaScriptCore): its third argument. TypeScript's lib
// declares only the two-argument reviver, and a global overload declaring
// the third would be the one every two-argument reviver in the program
// resolves to, changing what those calls return; the cast stays here. On a
// 1.8 MiB header of 20,000 records the reviver costs 55 ms against 7 ms to
// parse without it.
function parseFrameHeader(text: string): unknown {
  const exactNumbers = (
    _key: string,
    value: unknown,
    context: { source?: string }
  ): unknown =>
    typeof value === 'number' &&
    context.source !== undefined &&
    String(value) !== context.source
      ? rawJson(context.source)
      : value;
  return JSON.parse(
    text,
    exactNumbers as (this: unknown, key: string, value: unknown) => unknown
  );
}

type PendingFrame = {
  header: Record<string, unknown>;
  slots: SlotHeader[];
  data: Buffer[];
};

type FrameReader = {
  push(chunk: Buffer): void;
};

/**
 * Reassemble frames from a byte stream. Each decoded frame is the header with
 * its slots installed. A header or a frame's slots past `maxBytes` fail the
 * stream before their bytes are buffered.
 */
export function createFrameReader(options: {
  maxBytes: { header: number; slots: number };
  onFrame(frame: Record<string, unknown>): void;
  onFailure(error: Error): void;
}): FrameReader {
  const { maxBytes } = options;
  const chunks: Buffer[] = [];
  let buffered = 0;
  let failed = false;
  let started = false;
  let headerLength: number | undefined;
  let pending: PendingFrame | undefined;

  // Exactly `length` bytes from the front of the buffered chunks, or undefined
  // until that many have arrived. One copy, only when the bytes span chunks.
  const take = (length: number): Buffer | undefined => {
    if (buffered < length) return undefined;
    if (length === 0) return Buffer.alloc(0);
    buffered -= length;
    const first = chunks[0]!;
    if (first.length === length) return chunks.shift()!;
    if (first.length > length) {
      chunks[0] = first.subarray(length);
      return first.subarray(0, length);
    }
    const taken = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const chunk = chunks[0]!;
      const used = Math.min(chunk.length, length - offset);
      chunk.copy(taken, offset, 0, used);
      offset += used;
      if (used === chunk.length) chunks.shift();
      else chunks[0] = chunk.subarray(used);
    }
    return taken;
  };

  const advance = (): boolean => {
    if (pending === undefined) {
      if (headerLength === undefined) {
        // A v1 worker opens its stream with an NDJSON line. Only the first
        // byte of the stream tells the two apart: a later length prefix may
        // legitimately begin with `{` (a 123-byte header).
        if (!started && chunks[0]?.[0] === LEFT_BRACE) {
          throw new ScriptProtocolMismatchError(1);
        }
        const prefix = take(4);
        if (prefix === undefined) return false;
        started = true;
        headerLength = prefix.readUInt32LE(0);
        if (headerLength > maxBytes.header) {
          throw new ScriptFrameTooLargeError(
            'header',
            headerLength,
            maxBytes.header
          );
        }
      }
      const header = take(headerLength);
      if (header === undefined) return false;
      headerLength = undefined;
      const parsed = parseFrameHeader(header.toString('utf8'));
      if (!isRecord(parsed))
        throw new TypeError('Invalid Script protocol frame');
      const slots = slotHeaders(parsed);
      const slotBytes = slots.reduce((total, slot) => total + slot.bytes, 0);
      if (slotBytes > maxBytes.slots) {
        throw new ScriptFrameTooLargeError('slots', slotBytes, maxBytes.slots);
      }
      pending = { header: parsed, slots, data: [] };
    }
    while (pending.data.length < pending.slots.length) {
      const data = take(pending.slots[pending.data.length]!.bytes);
      if (data === undefined) return false;
      pending.data.push(data);
    }
    const { header, slots, data } = pending;
    pending = undefined;
    options.onFrame(installSlots(header, slots, data));
    return true;
  };

  return {
    push(chunk) {
      if (failed || chunk.length === 0) return;
      chunks.push(chunk);
      buffered += chunk.length;
      try {
        while (!failed && advance()) {
          /* each complete frame is delivered as soon as it has arrived */
        }
      } catch (error) {
        failed = true;
        chunks.length = 0;
        buffered = 0;
        options.onFailure(
          error instanceof Error ? error : new TypeError(String(error))
        );
      }
    },
  };
}
