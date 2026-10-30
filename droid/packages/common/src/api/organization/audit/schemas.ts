import { z } from 'zod';

import { SCOPED_AUDIT_EVENT_TYPES } from './constants';
import { AuditEventType, AuditScope } from './enums';

/**
 * Query params for `GET /api/organization/audit`. `eventType` filters to a
 * single `AuditEventType`; everything else is a single optional filter.
 * Filters are combinable, except that `scope` only matches events whose
 * payload carries a scope, so pairing it with an event type outside
 * `SCOPED_AUDIT_EVENT_TYPES` describes an empty set and is rejected rather
 * than silently returning no events.
 *
 * `organization` widens the log beyond the active org: `AUDIT_LOG_ALL_ORGANIZATIONS`
 * merges the active org's whole subtree, and an org id reads that one org,
 * which must be inside the subtree.
 *
 * Page size is not exposed as a query param; the route uses the fixed default
 * so callers cannot request arbitrary page sizes.
 */
export const AuditLogQuerySchema = z
  .object({
    cursor: z.string().min(1).optional(),
    eventType: z.nativeEnum(AuditEventType).optional(),
    scope: z.nativeEnum(AuditScope).optional(),
    actorId: z.string().min(1).optional(),
    startDate: z.string().datetime().optional(),
    endDate: z.string().datetime().optional(),
    organization: z.string().min(1).optional(),
  })
  .refine(
    ({ scope, eventType }) =>
      !scope || !eventType || SCOPED_AUDIT_EVENT_TYPES.has(eventType),
    {
      path: ['scope'],
      message: `scope can only be combined with these event types: ${[...SCOPED_AUDIT_EVENT_TYPES].join(', ')}`,
    }
  );

export type AuditLogQuery = z.infer<typeof AuditLogQuerySchema>;
