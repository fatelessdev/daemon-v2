/**
 * Optimistic JSON parser that can extract partial data from incomplete JSON strings
 * during streaming scenarios.
 */

import { assertNever } from '@factory/utils/errors';
import { isRecord } from '@factory/utils/json';

import { StringReadStatus } from './enums';

import type {
  IncompleteStringValueOptions,
  ObjectEntry,
  OptimisticParseResult,
} from './types';

interface OptimisticJsonParserOptions extends IncompleteStringValueOptions {
  attemptCompleteJsonParse?: boolean;
}

interface PendingEntry extends ObjectEntry {
  isValueComplete: boolean;
}

interface ValueRead {
  value: unknown;
  isComplete: boolean;
  endPos: number;
}

const QUOTE = 0x22;
const COMMA = 0x2c;
const MINUS = 0x2d;
const COLON = 0x3a;
const LEFT_BRACKET = 0x5b;
const BACKSLASH = 0x5c;
const RIGHT_BRACKET = 0x5d;
const LEFT_BRACE = 0x7b;
const RIGHT_BRACE = 0x7d;
const LETTER_F = 0x66;
const LETTER_N = 0x6e;
const LETTER_T = 0x74;

/**
 * Whether a UTF-16 code unit is whitespace to `String.prototype.trim` and
 * the `\s` regex class.
 */
export function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function isDigitCode(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

const HEX4 = /^[0-9a-f]{4}$/i;
const LOW_SURROGATE_ESCAPE = /^\\u([0-9a-f]{4})$/i;
const SIMPLE_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['n', '\n'],
  ['t', '\t'],
  ['r', '\r'],
  ['b', '\b'],
  ['f', '\f'],
]);

/**
 * Reads string content from `startPos` (just past the opening quote, or
 * where an earlier read stopped) up to `end`, appending the decoded text to
 * `decoded`. An escape, surrogate pair, or `\u` sequence is decoded only once
 * it is whole, so a partially received one never surfaces as literal
 * characters.
 */
export function readStringContent(
  content: string,
  startPos: number,
  end: number,
  decoded: string,
  maxLength?: number
): { value: string; status: StringReadStatus; endPos: number } {
  let pos = startPos;
  let value = decoded;

  while (pos < end) {
    const code = content.charCodeAt(pos);
    if (code === QUOTE) {
      return { value, status: StringReadStatus.Closed, endPos: pos + 1 };
    }
    if (maxLength !== undefined && value.length >= maxLength) {
      return { value, status: StringReadStatus.Frozen, endPos: pos };
    }
    if (code === BACKSLASH) {
      if (pos + 1 >= end) break;
      const escaped = content[pos + 1];
      if (escaped === 'u') {
        const hex = content.slice(pos + 2, Math.min(pos + 6, end));
        if (!HEX4.test(hex)) {
          if (pos + 6 > end) break;
          return { value, status: StringReadStatus.Frozen, endPos: pos };
        }
        const codeUnit = Number.parseInt(hex, 16);
        if (isHighSurrogate(codeUnit)) {
          if (pos + 12 > end) break;
          const lowSurrogateMatch = LOW_SURROGATE_ESCAPE.exec(
            content.slice(pos + 6, pos + 12)
          );
          const lowSurrogate =
            lowSurrogateMatch?.[1] !== undefined
              ? Number.parseInt(lowSurrogateMatch[1], 16)
              : undefined;
          if (lowSurrogate !== undefined && isLowSurrogate(lowSurrogate)) {
            value += String.fromCharCode(codeUnit, lowSurrogate);
            pos += 12;
            continue;
          }
        } else if (!isLowSurrogate(codeUnit)) {
          value += String.fromCharCode(codeUnit);
        }
        pos += 6;
        continue;
      }
      value += SIMPLE_ESCAPES.get(escaped ?? '') ?? escaped;
      pos += 2;
      continue;
    }
    if (isHighSurrogate(code)) {
      if (pos + 1 >= end) break;
      if (isLowSurrogate(content.charCodeAt(pos + 1))) {
        value += content.slice(pos, pos + 2);
        pos += 2;
      } else {
        pos++;
      }
      continue;
    }
    if (isLowSurrogate(code)) {
      pos++;
      continue;
    }
    // A run of plain characters, bounded so the cap check above sees every
    // character that would cross it.
    const runLimit =
      maxLength === undefined
        ? end
        : Math.min(end, pos + (maxLength - value.length));
    let runEnd = pos + 1;
    while (runEnd < runLimit) {
      const next = content.charCodeAt(runEnd);
      if (
        next === QUOTE ||
        next === BACKSLASH ||
        isHighSurrogate(next) ||
        isLowSurrogate(next)
      ) {
        break;
      }
      runEnd++;
    }
    value += content.slice(pos, runEnd);
    pos = runEnd;
  }

  return { value, status: StringReadStatus.NeedsMore, endPos: pos };
}

