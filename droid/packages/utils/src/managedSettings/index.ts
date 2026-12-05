import { STABLE_LOCAL_PATH_PATTERN } from '@factory/common/settings';

import type {
  MarketplaceSource,
  ValidationError,
} from '@factory/common/settings';

export {
  SYSTEM_MANAGED_DIR_DARWIN,
  SYSTEM_MANAGED_DIR_LINUX,
  SYSTEM_MANAGED_DIR_WIN32,
  SYSTEM_MANAGED_SETTINGS_FILENAME,
} from './constants';

/** Whether a source names one fixed location, by the rule strict validation applies. */
export function isStableMarketplaceSource(source: MarketplaceSource): boolean {
  return (
    source.source !== 'local' || STABLE_LOCAL_PATH_PATTERN.test(source.path)
  );
}

/**
 * How many marketplace entries a quarantine list drops. Relies on the
 * `field.key.issuePath` paths `partitionMarketplaceEntries` builds; an entry
 * with several issues counts once.
 */
export function countQuarantinedMarketplaces(
  quarantined: readonly ValidationError[]
): number {
  return new Set(quarantined.map(({ path }) => path.split('.', 2).join('.')))
    .size;
}

/**
 * How many `strictKnownMarketplaces` entries a quarantine list drops, each
 * narrowing the allowlist.
 */
export function countQuarantinedStrictMarketplaces(
  quarantined: readonly ValidationError[]
): number {
  return countQuarantinedMarketplaces(
    quarantined.filter(({ path }) =>
      path.startsWith('strictKnownMarketplaces.')
    )
  );
}
