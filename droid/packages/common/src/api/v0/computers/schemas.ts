import { z } from 'zod';

import {
  ComputerSchema,
  ComputerIdentityUpdateSchema,
  ComputerResourcesRequestSchema,
} from '@factory/droid-sdk-core/computers';
import { SandboxEnvironmentRepositorySchema } from '@factory/droid-sdk-core/environments';
import { COMPUTER_LOOP_LIFETIME_MS } from '@factory/droid-sdk-core/protocol/daemon';
import { HostIdSchema } from '@factory/droid-sdk-core/protocol/host';
import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

import { IntegrationType } from '../../../integrations/enums';
import { SingleDocumentIdSchema } from '../../../shared/schemas';
import { SandboxEnvironmentTargetSelectorConstraintSchema } from '../environments/schemas';
import {
  MAX_BULK_CREATE_COMPUTER_NAME_PREFIX_LENGTH,
  MAX_BULK_CREATE_COMPUTER_QUANTITY,
  MAX_BULK_DELETE_COMPUTER_COUNT,
  MAX_COMPUTER_CLONE_REPOS,
  MAX_COMPUTER_LIST_HOST_IDS,
  MAX_COMPUTER_SECRETS,
  MAX_COMPUTER_SECRET_KEY_LENGTH,
  MAX_COMPUTER_SECRET_VALUE_LENGTH,
  MAX_COMPUTER_SECRETS_TOTAL_LENGTH,
  RESERVED_COMPUTER_ENVIRONMENT_KEYS,
} from './constants';
import {
  AvailableComputerProvider,
  BulkDeleteComputerStatus,
  ComputerRestartMode,
  ComputerSecretUsage,
  ComputerScmAuthentication,
  ComputerScmCredentialReadiness,
  ComputerScmCredentialStatus,
  ComputerSource,
} from './enums';

export {
  ComputerSchema,
  ComputerIdentitySchema,
  ComputerIdentityUpdateSchema,
  ComputerResourcesRequestSchema,
  DiskReportSchema,
  ProvisioningStepSchema,
} from '@factory/droid-sdk-core/computers';

/** Persisted path assignment, not a claim that cloning succeeded. */
export const ComputerRepositoryCheckoutSchema = wireRole(
  z
    .object({
      repoUrl: z.string(),
      path: z.string(),
      /** Writers use template/addition; readers retain future provenance values. */
      source: z.string(),
    })
    .passthrough(),
  'read'
);

/** Only the exact string `true` performs cleanup; other values are a dry run. */
export const ComputerCleanupSweepQuerySchema = z.object({
  liveRun: z.string().optional(),
});

/** Native cleanup worker summary; pending tasks retain their durable retry. */
export const ComputerCleanupSweepResponseSchema = z
  .object({
    liveRun: z.boolean(),
    selected: z.number().int().nonnegative().optional(),
    completed: z.number().int().nonnegative().optional(),
    pending: z.number().int().nonnegative().optional(),
  })
  .passthrough();

/**
 * Raw query strings for the failed-provisioning GC cron. Values stay strings:
 * the handler owns defaults, legacy parsing, and the live-run policy.
 */
export const GcFailedProvisioningComputersQuerySchema = z.object({
  /** Only the exact string `true` commits tombstones; anything else is a dry run. */
  liveRun: z.string().optional(),
  /** Maximum tombstone attempts in this sweep. */
  limit: z.string().optional(),
  /** Manual shard override; used only when sent with `totalShards`. */
  shardIndex: z.string().optional(),
  totalShards: z.string().optional(),
});

/**
 * Failed-provisioning cron response, including dry-run counters. Readers stay
 * tolerant; the handler owns the current value ranges.
 */
export const GcFailedProvisioningComputersResponseSchema = z.object({
  /** `success` today; readers treat any other value as an unknown outcome. */
  status: z.string(),
  liveRun: z.boolean(),
  /** Discovery rows fetched, including rows later skipped. */
  scanned: z.number().int(),
  softDeleted: z.number().int(),
  wouldSoftDelete: z.number().int(),
  /** Out-of-shard, ineligible, and locked no-op candidates. */
  skipped: z.number().int(),
  failed: z.number().int(),
  cutoffAgeDays: z.number().int(),
  /**
   * Bound on tombstone attempts (or would-delete counts in a dry run),
   * including failures and locked no-ops, not on successful deletions.
   */
  deleteLimit: z.number().int(),
  shardIndex: z.number().int(),
  totalShards: z.number().int(),
});

/** Versioned image contract, independent of the supervisor command line. */
export const ManagedImageSchema = z.object({
  schemaVersion: z.literal(1),
  startupMode: z.literal('provisioned'),
});

