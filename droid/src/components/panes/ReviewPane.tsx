import { Box } from 'ink';
import { useContext } from 'react';

import { FlowPanesContext } from '@/components/panes/FlowPanesContext';
import { ReviewOverlay } from '@/components/review/ReviewOverlay';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/review` multi-step flow as a bottom pane (architecture §4 Wizard/flow
 * variant). The review controller advances through preset/base-branch/commit/
 * progress steps while open, so the live controller comes from
 * {@link FlowPanesContext}; the host mirrors open/close via effect-sync off
 * `reviewController.show`. `ReviewOverlay` has no internal Esc handler, so the
 * app-level Navigation handler owns step-back/close (that is why the registry
 * entry sets `ownsInput` — the pane declines Esc so it reaches that handler).
 */
export function ReviewPane({
  width,
}: PaneComponentProps<PaneKind.Review>): ReactElement {
  const wiring = useContext(FlowPanesContext);
  if (!wiring) {
    return <Box />;
  }
  return <ReviewOverlay width={width} controller={wiring.reviewController} />;
}
