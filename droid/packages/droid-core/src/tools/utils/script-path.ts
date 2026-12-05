/** Script path segments: the identifier a tool or namespace binds at. */

import { logWarnOnce } from '@factory/logging';

import { disambiguateToolNameForProvider } from '../../llms/client/tool-call-ids';

import type { DistinctToolNameRule, LLMToolSpec, ScriptPath } from '../types';

const SEPARATOR = '_';

// The Script runtime refuses every binding of an evaluation when one puts a
// tool at these keys (script-runtime/src/bridge.rs), so a tool so named would
// take every Script down with it; it is renamed instead.
const UNSAFE_SCRIPT_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

// The Script reference renders each segment as an unquoted property name in
// `declare const tools`, and the worker installs it as one, so a segment must
// be an IdentifierName: Unicode ID_Start/ID_Continue, plus `$` and `_`, which
// the spec adds to both positions.
const SCRIPT_IDENTIFIER = /^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u;

/**
 * One string per Script path, for keying a lookup by path. Segments are
 * JavaScript identifiers, which hold no `.`, so distinct paths have distinct
 * keys; a default path `[llmId]` keys as the tool's name.
 */
export function scriptPathKey(path: readonly string[]): string {
  return path.join('.');
}

/** Whether `segment` can be a Script binding key: a safe identifier. */
function isScriptIdentifier(segment: string): boolean {
  return (
    SCRIPT_IDENTIFIER.test(segment) && !UNSAFE_SCRIPT_PATH_SEGMENTS.has(segment)
  );
}

/**
 * One Script path segment from an arbitrary name: a JavaScript identifier
 * outside {@link UNSAFE_SCRIPT_PATH_SEGMENTS} (`my-server` -> `my_server`,
 * `123abc` -> `_123abc`).
 */
function sanitizeScriptPathSegment(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9_$]/g, SEPARATOR);
  return isScriptIdentifier(sanitized) ? sanitized : `${SEPARATOR}${sanitized}`;
}

/**
 * Whether a tool can bind at `path`. A declared path reaches the binder
 * verbatim from `createTool`'s `[llmId]` default and from `scriptPath`
 * overrides, so this asks the same question the runtime does: a segment the
 * worker rejects (`__proto__`, `constructor`, `prototype`) would fail every
 * evaluation of the session, and a non-identifier segment renders as invalid
 * TypeScript in the reference the model reads.
 */
function isBindableScriptPath(path: ScriptPath): boolean {
  return path.every(isScriptIdentifier);
}

/**
 * A provider-safe name for every distinct raw name in `names`, distinct
 * across the set whatever the input order. The Script segment allocator and
 * the MCP provider-id resolver both need this: each hands a sanitized name to
 * a consumer that cannot tell two equal names apart, so a sanitized form is
 * claimed at most once, and every kept form is claimed before any hashed name
 * is derived. Without that, `get.x` and a sibling literally named
 * `get_x_65e275d0` both reach an MCP provider as `srv___get_x_65e275d0`, and
 * dispatch resolves one of them.
 *
 * A form goes to the only name that sanitizes to it, else to the first name in
 * sorted order that keeps its own; every other sharer is suffixed. Two names
 * can both keep one form: MCP server `qa` with tool `b___c` and server
 * `qa___b` with tool `c` both spell `qa___b___c`.
 *
 * The rule's `sanitize` is the caller's provider rule, `keepsOwnName` says
 * whether a name wanted no sanitizing (so it keeps the plain form and the
 * suffixed name moves instead), and `seedOf` is the string the caller also
 * hashes a disambiguated name from, so one tool carries one suffix across the
 * names derived from it.
 */
