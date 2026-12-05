import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';

interface UseEscapeHandlerOptions {
  isActive?: boolean;
}

/**
 * Calls `onEscape` on Esc while `isActive`. It subscribes on the Overlay
 * layer, ahead of Navigation handlers and of a focused TextInput.
 */
export function useEscapeHandler(
  onEscape: () => void,
  { isActive = true }: UseEscapeHandlerOptions = {}
): void {
  useKeypressHandler(
    (event) => {
      if (!matchKeyboardChord(event, 'escape')) return false;
      onEscape();
      return true;
    },
    { isActive, layer: KeypressLayer.Overlay }
  );
}
