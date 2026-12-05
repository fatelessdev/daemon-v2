import { z } from 'zod';

import {
  readableListSchema,
  wireRole,
} from '@factory/droid-sdk-core/protocol/shared';

import {
  ErrorSchema,
  FrameworkValidationErrorSchema,
} from '../../v0/errors/schemas';
import {
  AUDIT_LOG_MAX_PAGE_SIZE,
  SCOPED_AUDIT_EVENT_TYPES,
  SUPPORT_AUDIT_LOG_FILTER_MAX_LENGTH,
} from './constants';
import { AuditEventType, AuditLogOrder, AuditScope } from './enums';

/**
 * Query params for `GET /api/organization/audit`. `eventType` filters to a
 * single `AuditEventType`; everything else is a single optional filter.
 * Filters are combinable, except that `scope` only matches events whose
 * payload carries a scope, so pairing it with an event type outside
 * `SCOPED_AUDIT_EVENT_TYPES` describes an empty set and is rejected rather
 * than silently returning no events.
 *
 * `excludeEventType` leaves one event type out, so a high-volume family such
 * as org key role reads can be hidden without filtering pages client-side.
 * Pairing it with `eventType` is rejected for the same reason as `scope`.
 *
 * `organization` widens the log beyond the active org: `AUDIT_LOG_ALL_ORGANIZATIONS`
 * merges the active org's whole subtree, and an org id reads that one org,
 * which must be inside the subtree.
 *
 * This legacy schema strips `limit` and keeps the fixed default page size.
 * Prem-selected requests validate it through `PremAuditLogQuerySchema`.
 */
export const AuditLogQuerySchema = z
  .object({
    cursor: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Opaque nextCursor from the previous page. Keep all filters unchanged.'
      ),
    eventType: z
      .nativeEnum(AuditEventType)
      .optional()
      .describe('Filter by one audit event type.'),
    excludeEventType: z
      .nativeEnum(AuditEventType)
      .optional()
      .describe(
        'Leave out one audit event type, for example purpose_bound_api_key_read. Cannot be combined with eventType.'
      ),
    scope: z
      .nativeEnum(AuditScope)
      .optional()
      .describe(
        'Filter by payload scope. With eventType, only user_limit_change and integration_change support this filter.'
      ),
    actorId: z
      .string()
      .min(1)
      .optional()
      .describe('Filter by actor principal ID.'),
    startDate: z
      .string()
      .datetime()
      .optional()
      .describe('Inclusive creation-time lower bound (ISO 8601 UTC).'),
    endDate: z
      .string()
      .datetime()
      .optional()
      .describe('Inclusive creation-time upper bound (ISO 8601 UTC).'),
    organization: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Root owners only: all merges the in-region organization subtree; an organization ID selects one organization in that subtree. Omit for the active organization.'
      ),
  })
  .superRefine(({ scope, eventType, excludeEventType }, context) => {
    if (scope && eventType && !SCOPED_AUDIT_EVENT_TYPES.has(eventType))
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scope'],
        message: `scope can only be combined with these event types: ${[...SCOPED_AUDIT_EVENT_TYPES].join(', ')}`,
      });
    if (eventType && excludeEventType)
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['excludeEventType'],
        message: 'excludeEventType cannot be combined with eventType',
      });
  });

export type AuditLogQuery = z.infer<typeof AuditLogQuerySchema>;

const AuditLogLimitQuerySchema = z.object({
  limit: z
    .string()
    .regex(/^[0-9]+$/)
    .refine(
      (value) => Number(value) >= 1 && Number(value) <= AUDIT_LOG_MAX_PAGE_SIZE,
      `Limit must be an integer between 1 and ${AUDIT_LOG_MAX_PAGE_SIZE}`
    )
    .optional()
    .describe(
      'Maximum events per page, an integer from 1 to 100. Defaults to 25.'
    ),
});

/** Field validation for v0/OpenAPI; shared audit reads also enforce scope/event rules. */
export const AuditLogListQuerySchema = AuditLogQuerySchema.innerType().extend(
  AuditLogLimitQuerySchema.shape
);

/** Paginated Prem query; legacy app requests keep stripping limit. */
export const PremAuditLogQuerySchema = AuditLogQuerySchema.and(
  AuditLogLimitQuerySchema
);

