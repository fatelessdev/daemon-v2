import { TOOL_LLM_ID_SCRIPT } from '@factory/droid-sdk-core/protocol/tools';

import {
  isCanonicalScriptRunResultContent,
  isErrorPrefixedToolResultContent,
  isPendingToolResultMarker,
  isScriptLifecycleToolName,
  toolResultText,
} from './contentBlocks';
import { ScriptCallError } from './errors';
import { parseScriptCall } from './scriptCall';

import type {
  ScriptPresentationAdapter,
  ScriptPresentationClassification,
  ScriptPresentationCompletedWrapper,
  ScriptPresentationPendingCallOwnership,
} from './types';
import type { ToolResultBlock } from '@factory/droid-sdk-core/protocol/sessionV2';

// Every streamed delta rescans the program, so the scan reads only this many
// characters; calls written past the bound are not counted.
const SCRIPT_PREVIEW_SOURCE_LIMIT = 32_768;

// These keys resolve to inherited object properties rather than a bound tool,
// so a call through one is not counted.
const INHERITED_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

type ScriptLexicalContext =
  | { kind: 'code'; templateExpressionDepth?: number }
  | { kind: 'single-quote' }
  | { kind: 'double-quote' }
  | { kind: 'template' }
  | { kind: 'line-comment' }
  | { kind: 'block-comment' }
  | { kind: 'regex'; inCharacterClass: boolean };

function isIdentifierStart(character: string | undefined): boolean {
  return character !== undefined && /[A-Za-z_$]/.test(character);
}

function isIdentifierPart(character: string | undefined): boolean {
  return character !== undefined && /[A-Za-z0-9_$]/.test(character);
}

/** The last significant code token, which decides whether `/` opens a regex. */
type ScriptPreviousToken =
  | { kind: 'statement-start' }
  | { kind: 'punctuator'; value: string }
  | { kind: 'word'; value: string; endIndex: number }
  | { kind: 'value' };

const REGEX_PRECEDING_PUNCTUATORS = '([{,:;=!&|?+-*%^~<>';
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const REGEX_PRECEDING_KEYWORDS = new Set([
  'await',
  'case',
  'delete',
  'do',
  'else',
  'in',
  'instanceof',
  'new',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
]);

function isRegexLiteralStart(previous: ScriptPreviousToken): boolean {
  if (previous.kind === 'statement-start') return true;
  if (previous.kind === 'punctuator') {
    return REGEX_PRECEDING_PUNCTUATORS.includes(previous.value);
  }
  if (previous.kind === 'word') {
    return REGEX_PRECEDING_KEYWORDS.has(previous.value);
  }
  return false;
}

