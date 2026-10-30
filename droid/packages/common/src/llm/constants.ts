/**
 * Shared LLM constants.
 *
 * Model-specific configuration has been moved to @factory/utils/llm/model-registry.ts
 * Use the registry functions (getModel, getAllModels, etc.) for model configuration.
 */

/**
 * Default max output tokens for Claude/Anthropic-compatible models.
 * Used as fallback for non-OpenAI models.
 */
export const CLAUDE_MAX_OUTPUT_TOKENS = 32000;

/**
 * Header name used by OpenAI to attribute BYOK/proxy traffic to a specific
 * OpenAI Platform organization. Sent by the client on every request that
 * ultimately lands at OpenAI (including Azure-hosted OpenAI models and BYOK
 * OpenAI-compatible requests hitting api.openai.com).
 *
 * See: OpenAI's BYOK tracking guidance — pass `OpenAI-Platform: {org_id}`.
 */
export const OPENAI_PLATFORM_HEADER = 'OpenAI-Platform';

/** CLI 0.243.0 can echo IDs from persisted claims after the server stops emitting IDs. */
export const PROVIDER_ROUTING_DRAW_ID_HEADER = 'x-provider-routing-draw-id';

export const PROVIDER_ROUTING_SOURCE_HEADER = 'x-provider-routing-source';
export const PROVIDER_ROUTING_REFRESH_HEADER = 'x-provider-routing-refresh';

/** Links a background LLM request to the tool call that caused it. */
export const SOURCE_TOOL_CALL_ID_HEADER = 'x-source-tool-call-id';
export const SOURCE_TOOL_CALL_ID_MAX_LENGTH = 512;

/**
 * Factory's OpenAI Platform organization id. Attached to every request that
 * hits OpenAI so OpenAI can attribute that traffic to Factory.
 */
export const FACTORY_OPENAI_ORG_ID = 'org-bHuLtG1fGmYk5YaOihAAXFBw';

export const FACTORY_ROUTER_DISPLAY_NAME = 'Auto Model' as const;

/**
 * User-facing label for the `auto-fast` router pseudo-model (registry
 * name/shortName, picker row, notifications). For id checks use
 * `ROUTER_MODEL_IDS` / `isRouterModel` from the protocol/utils layers,
 * never this display string.
 */
export const FACTORY_ROUTER_FAST_DISPLAY_NAME = 'Auto Model Fast Mode' as const;
