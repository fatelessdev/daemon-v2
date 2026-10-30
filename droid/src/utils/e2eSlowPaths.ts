import fs from 'node:fs';

/**
 * Makes `existsSync` under one path prefix as slow as a lookup through an
 * automount or network filesystem, blocking the calling thread for the delay.
 * No path on a CI runner is slow enough to show a listing that looks up each
 * session's directory, so the TUI e2e suite supplies one.
 */
const slowPrefix = process.env.FACTORY_E2E_SLOW_PATH_PREFIX;
const slowDelayMs = Number(process.env.FACTORY_E2E_SLOW_PATH_DELAY_MS ?? '0');

if (slowPrefix && slowDelayMs > 0) {
  const parked = new Int32Array(new SharedArrayBuffer(4));
  const { existsSync } = fs;
  fs.existsSync = (target) => {
    if (typeof target === 'string' && target.startsWith(slowPrefix)) {
      Atomics.wait(parked, 0, 0, slowDelayMs);
    }
    return existsSync(target);
  };
}