/** Forward-compatible wire contract shared by public and app audit readers. */
export const AuditLogListResponseSchema = z.object({
  events: z.array(
    z.object({
      id: z.string(),
      eventType: z
        .string()
        .describe('Audit event type. New event types may be added.'),
      source: z
        .string()
        .describe(
          'Surface that originated the event, not the actor IP address.'
        ),
      actor: z
        .object({
          principalKind: z.string(),
          principalId: z.string(),
          email: z.string().nullable(),
          role: z.string(),
          actorOrgId: z.string().optional(),
        })
        .nullable(),
      target: z.record(z.unknown()),
      payload: z.record(z.unknown()).nullable(),
      createdAt: z.string().datetime(),
      organizationId: z.string().optional(),
      agentProfileAccounts: z
        .array(
          z.object({
            serviceAccountId: z.string(),
            agentProfileId: z.string(),
            displayName: z.string().optional(),
          })
        )
        .optional()
        .describe(
          'Service accounts in actor or target.serviceAccountId that an agent profile owns, with the label to show. agentProfileId is default for Org Default. actor and target are unchanged.'
        ),
    })
  ),
  nextCursor: z
    .string()
    .nullable()
    .describe(
      'Opaque continuation cursor, or null at the end. Cursors may require restarting after an authority or scope change.'
    ),
  auditReadAuthority: z.string().optional(),
  auditReadGeneration: z.string().optional(),
  unavailableOrganizations: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        region: z.string(),
      })
    )
    .optional()
    .describe(
      'Organizations excluded from a merged view because they are served in another region.'
    ),
});

/**
 * Owner-visible payload of an `OrgKeyRoleRead` event: what the key read,
 * named by route and IDs, with counts. Unknown keys are dropped, so anything
 * a writer adds later stays hidden until it is reviewed here.
 */
export const OrgKeyRoleReadAuditPayloadSchema = wireRole(
  z.object({
    purpose: z.string().optional().catch(undefined),
    permission: z.string().optional().catch(undefined),
    fieldContract: z.string().optional().catch(undefined),
    endpoint: z.string().optional().catch(undefined),
    outcome: z.string().optional().catch(undefined),
    sessionId: z.string().optional().catch(undefined),
    associatedSessionIds: readableListSchema(z.string())
      .optional()
      .catch(undefined),
    count: z.number().int().nonnegative().optional().catch(undefined),
    found: z.boolean().optional().catch(undefined),
    result: z.string().optional().catch(undefined),
    apiKeyId: z.string().optional().catch(undefined),
  }),
  'read'
);

/**
 * Owner-visible payload of an `OrgKeyRoleCommand` event. A command writes
 * two rows: `attempted` (or `session_not_found`), then an outcome row whose
 * `attemptEventId` names the attempt. Both name the operation, its target
 * (`messageId` for a send, `requestId` for an answer) and the idempotency
 * key's hash, never the message, answer or prompt. `hubUser.id` is whatever
 * the caller asserted (`evidence: 'asserted'`), not an authenticated identity.
 * `outcome` stays a string so a future outcome still reaches the Owner.
 */
export const OrgKeyRoleCommandAuditPayloadSchema = wireRole(
  z.object({
    purpose: z.string().optional().catch(undefined),
    operation: z.string().optional().catch(undefined),
    permission: z.string().optional().catch(undefined),
    sessionId: z.string().optional().catch(undefined),
    outcome: z.string().optional().catch(undefined),
    attemptEventId: z.string().optional().catch(undefined),
    idempotencyKeyHash: z.string().optional().catch(undefined),
    requestId: z.string().optional().catch(undefined),
    messageId: z.string().optional().catch(undefined),
    hubUser: z
      .object({
        id: z.string().optional().catch(undefined),
        evidence: z.string(),
      })
      .optional()
      .catch(undefined),
    result: z
      .object({
        selectedOption: z.string().optional().catch(undefined),
        confirmationType: z.string().optional().catch(undefined),
        errorCode: z.string().optional().catch(undefined),
        status: z.number().int().optional().catch(undefined),
      })
      .optional()
      .catch(undefined),
    apiKeyId: z.string().optional().catch(undefined),
  }),
  'read'
);

