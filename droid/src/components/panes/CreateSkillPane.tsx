import { Box } from 'ink';
import { useContext } from 'react';

import { CreateSkillFlow } from '@/components/CreateSkillFlow';
import { FlowPanesContext } from '@/components/panes/FlowPanesContext';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/create-skill` wizard as a bottom pane (architecture §4 Wizard/flow
 * variant). The pre-filled description travels in the payload; the start/cancel
 * callbacks come from {@link FlowPanesContext}. `CreateSkillFlow` owns its own
 * Esc handler (cancel), so the registry entry sets `ownsInput`.
 */
export function CreateSkillPane({
  payload,
  width,
}: PaneComponentProps<PaneKind.CreateSkill>): ReactElement {
  const wiring = useContext(FlowPanesContext);
  const { draft } = payload ?? {};
  if (!wiring) {
    return <Box />;
  }
  return (
    <CreateSkillFlow
      width={width}
      initialValue={draft}
      onCancel={wiring.onCreateSkillCancel}
      onStart={wiring.onCreateSkillStart}
    />
  );
}
