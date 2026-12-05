import { z } from 'zod';

import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { MissionMachineComputerSizeSchema } from '@factory/droid-sdk-core/protocol/session';

import { DelegationSurface } from '../../../integrations/delegations/enums';
import { MarketplacePluginIdSchema } from '../../../settings/schema';
import {
  OwnerUserIdsSchema,
  ServiceAccountAccessSchema,
  ServiceAccountAccessUserIdSchema,
} from '../../service-accounts/schemas';
import { SandboxEnvironmentSelectorAliasConstraintSchema } from '../../v0/environments/schemas';
import {
  AGENT_PROFILE_DESCRIPTION_MAX_LENGTH,
  AGENT_PROFILE_ID_MAX_LENGTH,
  AGENT_PROFILE_NAME_MAX_LENGTH,
  AGENT_PROFILE_CUSTOM_INSTRUCTIONS_MAX_LENGTH,
  AGENT_PROFILE_PARALLEL_LIMIT_MAX,
  AGENT_PROFILE_PLUGINS_MAX,
  AGENT_PROFILE_TARGET_ID_MAX_LENGTH,
} from './constants';
import { AgentProfileMachineType, AgentProfileTargetKind } from './enums';

/** Field validators shared by the Settings and public agent profile writes. */
export const AgentProfileNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(AGENT_PROFILE_NAME_MAX_LENGTH);

export const AgentProfileDescriptionSchema = z
  .string()
  .trim()
  .max(AGENT_PROFILE_DESCRIPTION_MAX_LENGTH);

export const AgentProfileInstructionsSchema = z
  .string()
  .trim()
  .max(AGENT_PROFILE_CUSTOM_INSTRUCTIONS_MAX_LENGTH);

export const AgentProfileParallelWorkerLimitSchema = z
  .number()
  .int()
  .min(1)
  .max(AGENT_PROFILE_PARALLEL_LIMIT_MAX);

export const AgentProfilePluginIdsSchema = z
  .array(MarketplacePluginIdSchema)
  .max(AGENT_PROFILE_PLUGINS_MAX)
  .refine((pluginIds) => new Set(pluginIds).size === pluginIds.length, {
    message: 'Plugin ids must be unique',
  });
/**
 * Admin-submitted agent profile. Unknown future keys are stripped; that the identity is a live service account is enforced
 * separately by the route handler (it requires a Firestore lookup, not a
 * shape check).
 */
const AgentProfileSchema = z
  .object({
    name: AgentProfileNameSchema,
    // Absent keeps the stored description, so a client predating the field
    // cannot clear it by omission; `null` clears it.
    description: AgentProfileDescriptionSchema.nullish(),
    // Accepted from older clients and ignored: the server creates and keeps
    // each profile's service account.
    serviceAccountId: z.string().trim().min(1).optional(),
    instructions: AgentProfileInstructionsSchema.nullish(),
    model: z.string().trim().min(1).nullish(),
    reasoningEffort: z.nativeEnum(ReasoningEffort).nullish(),
    // Optional: the runtime falls back to
    // AGENT_PROFILE_DEFAULT_PARALLEL_LIMIT when the stored config omits it.
    parallelWorkerLimit: AgentProfileParallelWorkerLimitSchema.optional(),
    machineType: z.nativeEnum(AgentProfileMachineType).optional(),
    templateId: z.string().trim().min(1).nullish(),
    environmentId: z.string().trim().min(1).nullish(),
    // Size of the computers a Dynamic profile's workstreams start from its
    // environment. `null` uses the environment's default size. Absent keeps
    // the stored size while the environment stays the same, so a client
    // predating the field cannot clear it by omission.
    computerSize: MissionMachineComputerSizeSchema.nullish(),
    // Accepted and dropped: clients built before the pool was derived
    // server-side still send it on every save.
    computerPool: z.array(z.unknown()).optional(),
    // Optional so clients predating the field keep saving; absent reads as
    // no plugins.
    pluginIds: AgentProfilePluginIdsSchema.optional(),
    // `null` opens the profile to everyone. Absent keeps the stored access,
    // so a client predating the field cannot clear it by omission. Built-in
    // profiles reject access; that check needs the profile id, so the route
    // applies it.
    access: ServiceAccountAccessSchema.nullish(),
    // Absent keeps the stored owners, like `access`. Only Managers and the
    // profile's owners may change them, and built-in profiles have none; both
    // checks need the caller or the profile id, so the route applies them.
    ownerUserIds: OwnerUserIdsSchema.optional(),
    // Absent keeps the stored lock. Only the profile's owners and Admins may
    // change it; that check needs the caller, so the route applies it.
    locked: z.boolean().optional(),
  })
  .strip()
  .transform(
    ({ computerPool: _computerPool, templateId, ...config }, context) => {
      const aliases = SandboxEnvironmentSelectorAliasConstraintSchema.safeParse(
        {
          canonical: config.environmentId,
          legacy: templateId,
          legacyField: 'templateId',
        }
      );
      if (!aliases.success)
        for (const issue of aliases.error.issues) context.addIssue(issue);
      const environmentId =
        config.environmentId !== undefined ? config.environmentId : templateId;
      return {
        ...config,
        ...(environmentId !== undefined ? { environmentId } : {}),
      };
    }
  );

/**
 * Request body schema for
 * `PUT /api/organization/agent-profiles/{profileId}`.
 */
export const UpdateAgentProfileRequestSchema = z
  .object({
    config: AgentProfileSchema,
  })
  .strip();

/**
 * Request body schema for
 * `POST /api/organization/agent-profiles/{profileId}/duplicate`: the name of
 * the new profile. Everything else is copied from the source on the server.
 */
export const DuplicateAgentProfileRequestSchema = z
  .object({
    name: AgentProfileNameSchema,
  })
  .strip();

/**
 * Request body schema for
 * `POST /api/organization/agent-profiles/{profileId}/access/users`: the one
 * person to add to the people the profile serves.
 */
export const AddAgentProfileAccessUserRequestSchema = z
  .object({
    userId: ServiceAccountAccessUserIdSchema,
  })
  .strip();

/** A built-in profile id or a generated custom one. */
export const AgentProfileIdSchema = z
  .string()
  .min(1)
  .max(AGENT_PROFILE_ID_MAX_LENGTH)
  .regex(/^[a-z0-9-]+$/);

/**
 * Request body schema for `POST /api/organization/agent-profiles`. A
 * `profileId` from `POST /api/organization/agent-profiles/reservations`
 * creates the profile on that id and the account reserved for it; without
 * one, the server generates the id and a new account.
 */
export const CreateAgentProfileRequestSchema =
  UpdateAgentProfileRequestSchema.extend({
    profileId: AgentProfileIdSchema.optional(),
  }).strip();

/** A target Prem's stored agent profile assignments name, such as a delegation app. */
export const AgentProfileTargetSchema = z.object({
  kind: z.nativeEnum(AgentProfileTargetKind),
  id: z
    .string()
    .trim()
    .min(1)
    .max(AGENT_PROFILE_TARGET_ID_MAX_LENGTH)
    .pipe(z.nativeEnum(DelegationSurface)),
});
