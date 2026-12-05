import { z } from 'zod';

import { ApiProvider } from '@factory/droid-sdk-core/protocol/llm';
import {
  readableListSchema,
  wireRole,
} from '@factory/droid-sdk-core/protocol/shared';

import { OpenAiPspDisclosureCopySchema } from '../api/organization/compliance-restrictions/schemas';
import { OpenAiPspStorageMode } from '../settings/enums';
import { FreeComputeEnforcement, FreeComputeIdentityRulesMode } from './enums';

export const OpenAiPspTermsConfigSchema = wireRole(
  z.object({
    published: z.boolean().default(false),
    revision: z.string().default(''),
    [OpenAiPspStorageMode.FactoryManaged]:
      OpenAiPspDisclosureCopySchema.optional(),
    [OpenAiPspStorageMode.CustomerManaged]:
      OpenAiPspDisclosureCopySchema.optional(),
  }),
  'read'
);

const API_PROVIDERS: ReadonlySet<string> = new Set(Object.values(ApiProvider));

/** Provider orders readable by this build; future provider strings are skipped. */
const ServedProviderListSchema = z
  .array(z.string())
  .transform((providers) =>
    providers.filter((provider): provider is ApiProvider =>
      API_PROVIDERS.has(provider)
    )
  );

export const ProviderRoutingOrderingSchema = z.object({
  version: z.number().default(1),
  defaults: z.record(z.string(), ServedProviderListSchema).default({}),
  models: z.record(z.string(), ServedProviderListSchema).default({}),
  blockedProviders: z.record(z.string(), ServedProviderListSchema).default({}),
});

const ModelRegistryPromotionSchema = z.object({
  discount: z.number(),
  startsAt: z.string(),
  expiresAt: z.string().optional(),
  label: z.string().optional(),
});

const ModelRegistryCostSchema = z.object({
  tokenMultiplier: z.number().optional(),
  cacheReadTokenMultiplier: z.number().optional(),
  outputTokenMultiplier: z.number().optional(),
  promotions: z.array(ModelRegistryPromotionSchema).optional(),
});

const ModelRegistrySelectorSchema = z.object({
  newUntil: z.string().optional(),
  placeBefore: z.string().optional(),
});

const ModelRegistryProviderRatesSchema = z.object({
  input: z.string(),
  output: z.string(),
  cacheRead: z.string().optional(),
  cacheWrite: z.record(z.string(), z.string()).optional(),
});

const ModelRegistryProviderSchema = z.object({
  modelId: z.string(),
  pricing: z
    .object({
      source: z.string(),
      rates: ModelRegistryProviderRatesSchema,
      // Omitted means inherit provider defaults; null means explicitly unpriced.
      regionalMultipliers: z
        .record(z.string(), z.string().nullable())
        .optional(),
      longContext: z
        .object({
          inputTokenThreshold: z.number(),
          rates: ModelRegistryProviderRatesSchema,
        })
        .optional(),
    })
    .optional(),
});

/** Public metadata only. Unknown additions are stripped before installation. */
export const ClientModelRegistryExtensionSchema = z.object({
  id: z.string(),
  extends: z.string(),
  name: z.string(),
  shortName: z.string().optional(),
  defaultReasoningEffort: z.string().optional(),
  unreleased: z.boolean().optional(),
  apiProviders: ServedProviderListSchema,
  cost: ModelRegistryCostSchema.optional(),
  selector: ModelRegistrySelectorSchema.optional(),
});

/** Confidential execution definitions. Never send this schema to clients. */
export const ModelRegistryExtensionSchema =
  ClientModelRegistryExtensionSchema.omit({
    apiProviders: true,
  }).extend({
    featureGate: z.string(),
    apiProviders: z
      .record(z.string(), z.unknown())
      .transform((providers) =>
        Object.fromEntries(
          Object.entries(providers).filter(([provider]) =>
            API_PROVIDERS.has(provider)
          )
        )
      )
      .pipe(z.record(z.string(), ModelRegistryProviderSchema)),
  });

/** Forgiving v1 response reader, not the internal writer's install policy. */
export const ClientModelRegistryExtensionsSchema = z.object({
  version: z.literal(1),
  models: readableListSchema(ClientModelRegistryExtensionSchema),
});

/**
 * Monthly free hours when `free_compute_policy` is unset or invalid. Only a
 * fallback: a person's hours for a month are the value snapshotted into
 * their ledger, so read that, not this, for what someone has.
 */
export const FREE_COMPUTE_MONTHLY_FREE_HOURS_DEFAULT = 15;

/**
 * Signup bursts that block the free compute allowance: an org is marked when
 * its source IP (IPv6 by /64) created `orgThreshold` orgs within
 * `windowMinutes`. The short window catches scripted bursts early; the long
 * one catches slower farming.
 */
