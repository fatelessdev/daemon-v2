import { CustomModelsContext } from '@/components/custom-models/CustomModelsContext';
import { ConfirmInterruptContext } from '@/components/panes/ConfirmInterruptContext';
import { FlowPanesContext } from '@/components/panes/FlowPanesContext';
import { ManagerPanesContext } from '@/components/panes/ManagerPanesContext';
import { ModelSelectorPaneContext } from '@/components/panes/ModelSelectorPane';
import {
  BtwPaneContext,
  PickerPanesContext,
} from '@/components/panes/PickerPanesContext';

import type { ContextType, ReactNode } from 'react';

interface PaneProvidersProps {
  customModelsWiring: ContextType<typeof CustomModelsContext>;
  modelSelectorWiring: ContextType<typeof ModelSelectorPaneContext>;
  pickerPanesWiring: ContextType<typeof PickerPanesContext>;
  btwPaneWiring: ContextType<typeof BtwPaneContext>;
  managerPanesWiring: ContextType<typeof ManagerPanesContext>;
  flowPanesWiring: ContextType<typeof FlowPanesContext>;
  confirmInterruptWiring: ContextType<typeof ConfirmInterruptContext>;
  children: ReactNode;
}

/**
 * Centralizes the pane-slot context providers that expose `app.tsx`'s live
 * wiring to the bottom-pane surfaces. Rendering a single `<PaneProviders>`
 * around `<PaneHost>` keeps the input-area render site readable instead of a
 * six-deep provider pyramid. Each wiring prop is typed off its own context so
 * the prop shapes stay in exact sync with the providers.
 */
export function PaneProviders({
  customModelsWiring,
  modelSelectorWiring,
  pickerPanesWiring,
  btwPaneWiring,
  managerPanesWiring,
  flowPanesWiring,
  confirmInterruptWiring,
  children,
}: PaneProvidersProps): ReactNode {
  return (
    <ModelSelectorPaneContext.Provider value={modelSelectorWiring}>
      <PickerPanesContext.Provider value={pickerPanesWiring}>
        <BtwPaneContext.Provider value={btwPaneWiring}>
          <ManagerPanesContext.Provider value={managerPanesWiring}>
            <FlowPanesContext.Provider value={flowPanesWiring}>
              <ConfirmInterruptContext.Provider value={confirmInterruptWiring}>
                <CustomModelsContext.Provider value={customModelsWiring}>
                  {children}
                </CustomModelsContext.Provider>
              </ConfirmInterruptContext.Provider>
            </FlowPanesContext.Provider>
          </ManagerPanesContext.Provider>
        </BtwPaneContext.Provider>
      </PickerPanesContext.Provider>
    </ModelSelectorPaneContext.Provider>
  );
}
