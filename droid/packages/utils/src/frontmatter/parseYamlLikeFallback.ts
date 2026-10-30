import { logWarnOnce } from '@factory/logging';

import { hash32 } from '../session-search/hash32';

/**
 * Simple line-by-line YAML-like parser for frontmatter.
 * Used as fallback when js-yaml fails on complex/malformed YAML.
 * Handles descriptions with unquoted special characters like colons.
 */
function tryParseJson(value: string): unknown | undefined {
  try {
    return JSON.parse(value);
  } catch (error) {
    logWarnOnce(
      `frontmatter-json-fallback:#${hash32(value)}`,
      'Failed to parse JSON value in frontmatter',
      { errorName: error instanceof Error ? error.name : 'unknown' }
    );
    // Invalid JSON is expected on this degraded parser path; the raw string
    // remains the value below.
    return undefined;
  }
}

export function parseYamlLikeFallback(
  content: string
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const lines = content.split('\n');
  const listKeys = new Set(['tools', 'mcpServers']);
  let currentListKey: string | undefined;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (currentListKey && trimmed.startsWith('- ')) {
      let item = trimmed.slice(2).trim();
      if (
        (item.startsWith('"') && item.endsWith('"')) ||
        (item.startsWith("'") && item.endsWith("'"))
      ) {
        item = item.slice(1, -1);
      }
      (result[currentListKey] as string[]).push(item);
      continue;
    }

    const colonIndex = trimmed.indexOf(':');
    if (colonIndex === -1) continue;

    const key = trimmed.substring(0, colonIndex).trim();
    let value: string = trimmed.substring(colonIndex + 1).trim();
    currentListKey = undefined;

    // Remove surrounding quotes if present
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    // Try to parse arrays/objects as JSON
    if (value.startsWith('[') || value.startsWith('{')) {
      const parsed = tryParseJson(value);
      if (parsed !== undefined) {
        result[key] = parsed;
        continue;
      }
    }

    // Handle booleans
    if (value === 'true') {
      result[key] = true;
      continue;
    }
    if (value === 'false') {
      result[key] = false;
      continue;
    }

    if (listKeys.has(key) && !value) {
      result[key] = [];
      currentListKey = key;
      continue;
    }

    // Handle compact array values for list fields.
    if (listKeys.has(key) && !value.startsWith('[')) {
      result[key] = value.split(',').map((s) => s.trim());
      continue;
    }

    result[key] = value;
  }

  return result;
}