/** Commit record written after all managed computer identity files. */
export const ComputerProvisioningSchema = z.object({
  schemaVersion: z.literal(1),
  provisioningId: z.string().uuid(),
  computerId: z.string().min(1),
  hostId: z.string().min(1),
  environmentPath: z.string().startsWith('/'),
  hostConfigPath: z.string().startsWith('/'),
  computerConfigPath: z.string().startsWith('/'),
  authMode: z.literal('api-key-v1'),
  completedAt: z.string().datetime(),
});

export type ComputerProvisioning = z.infer<typeof ComputerProvisioningSchema>;

export const ComputerIdSchema = z
  .object({
    computerId: SingleDocumentIdSchema.describe(
      'Computer ID. Must not contain "/" and must not be "." or "..".'
    ),
  })
  .strip();

/** Query accepted by the computer read and activity endpoints. */
export const ComputerAccessQuerySchema = z.object({
  sharedSessionId: z
    .string()
    .uuid()
    .optional()
    .describe(
      'A shared session the caller is a member of. On a Factory-hosted deployment, grants access to the service-account computer that runs it.'
    ),
});

export const GetComputerQuerySchema = ComputerAccessQuerySchema.extend({
  // Free-form so a value other than "true" reads as false instead of
  // failing validation.
  includeProvisioningSteps: z
    .string()
    .optional()
    .describe('Set to "true" to include provisioning steps in the response.'),
});

/** Omitted options preserve the non-disruptive reconnect behavior. */
export const RestartComputerRequestSchema = z
  .object({
    mode: z.nativeEnum(ComputerRestartMode).default(ComputerRestartMode.Resume),
  })
  .strict();

/** HTTP 200 result; non-2xx responses use the shared status/title/detail error contract. */
export const RestartComputerResponseSchema = z
  .object({
    wasRestarted: z
      .boolean()
      .describe(
        'False if resume found a live daemon; true if the computer was resumed or rebooted.'
      ),
  })
  .strict();

export const ComputerNameSchema = z
  .object({
    name: z.string().min(1).max(63).describe('Computer name'),
  })
  .strict();

export const ComputerListResponseSchema = z.object({
  computers: z.array(ComputerSchema),
});

/** Provider identifiers that may be offered for new managed computers. */
const AvailableComputerProviderSchema = z.nativeEnum(AvailableComputerProvider);

/** Response contract for organization-specific provider discovery. */
export const AvailableComputerProvidersResponseSchema = z
  .object({
    providers: z.array(AvailableComputerProviderSchema),
  })
  .strict();

export const FreeComputeAllowanceBlockedReasonSchema = z.enum([
  'exhausted',
  'fraud',
  'github-required',
  'region',
  'admin',
  'subscription',
]);

/**
 * Upsell treatment from the `compute_upsell` experiment. Strings stay open
 * so a new experiment group never fails parsing; clients treat unknown
 * values as control.
 */
const ComputeUpsellSchema = z.object({
  copyVariant: z.string(),
  ctaLabel: z.string(),
  showSessionNotice80: z.boolean(),
  /** What the upgrade plan adds, so clients never hardcode it. */
  upgradePlan: z
    .object({
      includedCloudHours: z.number(),
      overageUsdPerHour: z.number(),
    })
    .optional(),
});

/**
 * The caller's monthly free managed compute hours. Every plan except
 * Enterprise gets them; on a paid plan they are used before plan hours.
 */
export const FreeComputeAllowanceResponseSchema = z.object({
  /** Whether the caller can launch on Factory-hosted compute right now. */
  eligible: z.boolean(),
  /** The org has a paid plan with managed compute of its own. */
  paid: z.boolean(),
  /**
   * The org has been admitted to free compute (while it is offered). Read
   * from the server on every request, unlike the organization a client may
   * have cached before an admission made elsewhere. Absent from older servers.
   */
  admitted: z.boolean().optional(),
  /** Epoch ms of the admission, present only when `admitted` is true. */
  admittedAt: z.number().optional(),
  /**
   * Whether Factory offers free compute right now. False is the kill switch:
   * no free hours for anyone and no `upsell`, so clients hide free compute
   * and upgrade prompts. Absent from older servers; treat absent as true.
   */
  offered: z.boolean().optional(),
  totalHours: z.number(),
  usedHours: z.number(),
  remainingHours: z.number(),
  /**
   * This month's grant once the caller's ledger exists (snapshotted, so a
   * config change applies next month). Absent before first use.
   */
  grantedMs: z.number().optional(),
  usedMs: z.number().optional(),
  remainingMs: z.number().optional(),
  /** Epoch ms of the next UTC month start, when free hours reset. */
  resetsAt: z.number().optional(),
  /** Current configured monthly hours, for copy shown before first use. */
  monthlyFreeHours: z.number().optional(),
  /** Present only when `eligible` is false. */
  blockedReason:
    FreeComputeAllowanceBlockedReasonSchema.optional().catch(undefined),
  /** Present for a person whose plan has no compute of its own. */
  upsell: ComputeUpsellSchema.optional().catch(undefined),
});

