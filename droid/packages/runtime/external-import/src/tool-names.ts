import { EXTERNAL_IMPORT_TOOL_NAME_PREFIXES } from '@factory/droid-sdk-core/protocol/daemon';

import { sha256Hex } from './ids';

import type { ExternalImportSource } from '@factory/droid-sdk-core/protocol/daemon';

// The three steps of `sanitizeToolNameForProvider` in @factory/droid-core,
// which this package cannot import (droid-core depends on runtime). A test in
// apps/cli compares the two on a table of names.
const MAX_TOOL_NAME_LENGTH = 64;
const HASH_LENGTH = 8;
const INVALID_TOOL_NAME_CHAR = /[^a-zA-Z0-9_-]/g;

function sanitizeToolName(name: string): string {
  const replaced = name.replace(INVALID_TOOL_NAME_CHAR, '_');
  if (replaced.length <= MAX_TOOL_NAME_LENGTH) return replaced;
  const hash = sha256Hex(replaced).slice(0, HASH_LENGTH);
  return `${replaced.slice(0, MAX_TOOL_NAME_LENGTH - HASH_LENGTH - 1)}_${hash}`;
}

/**
 * The second and later of several source tools whose stored names collide:
 * `disambiguateToolNameForProvider` in @factory/droid-core, the replaced
 * name's first 55 characters, `_`, and 8 hex characters of SHA-256 over
 * `seed`, the source's own name.
 */
export function disambiguatedImportedToolName(
  source: ExternalImportSource,
  sourceName: string,
  seed: string
): string {
  const replaced =
    `${EXTERNAL_IMPORT_TOOL_NAME_PREFIXES[source]}${sourceName}`.replace(
      INVALID_TOOL_NAME_CHAR,
      '_'
    );
  const hash = sha256Hex(seed).slice(0, HASH_LENGTH);
  return `${replaced.slice(0, MAX_TOOL_NAME_LENGTH - HASH_LENGTH - 1)}_${hash}`;
}

/** The prefix an imported tool name of this source starts with. */
export function importedToolNamePrefix(source: ExternalImportSource): string {
  return EXTERNAL_IMPORT_TOOL_NAME_PREFIXES[source];
}

/**
 * The stored name of an imported tool: the source prefix and the source's
 * name, made safe for every provider, so the stored name is the name sent.
 */
export function importedToolName(
  source: ExternalImportSource,
  sourceName: string
): { name: string; shortened: boolean } {
  const raw = `${EXTERNAL_IMPORT_TOOL_NAME_PREFIXES[source]}${sourceName}`;
  const name = sanitizeToolName(raw);
  return {
    name,
    shortened: name.length < raw.replace(INVALID_TOOL_NAME_CHAR, '_').length,
  };
}
