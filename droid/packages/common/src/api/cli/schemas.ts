import { z } from 'zod';

import { MessageAuthorSchema } from '@factory/droid-sdk-core/protocol/sessionV2/messages/schemas';

import { FactoryRegion, InferenceRegion } from '../../shared/enums';
import { HttpBaseHostSchema } from '../../shared/schemas';
import { PremRoutingDiscoverySchema } from '../backend/schemas';
import { PrincipalKindSchema } from '../service-accounts/schemas';

/**
 * A relay connection's attribution label: the mapped user a backend relay
 * delivers for, bound to one session. A label only, never authority.
 */
const SessionAttributionSchema = MessageAuthorSchema.extend({
  sessionId: z.string().min(1),
});

export type SessionAttribution = z.infer<typeof SessionAttributionSchema>;

/**
 * Response from `GET /api/cli/whoami`.
 *
 * Identifies the caller behind the bearer credential. Works for
 * both WorkOS JWTs and Factory API keys, since the backend
 * middleware authenticates either via the same Bearer header.
 *
 * Intentionally NOT `.strict()`: the backend may add new fields to this
 * response without breaking already-released CLIs. Zod's default `.strip()`
 * behavior silently drops unknown keys, preserving forward compatibility.
 * Additionally, newer fields like `isEnterprise` are only sent by the backend
 * when the client sends `WHOAMI_EXTENDED_RESPONSE_HEADER`, so already-released
 * CLIs with `.strict()` baked in never receive unknown keys.
 */
export const WhoamiResponseSchema = PremRoutingDiscoverySchema.extend({
  userId: z.string().min(1).describe('Authenticated principal ID'),
  orgId: z.string().min(1).describe('Firestore organization ID'),
  region: z
    .nativeEnum(FactoryRegion)
    .optional()
    .describe('Residency region the org belongs to'),
  inferenceRegion: z
    .nativeEnum(InferenceRegion)
    .optional()
    .catch(undefined)
    .describe(
      'Region Factory-managed model inference for the org is served from. ' +
        'Differs from `region` for region-pinned organizations in the Global deployment. ' +
        'Unknown values read as absent, so the reader falls back to `region`.'
    ),
  isEnterprise: z
    .boolean()
    .optional()
    .describe(
      'Whether the org has enterprise entitlements (tier or sub-org). ' +
        'Gates enterprise-only content redaction in logging.'
    ),
  isOnPrem: z
    .boolean()
    .optional()
    .describe('Whether the organization routes through Prem'),
  premBaseHost: HttpBaseHostSchema.optional()
    .catch(undefined)
    .describe(
      'Legacy Prem deployment host. V2 clients do not route using this field.'
    ),
  principalKind: PrincipalKindSchema.optional().describe(
    'Whether the authenticated credential belongs to a human or service account.'
  ),
  attribution: SessionAttributionSchema.optional()
    .catch(undefined)
    .describe(
      'The user a verified session attribution claim labels this connection with. ' +
        'Present only when the request carried a valid claim for this principal.'
    ),
});

export type WhoamiResponse = z.infer<typeof WhoamiResponseSchema>;
