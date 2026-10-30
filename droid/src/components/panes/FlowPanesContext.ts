import { createContext } from 'react';

import type { FlowPanesWiring } from '@/components/panes/types';

/**
 * Live app-side wiring for the wizard/flow/modal bottom panes (§4 Wizard/flow
 * variant): /review, /create-skill, /setup-incident-response, bare /loop, and
 * /automations. Provided by `app.tsx`; null when no provider is mounted, in
 * which case the consuming flow panes render nothing.
 */
export const FlowPanesContext = createContext<FlowPanesWiring | null>(null);
