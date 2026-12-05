import { useRef, useState } from 'react';

import { MOUSE_FRAME_MS } from '@/components/mouse/constants';
import type { WorkstreamBorder } from '@/components/workstream-control/enums';
import type {
  WorkstreamBorderDrag,
  WorkstreamBorderFrame,
  WorkstreamBorderPress,
  WorkstreamPaneSizes,
  WorkstreamPaneSizesState,
} from '@/components/workstream-control/types';
import {
  dragWorkstreamBorder,
  hitTestWorkstreamBorder,
  pressWorkstreamBorder,
  resetWorkstreamBorder,
} from '@/components/workstream-control/utils';
import { useMountEffect } from '@/hooks/useMountEffect';
import { MouseAction, MouseButton } from '@/keyboard/enums';
import { throttle } from '@/utils/throttle';

// The pane sizes dragged in each workstream, by its orchestrator's session,
// kept for this process only.
const draggedPaneSizes = new Map<string, WorkstreamPaneSizes>();

/**
 * The Overview's pane sizes in the workstream `leadId` leads, fixed for the
 * overlay's life like the rest of its state, as the roster follows the
 * current session: automatic until the user drags a
 * border, then as dragged. A press on a border drags it until the release;
 * a second press on it soon after sizes it automatically again. Terminals
 * report a drag once per cell, faster than Ink paints, so the panes follow
 * the pointer at most once a frame.
 */
export function useWorkstreamPaneSizes(
  leadId: string
): WorkstreamPaneSizesState {
  const [paneSizes, setPaneSizes] = useState<WorkstreamPaneSizes>(
    () => draggedPaneSizes.get(leadId) ?? {}
  );
  const paneSizesRef = useRef(paneSizes);
  const [dragging, setDragging] = useState<{
    border: WorkstreamBorder;
    startSizes: WorkstreamPaneSizes;
  }>();
  // The dragged border and the last cell a report placed the pointer in.
  const dragRef = useRef<WorkstreamBorderDrag>(undefined);
  const lastPressRef = useRef<WorkstreamBorderPress>(undefined);
  const commit = (next: WorkstreamPaneSizes) => {
    if (next === paneSizesRef.current) return;
    paneSizesRef.current = next;
    draggedPaneSizes.set(leadId, next);
    setPaneSizes(next);
  };
  // Created once so a pending update outlives renders; it reads the latest
  // sizes from the ref.
  const [followDrag] = useState(() =>
    throttle((frame: WorkstreamBorderFrame, drag: WorkstreamBorderDrag) => {
      const next = dragWorkstreamBorder(paneSizesRef.current, frame, drag);
      // A press that moved a border isn't half of a double-click.
      if (next !== paneSizesRef.current) lastPressRef.current = undefined;
      commit(next);
    }, MOUSE_FRAME_MS)
  );
  useMountEffect(() => () => followDrag.flush());
  const endDrag = () => {
    if (dragRef.current === undefined) return;
    followDrag.flush();
    dragRef.current = undefined;
    setDragging(undefined);
  };
  const handleBorderMouse: WorkstreamPaneSizesState['handleBorderMouse'] = (
    event,
    { focus, frame }
  ) => {
    const drag = dragRef.current;
    const moved =
      drag !== undefined &&
      (event.column !== drag.column || event.row !== drag.row);
    if (event.action === MouseAction.Drag) {
      if (drag !== undefined && event.button === MouseButton.Left && moved) {
        dragRef.current = { ...drag, column: event.column, row: event.row };
        followDrag(frame, dragRef.current);
      }
      return true;
    }
    // A release away from the last reported cell, when the terminal dropped
    // motion reports, still lands the border under the pointer. One in that
    // cell changes nothing, so a click leaves a border automatic and can pair
    // into a double-click.
    if (event.action === MouseAction.Release && moved) {
      followDrag(frame, { ...drag, column: event.column, row: event.row });
    }
    // Any other report ends a drag, in case its release never arrived.
    endDrag();
    if (event.action === MouseAction.Release) return true;
    if (event.action !== MouseAction.Press) return false;
    // Reports in one burst are handled before the panes draw again, so a
    // press right after a drag finds the borders where the drag left them.
    const border =
      event.button === MouseButton.Left
        ? hitTestWorkstreamBorder(
            paneSizesRef.current,
            { focus, frame },
            event.column,
            event.row
          )
        : undefined;
    if (border === undefined) {
      // Any other press breaks a double-click on a border.
      lastPressRef.current = undefined;
      return false;
    }
    const press = pressWorkstreamBorder(
      lastPressRef.current,
      border,
      performance.now()
    );
    lastPressRef.current = press;
    if (press === undefined) {
      commit(resetWorkstreamBorder(paneSizesRef.current, border));
    } else {
      dragRef.current = { border, column: event.column, row: event.row };
      setDragging({ border, startSizes: paneSizesRef.current });
    }
    return true;
  };
  return {
    paneSizes,
    draggedBorder: dragging?.border,
    dragStartSizes: dragging?.startSizes,
    handleBorderMouse,
    endDrag,
    forgetPress: () => {
      lastPressRef.current = undefined;
    },
  };
}