const ENVIRONMENT_VARIABLE_NAME_REGEX = /^[A-Z_][A-Z0-9_]*$/;

// Reserved names are refused by each write's handler, not here: a schema
// refusal answers without the `detail` that clients show the user.
export const EnvironmentVariableKeySchema = z
  .string()
  .regex(ENVIRONMENT_VARIABLE_NAME_REGEX, {
    message:
      'Environment variable names start with an uppercase letter or underscore and contain only uppercase letters, digits, and underscores.',
  })
  .describe(
    'Uppercase POSIX environment variable name. A name the managed computer runtime reserves is rejected with 400.'
  );

const ComputerSecretNameSchema = z
  .string()
  .regex(ENVIRONMENT_VARIABLE_NAME_REGEX)
  .max(MAX_COMPUTER_SECRET_KEY_LENGTH);

export const ComputerSecretKeySchema = ComputerSecretNameSchema.refine(
  (key) => !RESERVED_COMPUTER_ENVIRONMENT_KEYS.includes(key),
  {
    message: 'Secret name is reserved by the managed computer runtime.',
  }
).describe('Uppercase POSIX environment variable name.');

const ComputerSecretSchema = z.object({
  key: z.string(),
  usages: z.array(z.string()).optional(),
});

/**
 * Persisted secret values are intentionally write-only. List and mutation
 * responses expose names so clients can manage entries without recovering
 * their plaintext values.
 */
export const ComputerSecretsResponseSchema = z.object({
  supportsUsages: z
    .boolean()
    .optional()
    .describe(
      'True when the organization endpoint supports usage-only updates. Clients must confirm support before sending usages.'
    ),
  secrets: z.array(ComputerSecretSchema),
});

function validateComputerSecretsRequest(
  value: { upsert: Array<{ key: string; value?: string }>; delete: string[] },
  ctx: z.RefinementCtx
): void {
  if (value.upsert.length === 0 && value.delete.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'At least one secret must be updated or deleted.',
    });
  }

  const upsertKeys = new Set(value.upsert.map(({ key }) => key));
  if (upsertKeys.size !== value.upsert.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['upsert'],
      message: 'Secret keys must be unique.',
    });
  }

  const deleteKeys = new Set(value.delete);
  if (deleteKeys.size !== value.delete.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['delete'],
      message: 'Secret keys must be unique.',
    });
  }

  if (value.upsert.some(({ key }) => deleteKeys.has(key))) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'A secret cannot be updated and deleted in the same request.',
    });
  }

  const totalLength = value.upsert.reduce(
    (sum, secret) => sum + (secret.value?.length ?? 0),
    0
  );
  if (totalLength > MAX_COMPUTER_SECRETS_TOTAL_LENGTH) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['upsert'],
      message: 'Combined secret values are too large.',
    });
  }
}

export const UpdateComputerSecretsRequestSchema = z
  .object({
    createOnly: z.boolean().optional(),
    upsert: z
      .array(
        z.object({
          key: ComputerSecretKeySchema,
          value: z
            .string()
            .min(1)
            .max(MAX_COMPUTER_SECRET_VALUE_LENGTH)
            .refine((value) => !/[\0\r\n]/.test(value), {
              message: 'Secret values must not contain NUL or newlines.',
            }),
        })
      )
      .max(MAX_COMPUTER_SECRETS),
    delete: z.array(ComputerSecretNameSchema).max(MAX_COMPUTER_SECRETS),
  })
  .superRefine(validateComputerSecretsRequest);

/** Organization-only usage policy. Missing values update an existing key only. */
export const UpdateOrganizationComputerSecretsRequestSchema =
  UpdateComputerSecretsRequestSchema.innerType()
    .extend({
      upsert: z
        .array(
          UpdateComputerSecretsRequestSchema.innerType().shape.upsert.element.extend(
            {
              value:
                UpdateComputerSecretsRequestSchema.innerType().shape.upsert.element.shape.value.optional(),
              usages: z
                .array(z.nativeEnum(ComputerSecretUsage))
                .min(1)
                .refine((usages) => new Set(usages).size === usages.length, {
                  message: 'Secret usages must be unique.',
                })
                .transform((usages) => usages.sort())
                .optional(),
            }
          )
        )
        .max(MAX_COMPUTER_SECRETS),
    })
    .superRefine(validateComputerSecretsRequest);