function parseNumberValue(content: string, startPos: number): ValueRead {
  let pos = startPos;
  let numberStr = '';

  // Handle negative sign
  if (content[pos] === '-') {
    numberStr += content[pos];
    pos++;
  }

  // Parse digits
  while (pos < content.length && /[\d.]/.test(content.charAt(pos))) {
    numberStr += content[pos];
    pos++;
  }

  // Check if we have a valid number
  const value = parseFloat(numberStr);
  const isComplete = !Number.isNaN(value) && numberStr.length > 0;

  return { value: isComplete ? value : undefined, isComplete, endPos: pos };
}

function parseBooleanValue(content: string, startPos: number): ValueRead {
  const remaining = content.slice(startPos);

  if (remaining.startsWith('true')) {
    return { value: true, isComplete: true, endPos: startPos + 4 };
  }
  if (remaining.startsWith('false')) {
    return { value: false, isComplete: true, endPos: startPos + 5 };
  }

  // Partial match
  if ('true'.startsWith(remaining) || 'false'.startsWith(remaining)) {
    return { value: undefined, isComplete: false, endPos: content.length };
  }

  return { value: undefined, isComplete: false, endPos: startPos + 1 };
}

function parseNullValue(content: string, startPos: number): ValueRead {
  const remaining = content.slice(startPos);

  if (remaining.startsWith('null')) {
    return { value: null, isComplete: true, endPos: startPos + 4 };
  }

  // Partial match
  if ('null'.startsWith(remaining)) {
    return { value: undefined, isComplete: false, endPos: content.length };
  }

  return { value: undefined, isComplete: false, endPos: startPos + 1 };
}

enum ScanMode {
  KeyStart,
  Key,
  Colon,
  Value,
  String,
  Bracket,
  Post,
}

// Array and object values are not parsed; each collected result materializes
// its own empty container so a consumer mutating one cannot reach another.
const EMPTY_ARRAY = Symbol('[]');
const EMPTY_OBJECT = Symbol('{}');

function materialize(value: unknown): unknown {
  if (value === EMPTY_ARRAY) return [];
  if (value === EMPTY_OBJECT) return {};
  return value;
}

/**
 * Resumable scanner over the text between an object's braces. Text arrives
 * through `append`, and `scan` advances to a content end, committing every
 * entry later text cannot change and carrying only the unfinished token. A
 * scan costs time in the new text plus that token: strings resume where the
 * previous scan stopped, while an unfinished key, number, or literal is
 * re-read from its start. A malformed key or value freezes the scanner where
 * a one-shot pass would stop.
 */
export class ObjectEntryScanner {
  private readonly includeIncompleteStringValueKeys: ReadonlySet<string>;

  private readonly maxIncompleteStringValueLength: number | undefined;

  private readonly incompleteStringValueKeyAliases:
    | Readonly<Record<string, string>>
    | undefined;

  private readonly entries: ObjectEntry[] = [];

  private readonly committedKeySet = new Set<string>();

  private mode = ScanMode.KeyStart;

  private carry = '';

  /** Content offset of `carry[0]`. */
  private carryStart = 0;

  private key = '';

  private stringValue = '';

  private stringMaxLength: number | undefined;

  private bracketOpen = 0;

  private bracketClose = 0;

  private bracketDepth = 0;

  // Set once a malformed token or a capped string ends the scan: the entry
  // every later scan returns.
  private frozen: { entry: ObjectEntry | undefined } | undefined;

  constructor(options: IncompleteStringValueOptions) {
    this.includeIncompleteStringValueKeys = new Set(
      options.includeIncompleteStringValueKeys
    );
    this.maxIncompleteStringValueLength =
      options.maxIncompleteStringValueLength;
    this.incompleteStringValueKeyAliases =
      options.incompleteStringValueKeyAliases;
  }

  /**
   * Number of committed entries, one component of a result's cache key. It
   * does not track `collect` output: recommitting a key counts again, and an
   * unfinished string changes the collected value without a commit.
   */
  get version(): number {
    return this.entries.length;
  }

  /** Keys of the committed entries. */
  get committedKeys(): ReadonlySet<string> {
    return this.committedKeySet;
  }

  append(text: string): void {
    if (!this.frozen) {
      this.carry += text;
    }
  }

