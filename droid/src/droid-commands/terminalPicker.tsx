import { render } from 'ink';

import { OptionsPicker } from '@/components/OptionsPicker';
import { KeypressLayer } from '@/contexts/enums';
import { KeypressProvider } from '@/contexts/KeypressProvider';
import type { DroidCommandPicker } from '@/droid-commands/types';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';

import type { PickOptionsResult } from '@factory/droid-sdk-core/protocol/droid';

interface TerminalPickerProps {
  picker: DroidCommandPicker;
  reloads: boolean;
  onComplete: (result: PickOptionsResult) => void;
  onCancel: () => void;
}

/** Ctrl+C cancels like Esc, so both go through the path that erases the panel. */
function TerminalPicker({
  picker,
  reloads,
  onComplete,
  onCancel,
}: TerminalPickerProps) {
  useKeypressHandler(
    (event) => {
      if (!matchKeyboardChord(event, 'ctrl-c')) return false;
      onCancel();
      return true;
    },
    { layer: KeypressLayer.System }
  );
  return (
    <OptionsPicker
      request={picker}
      standalone={{ reloads }}
      onComplete={onComplete}
      onCancel={onCancel}
    />
  );
}

/**
 * Shows one picker on this terminal and resolves with the person's answer,
 * or undefined when they cancel it (Esc or Ctrl+C). With `reloads`, Ctrl+R
 * answers `refresh` for the caller to show the picker again on fresh rows.
 */
export async function pickInTerminal(
  picker: DroidCommandPicker,
  { reloads }: { reloads: boolean }
): Promise<PickOptionsResult | undefined> {
  const answer = Promise.withResolvers<PickOptionsResult | undefined>();
  const instance = render(
    <KeypressProvider>
      <TerminalPicker
        picker={picker}
        reloads={reloads}
        onComplete={answer.resolve}
        onCancel={() => answer.resolve(undefined)}
      />
    </KeypressProvider>,
    { exitOnCtrlC: false, patchConsole: false }
  );
  const result = await answer.promise;
  // Erase the picker so a refreshed one, or the command's output, takes its place.
  instance.clear();
  instance.unmount();
  return result;
}
