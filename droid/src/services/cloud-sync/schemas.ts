import { z } from 'zod';

/** The error body of a single-operation route; `code` names a batch error code. */
export const LegacyRouteErrorBodySchema = z.object({ code: z.string() });
