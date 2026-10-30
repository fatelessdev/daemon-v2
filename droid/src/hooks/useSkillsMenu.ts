import { useCallback, useState } from 'react';

import { SkillTab, SkillsFlow } from '@/hooks/enums';
import type { UseSkillsMenu } from '@/hooks/types';

export function useSkillsMenu(): UseSkillsMenu {
  const [show, setShow] = useState(false);
  const [flow, setFlowState] = useState<SkillsFlow>(SkillsFlow.Menu);
  const [activeTab, setActiveTab] = useState<SkillTab>(SkillTab.Effective);
  // Reported up from SkillsMenu so the host can content-size the pane; reset on
  // close so a reopened manager starts on preference sizing until it reloads.
  const [contentRowCount, setContentRowCount] = useState<number | undefined>(
    undefined
  );

  const open = useCallback(() => {
    setShow(true);
  }, []);

  const close = useCallback(() => {
    setShow(false);
    setFlowState(SkillsFlow.Menu);
    setContentRowCount(undefined);
  }, []);

  const setFlow = useCallback((next: SkillsFlow) => {
    setFlowState(next);
  }, []);

  return {
    show,
    open,
    close,
    flow,
    setFlow,
    activeTab,
    setActiveTab,
    contentRowCount,
    setContentRowCount,
  };
}
