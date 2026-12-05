/**
 * Streamed tool-argument previews: one `ToolInputStream` per streaming tool
 * call parses each delta as it arrives, and `emitStreamedToolInputDelta`
 * hands the parse to `onToolInputDelta` when it changed. Execution never
 * reads these parses; it parses the complete buffer with `parseToolInputJson`.
 */

import {
  EXIT_SPEC_MODE_PLAN_DRAFT_INPUT_KEY,
  EXIT_SPEC_MODE_PLAN_DRAFT_TRUNCATED_INPUT_KEY,
  TOOL_LLM_ID_EXIT_SPEC_MODE,
  TOOL_LLM_ID_SCRIPT,
} from '@factory/droid-sdk-core/protocol/tools';
import { assertNever } from '@factory/utils/errors';

import { SCRIPT_PARTIAL_INPUT_MAX_LENGTH } from './constants';
import { StringReadStatus } from './enums';
import {
  ObjectEntryScanner,
  isWhitespaceCode,
  parseCompleteJson,
  parseOptimisticJson,
  readStringContent,
} from './optimistic-json-parser';

import type {
  IncompleteStringValueOptions,
  OptimisticParseResult,
  StreamingCallbacks,
  StreamingState,
} from './types';

// Partial-string value keys per tool. Large values use a capped preview so
// parsing and protocol notifications do not grow quadratically with the full
// accumulated input. The complete input still emits when the JSON closes.
const EXIT_SPEC_MODE_PLAN_DRAFT_MAX_LENGTH = 32_768;

const TOOL_PARTIAL_STRING_STREAMING_CONFIG: Record<
  string,
  IncompleteStringValueOptions
> = {
  Create: {
    includeIncompleteStringValueKeys: ['content'],
    maxIncompleteStringValueLength: 4_096,
  },
  // The partial plan streams under a transient draft key: renderers that
  // treat `plan` as a finished proposal (TUI static transcript, tool cards)
  // flicker or freeze on a growing body, so only the spec review panel
  // opts into the draft.
  [TOOL_LLM_ID_EXIT_SPEC_MODE]: {
    includeIncompleteStringValueKeys: ['title', 'plan'],
    maxIncompleteStringValueLength: EXIT_SPEC_MODE_PLAN_DRAFT_MAX_LENGTH,
    incompleteStringValueKeyAliases: {
      plan: EXIT_SPEC_MODE_PLAN_DRAFT_INPUT_KEY,
    },
  },
  [TOOL_LLM_ID_SCRIPT]: {
    includeIncompleteStringValueKeys: ['script'],
    maxIncompleteStringValueLength: SCRIPT_PARTIAL_INPUT_MAX_LENGTH,
  },
};

// Tool names come from the provider unvalidated, so inherited Object
// properties such as `constructor` must not read as a streaming config.
function getPartialStringStreamingConfig(
  toolName: string | undefined
): IncompleteStringValueOptions | undefined {
  return toolName !== undefined &&
    Object.hasOwn(TOOL_PARTIAL_STRING_STREAMING_CONFIG, toolName)
    ? TOOL_PARTIAL_STRING_STREAMING_CONFIG[toolName]
    : undefined;
}

const MAX_CAPPED_PARTIAL_INPUT_PARSE_LENGTH = 32_768;

const PLAN_KEY_LITERAL = '"plan"';

enum TitleHintPhase {
  SeekingPlan,
  ReadingPlan,
  Done,
}

/**
 * Progress of the ExitSpecMode title hint over the streamed input: the first
 * non-empty line of a partial `"plan":"..."` JSON value, so the header can
 * show a title while `plan` streams in before `title`. The value decodes
 * through `readStringContent`, as the plan draft does.
 */