  /**
   * Advances over the content up to `contentEnd` and returns the unfinished
   * entry when a result should show it: its value is complete, or it is an
   * allow-listed string that already has text.
   */
  scan(contentEnd: number): ObjectEntry | undefined {
    if (this.frozen) {
      return this.frozen.entry;
    }
    const work = this.carry;
    const end = contentEnd - this.carryStart;
    let pos = 0;
    let committed = 0;
    let pending: PendingEntry | undefined;
    let waiting = false;

    while (pos < end && !waiting) {
      const code = work.charCodeAt(pos);
      switch (this.mode) {
        case ScanMode.KeyStart:
          if (isWhitespaceCode(code)) {
            pos++;
            committed = pos;
          } else if (code === QUOTE) {
            this.mode = ScanMode.Key;
            committed = pos;
          } else {
            return this.freeze(undefined);
          }
          break;

        case ScanMode.Key: {
          const read = readStringContent(work, pos + 1, end, '');
          if (read.status === StringReadStatus.NeedsMore) {
            waiting = true;
          } else if (read.status === StringReadStatus.Frozen || !read.value) {
            return this.freeze(undefined);
          } else {
            this.key = read.value;
            this.mode = ScanMode.Colon;
            pos = read.endPos;
            committed = pos;
          }
          break;
        }

        case ScanMode.Colon:
          if (isWhitespaceCode(code) || code === COLON) {
            pos++;
            committed = pos;
          } else {
            this.mode = ScanMode.Value;
          }
          break;

        case ScanMode.Value: {
          if (code === QUOTE) {
            this.startString();
            pos++;
            committed = pos;
            break;
          }
          if (code === LEFT_BRACKET || code === LEFT_BRACE) {
            this.startBracket(code);
            pos++;
            committed = pos;
            break;
          }
          const segment = work.slice(pos, end);
          if (code === LETTER_T || code === LETTER_F || code === LETTER_N) {
            const read =
              code === LETTER_N
                ? parseNullValue(segment, 0)
                : parseBooleanValue(segment, 0);
            // A prefix of a literal waits for the rest of it.
            if (!read.isComplete && read.endPos === segment.length) {
              waiting = true;
              break;
            }
            this.finishValue(read);
            pos += read.endPos;
            committed = pos;
            break;
          }
          if (code === MINUS || isDigitCode(code)) {
            const read = parseNumberValue(segment, 0);
            // A number reaching the content end may still grow.
            if (read.endPos >= segment.length) {
              pending = {
                key: this.key,
                value: read.value,
                isValueComplete: read.isComplete,
              };
              waiting = true;
              break;
            }
            this.finishValue(read);
            pos += read.endPos;
            committed = pos;
            break;
          }
          // Unknown character - skip it
          this.mode = ScanMode.Post;
          pos++;
          committed = pos;
          break;
        }

        case ScanMode.String: {
          const read = readStringContent(
            work,
            pos,
            end,
            this.stringValue,
            this.stringMaxLength
          );
          this.stringValue = read.value;
          pending = {
            key: this.key,
            value: read.value,
            isValueComplete: read.status === StringReadStatus.Closed,
          };
          if (read.status === StringReadStatus.Frozen) {
            return this.freeze(pending);
          }
          pos = read.endPos;
          committed = pos;
          if (read.status === StringReadStatus.Closed) {
            this.commit(read.value);
            pending = undefined;
          } else {
            waiting = true;
          }
          break;
        }

        case ScanMode.Bracket: {
          let depth = this.bracketDepth;
          while (pos < end && depth > 0) {
            const current = work.charCodeAt(pos);
            if (current === this.bracketOpen) depth++;
            else if (current === this.bracketClose) depth--;
            pos++;
          }
          this.bracketDepth = depth;
          committed = pos;
          if (depth === 0) {
            this.commit(
              this.bracketOpen === LEFT_BRACKET ? EMPTY_ARRAY : EMPTY_OBJECT
            );
          }
          break;
        }

        case ScanMode.Post:
          if (isWhitespaceCode(code) || code === COMMA) {
            pos++;
            committed = pos;
          } else {
            this.mode = ScanMode.KeyStart;
          }
          break;

        default:
          return assertNever(this.mode);
      }
    }

    if (committed > 0) {
      this.carry = work.slice(committed);
      this.carryStart += committed;
    }
    if (!pending && this.mode === ScanMode.String) {
      pending = {
        key: this.key,
        value: this.stringValue,
        isValueComplete: false,
      };
    }
    return this.shown(pending);
  }

