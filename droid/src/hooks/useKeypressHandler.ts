import { useCallback, useContext, useLayoutEffect, useRef } from 'react';

import { KeypressLayer } from '@/contexts/enums';
import { KeypressContext } from '@/contexts/KeypressProvider';
import type {
  KeypressContextValue,
  KeypressHandlerResult,
} from '@/contexts/types';
import { KeyEventKind } from '@/keyboard/enums';
import type { KeyEvent, KeyPress, MouseEvent } from '@/keyboard/types';

type KeyPressHandler = (
  event: KeyPress
) => KeypressHandlerResult | Promise<KeypressHandlerResult>;

interface UseKeypressHandlerOptions {
  isActive?: boolean;
  layer?: KeypressLayer;
  /**
   * False delivers a burst the handler consumes in one turn, batched into
   * one commit; the handler then reads state that changes within the burst
   * from refs or functional updates. See KeypressSubscribeOptions.
   */
  renderBetweenEvents?: boolean;
}

/** Keeps `handler`, latest render's, subscribed while `isActive`. */
function useKeypressSubscription(
  handler: (event: KeyEvent) => KeypressHandlerResult,
  {
    isActive = true,
    layer = KeypressLayer.Input,
    renderBetweenEvents = true,
  }: UseKeypressHandlerOptions,
  receivesMouse: boolean
): void {
  const keypressProvider = useContext(KeypressContext) as
    | KeypressContextValue
    | undefined;

  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  const stableHandler = useCallback(
    (event: KeyEvent) => handlerRef.current(event),
    []
  );

  useLayoutEffect(() => {
    if (!keypressProvider || !isActive) return undefined;

    keypressProvider.subscribe(stableHandler, {
      layer,
      ...(receivesMouse && { receivesMouse }),
      ...(!renderBetweenEvents && { renderBetweenEvents }),
    });
    return () => keypressProvider.unsubscribe(stableHandler);
  }, [
    keypressProvider,
    isActive,
    layer,
    receivesMouse,
    renderBetweenEvents,
    stableHandler,
  ]);
}

/**
 * Subscribes a key press handler to KeypressProvider, the single stdin
 * consumer. Pastes are not delivered: paste owners subscribe directly. A
 * handler that returns a Promise has consumed the press.
 */
export function useKeypressHandler(
  handler: KeyPressHandler,
  options: UseKeypressHandlerOptions = {}
): void {
  useKeypressSubscription(
    (event) => {
      if (
        event.kind === KeyEventKind.Paste ||
        event.kind === KeyEventKind.Mouse
      ) {
        return false;
      }
      const result = handler(event);
      return result instanceof Promise ? true : result;
    },
    options,
    false
  );
}

/**
 * Subscribes a mouse report handler to KeypressProvider. Reports arrive
 * only while a surface holds mouse reporting on (`holdMouseReporting`).
 */
export function useMouseHandler(
  handler: (event: MouseEvent) => KeypressHandlerResult,
  options: UseKeypressHandlerOptions = {}
): void {
  useKeypressSubscription(
    (event) => (event.kind === KeyEventKind.Mouse ? handler(event) : false),
    options,
    true
  );
}
