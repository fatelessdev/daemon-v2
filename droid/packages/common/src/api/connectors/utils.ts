import { DEFAULT_TOOL_PACK_CONNECTOR_SLUGS } from './constants';

import type { DefaultToolPackConnectorSlug } from './types';

const DEFAULT_TOOL_PACK_CONNECTOR_SLUG_SET: ReadonlySet<string> = new Set(
  DEFAULT_TOOL_PACK_CONNECTOR_SLUGS
);

// eslint-disable-next-line no-restricted-syntax -- type guard co-located with the connector slug catalog in @factory/common
export function isDefaultToolPackConnectorSlug(
  slug: string
): slug is DefaultToolPackConnectorSlug {
  return DEFAULT_TOOL_PACK_CONNECTOR_SLUG_SET.has(slug);
}
