import { createContext } from 'react';

import type { CustomModelsManager } from '@/components/custom-models/CustomModelsManager';
import type { RemoteMachine } from '@/components/remote-settings/types';

export const CustomModelsContext = createContext<
  | {
      manager: CustomModelsManager;
      open: () => void;
      /** Opens the custom models of a droid's machine instead of this one's. */
      openOnMachine?: (target: RemoteMachine) => void;
      /** Set while the pane shows another machine's custom models. */
      machine?: string;
    }
  | undefined
>(undefined);
