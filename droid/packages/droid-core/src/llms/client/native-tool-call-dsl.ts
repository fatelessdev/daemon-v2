/**
 * Some OpenAI-compatible (Chat Completions) models — served through the
 * generic-chat-completion-api / vLLM "native function-calling" path — sometimes
 * emit their native tool-call envelope as plain assistant `delta.content` text
 * instead of structured `delta.tool_calls`. When that happens the
 * chat-completions chunk processor would otherwise treat the whole envelope as
 * visible assistant text: the tool never executes, the markers are
 * rendered/persisted, and the agent loop stalls until the user manually prompts.
 *
 * Four envelope dialects are recognized:
 *
 * 1. Kimi K2.x / Moonshot tokenizer DSL (CL-564):
 *
 *    <|tool_calls_section_begin|>
 *      <|tool_call_begin|>functions.Read:0<|tool_call_argument_begin|>{"file_path":"x"}<|tool_call_end|>
 *      <|tool_call_begin|>functions.Grep:1<|tool_call_argument_begin|>{...}<|tool_call_end|>
 *    <|tool_calls_section_end|>
 *
 * 2. Hermes / Qwen3-Coder XML form (CL-680) — NVIDIA Nemotron 3 is served with
 *    vLLM `--tool-call-parser qwen3_coder`, and when that parser is missing /
 *    misconfigured or the completion is truncated, the raw envelope leaks as
 *    text:
 *
 *    <tool_call>
 *    <function=Execute>
 *    <parameter=command>
 *    ls -la
 *    </parameter>
 *    </function>
 *    </tool_call>
 *
 *    An inline-JSON variant `<function=Name>{"k":"v"}</function>` is tolerated.
 *
 * 3. Claude-style raw invocation XML, limited to the exact AskUser wrapper:
 *
 *    <invoke name="AskUser">
 *    <parameter name="questionnaire">
 *    ...
 *    </parameter>
 *    </invoke>
 *
 *    `<invoke name="...">` is ordinary text that also appears in quoted docs
 *    and files, so other tool names stay visible instead of executing. Only
 *    closed invocations are recovered: the opener alone also shows up in
 *    prose, and would otherwise swallow the rest of the message.
 *
 * 4. GLM (Zhipu) key/value form, which reuses the Hermes `<tool_call>` wrapper
 *    with a bare tool name and `<arg_key>`/`<arg_value>` pairs. Non-string
 *    values are written as JSON:
 *
 *    <tool_call>Read
 *    <arg_key>file_path</arg_key>
 *    <arg_value>/etc/hosts</arg_value>
 *    </tool_call>
 *
 *    Only complete sections are recovered, so a truncated call stays visible.
 *
 * The native Anthropic stream processor also recovers dialect 3, since Claude
 * can write the invocation as text there too.
 *
 * This module recognizes any envelope in streamed text so the chunk
 * processor can recover the structured tool calls and keep the markers out of
 * visible/persisted text. The matchers cover the whole class (the
 * section/call/argument delimiters), not just the literal tokens from one
 * report, and, except where noted, tolerate truncated or argument-less calls.
 * Both stream processors decide what to run and show through
 * {@link decideNativeToolCallRecovery}.
 */

import { TOOL_LLM_ID_ASK_USER } from '@factory/droid-sdk-core/protocol/tools';

import { LanguageModelFinishReason } from '../../streaming/enums';

import type {
  NativeToolCallParseResult,
  NativeToolCallRecovery,
  ParsedNativeToolCall,
} from './types';

// Kimi / Moonshot tokenizer DSL (CL-564).
const TOOL_CALLS_SECTION_BEGIN = '<|tool_calls_section_begin|>';
const TOOL_CALLS_SECTION_END = '<|tool_calls_section_end|>';
const TOOL_CALL_BEGIN = '<|tool_call_begin|>';
const TOOL_CALL_ARGUMENT_BEGIN = '<|tool_call_argument_begin|>';
const TOOL_CALL_END = '<|tool_call_end|>';

