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
 * Analytics-only facts about the turn an LLM request belongs to, reported by
 * the client and recorded on the usage event: the id of the message that
 * started the turn, a `TurnTrigger` naming what started it, and, for a
 * sub-agent session, the id of the turn outside any sub-agent whose work
 * launched it. Unverified hints validated for shape only: never an input to
 * billing, authorization or routing.
 */
export const TURN_ID_HEADER = 'x-factory-turn-id';
export const TURN_TRIGGER_HEADER = 'x-factory-turn-trigger';
export const ROOT_TURN_ID_HEADER = 'x-factory-root-turn-id';

/**
 * The router (Auto model) whose pick an LLM request serves, reported by the
 * client and recorded on the usage event as `router_id`. Sent only for a
 * request on a router-configured slot. Like the turn facts, an unverified
 * analytics hint: never an input to billing, authorization or routing.
 */
export const ROUTER_ID_HEADER = 'x-factory-router-id';

/**
 * Every usage-attribution header above. Each hop that forwards or admits
 * client headers on the way to the usage record spreads this one list, so a
 * new attribution field is added once rather than per hop.
 */
export const USAGE_ATTRIBUTION_HEADERS = [
  TURN_ID_HEADER,
  TURN_TRIGGER_HEADER,
  ROOT_TURN_ID_HEADER,
  ROUTER_ID_HEADER,
] as const;

/**
 * Names the workstream a managed LLM request spends from: its orchestrator's
 * session id. Every session in a workstream sends it, Task subagents included.
 */
export const WORKSTREAM_ID_HEADER = 'x-factory-workstream-id';
/** Workstream ids are session ids, which are UUIDs; the proxy ignores any other value. */
export const WORKSTREAM_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