export const ListComputersQuerySchema = z.object({
  // One value, returned as sent: next-rest-framework rebuilds the handler's
  // URL from a query validator's output.
  hostId: z
    .string()
    .refine((value) => {
      const hostIds = value.split(',');
      return (
        hostIds.length <= MAX_COMPUTER_LIST_HOST_IDS &&
        hostIds.every((hostId) => HostIdSchema.safeParse(hostId).success)
      );
    }, `Must be 1 to ${MAX_COMPUTER_LIST_HOST_IDS} comma-separated host UUIDs`)
    .optional()
    .describe(
      `Only Computers bound to one of these hosts: one host UUID, or up to ${MAX_COMPUTER_LIST_HOST_IDS} separated by commas.`
    ),
  serviceAccountId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Look up a service account’s Computers (requires a human who may use the account).'
    ),
  // next-rest-framework models query params as strings (its `BaseQuery` is
  // `Record<string, string | string[]>`), so this is validated as a string
  // literal and converted to a boolean at the call site rather than typed
  // directly as `z.boolean()`.
  includeProvisioningSteps: z
    .enum(['true', 'false'])
    .optional()
    .describe('Whether to include provisioning step details.'),
  includeUnlisted: z
    .enum(['true', 'false'])
    .optional()
    .describe('Whether to include Computers hidden from normal listings.'),
});

/**
 * Clone-URL schema shared across every `repos` field.
 *
 * Guarded against three failure modes that `z.string().url()` alone
 * does not cover:
 *
 * 1. Embedded credentials — URLs whose URL components carry basic auth must
 *    be rejected so those values can never enter provisioning logs or
 *    Firestore. Azure DevOps' conventional `{organization}@` marker is
 *    normalized away before this check.
 * 2. Non-git protocols — only `http(s)`, `git`, and `ssh` are honored by
 *    the downstream `git clone` call, so other protocols are rejected
 *    here rather than at execution time.
 * 3. Length cap — long/hostile URLs get truncated at the schema layer so
 *    downstream logs / DB writes never see an unbounded string.
 */
const ALLOWED_CLONE_PROTOCOLS = new Set(['http:', 'https:', 'git:', 'ssh:']);

function hasAzureDevOpsOrganizationUserInfo(url: URL): boolean {
  if (url.protocol !== 'https:' || !url.username || url.password) return false;

  const username = url.username.toLowerCase();
  const hostname = url.hostname.toLowerCase();
  if (hostname === 'dev.azure.com') {
    return (
      url.pathname.split('/').filter(Boolean).at(0)?.toLowerCase() === username
    );
  }
  const legacySuffix = '.visualstudio.com';
  return (
    hostname.endsWith(legacySuffix) &&
    hostname.slice(0, -legacySuffix.length) === username
  );
}

function normalizeAzureDevOpsCloneUrl(value: string): string {
  const url = URL.parse(value);
  if (!url || !hasAzureDevOpsOrganizationUserInfo(url)) return value;

  url.username = '';
  return url.toString();
}

// Rely on `URL.canParse` (Node 22+) instead of a try/catch around
// `new URL()` so the refine stays cleanly synchronous and the project
// catch-handling lint rule doesn't force a log/rethrow in what is
// really a validation check.
const CloneUrlSchema = z
  .string()
  .url()
  .max(2048)
  .transform(normalizeAzureDevOpsCloneUrl)
  .refine(
    (value) => {
      if (!URL.canParse(value)) return false;
      const parsed = new URL(value);
      if (!ALLOWED_CLONE_PROTOCOLS.has(parsed.protocol)) return false;
      // Standard Azure DevOps clone URLs have already had their redundant
      // organization-only username removed. Reject all remaining userinfo,
      // including PATs and basic-auth credentials.
      if (parsed.username !== '' || parsed.password !== '') return false;
      return true;
    },
    {
      message:
        'Clone URL must use http(s), git, or ssh, must not contain embedded credentials, and must be ≤ 2048 chars.',
    }
  );

const CreateComputerEnvironmentSourceFields = {
  environmentId: z
    .string()
    .trim()
    .min(1, 'Select a ready environment.')
    .refine((value) => value.toLowerCase() !== 'none', {
      message: 'None is not an environment. Select a ready environment.',
    })
    .describe('Factory Environment ID used to create this Computer.'),
  isListed: z.boolean(),
  /**
   * Keep the Computer when it has been idle past the unlisted-Computer reclaim
   * window. Default: reclaimed. Listed Computers are never reclaimed, so this
   * only matters with `isListed: false`.
   */
  keepWhenIdle: z.boolean().optional(),
  /** A saved Draft's first-turn receipt, not permission to act as its owner. */
  softwareFactoryDraft: z
    .object({
      workstreamId: z.string().uuid(),
      creationSessionId: z.string().uuid(),
      firstTurnId: z.string().uuid(),
    })
    .strip()
    .optional(),
};

const LegacyCreateComputerEnvironmentSourceFields = {
  templateId: CreateComputerEnvironmentSourceFields.environmentId.describe(
    'Legacy compatibility field for the Factory Environment ID. Prefer the environment source variant and its environmentId field.'
  ),
  isListed: CreateComputerEnvironmentSourceFields.isListed,
  keepWhenIdle: CreateComputerEnvironmentSourceFields.keepWhenIdle,
  softwareFactoryDraft:
    CreateComputerEnvironmentSourceFields.softwareFactoryDraft,
  // Document known invalid selectors without rejecting unrelated future keys.
  environmentId: z.never().optional(),
  executionTemplateId: z.never().optional(),
  computerId: z.never().optional(),
  sourceComputerId: z.never().optional(),
  sessionId: z.never().optional(),
};