// Hermes / Qwen3-Coder XML function-call form (CL-680).
const HERMES_TOOL_CALL_OPEN = '<tool_call>';
const HERMES_FUNCTION_OPEN = '<function=';

// Claude raw invocation XML, recognized only for AskUser.
const CLAUDE_ASK_USER_INVOKE_OPEN = '<invoke name="AskUser">';

/**
 * Markers that open a recognized native tool-call envelope. The streaming
 * splitter buffers from the earliest occurrence of any of these and withholds
 * trailing partial prefixes so a marker split across SSE chunks is never
 * surfaced as visible text.
 */
const SECTION_OPENERS: readonly string[] = [
  TOOL_CALLS_SECTION_BEGIN,
  HERMES_TOOL_CALL_OPEN,
  HERMES_FUNCTION_OPEN,
  CLAUDE_ASK_USER_INVOKE_OPEN,
];

/** A streamed delta split into what may be shown now and what stays withheld. */
type WithheldTextSplit = { visible: string; buffered: string };

/**
 * Openers to scan for, together with the longest one's length. A withheld partial
 * prefix is always shorter than the longest opener, so {@link appendToWithheld}'s
 * guard is sound only for the list its length was derived from; deriving it here
 * keeps the pair from drifting apart.
 */
type OpenerSet = { openers: readonly string[]; longestOpener: number };

function toOpenerSet(openers: readonly string[]): OpenerSet {
  return {
    openers,
    longestOpener: Math.max(...openers.map((opener) => opener.length)),
  };
}

