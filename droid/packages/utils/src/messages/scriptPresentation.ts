import { TOOL_LLM_ID_SCRIPT } from '@factory/droid-sdk-core/protocol/tools';
import { MetaError } from '@factory/logging/errors';

import {
  isCanonicalScriptRunResultContent,
  isErrorPrefixedToolResultContent,
  isPendingToolResultMarker,
  isScriptLifecycleToolName,
  toolResultText,
} from './contentBlocks';
import { UndoJournal } from './undoJournal';

import type {
  ScriptPresentationAdapter,
  ScriptPresentationClassification,
  ScriptPresentationCompletedWrapper,
  ScriptPresentationPendingCallOwnership,
  ScriptPresentationPlacedResult,
  StreamingScript,
} from './types';
import type { ToolResultBlock } from '@factory/droid-sdk-core/protocol/sessionV2';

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

type ScriptPresentationResultOwnership = NonNullable<
  ReturnType<
    ScriptPresentationClassification<unknown>['getToolResultOwnership']
  >
>;

interface ResultPairing {
  ownership: ScriptPresentationResultOwnership;
  /** Absent while the result pairs with a wrapper whose call is unseen. */
  toolName?: string;
}

const UNSEEN_WRAPPER: ResultPairing = { ownership: 'wrapper' };

// A block's place in the transcript, comparable across messages.
const POSITIONS_PER_MESSAGE = 2 ** 20;

/**
 * Classifies Script lifecycle blocks for every presentation surface, one
 * message at a time.
 *
 * Tool-use IDs are not globally unique, and relay hydration can deliver a
 * result before its call. The occurrence stacks and deferred-result queues
 * preserve that chronology while Script-owned inner calls prove which outer
 * lifecycle occurrence should be hidden.
 *
 * Every state change goes through the journal, so a live transcript rolls
 * back to the first changed message and adds only what changed. A later
 * message can change how an earlier block is kept (its result hides its
 * call, or a call claims a result that arrived first); with a
 * recording journal, `touchedMessageIndices` collects the messages whose
 * blocks such a change or its undo reached.
 */
export class ScriptPresentationClassifier<
  TMessage,
  TBlock,
  TToolUse extends object,
  TResult extends object,
