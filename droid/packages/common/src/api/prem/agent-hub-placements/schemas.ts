import { z } from 'zod';

import { CloudSyncSessionIdSchema } from '../schemas';
import { AgentHubPlacementsPurpose } from './enums';

/** A comma-separated list of up to 100 session IDs, lower-cased. */
export const AgentHubSessionIdListQuerySchema = z
  .string()
  .max(100 * 37)
  .transform((value) => (value === '' ? [] : value.toLowerCase().split(',')))
  .pipe(z.array(CloudSyncSessionIdSchema).max(100));

/**
 * Sessions a pending prompt names besides the addressed one, and the route
 * the read serves. A Global that sends no `for` reads for the list.
 */
export const AgentHubPlacementsQuerySchema = z.object({
  associated: AgentHubSessionIdListQuerySchema.default(''),
  for: z
    .nativeEnum(AgentHubPlacementsPurpose)
    .default(AgentHubPlacementsPurpose.List),
});
