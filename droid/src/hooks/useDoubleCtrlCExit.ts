import { useRef } from 'react';

import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useMountEffect } from '@/hooks/useMountEffect';
import { getI18n } from '@/i18n';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { exitWithCodeSync } from '@/utils/exitWithCode';

const CTRL_C_EXIT_WINDOW_MS = 2000;

/**
 * Double Ctrl+C exit for screens that render before the app's own Ctrl+C
 * handler mounts: the first press prints the exit hint, a second press within
 * the window exits. Presses are never consumed.
 */
export function useDoubleCtrlCExit({
  isActive = true,
}: { isActive?: boolean } = {}): void {
  const armedTimerRef = useRef<NodeJS.Timeout | null>(null);

  useMountEffect(() => () => {
    if (armedTimerRef.current) clearTimeout(armedTimerRef.current);
  });

  useKeypressHandler(
    (event) => {
      if (!matchKeyboardChord(event, 'ctrl-c')) return;
      if (armedTimerRef.current) {
        exitWithCodeSync(0);
        return;
      }
      process.stdout.write(getI18n().t('common:process.ctrlCToExit'));
      armedTimerRef.current = setTimeout(() => {
        armedTimerRef.current = null;
      }, CTRL_C_EXIT_WINDOW_MS);
    },
    { isActive }
  );
}