> implements ScriptPresentationClassification<TBlock> {
  readonly touchedMessageIndices = new Set<number>();

  private readonly adapter: ScriptPresentationAdapter<
    TMessage,
    TBlock,
    TToolUse,
    TResult
  >;

  private readonly journal: UndoJournal;

  private readonly pendingCallsByToolUseId = new Map<
    string,
    ScriptPresentationPendingCallOwnership<TToolUse>[]
  >();

  private readonly pendingResultsByToolUseId = new Map<
    string,
    ScriptPresentationPlacedResult<TResult>[]
  >();

  private readonly resultPairingByBlock = new WeakMap<TResult, ResultPairing>();

  private readonly representedOuterExecutions = new Set<string>();

  private readonly unrepresentedCompletedWrappers = new Map<string, number>();

  private readonly completedWrappersAwaitingCall = new Map<
    string,
    ScriptPresentationCompletedWrapper<TResult>[]
  >();

  // Calls no surface shows, with their results: one whose result only the
  // model is shown, and a direct call Script-only mode once rejected.
  private readonly hiddenCalls = new WeakSet<TToolUse>();

  private readonly hiddenResults = new WeakSet<TResult>();

  private readonly settledScriptLifecycleWrappers = new WeakSet<TToolUse>();

  private readonly flags = {
    hasHiddenCall: false,
    hasScriptPresentationData: false,
    hasToolResult: false,
    hasWrapper: false,
  };

  // Indexes that answer streamingScript without walking the turn back. Only
  // a Script call can be streaming, so only a Script call is kept; it is the
  // candidate while it is still the newest non-result block.
  private readonly newest: {
    position: number;
    script?: {
      block: TBlock;
      position: number;
      toolUse: TToolUse;
      // The latest earlier direct call with the same id, or -1.
      sameIdUseBefore: number;
    };
  } = { position: -1 };

  // The latest user turn given so far, and the positions by id since the
  // user turn at `start`: the last inner call of each Script, and the latest
  // direct call. streamingScript reads them for the newest non-result block
  // only, searching no further back than the latest user turn before its
  // message, so once that block sits past a user turn, `start` moves to that
  // turn, the positions from before it are out of reach and both start over.
  private readonly turn = {
    latestUser: -1,
    start: -1,
    lastInnerCallPositionByOuterId: new Map<string, number>(),
    latestDirectUsePositionById: new Map<string, number>(),
  };

  constructor(
    adapter: ScriptPresentationAdapter<TMessage, TBlock, TToolUse, TResult>,
    options: { journal?: UndoJournal } = {}
  ) {
    this.adapter = adapter;
    this.journal = options.journal ?? new UndoJournal();
    if (!options.journal) this.journal.recording = false;
  }

  get filtersScriptWrappers(): boolean {
    return (
      this.flags.hasScriptPresentationData &&
      (this.flags.hasWrapper || this.flags.hasToolResult)
    );
  }

  get requiresFiltering(): boolean {
    return this.filtersScriptWrappers || this.flags.hasHiddenCall;
  }

  add(message: TMessage, messageIndex: number): void {
    const adapter = this.adapter;
    if (adapter.isTranscriptEvent(message)) return;
    const journal = this.journal;
    const latestTurn = this.turn.latestUser;
    if (adapter.isUserTurn(message)) {
      journal.assign(this.turn, 'latestUser', messageIndex);
    }
    const blocks = adapter.getBlocks(message);
    if (!blocks) return;

    for (const [blockIndex, block] of blocks.entries()) {
      const position = messageIndex * POSITIONS_PER_MESSAGE + blockIndex;
      const toolUse = adapter.getToolUse(block);
      const blockResult = adapter.getToolResult(block);
      if (!blockResult) {
        if (this.turn.start < latestTurn && latestTurn < messageIndex) {
          journal.assign(this.turn, 'start', latestTurn);
          journal.assign(
            this.turn,
            'lastInnerCallPositionByOuterId',
            new Map()
          );
          journal.assign(this.turn, 'latestDirectUsePositionById', new Map());
        }
        journal.assign(this.newest, 'position', position);
      }
      if (
        toolUse &&
        adapter.getToolUseName(toolUse) === TOOL_LLM_ID_SCRIPT &&
        adapter.getScriptExecution(toolUse) === undefined
      ) {
        journal.assign(this.newest, 'script', {
          block,
          position,
          toolUse,
          sameIdUseBefore:
            this.turn.latestDirectUsePositionById.get(
              adapter.getToolUseId(toolUse)
            ) ?? -1,
        });
      }
      if (toolUse) {
        this.addToolUse(toolUse, position);
      } else if (blockResult) {
        this.addToolResult(blockResult, messageIndex);
      }
    }
  }

  getToolResultOwnership(
    block: TBlock
  ): ScriptPresentationResultOwnership | undefined {
    const result = this.adapter.getToolResult(block);
    return result
      ? this.resultPairingByBlock.get(result)?.ownership
      : undefined;
  }

  getToolResultToolName(block: TBlock): string | undefined {
    const result = this.adapter.getToolResult(block);
    return result ? this.resultPairingByBlock.get(result)?.toolName : undefined;
  }

  shouldKeepBlock(block: TBlock): boolean {
    if (!this.requiresFiltering) return true;
    const adapter = this.adapter;
    const toolUse = adapter.getToolUse(block);
    if (toolUse) {
      if (this.hiddenCalls.has(toolUse)) return false;
      if (adapter.getScriptExecution(toolUse) !== undefined) return true;
      return !(
        this.filtersScriptWrappers &&
        isScriptLifecycleToolName(adapter.getToolUseName(toolUse))
      );
    }
    const toolResult = adapter.getToolResult(block);
    if (!toolResult) return true;
    if (this.hiddenResults.has(toolResult)) return false;
    const ownership = this.resultPairingByBlock.get(toolResult)?.ownership;
    return (
      !this.filtersScriptWrappers ||
      ownership === 'direct' ||
      ownership === 'script-owned'
    );
  }

  /**
   * The Script call whose source may still be streaming: the newest non-result
   * block, when it is an unsettled Script none of whose calls has started. A
   * call it runs, a direct call, text, or a user turn after it means its
   * source is complete. Relay hydration can deliver a Script's calls before
   * the Script itself, so an earlier call of it in the same turn counts as
   * started; that search stops at a user turn or an earlier Script with the
   * same id, so a reused id from an earlier turn does not count.
   */
  streamingScript(): StreamingScript<TBlock> | undefined {
    const newest = this.newest.script;
    if (
      !newest ||
      newest.position !== this.newest.position ||
      this.settledScriptLifecycleWrappers.has(newest.toolUse)
    ) {
      return undefined;
    }
    const id = this.adapter.getToolUseId(newest.toolUse);
    const messageIndex = Math.floor(newest.position / POSITIONS_PER_MESSAGE);
    // `turn.start` is the latest user turn before the newest non-result
    // block's message, set when that block was added.
    const searchStart = Math.max(
      (this.turn.start + 1) * POSITIONS_PER_MESSAGE - 1,
      newest.sameIdUseBefore
    );
    const lastInnerCall =
      this.turn.lastInnerCallPositionByOuterId.get(id) ?? -1;
    return lastInnerCall > searchStart
      ? undefined
      : { block: newest.block, messageIndex };
  }

  private addToolUse(toolUse: TToolUse, position: number): void {
    const adapter = this.adapter;
    const journal = this.journal;
    const messageIndex = Math.floor(position / POSITIONS_PER_MESSAGE);
    const scriptExecution = adapter.getScriptExecution(toolUse);
    if (scriptExecution) {
      journal.assign(this.flags, 'hasScriptPresentationData', true);
      const { runId, outerToolUseId } = scriptExecution;
      journal.mapSet(
        this.turn.lastInnerCallPositionByOuterId,
        outerToolUseId,
        position
      );
      const executionKey = `${runId}:${outerToolUseId}`;
      if (!this.representedOuterExecutions.has(executionKey)) {
        journal.setAdd(this.representedOuterExecutions, executionKey);
        const completedCount =
          this.unrepresentedCompletedWrappers.get(outerToolUseId) ?? 0;
        const unrepresentedCall = this.pendingCallsByToolUseId
          .get(outerToolUseId)
          ?.find((call) => call.isWrapper && !call.represented);
        const completedAwaitingCall = this.completedWrappersAwaitingCall
          .get(outerToolUseId)
          ?.find((completed) => !completed.represented);
        if (completedCount > 0) {
          journal.mapSet(
            this.unrepresentedCompletedWrappers,
            outerToolUseId,
            completedCount - 1
          );
        } else if (unrepresentedCall) {
          journal.assign(unrepresentedCall, 'represented', true);
        } else if (completedAwaitingCall) {
          journal.assign(completedAwaitingCall, 'represented', true);
        } else {
          const pendingResult = this.shiftSettledResult(
            outerToolUseId,
            UNSEEN_WRAPPER
          );
          if (pendingResult) {
            this.setPairing(pendingResult, UNSEEN_WRAPPER);
            journal.push(
              this.arrayIn(this.completedWrappersAwaitingCall, outerToolUseId),
              { ...pendingResult, represented: true }
            );
          } else {
            journal.push(
              this.arrayIn(this.pendingCallsByToolUseId, outerToolUseId),
              {
                callMessageIndex: -1,
                isWrapper: true,
                represented: true,
                synthetic: true,
              }
            );
          }
        }
      }
    }

    const toolUseId = adapter.getToolUseId(toolUse);
    if (!scriptExecution) {
      journal.mapSet(
        this.turn.latestDirectUsePositionById,
        toolUseId,
        position
      );
    }
    const isWrapper =
      scriptExecution === undefined &&
      isScriptLifecycleToolName(adapter.getToolUseName(toolUse));
    if (isWrapper) {
      journal.assign(this.flags, 'hasScriptPresentationData', true);
      journal.assign(this.flags, 'hasWrapper', true);
    }
    const pendingCalls = this.pendingCallsByToolUseId.get(toolUseId);
    const syntheticCallIndex =
      isWrapper && pendingCalls
        ? pendingCalls.findIndex(
            (call) => call.isWrapper && call.represented && call.synthetic
          )
        : -1;
    if (pendingCalls && syntheticCallIndex >= 0) {
      const syntheticCall = journal.removeAt(pendingCalls, syntheticCallIndex);
      if (!syntheticCall) {
        throw new MetaError('Missing synthetic Script call during adoption', {
          value: { syntheticCallIndex, pendingCallCount: pendingCalls.length },
        });
      }
      journal.assign(syntheticCall, 'call', toolUse);
      journal.assign(syntheticCall, 'callMessageIndex', messageIndex);
      journal.assign(syntheticCall, 'synthetic', false);
      journal.push(pendingCalls, syntheticCall);
      return;
    }

    const completedAwaitingCall =
      this.completedWrappersAwaitingCall.get(toolUseId);
    if (isWrapper && completedAwaitingCall) {
      const completed = journal.shift(completedAwaitingCall);
      if (completed) {
        this.settleCall(toolUse, messageIndex, completed, true);
        if (!completed.represented) {
          this.countUnrepresentedCompletedWrapper(toolUseId);
        }
        if (completedAwaitingCall.length === 0) {
          journal.mapDelete(this.completedWrappersAwaitingCall, toolUseId);
        }
        return;
      }
    }

    const pairing = this.pairWith(toolUse);
    const pendingResult = this.shiftSettledResult(toolUseId, pairing);
    if (pendingResult) {
      this.setPairing(pendingResult, pairing);
      this.settleCall(toolUse, messageIndex, pendingResult, isWrapper);
      if (isWrapper) this.countUnrepresentedCompletedWrapper(toolUseId);
      return;
    }

    const completed = completedAwaitingCall
      ? journal.shift(completedAwaitingCall)
      : undefined;
    if (completedAwaitingCall && completed) {
      const content = adapter.getToolResultContent(completed.result);
      if (completedAwaitingCall.length === 0) {
        journal.mapDelete(this.completedWrappersAwaitingCall, toolUseId);
      }
      if (
        !isCanonicalScriptRunResultContent(content) &&
        !isErrorPrefixedToolResultContent(content)
      ) {
        this.setPairing(completed, pairing);
        return;
      }
    }
    journal.push(this.arrayIn(this.pendingCallsByToolUseId, toolUseId), {
      call: toolUse,
      callMessageIndex: messageIndex,
      isWrapper,
      represented: false,
      synthetic: false,
    });
  }

  private addToolResult(toolResult: TResult, messageIndex: number): void {
    const adapter = this.adapter;
    const journal = this.journal;
    journal.assign(this.flags, 'hasToolResult', true);
    const toolUseId = adapter.getToolResultUseId(toolResult);
    if (!toolUseId) return;
    const placed = { result: toolResult, messageIndex };
    const pendingCalls = this.pendingCallsByToolUseId.get(toolUseId);
    const pendingOwnership = pendingCalls?.at(-1);
    if (pendingOwnership && this.isPendingResult(toolResult)) {
      this.setPairing(placed, this.pairWith(pendingOwnership.call));
      return;
    }
    const ownership = pendingCalls ? journal.pop(pendingCalls) : undefined;
    if (pendingCalls && ownership) {
      this.setPairing(placed, this.pairWith(ownership.call));
      if (ownership.call) {
        this.settleCall(
          ownership.call,
          ownership.callMessageIndex,
          placed,
          ownership.isWrapper
        );
      }
      if (ownership.isWrapper) {
        if (ownership.synthetic) {
          journal.push(
            this.arrayIn(this.completedWrappersAwaitingCall, toolUseId),
            { ...placed, represented: ownership.represented }
          );
        } else if (!ownership.represented) {
          this.countUnrepresentedCompletedWrapper(toolUseId);
        }
      }
      if (pendingCalls.length === 0) {
        journal.mapDelete(this.pendingCallsByToolUseId, toolUseId);
      }
      return;
    }
    if (
      isCanonicalScriptRunResultContent(
        adapter.getToolResultContent(toolResult)
      )
    ) {
      journal.assign(this.flags, 'hasScriptPresentationData', true);
      this.setPairing(placed, UNSEEN_WRAPPER);
      journal.push(
        this.arrayIn(this.completedWrappersAwaitingCall, toolUseId),
        { ...placed, represented: false }
      );
    } else {
      journal.push(
        this.arrayIn(this.pendingResultsByToolUseId, toolUseId),
        placed
      );
    }
  }

  private arrayIn<T>(map: Map<string, T[]>, key: string): T[] {
    const existing = map.get(key);
    if (existing) return existing;
    const created: T[] = [];
    this.journal.mapSet(map, key, created);
    return created;
  }

  private countUnrepresentedCompletedWrapper(toolUseId: string): void {
    this.journal.mapSet(
      this.unrepresentedCompletedWrappers,
      toolUseId,
      (this.unrepresentedCompletedWrappers.get(toolUseId) ?? 0) + 1
    );
  }

  private pairWith(toolUse: TToolUse | undefined): ResultPairing {
    if (!toolUse) return UNSEEN_WRAPPER;
    const toolName = this.adapter.getToolUseName(toolUse);
    return {
      ownership:
        this.adapter.getScriptExecution(toolUse) !== undefined
          ? 'script-owned'
          : isScriptLifecycleToolName(toolName)
            ? 'wrapper'
            : 'direct',
      toolName,
    };
  }

  private isPendingResult(result: TResult): boolean {
    return isPendingToolResultMarker({
      content: this.adapter.getToolResultContent(result),
    });
  }

  // A pending marker is a placeholder that the final result follows or
  // replaces, so it never pairs with its call: pairing would consume the call
  // and strand the final result without an owner.
  private shiftSettledResult(
    toolUseId: string,
    pairing: ResultPairing
  ): ScriptPresentationPlacedResult<TResult> | undefined {
    const results = this.pendingResultsByToolUseId.get(toolUseId);
    if (!results) return undefined;
    let result = this.journal.shift(results);
    while (result && this.isPendingResult(result.result)) {
      this.setPairing(result, pairing);
      result = this.journal.shift(results);
    }
    if (results.length === 0) {
      this.journal.mapDelete(this.pendingResultsByToolUseId, toolUseId);
    }
    return result;
  }

  private settleCall(
    toolUse: TToolUse,
    toolUseMessageIndex: number,
    { result, messageIndex }: ScriptPresentationPlacedResult<TResult>,
    isWrapper: boolean
  ): void {
    if (isWrapper) {
      this.journal.weakSetAdd(this.settledScriptLifecycleWrappers, toolUse);
      this.touch(toolUseMessageIndex);
    }
    const adapter = this.adapter;
    const isHidden =
      adapter.getToolResultModelOnly(result) === true ||
      (adapter.getScriptExecution(toolUse) === undefined &&
        isDirectCallUnavailableResult(
          adapter.getToolResultContent(result),
          adapter.getToolResultIsError(result),
          adapter.getToolUseName(toolUse)
        ));
    if (!isHidden) return;
    this.journal.weakSetAdd(this.hiddenCalls, toolUse);
    this.journal.weakSetAdd(this.hiddenResults, result);
    this.journal.assign(this.flags, 'hasHiddenCall', true);
    this.touch(toolUseMessageIndex);
    this.touch(messageIndex);
  }

  private setPairing(
    { result, messageIndex }: ScriptPresentationPlacedResult<TResult>,
    pairing: ResultPairing
  ): void {
    this.journal.weakMapSet(this.resultPairingByBlock, result, pairing);
    this.touch(messageIndex);
  }

  private touch(messageIndex: number): void {
    if (!this.journal.recording) return;
    const touched = this.touchedMessageIndices;
    touched.add(messageIndex);
    this.journal.record(() => touched.add(messageIndex));
  }
}

/** Classifies a whole transcript at once; see {@link ScriptPresentationClassifier}. */
export function classifyScriptPresentationBlocks<
  TMessage,
  TBlock,
  TToolUse extends object,
  TResult extends object,
>(
  messages: readonly TMessage[],
  adapter: ScriptPresentationAdapter<TMessage, TBlock, TToolUse, TResult>
): ScriptPresentationClassifier<TMessage, TBlock, TToolUse, TResult> {
  const classifier = new ScriptPresentationClassifier(adapter);
  messages.forEach((message, index) => classifier.add(message, index));
  return classifier;
}
