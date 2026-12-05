import { useRef } from 'react';

import { FooterNoticeTone } from '@/components/enums';
import { MOUSE_FOCUS_CLICK_NOTICE_MS } from '@/components/mouse/constants';
import type {
  MouseClickControls,
  MouseCopyNotice,
  MouseSelectionControls,
} from '@/components/mouse/types';
import { getLastSelection } from '@/components/mouse/useMouseSelection';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressProvider } from '@/contexts/KeypressProvider';
import { useMouseHandler } from '@/hooks/useKeypressHandler';
import { getI18n } from '@/i18n';
import { MouseAction, MouseButton } from '@/keyboard/enums';
import type { MouseEvent } from '@/keyboard/types';

interface UseMouseClickOptions {
  selection: MouseSelectionControls;
  /** Acts on a click, given its press; false when it hit nothing. */
  onClick: (press: MouseEvent) => boolean;
  /**
   * What a click acts on at a cell, compared by identity: a click whose
   * release finds another one there does nothing, as when an answered
   * prompt gives way to the next one while the button is held.
   */
  getTarget?: (column: number, row: number) => unknown;
  /** Says a press only focused the terminal. */
  showNotice: (notice: MouseCopyNotice) => void;
  /** A press it took, which the surface's own mouse handlers never see. */
  onPressTaken?: () => void;
  isActive?: boolean;
}

/**
 * Clicks on a full-screen surface: a left press acts on its release in the
 * cell it landed in, so a press dragged away selects text instead, and a
 * second press there selects a word rather than acting again. The press
 * that focused the terminal, its drag and its release do nothing, ahead of
 * every other mouse handler. A middle press pastes the last mouse selection
 * into whatever takes a paste, as a terminal pastes its primary selection.
 */
export function useMouseClick({
  selection,
  onClick,
  getTarget,
  showNotice,
  onPressTaken,
  isActive = true,
}: UseMouseClickOptions): MouseClickControls {
  const keypress = useKeypressProvider();
  const focusClickRef = useRef(false);
  const clickRef = useRef<{ press: MouseEvent; target: unknown }>(undefined);
  useMouseHandler(
    (event) => {
      if (event.action === MouseAction.Press) {
        // As the press arrived: one queued behind a slow commit is still the
        // click that focused the terminal, whatever focus reports followed.
        focusClickRef.current = keypress.getArrival?.().focusClick ?? false;
        if (focusClickRef.current) {
          showNotice({
            text: getI18n().t('common:footer.focusClick'),
            tone: FooterNoticeTone.Muted,
            hideAfter: MOUSE_FOCUS_CLICK_NOTICE_MS,
          });
          onPressTaken?.();
          return true;
        }
        if (event.button !== MouseButton.Middle) return false;
        // Not the system clipboard, which a remote session cannot read. An
        // empty paste would make the chat input read it for an image. Taken
        // once pasted, so a second surface's handler pastes it no more.
        const text = getLastSelection();
        if (!text) return false;
        keypress.deliverPaste?.(text);
        onPressTaken?.();
        return true;
      }
      if (!focusClickRef.current) return false;
      if (event.action === MouseAction.Drag) return true;
      if (event.action === MouseAction.Release) {
        focusClickRef.current = false;
        return true;
      }
      // A report without a button held means its release went missing.
      if (event.action === MouseAction.Move) focusClickRef.current = false;
      return false;
    },
    { layer: KeypressLayer.System, isActive }
  );

  return {
    follow: (event) => {
      // A click belongs to the left button: a right or middle release must
      // not end the one it holds, but it says where the pointer is, as a
      // drag would. A release that names no button still ends it, as some
      // terminals report every release so.
      if (
        event.action === MouseAction.Release &&
        (event.button === MouseButton.Right ||
          event.button === MouseButton.Middle)
      ) {
        const press = clickRef.current?.press;
        if (press?.column === event.column && press.row === event.row) {
          return true;
        }
        clickRef.current = undefined;
        selection.follow({ ...event, action: MouseAction.Drag });
        return true;
      }
      const click = clickRef.current;
      if (
        !click ||
        (event.action !== MouseAction.Drag &&
          event.action !== MouseAction.Release)
      ) {
        return false;
      }
      const { press } = click;
      if (event.column !== press.column || event.row !== press.row) {
        clickRef.current = undefined;
        return false;
      }
      if (event.action === MouseAction.Drag) return false;
      clickRef.current = undefined;
      selection.follow(event);
      // A double or triple click selected a word or line instead.
      if (
        selection.getKey() === undefined &&
        getTarget?.(press.column, press.row) === click.target &&
        onClick(press)
      ) {
        selection.clear();
        return 'commit';
      }
      return true;
    },
    press: (event) => {
      clickRef.current = {
        press: event,
        target: getTarget?.(event.column, event.row),
      };
    },
    cancel: () => {
      clickRef.current = undefined;
    },
  };
}
