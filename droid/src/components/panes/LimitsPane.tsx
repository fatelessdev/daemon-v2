import { Box } from 'ink';
import { useContext } from 'react';

import { PickerPanesContext } from '@/components/panes/PickerPanesContext';
import { UsageLimitsPanel } from '@/components/UsageLimitsPanel';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/limits` usage panel as a bottom pane (architecture §4). Selecting an
 * action routes through the token-limit handler and closes; Esc cancels.
 */
export function LimitsPane({
  payload,
}: PaneComponentProps<PaneKind.Limits | PaneKind.TokenLimit>): ReactElement {
  const wiring = useContext(PickerPanesContext);
  const {
    limitsData,
    extraUsageBalanceCents,
    currentPreference,
    extraUsageAllowed,
    canManageOverage,
    isCurrentModelCore,
  } = payload ?? {};
  if (!wiring) {
    return <Box />;
  }
  return (
    <UsageLimitsPanel
      limitsData={limitsData}
      extraUsageBalanceCents={extraUsageBalanceCents}
      currentPreference={currentPreference}
      extraUsageAllowed={extraUsageAllowed}
      canManageOverage={canManageOverage}
      isCurrentModelCore={isCurrentModelCore}
      onSelect={wiring.onLimitsSelect}
      onCancel={wiring.onLimitsCancel}
    />
  );
}
