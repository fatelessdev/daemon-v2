/**
 * Hook to provide random placeholder text for the chat input
 */

import { useState } from 'react';

import { pickRandomPlaceholder } from '@/components/chat/randomPlaceholder';

/**
 * Drawn once per mount. `seed` is a pick an earlier surface already showed
 * for this composer (the startup shell), so the row does not change text at
 * the handoff.
 */
export function useRandomPlaceholder(
  isEnabled: boolean,
  seed?: string
): string {
  const [placeholder] = useState(() => {
    if (!isEnabled) return '';
    return seed ?? pickRandomPlaceholder();
  });

  return placeholder;
}
