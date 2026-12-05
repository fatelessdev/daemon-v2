import { createContext, useContext, useRef } from 'react';

import { MENU_WHEEL_STEP_MS } from '@/components/mouse/constants';
import type { MenuWheelOptions } from '@/components/mouse/types';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressProvider } from '@/contexts/KeypressProvider';
import { useMouseHandler } from '@/hooks/useKeypressHandler';
import { NO_MODIFIERS } from '@/keyboard/constants';
import { KeyEventKind, MouseAction, NamedKey } from '@/keyboard/enums';

const always = () => true;

/**
 * Cells, zero-based on the screen, where the wheel keeps scrolling what is
 * under the pointer while a menu is open, as Workstream Control's sidebar
 * does. Asked as each report arrives, so it reads the latest layout.
 */
export const MenuWheelPassThroughContext = createContext<
  (column: number, row: number) => boolean
>(() => false);

/**
 * While `isActive`, the wheel moves the highlight of the menu or pane that
 * owns ↑ and ↓, ahead of any transcript's wheel, so what is behind it stays
 * where it was. A notch is delivered as one ↑ or ↓, at most one per
 * `MENU_WHEEL_STEP_MS` of arrival: a notch a terminal sends as several
 * reports moves it once, and a trackpad's stream at a pace a list can be
 * read at. Each is delivered as a wheel step, which a list that wraps under
 * the arrows stops at its ends.
 */
export function useMenuWheel(
  isActive: boolean,
  { isOpen = always, canMove = always }: MenuWheelOptions = {}
): void {
  const keypress = useKeypressProvider();
  const passesThrough = useContext(MenuWheelPassThroughContext);
  const lastStepAtRef = useRef(Number.NEGATIVE_INFINITY);
  useMouseHandler(
    (event) => {
      const key =
        event.action === MouseAction.WheelUp
          ? NamedKey.UpArrow
          : event.action === MouseAction.WheelDown
            ? NamedKey.DownArrow
            : undefined;
      if (
        key === undefined ||
        !keypress.deliverKey ||
        !isOpen() ||
        passesThrough(event.column, event.row)
      ) {
        return false;
      }
      // Arrival, not now: a notch's later reports wait behind the key its
      // first one delivered, and that key's render.
      const at = keypress.getArrival?.().receivedAtMs ?? performance.now();
      if (at - lastStepAtRef.current >= MENU_WHEEL_STEP_MS && canMove(key)) {
        lastStepAtRef.current = at;
        keypress.deliverKey(
          { kind: KeyEventKind.Named, key, modifiers: NO_MODIFIERS },
          { wheel: true }
        );
      }
      return true;
    },
    // Reads only refs and live state, so a burst needs no commit per report.
    { isActive, layer: KeypressLayer.Overlay, renderBetweenEvents: false }
  );
}
