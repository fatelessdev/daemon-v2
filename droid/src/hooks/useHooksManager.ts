import { useCallback, useState } from 'react';

import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';

import { HooksFlow } from '@/hooks/enums';
import type { UseHooksManager } from '@/hooks/types';
import type { HookCommandRecord, HooksManagerScope } from '@/services/types';

export function useHooksManager(): UseHooksManager {
  const [show, setShow] = useState(false);
  const [flow, setFlowState] = useState<HooksFlow>(HooksFlow.Browse);
  const [activeScope, setActiveScope] = useState<HooksManagerScope>(
    SettingsLevel.User
  );
  const [selectedHook, setSelectedHook] = useState<HookCommandRecord | null>(
    null
  );

  const open = useCallback(() => {
    setShow(true);
    setFlowState(HooksFlow.Browse);
    setActiveScope(SettingsLevel.User);
    setSelectedHook(null);
  }, []);

  const close = useCallback(() => {
    setShow(false);
    setFlowState(HooksFlow.Browse);
    setActiveScope(SettingsLevel.User);
    setSelectedHook(null);
  }, []);

  const setFlow = useCallback((newFlow: HooksFlow) => {
    setFlowState(newFlow);
  }, []);

  return {
    show,
    open,
    close,
    flow,
    setFlow,
    activeScope,
    setActiveScope,
    selectedHook,
    setSelectedHook,
  };
}