interface TitleHintScan {
  /** Characters of `"plan"` matched so far; 6 awaits the colon, 7 the opening quote. */
  matched: number;
  sawWhitespaceAfterKey: boolean;
  phase: TitleHintPhase;
  /** Plan text held back until its escape or surrogate pair is whole. */
  undecoded: string;
  hint: string;
  /** Length of `hint` through its last non-whitespace character. */
  significantLength: number;
  /** The `significantLength` `cleanedHint` was computed for. */
  cleanedForLength: number;
  cleanedHint: string | undefined;
}

function createTitleHintScan(): TitleHintScan {
  return {
    matched: 0,
    sawWhitespaceAfterKey: false,
    phase: TitleHintPhase.SeekingPlan,
    undecoded: '',
    hint: '',
    significantLength: 0,
    cleanedForLength: 0,
    cleanedHint: undefined,
  };
}

// Finds the first match of /"plan"\s*:\s*"/, one character at a time.
function matchPlanKey(scan: TitleHintScan, char: string): void {
  const { matched } = scan;
  if (matched < PLAN_KEY_LITERAL.length) {
    if (char === PLAN_KEY_LITERAL[matched]) {
      scan.matched = matched + 1;
      scan.sawWhitespaceAfterKey = false;
      return;
    }
  } else if (matched === PLAN_KEY_LITERAL.length) {
    if (/\s/.test(char)) {
      scan.sawWhitespaceAfterKey = true;
      return;
    }
    if (char === ':') {
      scan.matched = matched + 1;
      return;
    }
    // The key's closing quote can open another `"plan"`.
    if (!scan.sawWhitespaceAfterKey && char === 'p') {
      scan.matched = 2;
      return;
    }
  } else {
    if (/\s/.test(char)) return;
    if (char === '"') {
      scan.phase = TitleHintPhase.ReadingPlan;
      return;
    }
  }
  scan.matched = char === '"' ? 1 : 0;
  scan.sawWhitespaceAfterKey = false;
}

// Appends decoded plan text up to the end of its first non-empty line.
function pushHintText(scan: TitleHintScan, decoded: string): void {
  let text = scan.hint ? decoded : decoded.trimStart();
  const lineEnd = text.search(/[\n\r]/);
  if (lineEnd !== -1) {
    text = text.slice(0, lineEnd);
    scan.phase = TitleHintPhase.Done;
  }
  const significant = text.trimEnd().length;
  if (significant > 0) scan.significantLength = scan.hint.length + significant;
  scan.hint += text;
}

function pushTitleHint(scan: TitleHintScan, text: string): void {
  let start = 0;
  while (scan.phase === TitleHintPhase.SeekingPlan && start < text.length) {
    matchPlanKey(scan, text.charAt(start));
    start++;
  }
  if (scan.phase !== TitleHintPhase.ReadingPlan) return;
  const raw = scan.undecoded + text.slice(start);
  const read = readStringContent(raw, 0, raw.length, '');
  scan.undecoded = raw.slice(read.endPos);
  if (read.status !== StringReadStatus.NeedsMore) {
    scan.phase = TitleHintPhase.Done;
  }
  pushHintText(scan, read.value);
}

function readTitleHint(scan: TitleHintScan): string | undefined {
  if (scan.phase === TitleHintPhase.SeekingPlan) return undefined;
  // Cleaning starts with a trim, so trailing whitespace changes nothing.
  if (scan.significantLength !== scan.cleanedForLength) {
    scan.cleanedForLength = scan.significantLength;
    // Strip markdown wrappers to match ExitSpecModeTool.getPlanTitle output.
    const cleaned = scan.hint
      .trim()
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[-*]\s+/, '')
      .replace(/^(?:plan|specification|spec)\s*:\s*/i, '')
      .replace(/^\*\*(.+)\*\*$/, '$1')
      .replace(/^__(.+)__$/, '$1')
      .replace(/^`(.+)`$/, '$1')
      .trim();
    scan.cleanedHint = cleaned.length > 0 ? cleaned : undefined;
  }
  return scan.cleanedHint;
}