/** The public v0 listing. Agent profile labels are an app display concern and stay out of it. */
export const PublicAuditLogListResponseSchema =
  AuditLogListResponseSchema.extend({
    events: z.array(
      AuditLogListResponseSchema.shape.events.element.omit({
        agentProfileAccounts: true,
      })
    ),
  });

const supportFilterValueSchema = z
  .string()
  .min(1)
  .max(SUPPORT_AUDIT_LOG_FILTER_MAX_LENGTH);

/** Four-digit UTC years only: other instants have no plain ISO form to query with. */
const supportTimeBoundSchema = z
  .string()
  .datetime({ offset: true })
  .refine((value) => {
    const year = new Date(value).getUTCFullYear();
    return year >= 1 && year <= 9999;
  }, 'Use a time between years 0001 and 9999 UTC.');

/**
 * Query params for the employee support listing,
 * `GET /api/admin/organizations/{firestoreOrgId}/audit`. Unlike the owner
 * listing, `eventType` and `source` match any stored value, so internal and
 * Admin families stay filterable. `from`/`to` are inclusive bounds.
 */
export const SupportAuditLogQuerySchema = z.object({
  cursor: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Opaque nextCursor from the previous page. Keep all filters and order unchanged.'
    ),
  limit: AuditLogLimitQuerySchema.shape.limit.describe(
    'Maximum events per page, an integer from 1 to 100. Defaults to 100.'
  ),
  eventType: supportFilterValueSchema
    .optional()
    .describe('Filter by one stored event type, including internal types.'),
  source: supportFilterValueSchema
    .optional()
    .describe('Filter by one stored source, including admin.'),
  from: supportTimeBoundSchema
    .optional()
    .describe(
      'Inclusive creation-time lower bound (ISO 8601), covering its whole millisecond.'
    ),
  to: supportTimeBoundSchema
    .optional()
    .describe(
      'Inclusive creation-time upper bound (ISO 8601), covering its whole millisecond.'
    ),
  order: z
    .nativeEnum(AuditLogOrder)
    .optional()
    .describe('Creation-time order. Defaults to desc (newest first).'),
});

export type SupportAuditLogQuery = z.infer<typeof SupportAuditLogQuerySchema>;

function isStoredAuditObject(value: unknown): value is Record<string, unknown> {
  return z.record(z.unknown()).safeParse(value).success;
}

/**
 * Accepts exactly what `z.record(z.unknown())` accepts but returns the stored
 * object as received: zod's parsed record is a clone that drops an own
 * `__proto__` key.
 */
const storedAuditObjectSchema = z.unknown().transform((value, context) => {
  if (isStoredAuditObject(value)) return value;
  context.addIssue({
    code: z.ZodIssueCode.invalid_type,
    expected: z.ZodParsedType.object,
    received: z.getParsedType(value),
  });
  return z.NEVER;
});

/**
 * Every stored audit family for one organization, with the internal
 * `requestId`. `target` and `payload` are the stored objects, unmodified.
 * Stored request IP/user-agent context is never returned.
 */
export const SupportAuditLogListResponseSchema = z.object({
  events: z.array(
    AuditLogListResponseSchema.shape.events.element
      .omit({ organizationId: true, agentProfileAccounts: true })
      .extend({
        target: storedAuditObjectSchema,
        payload: storedAuditObjectSchema.nullable(),
        requestId: z.string().nullable(),
      })
  ),
  nextCursor: z
    .string()
    .nullable()
    .describe(
      'Opaque continuation cursor, or null at the end. It is bound to the organization, order and filters.'
    ),
  hasAnyEntries: z
    .boolean()
    .describe(
      'Whether the organization has any stored event, ignoring filters.'
    ),
});

/** Standard public error with an optional machine-readable audit continuation code. */
export const AuditLogErrorResponseSchema = ErrorSchema.extend({
  code: z
    .string()
    .optional()
    .describe(
      'On audit_cursor_restart_required, restart without cursor and deduplicate by organizationId and event ID.'
    ),
}).strip();

/** Query validation can fail in the framework before the shared route middleware. */
export const AuditLogBadRequestResponseSchema = z.union([
  AuditLogErrorResponseSchema.extend({ message: z.never().optional() }),
  FrameworkValidationErrorSchema.strip(),
]);
