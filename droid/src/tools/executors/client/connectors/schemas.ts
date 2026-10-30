import { z } from 'zod';

import { ConnectorToolSchema } from '@factory/common/api/connectors';

import { CONNECTOR_CATALOG_SNAPSHOT_VERSION } from '@/tools/executors/client/connectors/constants';

const MAX_CACHED_TOOLS = 10_000;

/** Validates a connector catalog snapshot before it enters process memory. */
export const ConnectorCatalogSnapshotSchema = z.object({
  version: z.literal(CONNECTOR_CATALOG_SNAPSHOT_VERSION),
  revision: z.string().min(1),
  fetchedAt: z.number().finite(),
  tools: z.array(ConnectorToolSchema).max(MAX_CACHED_TOOLS),
});