/**
 * Discriminated union describing non-scratch sources. Omitted on the wire ⇒
 * create from scratch. `execution-template` remains accepted for deployed
 * clients. New callers use `environment`; old request discriminators are decoded at
 * HTTP ingress. Computer provenance retains its existing stored shape.
 */
const LegacyCreateComputerSourceVariantsSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal(ComputerSource.Template),
      ...LegacyCreateComputerEnvironmentSourceFields,
    })
    .strip(),
  z
    .object({
      kind: z.literal(ComputerSource.ExecutionTemplate),
      ...LegacyCreateComputerEnvironmentSourceFields,
    })
    .strip(),
  /**
   * Fork from an existing live Computer. Scaffolding only in v1 — the
   * handler currently returns 501 until `provider.forkComputer` +
   * `rebindIdentity` are implemented per provider.
   */
  z
    .object({
      kind: z.literal(ComputerSource.Computer),
      sourceComputerId: z.string().min(1),
      environmentId: z.never().optional(),
      templateId: z.never().optional(),
      executionTemplateId: z.never().optional(),
      computerId: z.never().optional(),
      sessionId: z.never().optional(),
    })
    .strip(),
]);

const CreateComputerSourceRequestFieldsSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('environment'),
      environmentId: CreateComputerEnvironmentSourceFields.environmentId,
      isListed: CreateComputerEnvironmentSourceFields.isListed,
      keepWhenIdle: CreateComputerEnvironmentSourceFields.keepWhenIdle,
      softwareFactoryDraft:
        CreateComputerEnvironmentSourceFields.softwareFactoryDraft,
      templateId: z.never().optional(),
      executionTemplateId: z.never().optional(),
      computerId: z.never().optional(),
      sourceComputerId: z.never().optional(),
      sessionId: z.never().optional(),
    })
    .strip(),
  ...LegacyCreateComputerSourceVariantsSchema.options,
]);

const [firstComputerSourceFields, ...remainingComputerSourceFields] =
  CreateComputerSourceRequestFieldsSchema.options;
const ComputerSourceDraftReceiptRequestSchema =
  CreateComputerEnvironmentSourceFields.softwareFactoryDraft
    .unwrap()
    .passthrough()
    .optional();
export const CreateComputerSourceSchema = z
  .discriminatedUnion('kind', [
    firstComputerSourceFields.passthrough().extend({
      softwareFactoryDraft: ComputerSourceDraftReceiptRequestSchema,
    }),
    ...remainingComputerSourceFields.map((fields) => {
      const requestFields = fields.passthrough();
      return 'softwareFactoryDraft' in fields.shape
        ? requestFields.extend({
            softwareFactoryDraft: ComputerSourceDraftReceiptRequestSchema,
          })
        : requestFields;
    }),
  ])
  .superRefine((target, context) => {
    const result =
      SandboxEnvironmentTargetSelectorConstraintSchema.safeParse(target);
    if (!result.success)
      for (const issue of result.error.issues) context.addIssue(issue);
  })
  .transform((target, context) => {
    const result = CreateComputerSourceRequestFieldsSchema.safeParse(target);
    if (!result.success) {
      for (const issue of result.error.issues) context.addIssue(issue);
      return z.NEVER;
    }
    return result.data;
  })
  .transform((source) => {
    if (
      source.kind === ComputerSource.Template ||
      source.kind === ComputerSource.ExecutionTemplate
    ) {
      return {
        kind: 'environment' as const,
        environmentId: source.templateId,
        isListed: source.isListed,
        ...(source.keepWhenIdle !== undefined
          ? { keepWhenIdle: source.keepWhenIdle }
          : {}),
        ...(source.softwareFactoryDraft !== undefined
          ? { softwareFactoryDraft: source.softwareFactoryDraft }
          : {}),
      };
    }
    return source;
  });

