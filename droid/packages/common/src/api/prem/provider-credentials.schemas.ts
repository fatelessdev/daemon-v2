import { z } from 'zod';

import {
  filterInvalidArrayEntries,
  tolerantPinnedOptional,
  wireRole,
} from '@factory/droid-sdk-core/protocol/shared';

import {
  ProviderConfigurationActivation,
  ProviderConfigurationPhase,
  ProviderCredentialAvailability,
  ProviderCredentialName,
  ProviderCredentialStorage,
} from './provider-credentials/enums';

export const ProviderReferenceValueSchema = z.string().min(1).max(1024);

/**
 * One top-level field of the vault entry. The secret store reads `property`
 * as a path expression that can address or recombine other fields of the
 * entry, so anything beyond a plain field name is refused. Keep in step with
 * `referencePropertyPattern` in the operator's provider_config.go.
 */
export const ProviderReferencePropertySchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_-]{1,128}$/,
    'Use one field name of at most 128 letters, digits, hyphens and underscores.'
  );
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

/**
 * The vault keys a store allows, absent when the operator does not publish
 * them. Empty lists allow no key.
 */
export const ProviderSecretStoreKeyPolicySchema = wireRole(
  z.object({
    keys: z.array(z.string()).optional(),
    keyPrefixes: z.array(z.string()).optional(),
  }),
  'read'
);

const ProviderExternalReferenceSchema = z
  .object({
    store: ProviderSecretStoreSchema,
    key: ProviderReferenceValueSchema,
    property: ProviderReferenceValueSchema.optional(),
    version: ProviderReferenceValueSchema.optional(),
  })
  .strict();

/**
 * Only references and source choices may cross the operator boundary. Stored
 * bindings are read through this too, so the rules a new request must meet
 * live on `ValidateProviderConfigurationRequestSchema`.
 */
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

/**
 * Response readers strip unknown keys and keep no write policy, so a newer
 * Prem's added fields never fail an older client.
 */
const providerSecretStoreReadSchema = z.object({
  name: z.string().min(1),
  kind: z.enum(['SecretStore', 'ClusterSecretStore']),
});

const providerCredentialBindingReadSchema = z.discriminatedUnion('source', [
  z.object({ source: z.literal(ProviderCredentialStorage.Database) }),
  z.object({
    source: z.literal(ProviderCredentialStorage.External),
    external: z.object({
      store: providerSecretStoreReadSchema,
      key: z.string().min(1),
      property: z.string().min(1).optional(),
      version: z.string().min(1).optional(),
    }),
  }),
  z.object({ source: z.literal(ProviderCredentialStorage.WorkloadIdentity) }),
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
  binding: providerCredentialBindingReadSchema.optional(),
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
  // Any binding this client cannot read drops the whole pending status (see
  // `pending` below), never the response.
  binding: ProviderCredentialBindingSchema,
  phase: z.nativeEnum(ProviderConfigurationPhase),
  /** Set once validated. Absent from older Prem versions, which always use maintenance. */
  activation: z
    .nativeEnum(ProviderConfigurationActivation)
    .optional()
    .catch(undefined),
  observedGeneration: z.number().int().nonnegative(),
  reason: z.string(),
});

/**
 * Tolerant to a newer Prem: a credential or store row with a provider, source,
 * availability, format, or kind this client does not know is skipped; a
 * pending status it cannot read (such as a new phase) reads as none; and an
 * unknown management mode reads as read-only `gitops`.
 */
export const ProviderManagementResponseSchema = z.object({
  credentials: filterInvalidArrayEntries(ProviderCredentialMetadataSchema),
  management: z.object({
    mode: z.preprocess(
      (mode) => (mode === 'ui' ? mode : 'gitops'),
      z.enum(['gitops', 'ui'])
    ),
    available: z.boolean(),
    resourceVersion: z.string().optional(),
    stores: filterInvalidArrayEntries(providerSecretStoreReadSchema),
    workloadIdentityEnabled: z.boolean(),
    pending: tolerantPinnedOptional(
      ProviderConfigurationStatusSchema.optional()
    ),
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
      value.binding.source === ProviderCredentialStorage.External &&
      value.binding.external.property !== undefined
    ) {
      const property = ProviderReferencePropertySchema.safeParse(
        value.binding.external.property
      );
      for (const issue of property.error?.issues ?? []) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['binding', 'external', 'property'],
          message: issue.message,
        });
      }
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