export function allocateDistinctToolNames(
  names: Iterable<string>,
  { sanitize, keepsOwnName, seedOf = (name) => name }: DistinctToolNameRule
): ReadonlyMap<string, string> {
  const sorted = [...new Set(names)].sort();
  const sharers = new Map<string, number>();
  for (const name of sorted) {
    const sanitized = sanitize(name);
    sharers.set(sanitized, (sharers.get(sanitized) ?? 0) + 1);
  }

  const allocated = new Map<string, string>();
  const claimed = new Set<string>();
  const suffixed: Array<{ name: string; sanitized: string }> = [];
  for (const name of sorted) {
    const sanitized = sanitize(name);
    const keeps = sharers.get(sanitized) === 1 || keepsOwnName(name, sanitized);
    if (keeps && !claimed.has(sanitized)) {
      allocated.set(name, sanitized);
      claimed.add(sanitized);
    } else {
      suffixed.push({ name, sanitized });
    }
  }
  for (const { name, sanitized } of suffixed) {
    const seed = seedOf(name);
    let candidate = disambiguateToolNameForProvider(sanitized, seed);
    for (let attempt = 1; claimed.has(candidate); attempt += 1) {
      candidate = disambiguateToolNameForProvider(
        sanitized,
        `${seed}\0${attempt}`
      );
    }
    allocated.set(name, candidate);
    claimed.add(candidate);
  }
  return allocated;
}

/**
 * The Script segment for every distinct name in `names`, distinct across the
 * set whatever the input order; {@link allocateDistinctToolNames} with the
 * identifier rule. A name that already spells its segment keeps it.
 */
export function allocateScriptPathSegments(
  names: Iterable<string>,
  seedOf: (name: string) => string = (name) => name
): ReadonlyMap<string, string> {
  return allocateDistinctToolNames(names, {
    sanitize: sanitizeScriptPathSegment,
    keepsOwnName: (name, segment) => name === segment,
    seedOf,
  });
}

/** Script namespaces by segment; `null` marks a segment a tool is bound at. */
type BindingTrie = Map<string, BindingTrie | null>;

/**
 * Claim `path` unless a bound tool already owns one of its prefixes or the
 * path is itself a namespace of bound tools; the worker rejects either shape
 * for the whole evaluation.
 */
function claimPath(root: BindingTrie, path: ScriptPath): boolean {
  let node = root;
  for (const [index, segment] of path.entries()) {
    const child = node.get(segment);
    if (child === null) return false;
    if (index === path.length - 1) {
      if (child !== undefined) return false;
      node.set(segment, null);
      return true;
    }
    if (child === undefined) {
      const namespace: BindingTrie = new Map();
      node.set(segment, namespace);
      node = namespace;
    } else {
      node = child;
    }
  }
  return false;
}

/**
 * The path each of `descriptors` binds at in a Script, in tool-name order.
 * `descriptors` are every tool the Script surface admits, loaded or not, so
 * a tool's binding does not depend on which other tools are loaded. A later
 * tool whose path collides has no binding. A declared path the runtime
 * cannot bind is dropped before it claims anything, so it can neither fail
 * the evaluation nor displace a valid sibling that binds at or under it.
 */
export function claimScriptPaths<
  Descriptor extends {
    spec: Pick<LLMToolSpec, 'name'>;
    scriptPath: ScriptPath;
  },
>(descriptors: readonly Descriptor[]): Map<Descriptor, ScriptPath> {
  const claimed: BindingTrie = new Map();
  const paths = new Map<Descriptor, ScriptPath>();
  const inNameOrder = descriptors.toSorted(({ spec: a }, { spec: b }) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  for (const descriptor of inNameOrder) {
    const {
      spec: { name: toolName },
      scriptPath: path,
    } = descriptor;
    if (!isBindableScriptPath(path)) {
      // One unsafe segment makes the worker reject the whole binding set, and
      // a non-identifier one renders as invalid TypeScript in the reference
      // the model reads, so the tool stays off the Script surface. Neither
      // the path nor the name is logged: both can hold arbitrary saved text.
      // The name only keys the in-memory dedupe, so each tool reports once.
      logWarnOnce(
        `scriptPath:${toolName}`,
        '[Script] tool declares a path the Script runtime cannot bind; left off the Script surface'
      );
      continue;
    }
    if (!claimPath(claimed, path)) {
      // Every owner allocates distinct paths within its own root, so a failed
      // claim means two owners declared one path. Reported like an
      // unbindable path: neither the path nor the name is logged.
      logWarnOnce(
        `scriptPathHeld:${toolName}`,
        '[Script] tool declares a path another tool already holds; left off the Script surface'
      );
      continue;
    }
    paths.set(descriptor, path);
  }
  return paths;
}