const SECTION_OPENER_SET = toOpenerSet(SECTION_OPENERS);
const CLAUDE_ASK_USER_OPENER_SET = toOpenerSet([CLAUDE_ASK_USER_INVOKE_OPEN]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Derive the tool name from a native call id such as `functions.Read:0`,
 * `functions.linear___search:2`, or a bare `Read`. The `functions.` namespace
 * prefix and the trailing positional `:<index>` suffix are both stripped.
 */
function extractToolName(nativeCallId: string): string | undefined {
  const name = nativeCallId
    .trim()
    .replace(/^functions\./, '')
    .replace(/:\d+\s*$/, '')
    .trim();
  return name || undefined;
}

/**
 * Longest suffix of `buffer` that is a proper prefix of `marker`. Used while
 * streaming so a marker split across SSE chunks (for example a chunk ending in
 * `<|tool_calls_secti`) is never surfaced as visible text before we can tell
 * whether it completes into a real section.
 */
function trailingMarkerPrefixLength(buffer: string, marker: string): number {
  const max = Math.min(buffer.length, marker.length - 1);
  for (let len = max; len > 0; len -= 1) {
    if (buffer.endsWith(marker.slice(0, len))) return len;
  }
  return 0;
}

function splitVisibleFromOpeners(
  buffer: string,
  openers: readonly string[]
): WithheldTextSplit {
  let sectionIndex = -1;
  for (const opener of openers) {
    const index = buffer.indexOf(opener);
    if (index !== -1 && (sectionIndex === -1 || index < sectionIndex)) {
      sectionIndex = index;
    }
  }
  if (sectionIndex !== -1) {
    return {
      visible: buffer.slice(0, sectionIndex),
      buffered: buffer.slice(sectionIndex),
    };
  }
  let held = 0;
  for (const opener of openers) {
    held = Math.max(held, trailingMarkerPrefixLength(buffer, opener));
  }
  if (held === 0) return { visible: buffer, buffered: '' };
  return {
    visible: buffer.slice(0, buffer.length - held),
    buffered: buffer.slice(buffer.length - held),
  };
}

/**
 * A withheld partial prefix is always shorter than the longest opener, so
 * withheld text at least that long starts with an opener and stays withheld
 * whole. Append without scanning it: on Bun the opener scans (`indexOf`,
 * `startsWith`) over the concatenation flatten the rope into a full copy.
 */
function appendToWithheld(
  withheld: string,
  text: string,
  { openers, longestOpener }: OpenerSet
): WithheldTextSplit {
  if (withheld.length >= longestOpener) {
    return { visible: '', buffered: withheld + text };
  }
  return splitVisibleFromOpeners(withheld + text, openers);
}

/**
 * Split withheld text plus a streamed delta into the portion that is safe to
 * surface as visible assistant text now, and the portion that must stay
 * buffered because it is — or might still become — a native tool-call
 * envelope.
 *
 * `withheld` must be this function's previous `buffered` result for the same
 * stream (`''` to start); an arbitrary long string would be withheld whole
 * without a scan.
 *
 * Once an opener marker is present, everything from it onward stays buffered for
 * {@link parseNativeToolCallsFromText} to handle at finalization.
 */
export function splitVisibleFromNativeToolCallText(
  withheld: string,
  text: string
): WithheldTextSplit {
  return appendToWithheld(withheld, text, SECTION_OPENER_SET);
}

/**
 * Like {@link splitVisibleFromNativeToolCallText}, but withholds only the
 * Claude AskUser invocation wrapper. Native Anthropic streams never carry the
 * Kimi or Hermes envelopes, and Claude prose may legitimately contain them.
 *
 * `withheld` must be this function's previous `buffered` result for the same
 * stream (`''` to start); an arbitrary long string would be withheld whole
 * without a scan.
 */
export function splitVisibleFromClaudeAskUserText(
  withheld: string,
  text: string
): WithheldTextSplit {
  return appendToWithheld(withheld, text, CLAUDE_ASK_USER_OPENER_SET);
}

/** Remove every recognized Kimi tool-call section (complete or truncated). */
function stripKimiToolCallSections(text: string): string {
  const completeSection = new RegExp(
    `${escapeRegExp(TOOL_CALLS_SECTION_BEGIN)}[\\s\\S]*?${escapeRegExp(
      TOOL_CALLS_SECTION_END
    )}`,
    'g'
  );
  const truncatedSection = new RegExp(
    `${escapeRegExp(TOOL_CALLS_SECTION_BEGIN)}[\\s\\S]*$`
  );
  return text.replace(completeSection, '').replace(truncatedSection, '');
}

function parseKimiNativeToolCalls(text: string): NativeToolCallParseResult {
  const sectionRegExp = new RegExp(
    `${escapeRegExp(TOOL_CALLS_SECTION_BEGIN)}([\\s\\S]*?)(?:${escapeRegExp(
      TOOL_CALLS_SECTION_END
    )}|$)`,
    'g'
  );
  const callRegExp = new RegExp(
    `${escapeRegExp(TOOL_CALL_BEGIN)}([\\s\\S]*?)${escapeRegExp(
      TOOL_CALL_ARGUMENT_BEGIN
    )}([\\s\\S]*?)(?=${escapeRegExp(TOOL_CALL_END)}|${escapeRegExp(
      TOOL_CALL_BEGIN
    )}|${escapeRegExp(TOOL_CALLS_SECTION_END)}|$)`,
    'g'
  );

  const toolCalls: ParsedNativeToolCall[] = [];
  for (
    let sectionMatch = sectionRegExp.exec(text);
    sectionMatch !== null;
    sectionMatch = sectionRegExp.exec(text)
  ) {
    const [, sectionBody] = sectionMatch;
    if (sectionBody === undefined) continue;
    callRegExp.lastIndex = 0;
    for (
      let callMatch = callRegExp.exec(sectionBody);
      callMatch !== null;
      callMatch = callRegExp.exec(sectionBody)
    ) {
      const [, rawCallId, rawArguments] = callMatch;
      if (rawCallId === undefined || rawArguments === undefined) continue;
      const name = extractToolName(rawCallId);
      if (!name) continue;
      toolCalls.push({
        name,
        argumentsJson: rawArguments.trim(),
      });
    }
  }

  return { toolCalls, cleanedText: stripKimiToolCallSections(text) };
}

/**
 * Strip the single leading and trailing newline that qwen3_coder uses to
 * delimit a `<parameter=...>` value, while preserving the value's own internal
 * whitespace (so multi-line file contents, patches, etc. are kept verbatim).
 */
function stripParameterEdgeNewlines(value: string): string {
  return value.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
}

/**
 * Best-effort value typing for `<parameter=...>` blocks. qwen3_coder emits raw,
 * unquoted values and relies on the tool's JSON schema for typing, which this
 * module does not resolve; instead a value is accepted as JSON only when it
 * parses to a non-string (number/boolean/null/array/object) and is otherwise
 * kept as a string. Normal string params (paths, commands, prose, code) don't
 * parse as JSON literals so they stay strings, while numeric/boolean/structured
 * params recover their real type.
 */
function coerceParameterValue(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      if (error instanceof SyntaxError) return value;
      throw error;
    }
    if (typeof parsed !== 'string') return parsed;
  }
  return value;
}

