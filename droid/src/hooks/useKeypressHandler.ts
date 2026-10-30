import { useCallback, useContext, useLayoutEffect, useRef } from 'react';

import { KeypressLayer } from '@/contexts/enums';
import { KeypressContext } from '@/contexts/KeypressProvider';
import type {
  KeypressContextValue,
  KeypressHandlerResult,
} from '@/contexts/types';
import { KeyEventKind } from '@/keyboard/enums';
import type { KeyEvent, KeyPress } from '@/keyboard/types';

type KeyPressHandler = (
  event: KeyPress
) => KeypressHandlerResult | Promise<KeypressHandlerResult>;

interface UseKeypressHandlerOptions {
  isActive?: boolean;
  layer?: KeypressLayer;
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
  const { isActive = true, layer = KeypressLayer.Input } = options;

  const keypressProvider = useContext(KeypressContext) as
    | KeypressContextValue
    | undefined;

  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  const stableHandler = useCallback((event: KeyEvent) => {
    if (event.kind === KeyEventKind.Paste) {
      return false;
    }
    const result = handlerRef.current(event);
    return result instanceof Promise ? true : result;
  }, []);

  useLayoutEffect(() => {
    if (!keypressProvider || !isActive) return undefined;

    keypressProvider.subscribe(stableHandler, { layer });
    return () => keypressProvider.unsubscribe(stableHandler);
  }, [keypressProvider, isActive, layer, stableHandler]);
}
