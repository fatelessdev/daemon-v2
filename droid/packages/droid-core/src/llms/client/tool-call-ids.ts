/** Cross-provider tool identifier helpers. */

import { createHash } from 'crypto';

import { PROVIDER_SAFE_TOOL_NAME_MAX_LENGTH } from './constants';

/** Sanitize `id` to Anthropic's `^[a-zA-Z0-9_-]+$`; deterministic. */
export function sanitizeToolCallId(id: string | undefined): string {
  if (!id) return '';
  return id.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
}

const HASH_LENGTH = 8;
const TOOL_CALL_HASH_LENGTH = 16;
const SEPARATOR = '_';
const INVALID_TOOL_NAME_CHAR_PATTERN = /[^a-zA-Z0-9_-]/g;
const POSITIONAL_TOOL_CALL_ID_PATTERN =
  /^(?:functions\.)?[a-zA-Z_][a-zA-Z0-9_-]*:\d+$/;
const POSITIONAL_SUFFIX_PATTERN = /^[^a-zA-Z0-9]\d+$/;
const FUNCTIONS_NAMESPACE_PREFIXES = ['functions.', 'functions_'];

export function isPositionalToolCallId(
  id: string | undefined,
  toolName?: string
): boolean {
  if (typeof id !== 'string') {
    return false;
  }

  const trimmedId = id.trim();
  if (POSITIONAL_TOOL_CALL_ID_PATTERN.test(trimmedId)) {
    return true;
  }
  if (!toolName) {
    return false;
  }

  const candidateIds = [trimmedId];
  for (const prefix of FUNCTIONS_NAMESPACE_PREFIXES) {
    if (trimmedId.startsWith(prefix)) {
      candidateIds.push(trimmedId.slice(prefix.length));
    }
  }

  return candidateIds.some(
    (candidateId) =>
      candidateId.startsWith(toolName) &&
      POSITIONAL_SUFFIX_PATTERN.test(candidateId.slice(toolName.length))
  );
}

export function createTurnScopedToolCallId(
  rawId: string,
  turnSeed: string
): string {
  const hash = createHash('sha256')
    .update(`${turnSeed}\0${rawId.trim()}`)
    .digest('hex')
    .slice(0, TOOL_CALL_HASH_LENGTH);

  return `tc-${hash}`;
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

  const hash = createHash('sha256')
    .update(charSanitized)
    .digest('hex')
    .slice(0, HASH_LENGTH);

  const prefixLength = maxLength - HASH_LENGTH - SEPARATOR.length;
  const prefix = charSanitized.slice(0, prefixLength);

  return `${prefix}${SEPARATOR}${hash}`;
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

  const hash = createHash('sha256')
    .update(seed)
    .digest('hex')
    .slice(0, HASH_LENGTH);

  const prefixLength = maxLength - HASH_LENGTH - SEPARATOR.length;
  const prefix = charSanitized.slice(0, prefixLength);

  return `${prefix}${SEPARATOR}${hash}`;
}

/**
 * Stateful mapper from arbitrary tool-call ids to OpenAI `call_…` ids,
 * deterministic within a single conversion pass. Ids already starting
 * with `call_` pass through unchanged.
 */
export function createCallIdTranslator(): (id: string) => string {
  const callIdMap = new Map<string, string>();
  let syntheticCallCounter = 0;

  return function toOpenAICallId(id: string): string {
    if (id.startsWith('call_')) return id;
    let mapped = callIdMap.get(id);
    if (!mapped) {
      mapped = `call_${id.replace(/^toolu_/, '').slice(0, 24)}_${syntheticCallCounter++}`;
      callIdMap.set(id, mapped);
    }
    return mapped;
  };
}
