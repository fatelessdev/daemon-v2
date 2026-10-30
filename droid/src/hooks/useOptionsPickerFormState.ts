import { useRef, useState } from 'react';

import { createOptionsPickerState } from '@/components/OptionsPicker';
import type { PendingPickerPrompt } from '@/hooks/types';
import type { OptionsPickerState } from '@/services/askUser/types';

import type { Dispatch, SetStateAction } from 'react';

interface KeyedPickerFormState {
  toolCallId: string;
  state: OptionsPickerState;
}

/**
 * Owns the picker's form state above the input area, the way
 * `askUserFormState` does for questionnaires: the Ctrl+O transcript toggle
 * unmounts whatever the input area renders, and a Ctrl+R refresh unmounts the
 * picker until the tool re-issues the request, so the toggles and filter must
 * survive both. The state is keyed by tool call, so a new picker never
 * inherits the previous one's draft.
 */
export function useOptionsPickerFormState(
  pending: PendingPickerPrompt | null
): {
  state: OptionsPickerState;
  onStateChange: Dispatch<SetStateAction<OptionsPickerState>>;
} | null {
  const [keyed, setKeyed] = useState<KeyedPickerFormState | null>(null);
  // The current tool call, read by updaters at call time: an updater a
  // previous picker handed to something asynchronous must not overwrite the
  // draft of the picker that replaced it.
  const currentToolCallIdRef = useRef<string | null>(null);
  currentToolCallIdRef.current = pending?.toolCallId ?? null;
  if (!pending) {
    return null;
  }
  const { toolCallId, picker } = pending;
  const state =
    keyed?.toolCallId === toolCallId
      ? keyed.state
      : createOptionsPickerState(picker);
  const onStateChange: Dispatch<SetStateAction<OptionsPickerState>> = (
    update
  ) => {
    if (currentToolCallIdRef.current !== toolCallId) {
      return;
    }
    setKeyed((prev) => {
      const base =
        prev?.toolCallId === toolCallId
          ? prev.state
          : createOptionsPickerState(picker);
      return {
        toolCallId,
        state: typeof update === 'function' ? update(base) : update,
      };
    });
  };
  return { state, onStateChange };
}