export const CreateComputerRequestSchema = z
  .object({
    name: z.string().min(1).max(63),
    /**
     * Requestable compute provider identifier. Deliberately typed as a
     * free-form string rather than an enum: the managed-provider set is
     * evolving and some providers (e.g. `microvm` in the future) are gated
     * per-org behind feature flags and intentionally kept out of the public
     * enum so the contract does not have to churn as providers are rolled
     * out. `byom` and `e2b` are always recognized; any other value is
     * validated and gated server-side by `resolveManagedProviderType`
     * (unknown → 400, ungated → 403) and then dispatched by
     * `createComputeProvider`. Omit to let the server pick the default
     * managed provider for scratch creation. For template sources, omit to
     * use the template's provider, or supply a matching provider.
     */
    provider: z.string().min(1).optional(),
    hostId: HostIdSchema.optional(),
    /**
     * OS account the daemon SSHes into. Required for `Scratch`
     * (BYOM customer-chosen + managed scratch carries it as metadata
     * even though E2B always uses `factory-user`); forbidden for
     * template-backed / `Computer` sources where the snapshot bakes in
     * `factory-user` and a caller-supplied value would be ignored —
     * see `superRefine` below.
     */
    remoteUser: z
      .string()
      .min(1)
      .max(63)
      .describe(
        'OS account the daemon connects as. Required when `source` is omitted (scratch creation); not allowed with any `source`.'
      )
      .optional(),
    /**
     * Optional list of git clone URLs to clone onto the computer as part of
     * provisioning. Only honored by managed providers (e.g. E2B).
     */
    repos: z.array(CloneUrlSchema).max(MAX_COMPUTER_CLONE_REPOS).optional(),
    /**
     * If true, the computer will run a session after repos are
     * cloned to detect and install project dependencies (npm, pip, cargo, etc.).
     * Only honored by managed providers (e.g. E2B). Currently surfaced via the
     * frontend Setup Configuration step in the create-computer wizard.
     */
    autoInstallDeps: z.boolean().optional(),
    /** Omitted → caller-as-owner. Set → create on behalf of the named SA (requires a human who may use it; a locked SA also requires one who may edit it). */
    serviceAccountId: z.string().min(1).optional(),
    /**
     * Non-scratch provisioning source discriminator. Omitted means create
     * from scratch. Template creation remains on this Computer endpoint; the
     * preview live-Computer fork source is the only other supported source.
     */
    source: CreateComputerSourceSchema.optional().describe(
      'Provisioning source. Omit to create from scratch, which requires `remoteUser`.'
    ),
    computerResources: ComputerResourcesRequestSchema.optional().describe(
      "Computer size. Only allowed with an environment source; omit to use the environment's or provider's default."
    ),
  })
  .superRefine((val, ctx) => {
    if (val.source === undefined) {
      // Scratch (incl. BYOM) requires `remoteUser` — the daemon needs
      // an OS account to SSH into.
      if (val.remoteUser === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['remoteUser'],
          message: 'remoteUser is required when source is omitted.',
        });
      }
      if (val.computerResources !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['computerResources'],
          message: 'computerResources requires an environment source.',
        });
      }
      return;
    }
    const isTemplateSource = val.source.kind === 'environment';
    const forbiddenFields: readonly (keyof typeof val)[] = isTemplateSource
      ? ['hostId', 'remoteUser']
      : [
          'provider',
          'hostId',
          'remoteUser',
          'repos',
          'autoInstallDeps',
          'computerResources',
        ];
    for (const field of forbiddenFields) {
      if (val[field] !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `${field} is not allowed when source.kind === '${val.source.kind}'.`,
        });
      }
    }
  });

/** Apply the Environment contract after normalizing a standard Azure DevOps clone URL. */
export const SetupRepositoryUrlSchema = CloneUrlSchema.pipe(
  SandboxEnvironmentRepositorySchema.shape.url
);

/**
 * Bulk create is intentionally narrower than single create: managed-scratch
 * computers only (no `source`/templates, no BYOM, no `hostId`), and the
 * server both assigns names (`<namePrefix>-<n>`, lowest free suffixes within
 * the effective owner's scope) and fixes `remoteUser` to the managed default.
 * Server-side naming removes the pick-a-free-name race that client-side
 * batching had against concurrent creators.
 */
export const BulkCreateComputersRequestSchema = z
  .object({
    quantity: z
      .number()
      .int()
      .min(1)
      .max(MAX_BULK_CREATE_COMPUTER_QUANTITY)
      .describe('Number of identical computers to create.'),
    /**
     * Base for server-assigned names. Same character rules as a computer
     * name, but capped shorter so `-<n>` suffixes always fit within the
     * 63-char name limit.
     */
    namePrefix: z
      .string()
      .min(1)
      .max(MAX_BULK_CREATE_COMPUTER_NAME_PREFIX_LENGTH)
      .regex(/^[a-z]([a-z0-9-]*[a-z0-9])?$/, {
        message:
          'Name prefix must start with a lowercase letter and contain only lowercase letters, numbers, and hyphens.',
      }),
    /** Same semantics as `CreateComputerRequestSchema.provider`. */
    provider: z.string().min(1).optional(),
    /** Clone URLs applied to every computer in the batch. */
    repos: z.array(CloneUrlSchema).max(MAX_COMPUTER_CLONE_REPOS).optional(),
    autoInstallDeps: z.boolean().optional(),
    /** Omitted → caller-as-owner. Set → create on behalf of the named SA (requires a human who may use it; a locked SA also requires one who may edit it). */
    serviceAccountId: z.string().min(1).optional(),
  })
  .strict();

