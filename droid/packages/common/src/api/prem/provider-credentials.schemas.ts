import { z } from 'zod';

import {
  ProviderConfigurationPhase,
  ProviderCredentialAvailability,
  ProviderCredentialName,
  ProviderCredentialStorage,
} from './provider-credentials/enums';

const referenceSchema = z.string().min(1).max(1024);
const resourceNameSchema = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[a-z0-9](?:[-a-z0-9.]*[a-z0-9])?$/);

/** Unchanged write-only envelope used by the existing credential route. */
export const SetProviderCredentialRequestSchema = z
  .object({
    credentialName: z.nativeEnum(ProviderCredentialName),
    plaintext: z.string().min(1),
  })
  .strict();

export const ProviderSecretStoreSchema = z
  .object({
    name: resourceNameSchema,
    kind: z.enum(['SecretStore', 'ClusterSecretStore']),
  })
  .strict();

const ProviderExternalReferenceSchema = z
  .object({
    store: ProviderSecretStoreSchema,
    key: referenceSchema,
    property: referenceSchema.optional(),
    version: referenceSchema.optional(),
  })
  .strict();

/** Only references and source choices may cross the operator boundary. */
export const ProviderCredentialBindingSchema = z.discriminatedUnion('source', [
  z
    .object({
      source: z.literal(ProviderCredentialStorage.Database),
    })
    .strict(),
  z
    .object({
      source: z.literal(ProviderCredentialStorage.External),
      external: ProviderExternalReferenceSchema,
    })
    .strict(),
  z
    .object({
      source: z.literal(ProviderCredentialStorage.WorkloadIdentity),
    })
    .strict(),
]);

export const ProviderCredentialFieldSchema = z.object({
  key: z.string(),
  label: z.string(),
  secret: z.boolean(),
  multiline: z.boolean().optional(),
  optional: z.boolean().optional(),
});

export const ProviderCredentialMetadataSchema = z.object({
  name: z.nativeEnum(ProviderCredentialName),
  label: z.string(),
  source: z.nativeEnum(ProviderCredentialStorage),
  binding: ProviderCredentialBindingSchema.optional(),
  /** False when the platform excluded this credential from admin configuration. */
  configurable: z.boolean(),
  availability: z.nativeEnum(ProviderCredentialAvailability),
  checkedAt: z.string().datetime(),
  updatedAt: z.string().datetime().optional(),
  format: z.enum(['text', 'json']),
  fields: z.array(ProviderCredentialFieldSchema),
  /** Explicitly selected public fields only; never a spread of the credential. */
  publicValues: z.record(z.string(), z.string()),
});

const ProviderConfigurationStatusSchema = z.object({
  requestId: z.string().uuid(),
  credentialName: z.nativeEnum(ProviderCredentialName),
  binding: ProviderCredentialBindingSchema,
  phase: z.nativeEnum(ProviderConfigurationPhase),
  observedGeneration: z.number().int().nonnegative(),
  reason: z.string(),
});

export const ProviderManagementResponseSchema = z.object({
  credentials: z.array(ProviderCredentialMetadataSchema),
  management: z.object({
    mode: z.enum(['gitops', 'ui']),
    available: z.boolean(),
    resourceVersion: z.string().optional(),
    stores: z.array(ProviderSecretStoreSchema),
    workloadIdentityEnabled: z.boolean(),
    pending: ProviderConfigurationStatusSchema.optional(),
  }),
});

export const ValidateProviderConfigurationRequestSchema = z
  .object({
    credentialName: z.nativeEnum(ProviderCredentialName),
    binding: ProviderCredentialBindingSchema,
    resourceVersion: z.string().min(1),
    requestId: z.string().uuid(),
    /** Used only to prepare a fresh encrypted database credential on transition. */
    plaintext: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.binding.source === ProviderCredentialStorage.WorkloadIdentity &&
      value.credentialName !== ProviderCredentialName.BedrockCredentials
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['binding', 'source'],
        message: 'Cloud workload identity is supported only for Bedrock.',
      });
    }
    if (
      value.plaintext !== undefined &&
      value.binding.source !== ProviderCredentialStorage.Database
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['plaintext'],
        message:
          'External configurations accept references, not secret values.',
      });
    }
  });

export const ApplyProviderConfigurationRequestSchema = z
  .object({
    requestId: z.string().uuid(),
    resourceVersion: z.string().min(1),
    confirmMaintenance: z.literal(true),
  })
  .strict();