/** Build a JSON arguments string from the body of a `<function=...>` block. */
function buildHermesArgumentsJson(functionBody: string): string {
  const paramRegExp =
    /<parameter=([^>]+)>([\s\S]*?)(?:<\/parameter>|(?=<parameter=)|<\/function>|$)/g;
  const args: Record<string, unknown> = {};
  let matchedParameter = false;
  for (
    let paramMatch = paramRegExp.exec(functionBody);
    paramMatch !== null;
    paramMatch = paramRegExp.exec(functionBody)
  ) {
    const [, rawKey, rawValue] = paramMatch;
    if (rawKey === undefined || rawValue === undefined) continue;
    const key = rawKey.trim();
    if (!key) continue;
    matchedParameter = true;
    args[key] = coerceParameterValue(stripParameterEdgeNewlines(rawValue));
  }
  if (matchedParameter) return JSON.stringify(args);

  // Inline-JSON variant: `<function=Name>{"k":"v"}</function>`.
  const inline = functionBody.trim();
  if (inline.startsWith('{')) return inline;
  return '{}';
}

function parseHermesFunctionCallsFromSection(
  sectionBody: string
): ParsedNativeToolCall[] {
  const functionRegExp = /<function=([^>]*)>([\s\S]*?)(?:<\/function>|$)/g;
  const toolCalls: ParsedNativeToolCall[] = [];
  for (
    let functionMatch = functionRegExp.exec(sectionBody);
    functionMatch !== null;
    functionMatch = functionRegExp.exec(sectionBody)
  ) {
    const [, functionName, functionBody] = functionMatch;
    if (functionName === undefined || functionBody === undefined) continue;
    const rawName = functionName.trim();
    const name = extractToolName(rawName);
    if (!name) continue;
    toolCalls.push({
      name,
      argumentsJson: buildHermesArgumentsJson(functionBody),
    });
  }
  return toolCalls;
}

// Keys and values cannot span their closing tag, so a body that fails to match
// is rejected in linear time instead of backtracking across pairs.
const GLM_TOOL_CALL_BODY_REGEXP =
  /^\s*([A-Za-z_][\w.-]*)\s*((?:<arg_key>(?:(?!<\/arg_key>)[\s\S])*<\/arg_key>\s*<arg_value>(?:(?!<\/arg_value>)[\s\S])*<\/arg_value>\s*)*)$/;

/**
 * Parse the body of a closed GLM `<tool_call>` section. The body must be a
 * bare tool name followed only by complete key/value pairs; anything else
 * (JSON, prose) is not treated as a call.
 */
function parseGlmToolCallSection(
  sectionBody: string
): ParsedNativeToolCall | undefined {
  const bodyMatch = GLM_TOOL_CALL_BODY_REGEXP.exec(sectionBody);
  if (!bodyMatch) return undefined;
  const [, rawName, rawPairs] = bodyMatch;
  if (rawName === undefined || rawPairs === undefined) return undefined;
  const name = extractToolName(rawName);
  if (!name) return undefined;

  const pairRegExp =
    /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g;
  const args: Record<string, unknown> = {};
  for (
    let pairMatch = pairRegExp.exec(rawPairs);
    pairMatch !== null;
    pairMatch = pairRegExp.exec(rawPairs)
  ) {
    const [, rawKey, rawValue] = pairMatch;
    if (rawKey === undefined || rawValue === undefined) continue;
    const key = rawKey.trim();
    if (!key) return undefined;
    args[key] = coerceParameterValue(rawValue);
  }

  return {
    name,
    argumentsJson: JSON.stringify(args),
  };
}

