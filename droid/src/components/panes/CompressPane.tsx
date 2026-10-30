import { Box } from 'ink';
import { useContext } from 'react';

import { CompactionConfirmation } from '@/components/CompactionConfirmation';
import { PickerPanesContext } from '@/components/panes/PickerPanesContext';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/compress` and `/handoff` confirmation as a bottom pane (architecture §4 Confirm
 * variant, idle). Enter confirms compaction (the pane closes and the app shows
 * the processing status); Esc cancels with no change. The in-flight processing
 * status lives in the fallback area, not this pane.
 */
export function CompressPane({
  payload,
}: PaneComponentProps<PaneKind.Compress>): ReactElement {
  const wiring = useContext(PickerPanesContext);
  const { instructions, currentSessionId, mode } = payload ?? {};
  if (!wiring) {
    return <Box />;
  }
  return (
    <CompactionConfirmation
      currentSessionId={currentSessionId}
      isProcessing={false}
      instructions={instructions}
      mode={mode}
      onCancel={wiring.onCompactCancel}
      onAbort={wiring.onCompactAbort}
      onConfirm={() => {
        void wiring.onCompactConfirm();
      }}
    />
  );
}
