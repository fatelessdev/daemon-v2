/**
 * KeypressProvider-compatible TextInput component.
 *
 * Drop-in replacement for ink-text-input that receives input through
 * KeypressProvider's subscribe/unsubscribe pattern instead of Ink's useInput.
 * This eliminates the stdin conflict where KeypressProvider (flowing mode) and
 * ink-text-input's useInput (paused mode) compete for the same data.
 *
 * It subscribes like every other consumer, so it cooperates with the chat
 * input and other KeypressProvider consumers like useEscapeHandler.
 */

import chalk from 'chalk';
import { Box, Text } from 'ink';
import {
  useState,
  useLayoutEffect,
  useCallback,
  useContext,
  useMemo,
  useRef,
} from 'react';

import {
  buildTextInputWrappedLayout,
  getTextInputViewport,
  locateTextInputCursor,
  moveTextInputCursorRow,
} from '@/components/common/inputLayout';
import type { TextInputProps } from '@/components/types';
import { KeypressLayer } from '@/contexts/enums';
import { KeypressContext } from '@/contexts/KeypressProvider';
import type { KeypressContextValue } from '@/contexts/types';
import { KeyEventKind, NamedKey } from '@/keyboard/enums';
import { hasAltFamily, isKey } from '@/keyboard/keyEventMatcher';
import { resolveTextEditingIntent } from '@/keyboard/textEditingIntents';
import type { KeyEvent } from '@/keyboard/types';
import { sliceByDisplayWidth } from '@/utils/displayWidth';
import {
  applyEnterNewline,
  applyTextEditingIntent,
  normalizePasteText,
} from '@/utils/textEditing';

function renderPlaceholder(
  placeholder: string,
  showCursor: boolean,
  focus: boolean,
  color: string | undefined
): string | undefined {
  const paint = color ? chalk.hex(color).bold : chalk.grey;
  if (!showCursor || !focus) {
    return placeholder ? paint(placeholder) : undefined;
  }
  if (!placeholder) {
    return chalk.inverse(' ');
  }
  return chalk.inverse(placeholder[0]) + paint(placeholder.slice(1));
}

function getBoundedLineWidth(
  width: number,
  reservesCursorColumn: boolean
): number {
  return Math.max(1, Math.floor(width) - (reservesCursorColumn ? 1 : 0));
}