  /** Builds the parsed object from the committed entries and the shown pending one. */
  collect(pending: ObjectEntry | undefined): Record<string, unknown> {
    const data: Record<string, unknown> = {};
    for (const entry of this.entries) {
      data[entry.key] = materialize(entry.value);
    }
    if (pending) {
      data[pending.key] = materialize(pending.value);
    }
    return data;
  }

  private startString(): void {
    this.stringValue = '';
    this.stringMaxLength = this.includeIncompleteStringValueKeys.has(this.key)
      ? this.maxIncompleteStringValueLength
      : undefined;
    this.mode = ScanMode.String;
  }

  private startBracket(open: number): void {
    this.bracketOpen = open;
    this.bracketClose = open === LEFT_BRACKET ? RIGHT_BRACKET : RIGHT_BRACE;
    this.bracketDepth = 1;
    this.mode = ScanMode.Bracket;
  }

  private finishValue(read: ValueRead): void {
    if (read.isComplete) {
      this.commit(read.value);
    } else {
      this.mode = ScanMode.Post;
    }
  }

  private commit(value: unknown): void {
    this.entries.push({ key: this.key, value });
    this.committedKeySet.add(this.key);
    this.mode = ScanMode.Post;
  }

  private freeze(pending: PendingEntry | undefined): ObjectEntry | undefined {
    this.carry = '';
    this.frozen = { entry: this.shown(pending) };
    return this.frozen.entry;
  }

  private shown(pending: PendingEntry | undefined): ObjectEntry | undefined {
    if (!pending) return undefined;
    const { key, value, isValueComplete } = pending;
    const visible =
      isValueComplete ||
      (this.includeIncompleteStringValueKeys.has(key) &&
        typeof value === 'string' &&
        value.length > 0);
    if (!visible) return undefined;
    return {
      key: isValueComplete
        ? key
        : (this.incompleteStringValueKeyAliases?.[key] ?? key),
      value,
    };
  }
}

/**
 * Internal function to extract partial JSON data from incomplete strings
 */
function parsePartialJson(
  jsonString: string,
  options: OptimisticJsonParserOptions = {}
): OptimisticParseResult {
  // Remove leading/trailing whitespace
  const trimmed = jsonString.trim();

  // Must start with opening brace
  if (!trimmed.startsWith('{')) {
    return { data: {}, isComplete: false, error: 'JSON must start with {' };
  }

  // Check if it ends with closing brace (complete)
  const isComplete = trimmed.endsWith('}');

  // Extract the content between braces
  const content = trimmed.slice(1, isComplete ? -1 : undefined).trim();

  if (!content) {
    return { data: {}, isComplete };
  }

  const scanner = new ObjectEntryScanner(options);
  scanner.append(content);
  return { data: scanner.collect(scanner.scan(content.length)), isComplete };
}

/**
 * Parses `jsonString` as complete JSON, with a value that is not an object
 * read as `{}`, or returns `undefined` when it is not valid JSON.
 */