/**
 * Bulk create is fail-fast without rollback: computers created before a
 * failure are kept (provisioning is already in flight for them), so partial
 * success is a first-class response shape rather than an error status.
 * `error` is present iff `computers.length < requestedQuantity`.
 */
export const BulkCreateComputersResponseSchema = z
  .object({
    computers: z.array(ComputerSchema),
    requestedQuantity: z.number().int(),
    error: z.object({ message: z.string() }).strict().optional(),
  })
  .strict();

export const BulkDeleteComputersRequestSchema = z.object({
  computerIds: z
    .array(ComputerIdSchema.shape.computerId)
    .min(1)
    .max(MAX_BULK_DELETE_COMPUTER_COUNT)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: 'computerIds must not contain duplicates.',
    })
    .describe(
      `IDs of the computers to delete, at most ${MAX_BULK_DELETE_COMPUTER_COUNT}, without duplicates.`
    ),
});

const BulkDeleteComputerResultSchema = z.object({
  computerId: z.string(),
  // A plain string keeps an older client parsing a status added later; it
  // must treat a value it does not know as unknown, never as success.
  status: z
    .union([z.nativeEnum(BulkDeleteComputerStatus), z.string()])
    .describe(
      'deleting: the computer is removed and its cleanup finishes in the background. not_found: no such computer. forbidden: the caller may not delete it. failed: nothing was changed; retry it. unsupported: this deployment cannot delete the computer, so retrying will not help. deleted: cleanup finished; current servers report deleting instead. More values may be added; treat a value you do not know as unknown.'
    ),
  error: z
    .object({ message: z.string() })
    .optional()
    .describe(
      'Why the computer was not deleted; present for forbidden, failed and unsupported.'
    ),
});

/**
 * One result per requested ID, in request order. A computer that fails does
 * not fail the batch, so the response is 200 whatever the per-ID outcomes.
 */
export const BulkDeleteComputersResponseSchema = z.object({
  results: z.array(BulkDeleteComputerResultSchema),
});

const AvailableComputerScmCredentialSchema = z.object({
  status: z.literal(ComputerScmCredentialStatus.Available),
  integration: z.nativeEnum(IntegrationType),
  /** Exact host, including a port when the integration uses one. */
  host: z.string(),
  token: z.string(),
  authentication: z.nativeEnum(ComputerScmAuthentication),
  /** HTTPS Git username for Basic credentials. */
  username: z.string().optional(),
  /** URL prefix allowed to receive the credential, when narrower than the host. */
  authenticationScope: z.string().optional(),
  /**
   * GitLab token kind for `glab`, owned by GitlabAuthMode in
   * packages/server/src/computers/git/enums.ts (an upward dependency).
   */
  gitlabAuthMode: z.enum(['oauth2', 'pat']).optional().catch(undefined),
  /**
   * Epoch ms when the provider expires `token`; omitted when unknown,
   * including when the server only assumed a lifetime to schedule renewal.
   */
  expiresAt: z.number().optional(),
});

const UnavailableComputerScmCredentialSchema = z.object({
  status: z.literal(ComputerScmCredentialStatus.TemporarilyUnavailable),
  integration: z.nativeEnum(IntegrationType),
  /** Omitted when the integration's host could not be resolved either. */
  host: z.string().optional(),
  /**
   * Set when only this URL prefix failed, so only the credential installed
   * for it is kept; other credentials on the host are replaced as usual.
   */
  authenticationScope: z.string().optional(),
});

export const ComputerScmCredentialSchema = z.discriminatedUnion('status', [
  AvailableComputerScmCredentialSchema,
  UnavailableComputerScmCredentialSchema,
]);

/**
 * A snapshot entry as read off the wire. An entry this version cannot parse
 * as a `ComputerScmCredentialSchema` (a new status, integration, or
 * authentication) is kept as an opaque object instead of failing the whole
 * snapshot. Readers must treat a snapshot with such entries as incomplete:
 * a credential missing from it may be described by the entry they could not
 * read, so its absence does not mean it was disconnected.
 */
const ComputerScmCredentialEntrySchema = z.union([
  ComputerScmCredentialSchema,
  z.object({}).passthrough(),
]);

const ComputerScmGitIdentitySchema = z.object({
  name: z.string(),
  email: z.string(),
});

/**
 * Complete snapshot of the computer owner's SCM credentials. Never cache or
 * log it: every available entry carries a live token.
 */
