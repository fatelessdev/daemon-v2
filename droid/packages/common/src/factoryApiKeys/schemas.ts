import { z } from 'zod';

import { OrgKeyRole, OrgKeyRolePermission } from './enums';

/** Shared by every create-key endpoint so the validation stays consistent. */
export const ApiKeyExpiresAtSchema = z
  .number()
  .int()
  .positive()
  .refine((value) => value > Date.now(), {
    message: 'Expiration must be in the future',
  })
  .describe('Unix timestamp, in milliseconds, when the key expires.')
  .optional();

export const CreateFactoryApiKeyRequestSchema = z.object({
  name: z.string().trim().min(1, 'Name is required'),
  expiresAt: ApiKeyExpiresAtSchema,
  purpose: z.nativeEnum(OrgKeyRole).default(OrgKeyRole.Standard),
  /** Immutable grants for the chosen org key role, validated against its registry entry. */
  permissions: z
    .array(z.nativeEnum(OrgKeyRolePermission))
    .max(Object.values(OrgKeyRolePermission).length)
    .optional(),
});