/** Mask comments and literal text while preserving executable source offsets. */
function maskScriptNonCode(source: string): string {
  const masked = source.split('');
  const contexts: ScriptLexicalContext[] = [{ kind: 'code' }];
  // Tracked from the raw source so literal tokens such as `"1000" / 2` still
  // read as values, and kept incrementally so scanning stays linear.
  let previous: ScriptPreviousToken = { kind: 'statement-start' };
  // Whether each open paren follows `if`/`while`/`for`/`with`, after whose
  // closing paren a `/` starts a regex rather than a division.
  const controlParens: boolean[] = [];
  const mask = (index: number) => {
    if (masked[index] !== '\n' && masked[index] !== '\r') masked[index] = ' ';
  };

  for (let index = 0; index < source.length; index++) {
    const context = contexts.at(-1);
    if (!context) break;
    const character = source[index] ?? '';
    const next = source[index + 1];

    if (context.kind === 'line-comment') {
      mask(index);
      if (character === '\n' || character === '\r') contexts.pop();
      continue;
    }
    if (context.kind === 'block-comment') {
      mask(index);
      if (character === '*' && next === '/') {
        mask(index + 1);
        index++;
        contexts.pop();
      }
      continue;
    }
    if (context.kind === 'single-quote' || context.kind === 'double-quote') {
      mask(index);
      if (character === '\\') {
        mask(index + 1);
        index++;
      } else if (
        (context.kind === 'single-quote' && character === "'") ||
        (context.kind === 'double-quote' && character === '"')
      ) {
        contexts.pop();
        previous = { kind: 'value' };
      }
      continue;
    }
    if (context.kind === 'template') {
      mask(index);
      if (character === '\\') {
        mask(index + 1);
        index++;
      } else if (character === '`') {
        contexts.pop();
        previous = { kind: 'value' };
      } else if (character === '$' && next === '{') {
        mask(index + 1);
        index++;
        contexts.push({ kind: 'code', templateExpressionDepth: 0 });
        previous = { kind: 'punctuator', value: '{' };
      }
      continue;
    }
    if (context.kind === 'regex') {
      mask(index);
      if (character === '\\') {
        mask(index + 1);
        index++;
      } else if (character === '[') {
        context.inCharacterClass = true;
      } else if (character === ']') {
        context.inCharacterClass = false;
      } else if (character === '/' && !context.inCharacterClass) {
        contexts.pop();
        previous = { kind: 'value' };
        while (/[A-Za-z]/.test(source[index + 1] ?? '')) {
          mask(index + 1);
          index++;
        }
      } else if (character === '\n' || character === '\r') {
        contexts.pop();
      }
      continue;
    }

    if (character === '/' && next === '/') {
      mask(index);
      mask(index + 1);
      index++;
      contexts.push({ kind: 'line-comment' });
      continue;
    }
    if (character === '/' && next === '*') {
      mask(index);
      mask(index + 1);
      index++;
      contexts.push({ kind: 'block-comment' });
      continue;
    }
    if (character === "'") {
      mask(index);
      contexts.push({ kind: 'single-quote' });
      continue;
    }
    if (character === '"') {
      mask(index);
      contexts.push({ kind: 'double-quote' });
      continue;
    }
    if (character === '`') {
      mask(index);
      contexts.push({ kind: 'template' });
      continue;
    }
    if (character === '/' && isRegexLiteralStart(previous)) {
      mask(index);
      contexts.push({ kind: 'regex', inCharacterClass: false });
      continue;
    }
    if (context.templateExpressionDepth !== undefined) {
      if (character === '{') {
        context.templateExpressionDepth++;
      } else if (character === '}' && context.templateExpressionDepth === 0) {
        mask(index);
        contexts.pop();
        continue;
      } else if (character === '}') {
        context.templateExpressionDepth--;
      }
    }

    if (/\s/.test(character)) continue;
    if (isIdentifierPart(character)) {
      previous =
        previous.kind === 'word' && previous.endIndex === index
          ? {
              kind: 'word',
              value: previous.value + character,
              endIndex: index + 1,
            }
          : { kind: 'word', value: character, endIndex: index + 1 };
    } else if (character === '(') {
      controlParens.push(
        previous.kind === 'word' && CONTROL_PAREN_KEYWORDS.has(previous.value)
      );
      previous = { kind: 'punctuator', value: character };
    } else if (character === ')') {
      previous = controlParens.pop()
        ? { kind: 'statement-start' }
        : { kind: 'value' };
    } else if (character === ']' || character === '}') {
      previous = { kind: 'value' };
    } else {
      previous = { kind: 'punctuator', value: character };
    }
  }

  return masked.join('');
}

function skipWhitespace(source: string, startIndex: number): number {
  let index = startIndex;
  while (index < source.length && /\s/.test(source[index] ?? '')) index++;
  return index;
}

function readIdentifier(
  source: string,
  startIndex: number
): { value: string; endIndex: number } | undefined {
  if (!isIdentifierStart(source[startIndex])) return undefined;
  let endIndex = startIndex + 1;
  while (isIdentifierPart(source[endIndex])) endIndex++;
  return { value: source.slice(startIndex, endIndex), endIndex };
}

/**
 * The number of syntactically visible direct `tools.<path>(...)` call sites
 * in an incomplete Script source. This is display-only: it deliberately does
 * not decide which calls are reachable or safe to approve.
 */