// Display-only fallback: only applied before either `title` or `plan`
// surface from the real parse. Emitted under a dedicated `titleHint` key
// (never `title`) so the merged tool input is not misread as a completed
// proposal with the synthetic hint frozen as its real title.
function withTitleHint(
  data: Record<string, unknown>,
  titleHint: string | undefined
): Record<string, unknown> {
  return titleHint ? { ...data, titleHint } : data;
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const LEFT_BRACKET = 0x5b;
const RIGHT_BRACKET = 0x5d;
const LEFT_BRACE = 0x7b;
const RIGHT_BRACE = 0x7d;

/** Whitespace JSON accepts; the rest of the `trim` set makes a closed object invalid. */
function isJsonWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

enum StringLexState {
  OutsideString,
  InString,
  AfterBackslash,
}

const CAPPED_PARSE_KEY = 'capped';
const CLOSED_PARSE_KEY: readonly unknown[] = ['closed'];

/**
 * Parses one streamed tool call's arguments as they arrive. Each `append`
 * returns what a single `append` of the whole accumulated input to a fresh
 * stream returns, at a cost proportional to the appended text and the
 * unfinished token rather than to the buffer.
 *
 * The accumulated input is a rope of every delta so far, and indexing,
 * slicing, trimming, or matching it flattens it in time proportional to its
 * length. This class therefore reads only `delta`, and touches the buffer for
 * the one `JSON.parse` when the object closes, the one slice of a capped
 * stretch, and the whole-buffer parse of inputs the scanner does not cover.
 */
export class ToolInputStream {
  readonly toolName: string;

  /** The accumulated input as of the latest `append`. */
  input = '';

  private latestResult: OptimisticParseResult | undefined;

  private readonly config: IncompleteStringValueOptions | undefined;

  private readonly scanner: ObjectEntryScanner;

  private readonly titleHint: TitleHintScan | undefined;

  // The first and the last two non-whitespace characters, with the backslash
  // run preceding each: what trim-based checks over the buffer would read.
  private firstIndex = -1;

  private firstCode = 0;

  private lastIndex = -1;

  private lastCode = 0;

  private lastBackslashes = 0;

  private previousIndex = -1;

  private previousCode = 0;

  private previousBackslashes = 0;

  private backslashRun = 0;

  // String-aware bracket depth over the top-level object.
  private depth = 0;

  private lexState = StringLexState.OutsideString;

  private topLevelCloseIndex = -1;

  // Once the closed object failed `JSON.parse`, no whitespace can make it
  // valid, so the parse is not retried for this close.
  private closedParseFailed = false;

  // The latest result, returned again while nothing it reads changed. Only
  // one is kept: a consumer may mutate what it received, so an object is
  // never handed out again after a different one was.
  private reusable:
    | { key: readonly unknown[]; result: OptimisticParseResult }
    | undefined;

  // How the emitter checked the latest result: the signature recorded for
  // the index at that moment, and whether a consumer received the object.
  private check:
    | { signature: string | undefined; delivered: boolean }
    | undefined;

  constructor(toolName: string) {
    this.toolName = toolName;
    this.config = getPartialStringStreamingConfig(toolName);
    this.scanner = new ObjectEntryScanner(this.config ?? {});
    this.titleHint =
      toolName === TOOL_LLM_ID_EXIT_SPEC_MODE
        ? createTitleHintScan()
        : undefined;
  }

  /** Result of the latest `append`; the same object as before when nothing it reads changed. */
  get result(): OptimisticParseResult | undefined {
    return this.latestResult;
  }

  append(delta: string, input: string): OptimisticParseResult {
    this.feed(delta, input);
    const result = this.evaluate(input);
    if (result !== this.latestResult) this.check = undefined;
    this.latestResult = result;
    return result;
  }

  /**
   * Accumulates text without evaluating a result, for text whose own result
   * is never read: evaluating it could throw where the whole-buffer parse of
   * a later input would not.
   */
  feed(delta: string, input: string): void {
    const offset = this.input.length;
    this.input = input;
    for (let i = 0; i < delta.length; i++) {
      this.track(offset + i, delta.charCodeAt(i));
    }
    if (this.titleHint) pushTitleHint(this.titleHint, delta);
    if (this.firstCode === LEFT_BRACE) {
      const contentStart = this.firstIndex + 1;
      this.scanner.append(
        offset >= contentStart ? delta : delta.slice(contentStart - offset)
      );
    }
  }

  /**
   * Records that the emitter checked the latest result while `signature` was
   * recorded for this index, and whether it delivered the object to a
   * consumer.
   */
  recordCheck(signature: string | undefined, delivered: boolean): void {
    this.check = { signature, delivered };
  }

  /**
   * Whether the emitter checked the latest result and `signature` is still
   * what was recorded then, so returning that result again changes nothing.
   */
  wasCheckedWith(signature: string | undefined): boolean {
    return this.check !== undefined && this.check.signature === signature;
  }

  /** Whether a consumer received the latest result and may have mutated it. */
  wasDelivered(): boolean {
    return this.check?.delivered === true;
  }

  /** Makes the next `append` build a fresh result object. */
  discardReusableResult(): void {
    this.reusable = undefined;
  }

  private evaluate(input: string): OptimisticParseResult {
    if (this.firstIndex === -1) {
      return { data: {}, isComplete: false };
    }
    // Allow-listed partial strings past the cap parse a fixed prefix, skipping
    // the complete parse that is bound to fail, until a closing string value
    // can make the whole input valid JSON.
    if (
      this.config?.maxIncompleteStringValueLength !== undefined &&
      input.length > MAX_CAPPED_PARTIAL_INPUT_PARSE_LENGTH &&
      !this.endsWithClosedStringValue()
    ) {
      const key = [
        CAPPED_PARSE_KEY,
        this.titleHint && readTitleHint(this.titleHint),
      ];
      return (
        this.reused(key) ??
        this.remember(
          key,
          this.parseText(
            input.slice(0, MAX_CAPPED_PARTIAL_INPUT_PARSE_LENGTH),
            true
          )
        )
      );
    }
    if (this.firstCode !== LEFT_BRACE) {
      return this.parseText(input, false);
    }

    if (this.topLevelCloseIndex === this.lastIndex && !this.closedParseFailed) {
      const reused = this.reused(CLOSED_PARSE_KEY);
      if (reused) return reused;
      const result = parseCompleteJson(input);
      if (result) {
        result.data = withTitleHint(result.data, this.titleHintFor(result));
        return this.remember(CLOSED_PARSE_KEY, result);
      }
      this.closedParseFailed = true;
    }

    const endsWithBrace = this.lastCode === RIGHT_BRACE;
    const contentEnd =
      (endsWithBrace ? this.previousIndex : this.lastIndex) - this.firstIndex;
    const pending = this.scanner.scan(contentEnd);
    const pendingValue =
      typeof pending?.value === 'string'
        ? pending.value.length
        : pending?.value;
    const titleHint =
      this.titleHint &&
      !this.scanner.committedKeys.has('title') &&
      !this.scanner.committedKeys.has('plan') &&
      pending?.key !== 'title' &&
      pending?.key !== 'plan'
        ? readTitleHint(this.titleHint)
        : undefined;
    const key = [
      this.scanner.version,
      endsWithBrace,
      titleHint,
      pending?.key,
      pendingValue,
    ];
    return (
      this.reused(key) ??
      this.remember(key, {
        data: withTitleHint(this.scanner.collect(pending), titleHint),
        isComplete: endsWithBrace,
      })
    );
  }

  /** Parses `text` in one pass: a whole input, or the capped prefix of one. */
  private parseText(text: string, capped: boolean): OptimisticParseResult {
    const result = parseOptimisticJson(text, {
      ...this.config,
      attemptCompleteJsonParse: !capped,
    });
    result.data = withTitleHint(result.data, this.titleHintFor(result));
    // A capped parse stops the draft growing until the plan closes, so
    // clients need to know the preview is cut off rather than finished.
    if (capped && EXIT_SPEC_MODE_PLAN_DRAFT_INPUT_KEY in result.data) {
      result.data = {
        ...result.data,
        [EXIT_SPEC_MODE_PLAN_DRAFT_TRUNCATED_INPUT_KEY]: true,
      };
    }
    return result;
  }

  private titleHintFor(result: OptimisticParseResult): string | undefined {
    if (!this.titleHint || 'title' in result.data || 'plan' in result.data) {
      return undefined;
    }
    return readTitleHint(this.titleHint);
  }

  private reused(key: readonly unknown[]): OptimisticParseResult | undefined {
    const reusable = this.reusable;
    return reusable &&
      reusable.key.length === key.length &&
      key.every((part, index) => Object.is(part, reusable.key[index]))
      ? reusable.result
      : undefined;
  }

  private remember(
    key: readonly unknown[],
    result: OptimisticParseResult
  ): OptimisticParseResult {
    this.reusable = { key, result };
    return result;
  }

  private track(index: number, code: number): void {
    if (!isWhitespaceCode(code)) {
      if (this.firstIndex === -1) {
        this.firstIndex = index;
        this.firstCode = code;
      }
      this.previousIndex = this.lastIndex;
      this.previousCode = this.lastCode;
      this.previousBackslashes = this.lastBackslashes;
      this.lastIndex = index;
      this.lastCode = code;
      this.lastBackslashes = this.backslashRun;
    } else if (this.topLevelCloseIndex !== -1 && !isJsonWhitespaceCode(code)) {
      this.closedParseFailed = true;
    }
    this.backslashRun = code === BACKSLASH ? this.backslashRun + 1 : 0;

    if (this.topLevelCloseIndex !== -1 || this.firstCode !== LEFT_BRACE) {
      return;
    }
    switch (this.lexState) {
      case StringLexState.OutsideString:
        if (code === QUOTE) {
          this.lexState = StringLexState.InString;
        } else if (code === LEFT_BRACE || code === LEFT_BRACKET) {
          this.depth++;
        } else if (code === RIGHT_BRACE || code === RIGHT_BRACKET) {
          this.depth--;
          if (this.depth === 0) this.topLevelCloseIndex = index;
        }
        break;
      case StringLexState.InString:
        if (code === BACKSLASH) this.lexState = StringLexState.AfterBackslash;
        else if (code === QUOTE) this.lexState = StringLexState.OutsideString;
        break;
      case StringLexState.AfterBackslash:
        this.lexState = StringLexState.InString;
        break;
      default:
        assertNever(this.lexState);
    }
  }

  private endsWithClosedStringValue(): boolean {
    return (
      this.lastCode === RIGHT_BRACE &&
      this.previousCode === QUOTE &&
      this.previousBackslashes % 2 === 0
    );
  }
}

/**
 * Call onToolInputDelta only when the parsed data has actually changed since
 * the last emission. Growing partial strings use their length in the retained
 * signature so dedupe state stays bounded as large tool inputs stream; a
 * buffer replaced rather than appended to clears that signature first
 * (`replaceToolInputBuffer` in chunk-processing.ts).
 */
export function emitToolInputDeltaIfChanged(params: {
  state: StreamingState;
  index: number;
  toolId: string;
  toolName?: string;
  /** Keys whose string values only grow; defaults to the tool's partial-string keys. */
  partialStringValueKeys?: readonly string[];
  data: Record<string, unknown>;
  callbacks: StreamingCallbacks;
}): void {
  const { state, index, toolId, toolName, data, callbacks } = params;
  const partialStringConfig = getPartialStringStreamingConfig(toolName);
  const partialStringValueKeys =
    params.partialStringValueKeys ??
    (partialStringConfig
      ? [
          ...(partialStringConfig.includeIncompleteStringValueKeys ?? []),
          ...Object.values(
            partialStringConfig.incompleteStringValueKeyAliases ?? {}
          ),
        ]
      : undefined);
  const signature = JSON.stringify(
    partialStringValueKeys
      ? Object.fromEntries(
          Object.entries(data).map(([key, value]) => [
            key,
            partialStringValueKeys.includes(key) && typeof value === 'string'
              ? { streamedStringLength: value.length }
              : value,
          ])
        )
      : data
  );
  if (!state.lastEmittedToolInputSignatures) {
    state.lastEmittedToolInputSignatures = {};
  }
  if (state.lastEmittedToolInputSignatures[index] === signature) {
    return;
  }
  state.lastEmittedToolInputSignatures[index] = signature;
  callbacks.onToolInputDelta?.(toolId, data);
}

/**
 * Parses the input streamed so far for one tool call through its
 * `ToolInputStream` and emits the parse through `emitToolInputDeltaIfChanged`.
 * The stream is rebuilt when the stored buffer was replaced instead of
 * appended to. A chunk that changes nothing the result reads skips the
 * emitter, and with it the signature over the whole payload, only when the
 * emitter checked that same result object and its recorded signature for the
 * index has not changed since; otherwise the stream builds a fresh object
 * when a consumer received the previous one, because it may have mutated it.
 */
export function emitStreamedToolInputDelta(params: {
  state: StreamingState;
  index: number;
  toolName: string;
  /** The id to emit under; `undefined` parses without emitting. */
  toolId: string | undefined;
  /** The buffer before this chunk, as the caller stored it. */
  previous: string;
  delta: string;
  /** The buffer after this chunk, as the caller stored it. */
  input: string;
  callbacks: StreamingCallbacks;
  /** Whether a parse with no keys is emitted or gated out. */
  emitEmptyInput: boolean;
}): void {
  const {
    state,
    index,
    toolName,
    toolId,
    previous,
    delta,
    input,
    callbacks,
    emitEmptyInput,
  } = params;
  state.toolInputStreams ??= {};
  let stream = state.toolInputStreams[index];
  if (!stream || stream.toolName !== toolName || stream.input !== previous) {
    stream = new ToolInputStream(toolName);
    stream.feed(previous, previous);
    state.toolInputStreams[index] = stream;
  }

  const signature = state.lastEmittedToolInputSignatures?.[index];
  const skippable = stream.wasCheckedWith(signature);
  // Only an object a consumer received may have been mutated; any other can
  // go to the emitter again.
  if (!skippable && stream.wasDelivered()) stream.discardReusableResult();
  const checkedResult = stream.result;
  const result = stream.append(delta, input);
  if (skippable && result === checkedResult) return;
  if (toolId === undefined) return;

  if (!emitEmptyInput && Object.keys(result.data).length === 0) {
    stream.recordCheck(signature, false);
    return;
  }
  // The check is recorded at delivery, before consumer code runs: a consumer
  // may re-enter the emitter for this index, and the stream must remember
  // the signature its own result was checked against, not the nested one.
  let delivered = false;
  emitToolInputDeltaIfChanged({
    state,
    index,
    toolId,
    toolName,
    data: result.data,
    callbacks: {
      ...callbacks,
      onToolInputDelta: (deliveredToolId, data) => {
        delivered = true;
        stream.recordCheck(state.lastEmittedToolInputSignatures?.[index], true);
        callbacks.onToolInputDelta?.(deliveredToolId, data);
      },
    },
  });
  if (!delivered) {
    stream.recordCheck(state.lastEmittedToolInputSignatures?.[index], false);
  }
}
