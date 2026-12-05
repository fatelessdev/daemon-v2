import { Box, Text } from 'ink';
import { useRef, useState, type ReactNode } from 'react';

import { COLORS } from '@/components/chat/themedColors';
import {
  MODAL_CHROME_COLUMNS,
  MODAL_CHROME_ROWS,
  MODAL_MARGIN_COLUMNS,
  MODAL_MARGIN_ROWS,
  MODAL_MIN_SCREEN_COLUMNS,
  MODAL_MIN_SCREEN_ROWS,
} from '@/components/common/constants';
import type { ModalBox, MouseTarget } from '@/components/common/types';
import {
  MouseTargetsContext,
  pressMouseTarget,
} from '@/components/common/useMouseTarget';
import { KeypressLayer } from '@/contexts/enums';
import { useMouseHandler } from '@/hooks/useKeypressHandler';
import { MouseAction, MouseButton } from '@/keyboard/enums';
import type { MouseEvent } from '@/keyboard/types';

/**
 * Where a modal sits on a `screenWidth` × `screenHeight` screen: centered, at
 * most `maxWidth` wide and `maxHeight` tall, inside a margin that lets the
 * screen behind it show around its edges. A screen too small to spare the
 * margin gives the modal all of itself.
 */
export function getModalBox(
  screenWidth: number,
  screenHeight: number,
  maxWidth: number,
  maxHeight = Number.POSITIVE_INFINITY
): ModalBox {
  const roomy =
    screenWidth >= MODAL_MIN_SCREEN_COLUMNS &&
    screenHeight >= MODAL_MIN_SCREEN_ROWS;
  const marginColumns = roomy ? MODAL_MARGIN_COLUMNS : 0;
  const marginRows = roomy ? MODAL_MARGIN_ROWS : 0;
  const width = Math.max(
    1,
    Math.min(maxWidth, screenWidth - 2 * marginColumns)
  );
  const height = Math.max(
    1,
    Math.min(maxHeight, screenHeight - 2 * marginRows)
  );
  return {
    left: Math.max(0, Math.floor((screenWidth - width) / 2)),
    top: Math.max(0, Math.floor((screenHeight - height) / 2)),
    width,
    height,
    contentWidth: Math.max(1, width - MODAL_CHROME_COLUMNS),
    contentRows: Math.max(1, height - MODAL_CHROME_ROWS),
  };
}

/**
 * {@link getModalBox}, narrowed to the columns `fitWidth` says its content
 * draws in when offered the box's, no taller than its `contentRows` once
 * known, and centered again.
 */
export function getFittedModalBox(
  screenWidth: number,
  screenHeight: number,
  maxWidth: number,
  fitWidth: ((contentWidth: number) => number) | undefined,
  contentRows?: number
): ModalBox {
  const maxHeight =
    contentRows === undefined
      ? Number.POSITIVE_INFINITY
      : contentRows + MODAL_CHROME_ROWS;
  const box = getModalBox(screenWidth, screenHeight, maxWidth, maxHeight);
  const fitted = fitWidth?.(box.contentWidth) ?? box.contentWidth;
  return fitted < box.contentWidth
    ? getModalBox(
        screenWidth,
        screenHeight,
        fitted + MODAL_CHROME_COLUMNS,
        maxHeight
      )
    : box;
}

function isInside(box: ModalBox, { column, row }: MouseEvent): boolean {
  return (
    column >= box.left &&
    column < box.left + box.width &&
    row >= box.top &&
    row < box.top + box.height
  );
}

interface ModalProps {
  box: ModalBox;
  title: string;
  /** Closes it on a click outside it; without it, such a click does nothing. */
  onDismiss: (() => void) | undefined;
  /** Drawn `box.contentWidth` wide and at most `box.contentRows` tall. */
  children: ReactNode;
}

/**
 * A bordered panel drawn over the whole screen at `box`, blanking what is
 * behind it, so the screen beneath stays mounted as it was. It must be the
 * last thing its screen draws, so nothing paints over it. It takes every
 * mouse report while it shows: a click on a target inside it acts on that
 * target, a click outside it calls `onDismiss`, and its content takes the
 * wheel ahead of it or nothing does. The keys are its host's to take.
 */
export function Modal({ box, title, onDismiss, children }: ModalProps) {
  const [targets] = useState(() => new Set<MouseTarget>());
  const pressRef = useRef<MouseEvent>(undefined);
  useMouseHandler(
    (event) => {
      if (
        event.action === MouseAction.Press &&
        event.button === MouseButton.Left
      ) {
        pressRef.current = event;
        return true;
      }
      if (event.action === MouseAction.Release) {
        const press = pressRef.current;
        pressRef.current = undefined;
        if (!press) return true;
        if (!isInside(box, press) && !isInside(box, event)) {
          onDismiss?.();
        } else if (press.column === event.column && press.row === event.row) {
          pressMouseTarget(targets, event.column, event.row);
        }
      }
      return true;
    },
    { layer: KeypressLayer.Overlay }
  );

  const blank = Array.from({ length: box.height }, () =>
    ' '.repeat(box.width)
  ).join('\n');
  return (
    <Box
      position="absolute"
      top={box.top}
      left={box.left}
      width={box.width}
      height={box.height}
      flexDirection="column"
    >
      <Box position="absolute" top={0} left={0}>
        <Text>{blank}</Text>
      </Box>
      <Box
        borderStyle="round"
        borderColor={COLORS.primary}
        width={box.width}
        height={box.height}
        paddingX={1}
        flexDirection="column"
      >
        <Text bold color={COLORS.primary} wrap="truncate-end">
          {title}
        </Text>
        <MouseTargetsContext.Provider value={targets}>
          <Box
            width={box.contentWidth}
            maxHeight={box.contentRows}
            flexDirection="column"
          >
            {children}
          </Box>
        </MouseTargetsContext.Provider>
      </Box>
    </Box>
  );
}
