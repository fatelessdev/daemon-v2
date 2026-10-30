import { FrictionCategory, FrictionOwner } from './enums';
import { LLMMessageCallType } from '../../../llm/enums';

/**
 * Max bytes of a `PersistLocalSignalsRequest` body, enforced by both the
 * hosted and Prem persistence routes so a client sees one limit everywhere.
 */
export const LOCAL_SIGNALS_PERSIST_MAX_BODY_BYTES = 256 * 1024;

/** Per-field bounds so a single classification can't inflate the stored doc. */
export const LOCAL_SIGNALS_TEXT_MAX_CHARS = 4_000;
/**
 * Bound for a PR URL, repository, or ticket key / URL in the multi-artifact
 * arrays: identifiers never approach the free-text bound, and the arrays
 * hold up to 10 entries each, so a tighter cap keeps the worst-case doc small.
 */
export const LOCAL_SIGNALS_IDENTIFIER_MAX_CHARS = 512;
export const LOCAL_SIGNALS_LIST_MAX_ITEMS = 100;

/**
 * Max distinct entries in `documentsWorkedOn` — the enum has six members, so
 * a valid array can never exceed this.
 */
export const LOCAL_SIGNALS_DOCUMENTS_MAX_ITEMS = 6;

/**
 * Max entries in the `otherArtifacts` catch-all. Deliberately small: a session
 * genuinely working on more than a handful of long-tail artifacts is rare, and
 * the cap bounds doc size and prompt-injection amplification.
 */
export const LOCAL_SIGNALS_OTHER_ARTIFACTS_MAX_ITEMS = 5;

/**
 * Max entries in each of `additionalPrs` and `additionalTickets`, the PRs and
 * tickets a session worked on beyond the single primary slots. Wide enough for
 * a multi-PR agent run while bounding doc size and prompt-injection
 * amplification the same way `otherArtifacts` does.
 */
export const LOCAL_SIGNALS_ADDITIONAL_ARTIFACTS_MAX_ITEMS = 10;

/**
 * Current `intent_completeness` rubric schema version (summary-only). Kept in
 * sync with the CLI rubric module (`rubric.ts`); the intent classification
 * schema uses it to fill `rubricVersion` when a client omits it, and it is
 * stamped onto every intent-completeness result.
 *
 * MAJOR bumps (here and on the other rubric version constants) are
 * re-classification events only when `advanced_analytics`, `signals_async`,
 * and `signals_async_reclassification` are all enabled for the organization.
 * The signals-async engine then treats older-major slices as uncovered and re-runs them.
 * Otherwise, coverage accepts any version; the first two gates still control
 * whether signals-async runs at all.
 * Bump the major only when older results are no longer acceptable coverage;
 * additive changes that can tolerate mixed-version populations stay minor.
 */
export const LOCAL_SIGNALS_INTENT_COMPLETENESS_RUBRIC_VERSION = '3.3.0';

/**
 * Current `friction` rubric schema version. Kept in sync with the CLI rubric
 * module (`rubric.ts`); stamped onto every friction result.
 */
export const LOCAL_SIGNALS_FRICTION_RUBRIC_VERSION = '1.3.0';

/**
 * Owner of each friction category, stamped onto friction findings so reports
 * can group by owner without re-deriving it. `null` means the category names
 * no actionable cause: `interruption` is used only when a cancellation is the
 * sole evidence, and `other` is the catch-all.
 *
 * `provider_error` rolls up to the model owner even though it also covers BYOK
 * key and quota errors, because most of it is model-serving failures (429/5xx,
 * overloads, context length). `external_service` covers third-party systems the
 * customer depends on (git hosts, registries, external APIs), so it rolls up to
 * the customer environment.
 */
export const LOCAL_SIGNALS_FRICTION_OWNER_BY_CATEGORY: Readonly<
  Record<FrictionCategory, FrictionOwner | null>
> = {
  [FrictionCategory.UsageLimitBilling]: FrictionOwner.Billing,
  [FrictionCategory.ProviderError]: FrictionOwner.Model,
  [FrictionCategory.PlatformGate]: FrictionOwner.Product,
  [FrictionCategory.ToolDefect]: FrictionOwner.Product,
  [FrictionCategory.Environment]: FrictionOwner.CustomerEnvironment,
  [FrictionCategory.AgentBehavior]: FrictionOwner.Model,
  [FrictionCategory.Interruption]: null,
  [FrictionCategory.Orchestration]: FrictionOwner.Product,
  [FrictionCategory.ExternalService]: FrictionOwner.CustomerEnvironment,
  [FrictionCategory.Other]: null,
};

/**
 * Current `expertise` rubric schema version. Kept in sync with
 * the CLI rubric module (`rubric.ts`); stamped onto every expertise result.
 */
export const LOCAL_SIGNALS_EXPERTISE_RUBRIC_VERSION = '1.0.0';

/** Decision-attribution shares are integer percentages in [0, 100]. */
export const LOCAL_SIGNALS_SHARE_MAX = 100;

/**
 * Success/failure evidence-signal strengths are integers in [0, 5]: 0 means
 * no signal, 1 a weak signal, 5 multiple hard verifiable signals (mirrors the
 * Anthropic "returns to expertise" success/failure signal classifiers).
 */
export const LOCAL_SIGNALS_SIGNAL_STRENGTH_MAX = 5;

/**
 * Max characters allowed per classifier message turn. Shared with the client
 * so it can truncate the serialized context window before sending instead of
 * having oversized sessions rejected with a 400.
 */
export const LOCAL_SIGNALS_MESSAGE_MAX_CHARS = 500_000;

/**
 * Call type the client sets on the `x-message-call-type` proxy header for
 * localSignals classification turns. Attribution only: the proxy records it as
 * the usage event's `message_call_type` (the usage source stays
 * `Managed_Service`) so classifier spend is isolable in analytics without
 * becoming its own invoice line, but the turn is still billed at the model's normal rate
 * (its registry token multiplier) like any chat turn -- it is never discounted
 * by call type. Honored only for orgs that enabled Local Signals; otherwise the
 * proxy records the turn as an ordinary user-created one.
 * Aliases the shared {@link LLMMessageCallType} member so the client and proxy
 * can never drift.
 */
export const LOCAL_SIGNALS_CLASSIFICATION_CALL_TYPE =
  LLMMessageCallType.LocalSignalsClassification;
