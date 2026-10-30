import type { LogMetadata } from './metadata/types.js';
import type { Logger } from './types.js';

/**
 * Route a catch-block warning through the injected logger seam. Named
 * `logWarn` so it satisfies the `factory/require-catch-handling` lint rule
 * (which recognizes `logWarn`/`logError`/`logException`) without pulling
 * `@factory/logging` into the exec core.
 */
export function logWarn(
  logger: Logger,
  message: string,
  metadata?: LogMetadata
): void {
  logger.warn(message, metadata);
}