const FREE_COMPUTE_SIGNUP_IP_BURST_DEFAULT_WINDOWS = [
  { windowMinutes: 60, orgThreshold: 3 },
  { windowMinutes: 24 * 60, orgThreshold: 5 },
] as const;
export const FREE_COMPUTE_SIGNUP_IP_BURST_DEFAULT_BLOCK_DAYS = 30;
/**
 * Signups an IP bucket keeps, and so the highest threshold that can trip.
 * Buckets also keep every signup for the longest window allowed, whatever
 * window the latest org's policy uses, because all orgs from an IP share one.
 */
export const FREE_COMPUTE_SIGNUP_IP_BURST_MAX_SIGNUPS = 200;
export const FREE_COMPUTE_SIGNUP_IP_BURST_MAX_WINDOW_MINUTES = 7 * 24 * 60;

const FreeComputeSignupIpBurstWindowSchema = z.object({
  windowMinutes: z
    .number()
    .int()
    .min(1)
    .max(FREE_COMPUTE_SIGNUP_IP_BURST_MAX_WINDOW_MINUTES),
  // One signup is never a burst, and a shared office NAT needs headroom.
  orgThreshold: z
    .number()
    .int()
    .min(2)
    .max(FREE_COMPUTE_SIGNUP_IP_BURST_MAX_SIGNUPS),
});

/**
 * Upper bounds the backend clamps `free_compute_policy` numbers to when it
 * reads them. The reader schema leaves them out, so a value above one keeps
 * the rest of the policy instead of discarding it.
 */
export const FREE_COMPUTE_POLICY_MAXIMA = {
  // A 31-day month; anything above it is a typo, not a policy.
  monthlyFreeHours: 31 * 24,
  signupIpBurstBlockDays: 365,
  maxRunningFreeComputers: 20,
  maxContinuousFreeHours: 24,
  runningCapBackstopStartupMinutes: 60,
  runningCapBackstopIntervalMinutes: 60,
} as const;

/**
 * Free compute settings, resolved per organization at their backend call
 * sites only and never sent to clients. A malformed config falls back to
 * these defaults as a whole, except for the cases noted on each field.
 */
export const FreeComputePolicySchema = z.object({
  /**
   * Free cloud hours each verified person gets per UTC calendar month. The
   * value is snapshotted into the person's monthly ledger when it is created,
   * so a change applies from the next month. 0 is the kill switch for free
   * compute and its upsell, effective immediately (see
   * `isFreeComputeOffered` in `@factory/utils`).
   */
  monthlyFreeHours: z
    .number()
    .min(0)
    .default(FREE_COMPUTE_MONTHLY_FREE_HOURS_DEFAULT),
  /** Bump with every change so ledgers record which policy granted them. */
  policyVersion: z.number().int().min(1).default(1),
  signupIpBurstWindows: z
    .array(FreeComputeSignupIpBurstWindowSchema)
    .min(1)
    .max(5)
    .default(
      FREE_COMPUTE_SIGNUP_IP_BURST_DEFAULT_WINDOWS.map((window) => ({
        ...window,
      }))
    ),
  /** How long a burst mark blocks the org's free allowance. */
  signupIpBurstBlockDays: z
    .number()
    .int()
    .min(1)
    .default(FREE_COMPUTE_SIGNUP_IP_BURST_DEFAULT_BLOCK_DAYS),
  /**
   * Kill switch for the automated guardrails (signup IP burst, identity
   * rules); see `FreeComputeEnforcement`. Fraud review flags, deactivation,
   * and support blocks apply in every mode. A missing or unknown mode reads
   * as `log_only`, so config this reader cannot understand never blocks.
   */
  enforcement: z
    .nativeEnum(FreeComputeEnforcement)
    .catch(FreeComputeEnforcement.LogOnly),
  /**
   * Whether identity rules (an email already backing another person's free
   * hours this month, a disposable email domain) block or are only logged.
   * A missing or unknown mode reads as `log_only`.
   */
  identityRules: z
    .nativeEnum(FreeComputeIdentityRulesMode)
    .catch(FreeComputeIdentityRulesMode.LogOnly),
  /** Computers one person can run at once on free hours without a paid plan. */
  maxRunningFreeComputers: z.number().int().min(1).default(1),
  /**
   * Hours a computer can run without a pause on free hours without a paid
   * plan before it is paused; resuming starts a new run.
   */
  maxContinuousFreeHours: z.number().positive().default(4),
  /**
   * Concurrent starts can each pass the launch-time running cap, so
   * heartbeats recheck it: on every heartbeat for this many minutes after a
   * run starts, when the race happens.
   */
  runningCapBackstopStartupMinutes: z.number().min(0).default(10),
  /** After the startup window, how often (minutes) heartbeats recheck it. */
  runningCapBackstopIntervalMinutes: z.number().positive().default(5),
});
