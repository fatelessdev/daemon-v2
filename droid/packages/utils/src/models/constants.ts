import { ModelID, ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

/** Every registry model id, for telling a registry id from a ModelID member name. */
export const MODEL_ID_VALUES: ReadonlySet<string> = new Set(
  Object.values(ModelID)
);

/** Deployment rejection that an organization-policy refresh cannot repair. */
export const AIRGAP_MODEL_BLOCKED_ERROR =
  'Built-in models are not available on air-gapped deployments; configure a custom (BYOK) model.';

/** Reason returned when organization policy disables all custom models. */
export const CUSTOM_MODELS_BLOCKED_MESSAGE =
  'Custom models are not allowed by your organization policy';

/**
 * Stands for the session's affinity key in a custom model's `extraHeaders`
 * values and `extraArgs.prompt_cache_key`. Requests fill it in, so it looks
 * like an environment variable reference but never names one.
 */
export const CUSTOM_MODEL_SESSION_ID_PLACEHOLDER = `\${sessionId}`;

/** Reason returned when a custom model endpoint is outside the allowlist. */
export const CUSTOM_MODEL_BASE_URL_BLOCKED_MESSAGE =
  'Custom model base URL is not allowed by your organization policy';

/** Reason shown when organization policy blocks a built-in model. */
export const MODEL_DISABLED_BY_ADMIN_REASON = 'Disabled by admin';

/** Reason shown when a model is awaiting explicit organization approval. */
export const MODEL_REQUIRES_EXPLICIT_OPT_IN_REASON =
  'Requires explicit organization opt-in';

/** Reason returned when no provider serves a model in the caller's inference region. */
export const MODEL_UNAVAILABLE_IN_REGION_MESSAGE =
  'Model not available in this region';

/**
 * The reasoning levels that sit on the intensity scale, weakest first. `off`,
 * `none` and `dynamic` are modes rather than levels: they have no rank, so an
 * organization can never disable them and they never stand in for a level.
 */
export const RANKABLE_REASONING_EFFORTS: readonly ReasoningEffort[] = [
  ReasoningEffort.Minimal,
  ReasoningEffort.Low,
  ReasoningEffort.Medium,
  ReasoningEffort.High,
  ReasoningEffort.ExtraHigh,
  ReasoningEffort.Max,
];
