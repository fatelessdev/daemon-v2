import { z } from 'zod';

import { ServiceAccountStatus } from '../../../service-accounts/enums';
import { ServiceAccountRunAsOptionSchema } from '../../../service-accounts/schemas';

const { shape: option } = ServiceAccountRunAsOptionSchema;

/**
 * The Settings run-as option with public descriptions. `displayName` is
 * omitted while custom agent profiles are staged behind
 * `agent_profile_user_groups`; only their accounts carry it.
 */
const ServiceAccountRunAsOptionV0Schema = ServiceAccountRunAsOptionSchema.omit({
  displayName: true,
}).extend({
  id: option.id.describe('Service account ID'),
  name: option.name.describe('Service account name. Immutable.'),
  description: option.description.describe('Service account description'),
  status: z
    .nativeEnum(ServiceAccountStatus)
    .optional()
    .catch(undefined)
    .describe(
      'Absent on an account stored without a status, which cannot authenticate. More values may be added; treat a value you do not know as unknown.'
    ),
  agentProfileId: option.agentProfileId.describe(
    'ID of the agent profile that runs as this account. Absent on a standalone account.'
  ),
});

export const ServiceAccountRunAsOptionsV0ResponseSchema = z.object({
  serviceAccounts: z.array(ServiceAccountRunAsOptionV0Schema),
});