export const ComputerScmCredentialsResponseSchema = z.object({
  credentials: z.array(ComputerScmCredentialEntrySchema),
  /** Omitted to preserve the existing global identity during a failed lookup. */
  gitIdentity: ComputerScmGitIdentitySchema.optional(),
  /** Fills missing global identity fields without replacing existing values. */
  gitIdentityIfUnset: ComputerScmGitIdentitySchema.optional(),
  /** Omitted by older servers; an empty list removes resolved host identities. */
  gitHostIdentities: z
    .array(
      z.object({
        host: z.string(),
        username: z.string(),
        email: z.string(),
      })
    )
    .optional(),
  /** Hosts whose previous identity must survive a failed identity lookup. */
  retainedGitIdentityHosts: z.array(z.string()).optional(),
  /** Policy-withheld hosts must be removed even during an unrelated integration outage. */
  withheldCredentialHosts: z.array(z.string()).optional(),
  /** Credential-free instance rewrites. Omitted keeps them; an empty list clears them. */
  instanceAliasRewrites: z
    .array(z.object({ target: z.string(), alias: z.string() }))
    .optional(),
  /**
   * Suggested delay before fetching the next snapshot, from the earliest
   * server-side renewal deadline and clamped to server polling bounds. It
   * does not guarantee a fetch, or a renewed token, before expiry. Producers
   * send a positive integer; readers clamp it to their own bounds.
   */
  refreshAfterSeconds: z.number(),
});

/** Prem forwards snapshots without dropping fields understood by newer peers. */
export const ComputerScmCredentialsRelayResponseSchema =
  ComputerScmCredentialsResponseSchema.extend({
    credentials: z.array(
      z.union([
        AvailableComputerScmCredentialSchema.passthrough(),
        UnavailableComputerScmCredentialSchema.passthrough(),
        z.object({}).passthrough(),
      ])
    ),
    gitIdentity: ComputerScmCredentialsResponseSchema.shape.gitIdentity
      .unwrap()
      .passthrough()
      .optional(),
    // Consumers validate individual entries and retain incomplete lists.
    gitHostIdentities: z.array(z.unknown()).optional(),
    instanceAliasRewrites: z.array(z.unknown()).optional(),
  }).passthrough();

/**
 * A daemon-managed computer's SCM credential state, as its daemon reports it.
 * Carries counts and integration types only, never hosts or tokens.
 */
export const ComputerScmCredentialReportSchema = z.object({
  readiness: z.nativeEnum(ComputerScmCredentialReadiness),
  /** Epoch ms of the last snapshot the daemon applied. */
  lastSyncedAt: z.number().int().nonnegative().optional(),
  installedHostCount: z.number().int().nonnegative(),
  /** Integrations the backend could not resolve in the last snapshot. */
  unavailableIntegrations: z.array(z.nativeEnum(IntegrationType)),
  /** Native config entries left alone because Factory did not own them. */
  conflictCount: z.number().int().nonnegative(),
  consecutiveFailures: z.number().int().nonnegative(),
});

export const RefreshComputerResponseSchema = z
  .object({
    /** Number of SCM integrations configured on the computer (0 if none). */
    configured: z.number(),
    /** Number of user-owned secrets written to the computer environment. */
    secretsConfigured: z.number(),
  })
  .strict();

/** A daemon observation, not a request to reset activity to the retry time. */
export const RecordComputerActivityRequestSchema = z.object({
  observedAt: z.number().int().nonnegative().finite(),
  /**
   * The daemon's earliest loop boundary, in ms from when the server receives
   * the report; `null` clears the alarm. Only a daemon that reports alarms
   * sends the field, so its presence also marks the report as daemon
   * liveness. Omitted means no alarm information (an older daemon, or a
   * client that is not the daemon): the stored alarm stays.
   */
  wakeInMs: z
    .number()
    .int()
    .nonnegative()
    // A loop lives no longer; a daemon clamps a later boundary to this.
    .max(COMPUTER_LOOP_LIFETIME_MS)
    .nullable()
    .optional(),
});

export const RecordComputerActivityResponseSchema = z
  .object({
    lastActiveAt: z
      .number()
      .describe(
        'Unix timestamp, in milliseconds, of the latest recorded activity. It never moves backwards.'
      ),
  })
  .strict();

export const UpdateComputerRequestSchema = z
  .object({
    name: z.string().min(1).max(63).optional(),
    hostId: HostIdSchema.optional(),
    /** Publishes or rotates the computer's Noise responder identity. */
    computerIdentity: ComputerIdentityUpdateSchema.optional(),
    /** OS account on the BYOM machine that Droid will SSH into */
    remoteUser: z.string().min(1).max(63).optional(),
  })
  .strict();

export const ComputerMetricSchema = z.object({
  timestamp: z.string(),
  cpuUsedPct: z.number(),
  cpuCount: z.number(),
  memUsed: z.number(),
  memTotal: z.number(),
  diskUsed: z.number(),
  diskTotal: z.number(),
});

export const ComputerMetricsResponseSchema = z.array(ComputerMetricSchema);

export const ComputerMetricsQuerySchema = z
  .object({
    start: z
      .string()
      .datetime()
      .optional()
      .describe('Start of time range (ISO 8601)'),
  })
  .strict();
