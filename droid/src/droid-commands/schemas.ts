import { z } from 'zod';

import { ComputerSchema } from '@factory/common/api/v0/computers';
import { SandboxEnvironmentSchema } from '@factory/common/api/v0/environments';

import { ServiceAccountSummarySchema } from '@/api/serviceAccount';

// The inputs of the `droid computer` commands. Each field is both a CLI flag
// (`serviceAccountName` is `--service-account-name`) and a field of the
// command's tool.

export const listComputersSchema = z
  .object({
    serviceAccountId: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "List the computers owned by this service account (by id) instead of your own; it must be one you may run as (see computer service-accounts list). Use this to find the run target of an automation that runs as the service account (the automation's runAsServiceAccountId)."
      ),
    serviceAccountName: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Same as serviceAccountId, but by name as the user says it: a service account's name, or the name of an agent profile, which stands for the account it runs as (see computer service-accounts list). Provide one of serviceAccountId or serviceAccountName, not both."
      ),
  })
  .strict();

export const listServiceAccountsSchema = z.object({});

// The `data` of a successful run of each `droid computer` command.

export const listComputersResultSchema = z.object({
  serviceAccount: ServiceAccountSummarySchema.nullable().describe(
    'The service account whose computers are listed; null for your own.'
  ),
  computers: z.array(
    ComputerSchema.pick({
      id: true,
      name: true,
      status: true,
      providerType: true,
    }).extend({
      thisMachine: z
        .boolean()
        .describe('Whether this session runs on the computer.'),
    })
  ),
  environments: z
    .array(
      SandboxEnvironmentSchema.pick({
        id: true,
        name: true,
        status: true,
        scope: true,
      }).extend({
        launchable: z
          .boolean()
          .describe(
            'Whether a new computer can start from it now; pass only launchable environments as environmentName.'
          ),
      })
    )
    .describe('The Factory Environments the same identity can launch.'),
  environmentsError: z
    .object({ error: z.string(), status: z.number().int().optional() })
    .optional()
    .describe(
      'Set when the environment lookup failed, so an empty environments list means unknown, not none.'
    ),
});

export const listServiceAccountsResultSchema = z.object({
  serviceAccounts: z.array(ServiceAccountSummarySchema),
});
