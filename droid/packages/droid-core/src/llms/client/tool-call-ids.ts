/** Cross-provider tool identifier helpers. */

import { createHash } from 'crypto';

import { parseClaudeCodeMcpToolName } from '@factory/droid-sdk-core/protocol/tools';

import { PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH } from './constants';

/** Sanitize `id` to Anthropic's `^[a-zA-Z0-9_-]+$`; deterministic. */
export function sanitizeToolCallId(id: string | undefined): string {
  if (!id) return '';
  return id.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
}

const HASH_LENGTH = 8;
const SEPARATOR = '_';
const INVALID_TOOL_NAME_CHAR_PATTERN = /[^a-zA-Z0-9_-]/g;
const HASHED_TOOL_NAME_TAIL_PATTERN = new RegExp(
  `${SEPARATOR}[0-9a-f]{${HASH_LENGTH}}$`
);

/** The eight hex digits a derived tool name ends in: sha256 of `seed`. */
function toolNameHash(seed: string): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, HASH_LENGTH);
}

/**
 * Sanitizes a tool name for LLM provider wire formats.
 *
 * MCP tool llmIds use `serverName___toolName` and may contain dots, spaces,
 * slashes, unicode, or exceed provider-specific length limits. Sanitization
 * replaces disallowed characters with `_`, then deterministically truncates
 * long names with a `prefix_hash8` suffix for uniqueness.
 */
export function sanitizeToolNameForProvider(
  name: string,
  maxLength = PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH
): string {
  const charSanitized = name.replace(INVALID_TOOL_NAME_CHAR_PATTERN, SEPARATOR);

  if (charSanitized.length <= maxLength) {
    return charSanitized;
  }

  const prefixLength = maxLength - HASH_LENGTH - SEPARATOR.length;
  const prefix = charSanitized.slice(0, prefixLength);

  return `${prefix}${SEPARATOR}${toolNameHash(charSanitized)}`;
}

/**
 * Deterministically disambiguates a provider-safe tool name by replacing its
 * tail with a hash of `seed`.
 *
 * Distinct raw tool names can sanitize to the same provider-safe name (e.g.
 * `plugin.tool` and `plugin_tool` both become `plugin_tool`); hashing the raw
 * name keeps the result stable across sessions and tool-list orderings.
 */
export function disambiguateToolNameForProvider(
  name: string,
  seed: string,
  maxLength = PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH
): string {
  const charSanitized = name.replace(INVALID_TOOL_NAME_CHAR_PATTERN, SEPARATOR);

  const prefixLength = maxLength - HASH_LENGTH - SEPARATOR.length;
  const prefix = charSanitized.slice(0, prefixLength);

  return `${prefix}${SEPARATOR}${toolNameHash(seed)}`;
}

/**
 * Whether `name` is a Claude Code MCP tool name (`mcp__<server>__<tool>`)
 * that no Droid could have sent to a model. Droid matches hooks against these
 * names but sends MCP tools as `<server>___<tool>`, and current CLIs cap
 * server names at 32 characters, so shortening a name never reaches its
 * `___`. Older CLIs, still supported, named tools after raw server keys,
 * where shortening can cut the separator off. As defense in depth for them, a
 * name at the provider limit ending in the hash tail the two functions above
 * add when they cut a name is never counted.
 */
export function isForeignClaudeCodeMcpToolName(name: string): boolean {
  const parsed = parseClaudeCodeMcpToolName(name);
  if (parsed === undefined || parsed.toolName === '') return false;
  return !(
    name.length === PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH &&
    HASHED_TOOL_NAME_TAIL_PATTERN.test(name)
  );
}

// The shape of the hash below; an id that passes never has it.
const HASHED_CALL_ID_PATTERN = /^call_[0-9a-f]{16}$/;

/**
 * The OpenAI wire id of a tool call. A `call_` id passes as it is: a
 * `toolCallId` or an id OpenAI issued itself, which keep OpenAI models calling
 * tools structurally. Any other id (`toolu_…`, `tc-…`, a 46-character
 * `chatcmpl-tool-…`) takes a fixed-length hash of itself, and so does an id
 * of the hash's own shape, so a hash never equals an id that passed.
 */
export function toOpenAICallId(id: string): string {
  if (id.startsWith('call_') && !HASHED_CALL_ID_PATTERN.test(id)) return id;
  return `call_${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;
}
