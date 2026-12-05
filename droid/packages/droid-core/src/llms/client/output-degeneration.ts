import { MetaError } from '@factory/logging/errors';

import { LLMOutputDegenerationError } from '../errors';

import type { StreamingCallbacks } from './types';

const EXACT_TAIL_WINDOW = 4096;
const EXACT_MAX_UNIT = 1024;
const EXACT_CHECK_STRIDE = 128;
const EXACT_SHORT_MAX_UNIT = 60;
const EXACT_SHORT_MIN_REPEATED_CHARS = 180;
const EXACT_LONG_MIN_REPEATED_CHARS = 1024;

interface OutputDegenerationMatch {
  cycleLength: number;
  repetitionCount: number;
}

/**
 * Detects exact repetition cycles within one contiguous streamed output block.
 *
 * Feed text or reasoning deltas through {@link push}. Call {@link clear} when
 * the stream changes blocks or output kinds.
 */
export class StreamingOutputDegenerationDetector {
  private tail = '';

  private unscannedCharacters = 0;

  private readonly reversed = new Uint16Array(EXACT_TAIL_WINDOW);

  private readonly z = new Uint16Array(EXACT_TAIL_WINDOW);

  public push(delta: string): OutputDegenerationMatch | undefined {
    if (delta.length === 0) return undefined;

    if (delta.length >= EXACT_TAIL_WINDOW) {
      this.tail = delta.slice(-EXACT_TAIL_WINDOW);
    } else {
      this.tail += delta;
    }

    this.unscannedCharacters += delta.length;
    if (
      this.unscannedCharacters < EXACT_CHECK_STRIDE &&
      delta.length < EXACT_CHECK_STRIDE
    ) {
      return undefined;
    }

    this.unscannedCharacters = 0;
    if (this.tail.length > EXACT_TAIL_WINDOW) {
      this.tail = this.tail.slice(-EXACT_TAIL_WINDOW);
    }
    return this.detectExactSuffixCycle(this.tail);
  }

  public clear(): void {
    this.tail = '';
    this.unscannedCharacters = 0;
  }

  /**
   * Adapted from oh-my-pi's exact suffix-cycle detector:
   * https://github.com/can1357/oh-my-pi/blob/main/packages/ai/src/utils/thinking-loop.ts
   */
  private detectExactSuffixCycle(
    text: string
  ): OutputDegenerationMatch | undefined {
    if (text.length < EXACT_SHORT_MIN_REPEATED_CHARS) return undefined;

    const length = text.length;
    for (let index = 0; index < length; index += 1) {
      this.reversed[index] = text.charCodeAt(length - index - 1);
    }
    this.z.fill(0, 0, length);

    let left = 0;
    let right = 0;

    for (let index = 1; index < length; index += 1) {
      let matchLength = 0;
      if (index <= right) {
        const prefixLength = this.z[index - left];
        if (prefixLength === undefined) {
          throw new MetaError(
            'Output degeneration prefix index is out of bounds'
          );
        }
        matchLength = Math.min(right - index + 1, prefixLength);
      }
      while (
        index + matchLength < length &&
        this.reversed[matchLength] === this.reversed[index + matchLength]
      ) {
        matchLength += 1;
      }
      this.z[index] = matchLength;
      if (index + matchLength - 1 > right) {
        left = index;
        right = index + matchLength - 1;
      }
    }

    const maxUnitLength = Math.min(EXACT_MAX_UNIT, Math.floor(length / 3));
    for (const [offset, matchLength] of this.z
      .subarray(1, maxUnitLength + 1)
      .entries()) {
      const cycleLength = offset + 1;
      const repetitionCount = 1 + Math.floor(matchLength / cycleLength);
      const minimumRepetitions = cycleLength <= EXACT_SHORT_MAX_UNIT ? 4 : 3;
      const minimumRepeatedCharacters =
        cycleLength <= EXACT_SHORT_MAX_UNIT
          ? EXACT_SHORT_MIN_REPEATED_CHARS
          : EXACT_LONG_MIN_REPEATED_CHARS;

      if (
        repetitionCount >= minimumRepetitions &&
        cycleLength * repetitionCount >= minimumRepeatedCharacters
      ) {
        return { cycleLength, repetitionCount };
      }
    }

    return undefined;
  }
}

type StreamedOutputKind = 'text' | 'thinking';

export function guardCallbacksAgainstOutputDegeneration(
  callbacks: StreamingCallbacks
): StreamingCallbacks {
  const detector = new StreamingOutputDegenerationDetector();
  let outputKind: StreamedOutputKind | undefined;
  let blockIndex: number | undefined;

  const clear = (): void => {
    detector.clear();
    outputKind = undefined;
    blockIndex = undefined;
  };

  const inspect = (
    kind: StreamedOutputKind,
    index: number,
    delta: string
  ): void => {
    if (outputKind !== kind || blockIndex !== index) {
      detector.clear();
      outputKind = kind;
      blockIndex = index;
    }

    const match = detector.push(delta);
    if (match) {
      throw new LLMOutputDegenerationError(match);
    }
  };

  return {
    ...callbacks,
    onTextDelta: (index, delta) => {
      inspect('text', index, delta);
      callbacks.onTextDelta?.(index, delta);
    },
    onThinkingBlockStart: (index) => {
      clear();
      callbacks.onThinkingBlockStart?.(index);
    },
    onThinkingDelta: (index, delta, options) => {
      inspect('thinking', index, delta);
      if (options) callbacks.onThinkingDelta?.(index, delta, options);
      else callbacks.onThinkingDelta?.(index, delta);
    },
    onRedactedThinkingBlock: (index, data) => {
      clear();
      callbacks.onRedactedThinkingBlock?.(index, data);
    },
    onImageBlock: (index, image) => {
      clear();
      callbacks.onImageBlock?.(index, image);
    },
    onContentBlockComplete: (index, block) => {
      clear();
      callbacks.onContentBlockComplete?.(index, block);
    },
    onToolUseDetected: (toolUse) => {
      clear();
      callbacks.onToolUseDetected?.(toolUse);
    },
    onToolInputDelta: (id, partialInput) => {
      clear();
      callbacks.onToolInputDelta?.(id, partialInput);
    },
    onEncryptedThinking: (id, encryptedContent) => {
      clear();
      callbacks.onEncryptedThinking?.(id, encryptedContent);
    },
    onMessageComplete: () => {
      clear();
      callbacks.onMessageComplete?.();
    },
  };
}