function stripRanges(text: string, ranges: Array<[number, number]>): string {
  let cleanedText = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    cleanedText += text.slice(cursor, start);
    cursor = end;
  }
  return cleanedText + text.slice(cursor);
}

function parseHermesFunctionCalls(text: string): NativeToolCallParseResult {
  const sectionRegExp = /<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g;
  const toolCalls: ParsedNativeToolCall[] = [];
  const matchedSectionRanges: Array<[number, number]> = [];
  for (
    let sectionMatch = sectionRegExp.exec(text);
    sectionMatch !== null;
    sectionMatch = sectionRegExp.exec(text)
  ) {
    const [, sectionBody] = sectionMatch;
    if (sectionBody === undefined) continue;
    const sectionToolCalls = parseHermesFunctionCallsFromSection(sectionBody);
    if (sectionToolCalls.length === 0) continue;
    toolCalls.push(...sectionToolCalls);
    matchedSectionRanges.push([sectionMatch.index, sectionRegExp.lastIndex]);
  }

  // Bare `<function=` text is left untouched. Only the qwen3_coder
  // `<tool_call>...</tool_call>` envelope is executable.
  if (toolCalls.length === 0) return { toolCalls: [], cleanedText: text };

  return { toolCalls, cleanedText: stripRanges(text, matchedSectionRanges) };
}

function parseGlmToolCalls(text: string): NativeToolCallParseResult {
  const sectionRegExp = /<tool_call>([\s\S]*?)<\/tool_call>/g;
  const toolCalls: ParsedNativeToolCall[] = [];
  const matchedSectionRanges: Array<[number, number]> = [];
  for (
    let sectionMatch = sectionRegExp.exec(text);
    sectionMatch !== null;
    sectionMatch = sectionRegExp.exec(text)
  ) {
    const [, sectionBody] = sectionMatch;
    if (sectionBody === undefined) continue;
    const toolCall = parseGlmToolCallSection(sectionBody);
    if (!toolCall) continue;
    toolCalls.push(toolCall);
    matchedSectionRanges.push([sectionMatch.index, sectionRegExp.lastIndex]);
  }

  if (toolCalls.length === 0) return { toolCalls: [], cleanedText: text };
  return { toolCalls, cleanedText: stripRanges(text, matchedSectionRanges) };
}

/**
 * AskUser's `questionnaire` is a string that may look like a JSON literal
 * (for example `1`), so only structured values are parsed as JSON.
 */
function coerceAskUserParameterValue(value: string): unknown {
  const parsed = coerceParameterValue(value);
  return typeof parsed === 'object' && parsed !== null ? parsed : value;
}

function buildClaudeAskUserArgumentsJson(invokeBody: string): string {
  const paramRegExp =
    /<parameter name="([^"]+)">([\s\S]*?)(?:<\/parameter>|(?=<parameter name=)|<\/invoke>|$)/g;
  const args: Record<string, unknown> = {};
  for (
    let paramMatch = paramRegExp.exec(invokeBody);
    paramMatch !== null;
    paramMatch = paramRegExp.exec(invokeBody)
  ) {
    const [, rawKey, rawValue] = paramMatch;
    if (rawKey === undefined || rawValue === undefined) continue;
    const key = rawKey.trim();
    if (!key) continue;
    args[key] = coerceAskUserParameterValue(
      stripParameterEdgeNewlines(rawValue)
    );
  }
  return JSON.stringify(args);
}