export function TextInput({
  value,
  onChange,
  onSubmit,
  placeholder = '',
  placeholderColor,
  focus = true,
  showCursor = true,
  mask,
  width,
  maxVisibleRows,
  onVisibleRowCountChange,
  shouldIgnoreInput,
  multiline,
  onUpArrowAtTop,
  onDownArrowAtBottom,
}: TextInputProps) {
  const [cursorOffset, setCursorOffset] = useState(value.length);

  // Refs to avoid stale closures in the subscription handler
  const cursorOffsetRef = useRef(cursorOffset);
  const valueRef = useRef(value);
  const onChangeRef = useRef(onChange);
  const onSubmitRef = useRef(onSubmit);
  const shouldIgnoreInputRef = useRef(shouldIgnoreInput);

  const clampedCursor = Math.min(cursorOffset, value.length);
  if (clampedCursor !== cursorOffset) {
    setCursorOffset(clampedCursor);
  }

  cursorOffsetRef.current = clampedCursor;
  valueRef.current = value;
  onChangeRef.current = onChange;
  onSubmitRef.current = onSubmit;
  shouldIgnoreInputRef.current = shouldIgnoreInput;

  const keypressProvider = useContext(KeypressContext) as
    | KeypressContextValue
    | undefined;

  const applyEdit = useCallback(
    (result: { value: string; cursorOffset: number }) => {
      // Update valueRef immediately so subsequent keypress events in the same
      // synchronous batch (e.g. when terminal.write('stripe') delivers all 6
      // chars before React re-renders) see the latest value.
      valueRef.current = result.value;
      cursorOffsetRef.current = result.cursorOffset;
      onChangeRef.current(result.value);
      setCursorOffset(result.cursorOffset);
    },
    []
  );

  const moveCursor = useCallback((newOffset: number) => {
    setCursorOffset(newOffset);
    cursorOffsetRef.current = newOffset;
  }, []);

  const handleKeyEvent = useCallback(
    (event: KeyEvent): boolean => {
      const currentValue = valueRef.current;
      const cursor = cursorOffsetRef.current;

      // --- Paste ---
      if (event.kind === KeyEventKind.Paste) {
        const cleaned = normalizePasteText(event.text);
        if (!cleaned) return false;
        applyEdit({
          value:
            currentValue.slice(0, cursor) +
            cleaned +
            currentValue.slice(cursor),
          cursorOffset: cursor + cleaned.length,
        });
        return true;
      }

      // --- Vertical movement: wrapped rows, then the parent at an edge ---
      if (isKey(event, NamedKey.UpArrow) || isKey(event, NamedKey.DownArrow)) {
        // Modified arrows are parent chords (e.g. transcript scroll). A wheel
        // step is for the list around the field: the caret never follows it.
        const { ctrl, shift } = event.modifiers;
        if (
          !multiline ||
          ctrl ||
          shift ||
          hasAltFamily(event.modifiers) ||
          keypressProvider?.getArrival?.().wheel
        ) {
          return false;
        }
        const rowOffset = moveTextInputCursorRow(
          locateTextInputCursor({
            wrappedLayout: buildTextInputWrappedLayout({
              value: currentValue,
              maxLineWidth: getBoundedLineWidth(width, showCursor && focus),
            }),
            cursorOffset: cursor,
          }),
          event.key === NamedKey.UpArrow ? -1 : 1
        );
        if (rowOffset !== undefined) {
          moveCursor(rowOffset);
          return true;
        }
        const onEdge =
          event.key === NamedKey.UpArrow ? onUpArrowAtTop : onDownArrowAtBottom;
        if (!onEdge) return false;
        onEdge();
        return true;
      }

      // --- Keys to ignore (parent handles) ---
      if (isKey(event, NamedKey.Tab) || isKey(event, NamedKey.Escape)) {
        return false;
      }

      // --- Enter, and a raw LF that only ever inserts a newline ---
      const newline = multiline
        ? applyEnterNewline(currentValue, cursor, event)
        : undefined;
      if (newline) {
        applyEdit(newline);
        return true;
      }
      if (isKey(event, NamedKey.Return)) {
        const submitHandler = onSubmitRef.current;
        if (!submitHandler) return false;
        submitHandler(currentValue);
        return true;
      }

      // --- Canonical text-editing chords (same keymap as the main input) ---
      const intent = resolveTextEditingIntent(event);
      if (intent !== undefined) {
        const result = applyTextEditingIntent(currentValue, cursor, intent);
        if (result.value !== currentValue) {
          applyEdit(result);
        } else if (result.cursorOffset !== cursor) {
          moveCursor(result.cursorOffset);
        }
        return true;
      }

      // Unmatched modifier chords (Ctrl+C, Cmd+C/X/Z, ...) are not text
      // input; let the parent or app-level handlers own them.
      if (event.modifiers.ctrl || hasAltFamily(event.modifiers)) {
        return false;
      }

      // --- Arrow keys ---
      if (isKey(event, NamedKey.LeftArrow)) {
        if (showCursor && cursor > 0) moveCursor(cursor - 1);
        return true;
      }
      if (isKey(event, NamedKey.RightArrow)) {
        if (showCursor && cursor < currentValue.length) moveCursor(cursor + 1);
        return true;
      }

      // --- Regular character input ---
      if (event.kind === KeyEventKind.Character) {
        if (shouldIgnoreInputRef.current?.(event)) {
          return true;
        }
        applyEdit({
          value:
            currentValue.slice(0, cursor) +
            event.char +
            currentValue.slice(cursor),
          cursorOffset: cursor + event.char.length,
        });
        return true;
      }
      return false;
    },
    [
      applyEdit,
      focus,
      keypressProvider,
      moveCursor,
      multiline,
      onDownArrowAtBottom,
      onUpArrowAtTop,
      showCursor,
      width,
    ]
  );

  // Stable reference that delegates to the latest handleKeyEvent
  const stableHandlerRef = useRef(handleKeyEvent);
  stableHandlerRef.current = handleKeyEvent;
  const stableHandler = useCallback(
    (event: KeyEvent) => stableHandlerRef.current(event),
    []
  );

  // Subscribe to KeypressProvider when focused
  useLayoutEffect(() => {
    if (!keypressProvider || !focus) return undefined;

    keypressProvider.subscribe(stableHandler, {
      layer: KeypressLayer.Input,
      editsText: true,
      holdsText: () => valueRef.current !== '',
    });
    return () => {
      keypressProvider.unsubscribe(stableHandler);
    };
  }, [keypressProvider, focus, stableHandler]);

  // --- Render ---
  const displayValue = mask ? mask.repeat(value.length) : value;
  const boundedLineWidth =
    width === undefined
      ? undefined
      : getBoundedLineWidth(width, showCursor && focus);
  const boundedWrappedLayout = useMemo(
    () =>
      boundedLineWidth === undefined
        ? undefined
        : buildTextInputWrappedLayout({
            value: displayValue,
            maxLineWidth: boundedLineWidth,
          }),
    [boundedLineWidth, displayValue]
  );
  const boundedLayout = useMemo(
    () =>
      boundedWrappedLayout
        ? locateTextInputCursor({
            wrappedLayout: boundedWrappedLayout,
            cursorOffset: clampedCursor,
          })
        : undefined,
    [boundedWrappedLayout, clampedCursor]
  );
  const boundedViewport = useMemo(
    () =>
      boundedLayout
        ? getTextInputViewport({ layout: boundedLayout, maxVisibleRows })
        : undefined,
    [boundedLayout, maxVisibleRows]
  );
  const boundedViewportRowCount = boundedViewport?.rowCount;

  useLayoutEffect(() => {
    if (boundedViewportRowCount !== undefined) {
      onVisibleRowCountChange?.(boundedViewportRowCount);
    }
  }, [boundedViewportRowCount, onVisibleRowCountChange]);

  if (boundedViewport && width !== undefined) {
    const safeWidth = Math.max(1, Math.floor(width));
    const placeholderSlice = sliceByDisplayWidth(
      placeholder,
      boundedLineWidth ?? safeWidth
    ).slice;

    return (
      <Box flexDirection="column" width={safeWidth}>
        {boundedViewport.displayLines.map((line, index) => {
          const isCursorLine = index === boundedViewport.cursorLine;
          const lineMeta = boundedViewport.lineMapping[index];
          const key = `${lineMeta?.rawLineIndex ?? index}-${lineMeta?.bufferStart ?? index}`;

          if (displayValue.length === 0 && index === 0) {
            return (
              <Text key={key}>
                {renderPlaceholder(
                  placeholderSlice,
                  showCursor,
                  focus,
                  placeholderColor
                )}
              </Text>
            );
          }

          if (!isCursorLine || !showCursor || !focus) {
            return <Text key={key}>{line}</Text>;
          }

          const beforeCursor = line.slice(0, boundedViewport.cursorCol);
          const atCursor = line[boundedViewport.cursorCol] ?? ' ';
          const afterCursor = line.slice(boundedViewport.cursorCol + 1);
          return (
            <Text key={key}>
              {beforeCursor}
              {chalk.inverse(atCursor)}
              {afterCursor}
            </Text>
          );
        })}
      </Box>
    );
  }

  let renderedValue = displayValue;
  const renderedPlaceholder = renderPlaceholder(
    placeholder,
    showCursor,
    focus,
    placeholderColor
  );

  if (showCursor && focus) {
    if (displayValue.length > 0) {
      renderedValue = '';
      for (let i = 0; i < displayValue.length; i++) {
        renderedValue +=
          i === clampedCursor
            ? chalk.inverse(displayValue[i])
            : displayValue[i];
      }
      if (clampedCursor === displayValue.length) {
        renderedValue += chalk.inverse(' ');
      }
    } else {
      renderedValue = chalk.inverse(' ');
    }
  }

  return (
    <Text>{displayValue.length > 0 ? renderedValue : renderedPlaceholder}</Text>
  );
}
