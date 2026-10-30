/** Deployment rejection that an organization-policy refresh cannot repair. */
export const AIRGAP_MODEL_BLOCKED_ERROR =
  'Built-in models are not available on air-gapped deployments; configure a custom (BYOK) model.';

/** Reason returned when organization policy disables all custom models. */
export const CUSTOM_MODELS_BLOCKED_MESSAGE =
  'Custom models are not allowed by your organization policy';

/** Reason returned when a custom model endpoint is outside the allowlist. */
export const CUSTOM_MODEL_BASE_URL_BLOCKED_MESSAGE =
  'Custom model base URL is not allowed by your organization policy';

/** Reason shown when organization policy blocks a built-in model. */
export const MODEL_DISABLED_BY_ADMIN_REASON = 'Disabled by admin';

/** Reason shown when a model is awaiting explicit organization approval. */
export const MODEL_REQUIRES_EXPLICIT_OPT_IN_REASON =
  'Requires explicit organization opt-in';