export function parseCompleteJson(
  jsonString: string
): OptimisticParseResult | undefined {
  // Expected failures, such as incomplete JSON mid-stream, must not log.
  try {
    const parsed: unknown = JSON.parse(jsonString);
    return { data: isRecord(parsed) ? parsed : {}, isComplete: true };
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * Attempts to parse JSON optimistically, extracting what it can from incomplete JSON.
 *
 * Examples:
 * - '{"name": "John"' → { data: { name: "John" }, isComplete: false }
 * - '{"name": "John", "age":' → { data: { name: "John" }, isComplete: false }
 * - '{"name": "John", "age": 30}' → { data: { name: "John", age: 30 }, isComplete: true }
 */
export function parseOptimisticJson(
  jsonString: string,
  options: OptimisticJsonParserOptions = {}
): OptimisticParseResult {
  if (!jsonString.trim()) {
    return { data: {}, isComplete: false };
  }

  // First, try normal JSON parsing when the object may be complete. For
  // allow-listed partial strings, skipping this guaranteed failure keeps
  // repeated parsing bounded by maxIncompleteStringValueLength.
  if (options.attemptCompleteJsonParse !== false) {
    const complete = parseCompleteJson(jsonString);
    if (complete) return complete;
  }

  try {
    return parsePartialJson(jsonString, options);
    // eslint-disable-next-line factory/require-catch-handling
  } catch (error) {
    return {
      data: {},
      isComplete: false,
      error: error instanceof Error ? error.message : 'Unknown parsing error',
    };
  }
}

const JSON_WHITESPACE = new Set([' ', '\t', '\n', '\r']);
const JSON_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);
const JSON_HEX = /^[0-9a-fA-F]$/;
const JSON_SCALAR_CHAR = /^[0-9a-zA-Z.+-]$/;
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const JSON_LITERALS = ['true', 'false', 'null'];

/**
 * Index after the string starting at `start`, `'end'` when the input stops
 * inside it, or `'invalid'` for a raw control character or a bad escape.
 */
function scanJsonString(
  rawInput: string,
  start: number
): number | 'end' | 'invalid' {
  let index = start + 1;
  while (index < rawInput.length) {
    const char = rawInput.charAt(index);
    if (char === '"') {
      return index + 1;
    }
    if (char < ' ') {
      return 'invalid';
    }
    if (char !== '\\') {
      index += 1;
      continue;
    }
    const escape = rawInput.charAt(index + 1);
    if (escape === '') {
      return 'end';
    }
    if (escape === 'u') {
      const hex = rawInput.slice(index + 2, index + 6);
      if (![...hex].every((digit) => JSON_HEX.test(digit))) {
        return 'invalid';
      }
      if (hex.length < 4) {
        return 'end';
      }
      index += 6;
    } else if (JSON_ESCAPES.has(escape)) {
      index += 2;
    } else {
      return 'invalid';
    }
  }
  return 'end';
}

/** Whether a number or literal cut off at the end of the input could still be valid. */
function isJsonScalarPrefix(token: string): boolean {
  if (JSON_LITERALS.some((literal) => literal.startsWith(token))) {
    return true;
  }
  return [token, `${token}0`].some((candidate) => JSON_NUMBER.test(candidate));
}

/**
 * Whether JSON text is a valid prefix that stops before its value is
 * complete, which is what arguments cut off in transit look like. Text that
 * is already invalid before it ends, such as single quotes or a mismatched
 * bracket, is not.
 */
export function isCutOffJson(rawInput: string): boolean {
  const containers: ('object' | 'array')[] = [];
  let expected:
    | 'value'
    | 'valueOrClose'
    | 'key'
    | 'keyOrClose'
    | 'colon'
    | 'commaOrClose'
    | 'end' = 'value';
  let index = 0;
  const closeContainer = () => {
    containers.pop();
    expected = containers.length === 0 ? 'end' : 'commaOrClose';
  };
  for (;;) {
    while (JSON_WHITESPACE.has(rawInput.charAt(index))) {
      index += 1;
    }
    if (index >= rawInput.length) {
      return expected !== 'end';
    }
    const char = rawInput.charAt(index);
    const container = containers.at(-1);
    switch (expected) {
      case 'end':
        return false;
      case 'colon':
        if (char !== ':') {
          return false;
        }
        index += 1;
        expected = 'value';
        break;
      case 'commaOrClose':
        if (char === ',') {
          index += 1;
          expected = container === 'object' ? 'key' : 'value';
        } else if (char === (container === 'object' ? '}' : ']')) {
          index += 1;
          closeContainer();
        } else {
          return false;
        }
        break;
      case 'key':
      case 'keyOrClose': {
        if (expected === 'keyOrClose' && char === '}') {
          index += 1;
          closeContainer();
          break;
        }
        if (char !== '"') {
          return false;
        }
        const end = scanJsonString(rawInput, index);
        if (end === 'end') {
          return true;
        }
        if (end === 'invalid') {
          return false;
        }
        index = end;
        expected = 'colon';
        break;
      }
      case 'value':
      case 'valueOrClose': {
        if (expected === 'valueOrClose' && char === ']') {
          index += 1;
          closeContainer();
          break;
        }
        if (char === '{' || char === '[') {
          index += 1;
          containers.push(char === '{' ? 'object' : 'array');
          expected = char === '{' ? 'keyOrClose' : 'valueOrClose';
          break;
        }
        let end: number | 'end' | 'invalid';
        if (char === '"') {
          end = scanJsonString(rawInput, index);
        } else {
          let tokenEnd = index;
          while (JSON_SCALAR_CHAR.test(rawInput.charAt(tokenEnd))) {
            tokenEnd += 1;
          }
          const token = rawInput.slice(index, tokenEnd);
          if (tokenEnd >= rawInput.length) {
            return token !== '' && isJsonScalarPrefix(token);
          }
          end =
            JSON_NUMBER.test(token) || JSON_LITERALS.includes(token)
              ? tokenEnd
              : 'invalid';
        }
        if (end === 'end') {
          return true;
        }
        if (end === 'invalid') {
          return false;
        }
        index = end;
        expected = containers.length === 0 ? 'end' : 'commaOrClose';
        break;
      }
      default:
        return false;
    }
  }
}