function countScriptToolCallSites(source: string): number {
  const code = maskScriptNonCode(source);
  let count = 0;

  for (let index = 0; index < code.length; index++) {
    if (
      !code.startsWith('tools', index) ||
      isIdentifierPart(code[index - 1]) ||
      isIdentifierPart(code[index + 5])
    ) {
      continue;
    }
    let previousIndex = index - 1;
    while (previousIndex >= 0 && /\s/.test(code[previousIndex] ?? '')) {
      previousIndex--;
    }
    if (code[previousIndex] === '.') continue;

    const path: string[] = [];
    let cursor = index + 5;
    while (cursor < code.length) {
      cursor = skipWhitespace(code, cursor);
      if (code.startsWith('?.(', cursor)) break;
      const separatorLength = code.startsWith('?.', cursor)
        ? 2
        : code[cursor] === '.'
          ? 1
          : 0;
      if (separatorLength === 0) break;
      cursor = skipWhitespace(code, cursor + separatorLength);
      const segment = readIdentifier(code, cursor);
      if (!segment) break;
      path.push(segment.value);
      cursor = segment.endIndex;
    }

    cursor = skipWhitespace(code, cursor);
    if (code.startsWith('?.', cursor)) {
      cursor = skipWhitespace(code, cursor + 2);
    }
    if (path.length === 0 || code[cursor] !== '(') continue;

    if (path.every((segment) => !INHERITED_OBJECT_KEYS.has(segment))) {
      count++;
    }
    index = cursor;
  }

  return count;
}

/**
 * The program of a streamed Script call text. A text whose header is
 * incomplete or invalid has no program to preview yet.
 */
function getScriptPreviewSource(
  input: Record<string, unknown>
): string | undefined {
  if (typeof input.script !== 'string') return undefined;
  try {
    return parseScriptCall(input.script).script;
  } catch (error) {
    if (error instanceof ScriptCallError) return undefined;
    throw error;
  }
}

/**
 * How many tool call sites a streaming Script has written so far, for a
 * single "Planning" status while the source is still being written. Each
 * call site counts once, so a loop around one call counts as one. The scan
 * lexes left to right and stops at the scan bound, so the count never drops
 * as more source streams in.
 */
export function countPlannedActions(input: Record<string, unknown>): number {
  const source = getScriptPreviewSource(input);
  if (source === undefined) return 0;
  return countScriptToolCallSites(source.slice(0, SCRIPT_PREVIEW_SOURCE_LIMIT));
}

/**
 * The result Script-only mode once returned for a direct call. Direct calls
 * now run, but sessions saved before that still contain this text.
 */
export function getDirectCallUnavailableReason(toolName: string): string {
  return `${toolName} is not available as a direct call in the current tool execution mode. Use Script instead.`;
}

/**
 * Whether a failed tool result is the rejection Script-only mode once gave a
 * direct call to `toolName`. Sessions saved before direct calls ran still
 * hold these results, and the model retried each one through Script, so
 * presentation surfaces keep hiding the rejected call rather than show the
 * user an error they cannot act on. Requiring the failure flag and the call's
 * own tool name keeps successful output that merely quotes this text visible.
 */
export function isDirectCallUnavailableResult(
  content: ToolResultBlock['content'] | null | undefined,
  isError: boolean | undefined,
  toolName: string
): boolean {
  if (isError !== true) return false;
  const text = toolResultText(content).trim();
  const reason = getDirectCallUnavailableReason(toolName);
  return text === reason || text === `Error: ${reason}`;
}

/** Whether a derived tool row is a model-facing Script lifecycle wrapper. */
export function isScriptLifecycleWrapper(
  toolName: string,
  isScriptOwned: boolean | undefined
): boolean {
  return !isScriptOwned && isScriptLifecycleToolName(toolName);
}

/**
 * Classifies Script lifecycle blocks once for every presentation surface.
 *
 * Tool-use IDs are not globally unique, and relay hydration can deliver a
 * result before its call. The occurrence stacks and deferred-result queues
 * preserve that chronology while Script-owned inner calls prove which outer
 * lifecycle occurrence should be hidden.
 */
export function classifyScriptPresentationBlocks<
  TMessage,
  TBlock,
  TToolUse extends object,
  TResult extends object,
