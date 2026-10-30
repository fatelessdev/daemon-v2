import { useState } from 'react';

import { useMountEffect } from '@/hooks/useMountEffect';

const TICK_INTERVAL_MS = 1_000;

/**
 * Returns Date.now() and re-renders the calling component every
 * `intervalMs`, once per second by default. Use to drive live "next fire in
 * 32s" countdowns and ages when nothing else triggers a re-render.
 */
export function useCountdownTick(intervalMs = TICK_INTERVAL_MS) {
  const [now, setNow] = useState(() => Date.now());
  useMountEffect(() => {
    const handle = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(handle);
  });
  return now;
}
