import { createContext } from 'react';

import type {
  BtwPaneWiring,
  PickerPanesWiring,
} from '@/components/panes/types';

/**
 * Stable app-side wiring for the picker/confirm bottom panes. Provided by
 * `app.tsx`; null when no provider is mounted, in which case the consuming
 * panes render nothing.
 */
export const PickerPanesContext = createContext<PickerPanesWiring | null>(null);

/** Live wiring for the /btw scroll-view pane. Null when no provider mounted. */
export const BtwPaneContext = createContext<BtwPaneWiring | null>(null);