>(
  messages: readonly TMessage[],
  adapter: ScriptPresentationAdapter<TMessage, TBlock, TToolUse, TResult>
): ScriptPresentationClassification<TBlock> {
  const pendingCallsByToolUseId = new Map<
    string,
    ScriptPresentationPendingCallOwnership<TToolUse>[]
  >();
  const pendingResultsByToolUseId = new Map<string, TResult[]>();
  const wrapperResultByBlock = new WeakMap<TResult, boolean>();
  const representedOuterExecutions = new Set<string>();
  const unrepresentedCompletedWrappers = new Map<string, number>();
  const completedWrappersAwaitingCall = new Map<
    string,
    ScriptPresentationCompletedWrapper<TResult>[]
  >();
  const rejectedDirectCalls = new WeakSet<TToolUse>();
  const directCallRejections = new WeakSet<TResult>();
  const settledScriptLifecycleWrappers = new WeakSet<TToolUse>();
  let hasDirectCallRejection = false;
  const markDirectCallRejection = (toolUse: TToolUse, result: TResult) => {
    if (
      !isDirectCallUnavailableResult(
        adapter.getToolResultContent(result),
        adapter.getToolResultIsError(result),
        adapter.getToolUseName(toolUse)
      )
    ) {
      return;
    }
    rejectedDirectCalls.add(toolUse);
    directCallRejections.add(result);
    hasDirectCallRejection = true;
  };
  const settleCall = (
    toolUse: TToolUse,
    result: TResult,
    isWrapper: boolean
  ) => {
    if (!isWrapper) {
      if (adapter.getScriptExecution(toolUse) === undefined) {
        markDirectCallRejection(toolUse, result);
      }
      return;
    }
    settledScriptLifecycleWrappers.add(toolUse);
  };
  const isPendingResult = (result: TResult) =>
    isPendingToolResultMarker({
      content: adapter.getToolResultContent(result),
    });
  // A pending marker is a placeholder that the final result follows or
  // replaces, so it never pairs with its call: pairing would consume the call
  // and strand the final result without an owner.
  const shiftSettledResult = (toolUseId: string, isWrapper: boolean) => {
    const results = pendingResultsByToolUseId.get(toolUseId);
    let result = results?.shift();
    while (result && isPendingResult(result)) {
      wrapperResultByBlock.set(result, isWrapper);
      result = results?.shift();
    }
    if (results?.length === 0) pendingResultsByToolUseId.delete(toolUseId);
    return result;
  };
  let hasScriptPresentationData = false;
  let hasToolResult = false;
  let hasWrapper = false;

  for (const message of messages) {
    const blocks = adapter.getBlocks(message);
    if (!blocks) continue;

    for (const block of blocks) {
      const toolUse = adapter.getToolUse(block);
      if (toolUse) {
        const scriptExecution = adapter.getScriptExecution(toolUse);
        if (scriptExecution) {
          hasScriptPresentationData = true;
          const { runId, outerToolUseId } = scriptExecution;
          const executionKey = `${runId}:${outerToolUseId}`;
          if (!representedOuterExecutions.has(executionKey)) {
            representedOuterExecutions.add(executionKey);
            const completedCount =
              unrepresentedCompletedWrappers.get(outerToolUseId) ?? 0;
            const outerCalls =
              pendingCallsByToolUseId.get(outerToolUseId) ?? [];
            const unrepresentedCall = outerCalls.find(
              (call) => call.isWrapper && !call.represented
            );
            const completedAwaitingCall = completedWrappersAwaitingCall
              .get(outerToolUseId)
              ?.find((completed) => !completed.represented);
            if (completedCount > 0) {
              unrepresentedCompletedWrappers.set(
                outerToolUseId,
                completedCount - 1
              );
            } else if (unrepresentedCall) {
              unrepresentedCall.represented = true;
            } else if (completedAwaitingCall) {
              completedAwaitingCall.represented = true;
            } else {
              const pendingResult = shiftSettledResult(outerToolUseId, true);
              if (pendingResult) {
                wrapperResultByBlock.set(pendingResult, true);
                const completed =
                  completedWrappersAwaitingCall.get(outerToolUseId) ?? [];
                completed.push({ represented: true, result: pendingResult });
                completedWrappersAwaitingCall.set(outerToolUseId, completed);
              } else {
                outerCalls.push({
                  isWrapper: true,
                  represented: true,
                  synthetic: true,
                });
                pendingCallsByToolUseId.set(outerToolUseId, outerCalls);
              }
            }
          }
        }

        const toolUseId = adapter.getToolUseId(toolUse);
        const isWrapper =
          scriptExecution === undefined &&
          isScriptLifecycleToolName(adapter.getToolUseName(toolUse));
        if (isWrapper) {
          hasScriptPresentationData = true;
          hasWrapper = true;
        }
        const pendingCalls = pendingCallsByToolUseId.get(toolUseId) ?? [];
        const syntheticCallIndex = isWrapper
          ? pendingCalls.findIndex(
              (call) => call.isWrapper && call.represented && call.synthetic
            )
          : -1;
        if (syntheticCallIndex >= 0) {
          const [syntheticCall] = pendingCalls.splice(syntheticCallIndex, 1);
          if (!syntheticCall) continue;
          syntheticCall.call = toolUse;
          syntheticCall.synthetic = false;
          pendingCalls.push(syntheticCall);
          continue;
        }

        const completedAwaitingCall =
          completedWrappersAwaitingCall.get(toolUseId);
        if (isWrapper) {
          const completed = completedAwaitingCall?.shift();
          if (completed) {
            settleCall(toolUse, completed.result, true);
            if (!completed.represented) {
              unrepresentedCompletedWrappers.set(
                toolUseId,
                (unrepresentedCompletedWrappers.get(toolUseId) ?? 0) + 1
              );
            }
            if (completedAwaitingCall?.length === 0) {
              completedWrappersAwaitingCall.delete(toolUseId);
            }
            continue;
          }
        }

        const pendingResult = shiftSettledResult(toolUseId, isWrapper);
        if (pendingResult) {
          wrapperResultByBlock.set(pendingResult, isWrapper);
          settleCall(toolUse, pendingResult, isWrapper);
          if (isWrapper) {
            unrepresentedCompletedWrappers.set(
              toolUseId,
              (unrepresentedCompletedWrappers.get(toolUseId) ?? 0) + 1
            );
          }
          continue;
        }

        const completed = completedAwaitingCall?.shift();
        if (completed) {
          const content = adapter.getToolResultContent(completed.result);
          if (
            !isCanonicalScriptRunResultContent(content) &&
            !isErrorPrefixedToolResultContent(content)
          ) {
            wrapperResultByBlock.set(completed.result, false);
            if (completedAwaitingCall?.length === 0) {
              completedWrappersAwaitingCall.delete(toolUseId);
            }
            continue;
          }
          if (completedAwaitingCall?.length === 0) {
            completedWrappersAwaitingCall.delete(toolUseId);
          }
        }
        pendingCalls.push({
          call: toolUse,
          isWrapper,
          represented: false,
          synthetic: false,
        });
        pendingCallsByToolUseId.set(toolUseId, pendingCalls);
        continue;
      }

      const toolResult = adapter.getToolResult(block);
      if (!toolResult) continue;
      hasToolResult = true;
      const toolUseId = adapter.getToolResultUseId(toolResult);
      if (!toolUseId) continue;
      const pendingCalls = pendingCallsByToolUseId.get(toolUseId);
      const pendingOwnership = pendingCalls?.at(-1);
      if (pendingOwnership && isPendingResult(toolResult)) {
        wrapperResultByBlock.set(toolResult, pendingOwnership.isWrapper);
        continue;
      }
      const ownership = pendingCalls?.pop();
      if (ownership) {
        wrapperResultByBlock.set(toolResult, ownership.isWrapper);
        if (ownership.call) {
          settleCall(ownership.call, toolResult, ownership.isWrapper);
        }
        if (ownership.isWrapper) {
          if (ownership.synthetic) {
            const completed =
              completedWrappersAwaitingCall.get(toolUseId) ?? [];
            completed.push({
              represented: ownership.represented,
              result: toolResult,
            });
            completedWrappersAwaitingCall.set(toolUseId, completed);
          } else if (!ownership.represented) {
            unrepresentedCompletedWrappers.set(
              toolUseId,
              (unrepresentedCompletedWrappers.get(toolUseId) ?? 0) + 1
            );
          }
        }
        if (pendingCalls?.length === 0) {
          pendingCallsByToolUseId.delete(toolUseId);
        }
      } else {
        const content = adapter.getToolResultContent(toolResult);
        if (isCanonicalScriptRunResultContent(content)) {
          hasScriptPresentationData = true;
          wrapperResultByBlock.set(toolResult, true);
          const completed = completedWrappersAwaitingCall.get(toolUseId) ?? [];
          completed.push({ represented: false, result: toolResult });
          completedWrappersAwaitingCall.set(toolUseId, completed);
        } else {
          const pendingResults = pendingResultsByToolUseId.get(toolUseId) ?? [];
          pendingResults.push(toolResult);
          pendingResultsByToolUseId.set(toolUseId, pendingResults);
        }
      }
    }
  }

  const filtersScriptWrappers =
    hasScriptPresentationData && (hasWrapper || hasToolResult);
  const requiresFiltering = filtersScriptWrappers || hasDirectCallRejection;
  return {
    requiresFiltering,
    isSettledScriptLifecycleWrapper: (block) => {
      const toolUse = adapter.getToolUse(block);
      return (
        toolUse !== undefined && settledScriptLifecycleWrappers.has(toolUse)
      );
    },
    shouldKeepBlock: (block) => {
      if (!requiresFiltering) return true;
      const toolUse = adapter.getToolUse(block);
      if (toolUse) {
        if (adapter.getScriptExecution(toolUse) !== undefined) return true;
        if (rejectedDirectCalls.has(toolUse)) return false;
        return !(
          filtersScriptWrappers &&
          isScriptLifecycleToolName(adapter.getToolUseName(toolUse))
        );
      }
      const toolResult = adapter.getToolResult(block);
      if (!toolResult) return true;
      if (directCallRejections.has(toolResult)) return false;
      return (
        !filtersScriptWrappers || wrapperResultByBlock.get(toolResult) === false
      );
    },
  };
}