export function parseClaudeAskUserInvokeCalls(
  text: string
): NativeToolCallParseResult {
  const invokeRegExp = new RegExp(
    `${escapeRegExp(CLAUDE_ASK_USER_INVOKE_OPEN)}([\\s\\S]*?)</invoke>`,
    'g'
  );
  const toolCalls: ParsedNativeToolCall[] = [];
  const matchedRanges: Array<[number, number]> = [];
  for (
    let invokeMatch = invokeRegExp.exec(text);
    invokeMatch !== null;
    invokeMatch = invokeRegExp.exec(text)
  ) {
    const [, invokeBody] = invokeMatch;
    if (invokeBody === undefined) continue;
    toolCalls.push({
      name: TOOL_LLM_ID_ASK_USER,
      argumentsJson: buildClaudeAskUserArgumentsJson(invokeBody),
    });
    matchedRanges.push([invokeMatch.index, invokeRegExp.lastIndex]);
  }

  if (toolCalls.length === 0) return { toolCalls: [], cleanedText: text };
  return { toolCalls, cleanedText: stripRanges(text, matchedRanges) };
}

/**
 * Parse any native tool-call envelope out of `text`. Returns the structured
 * calls (in document order) plus the text with all marker sections removed.
 */
export function parseNativeToolCallsFromText(
  text: string
): NativeToolCallParseResult {
  const kimiIndex = text.indexOf(TOOL_CALLS_SECTION_BEGIN);
  const hermesIndexes = [
    text.indexOf(HERMES_TOOL_CALL_OPEN),
    text.indexOf(HERMES_FUNCTION_OPEN),
  ].filter((index) => index !== -1);
  const hermesIndex =
    hermesIndexes.length === 0 ? -1 : Math.min(...hermesIndexes);
  const claudeIndex = text.indexOf(CLAUDE_ASK_USER_INVOKE_OPEN);

  if (
    kimiIndex !== -1 &&
    (hermesIndex === -1 || kimiIndex < hermesIndex) &&
    (claudeIndex === -1 || kimiIndex < claudeIndex)
  ) {
    return parseKimiNativeToolCalls(text);
  }
  if (hermesIndex !== -1 && (claudeIndex === -1 || hermesIndex < claudeIndex)) {
    // GLM shares the `<tool_call>` wrapper. Hermes goes first so GLM-looking
    // text inside a Hermes argument (e.g. file content) stays data.
    const hermes = parseHermesFunctionCalls(text);
    return hermes.toolCalls.length > 0 ? hermes : parseGlmToolCalls(text);
  }
  if (claudeIndex !== -1) return parseClaudeAskUserInvokeCalls(text);
  return { toolCalls: [], cleanedText: text };
}

interface DecideNativeToolCallRecoveryOptions {
  /** Withheld text that was parsed. */
  text: string;
  /** Result of parsing `text`, with tool names already resolved. */
  parsed: NativeToolCallParseResult;
  hasStructuredToolCalls: boolean;
  finishReason: LanguageModelFinishReason | undefined;
  allowedToolNames: ReadonlySet<string> | undefined;
}

/**
 * Decide what to show and what to run for text withheld because it held
 * native tool-call markup. Shared by the Chat Completions and native
 * Anthropic stream processors so both treat the same text the same way.
 */
export function decideNativeToolCallRecovery({
  text,
  parsed,
  hasStructuredToolCalls,
  finishReason,
  allowedToolNames,
}: DecideNativeToolCallRecoveryOptions): NativeToolCallRecovery {
  // A structured call means the model already made the real call; the markup
  // is a duplicate of it or narration, so it is hidden rather than run.
  if (parsed.toolCalls.length === 0 || hasStructuredToolCalls) {
    return { toolCalls: [], visibleText: parsed.cleanedText };
  }
  // Recovery would replace ContentFilter with ToolCalls, so the caller would
  // skip its moderation error and run the refused output as a tool call.
  if (finishReason === LanguageModelFinishReason.ContentFilter) {
    return { toolCalls: [], visibleText: text };
  }
  const unexposedToolCall = parsed.toolCalls.find(
    (toolCall) => !allowedToolNames?.has(toolCall.name)
  );
  if (unexposedToolCall) {
    return {
      toolCalls: [],
      visibleText: text,
      unexposedToolName: unexposedToolCall.name,
    };
  }
  return { toolCalls: parsed.toolCalls, visibleText: parsed.cleanedText };
}
