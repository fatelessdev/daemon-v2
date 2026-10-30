import { createContext } from 'react';

import type { ConfirmInterruptWiring } from '@/components/panes/types';

export const ConfirmInterruptContext =
  createContext<ConfirmInterruptWiring | null>(null);