/**
 * The Script call whose source may still be streaming: the newest non-result
 * block, when it is an unsettled Script none of whose calls has started. A
 * call it runs, a direct call, text, or a user turn after it means its source
 * is complete. Relay hydration can deliver a Script's calls before the Script
 * itself, so an earlier call of it in the same turn counts as started; that
 * scan stops at a user turn or an earlier Script with the same id, so a reused
 * id from an earlier turn does not count.
 */
export function findStreamingScriptBlock<
  TMessage,
  TBlock,
  TToolUse extends object,
  TResult extends object,
>(
  messages: readonly TMessage[],
  adapter: ScriptPresentationAdapter<TMessage, TBlock, TToolUse, TResult>,
  classification: ScriptPresentationClassification<TBlock>,
  isUserTurn: (message: TMessage) => boolean
): TBlock | undefined {
  let script: { block: TBlock; id: string } | undefined;
  for (
    let messageIndex = messages.length - 1;
    messageIndex >= 0;
    messageIndex--
  ) {
    const message = messages[messageIndex];
    if (message === undefined) continue;
    if (script && isUserTurn(message)) break;
    const blocks = adapter.getBlocks(message) ?? [];
    for (let blockIndex = blocks.length - 1; blockIndex >= 0; blockIndex--) {
      const block = blocks[blockIndex];
      if (block === undefined) continue;
      const toolUse = adapter.getToolUse(block);
      if (script) {
        if (!toolUse) continue;
        const execution = adapter.getScriptExecution(toolUse);
        if (execution?.outerToolUseId === script.id) return undefined;
        if (!execution && adapter.getToolUseId(toolUse) === script.id) {
          return script.block;
        }
        continue;
      }
      if (adapter.getToolResult(block)) continue;
      if (
        !toolUse ||
        adapter.getScriptExecution(toolUse) !== undefined ||
        adapter.getToolUseName(toolUse) !== TOOL_LLM_ID_SCRIPT ||
        classification.isSettledScriptLifecycleWrapper(block)
      ) {
        return undefined;
      }
      script = { block, id: adapter.getToolUseId(toolUse) };
    }
  }
  return script?.block;
}
