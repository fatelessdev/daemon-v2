import * as path from 'node:path';

import type { PathCompareOptions } from './types';

function getPathModule(
  platform: NodeJS.Platform
): typeof path.win32 | typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

function stripTrailingSeparators(
  resolvedPath: string,
  platform: NodeJS.Platform
): string {
  const pathMod = getPathModule(platform);
  const root = pathMod.parse(resolvedPath).root;

  if (resolvedPath === root) return resolvedPath;
  // A backslash is a filename character on POSIX, so stripping it would merge
  // `/a\` into its sibling `/a`.
  return resolvedPath.replace(platform === 'win32' ? /[\\/]+$/ : /\/+$/, '');
}

let simpleUppercaseOverrides: Map<string, string> | undefined;

/**
 * Code units whose JavaScript uppercase expands but whose Unicode simple
 * uppercase is one unit, such as U+1F80 to U+1F88. JavaScript exposes only
 * the full mapping, so these are recovered from titlecase letters' lowercase
 * pairs. Other reversals are wrong: U+1E9E lowercases to `ß`, which has no
 * simple uppercase.
 */
function getSimpleUppercaseOverrides(): Map<string, string> {
  if (simpleUppercaseOverrides) return simpleUppercaseOverrides;
  simpleUppercaseOverrides = new Map();
  for (let code = 0; code <= 0xffff; code++) {
    const upper = String.fromCharCode(code);
    const lower = upper.toLowerCase();
    if (
      /^\p{Lt}$/u.test(upper) &&
      lower.length === 1 &&
      lower.toUpperCase().length > 1
    )
      simpleUppercaseOverrides.set(lower, upper);
  }
  return simpleUppercaseOverrides;
}

/**
 * NTFS folds case with a per-UTF-16-code-unit upcase table of simple
 * uppercase mappings, so surrogate halves never fold and each unit keeps its
 * length. `toLowerCase` would map U+212A KELVIN SIGN to `k`, and a bare
 * `toUpperCase` would map `ß` to `SS`.
 */
function foldWindowsCase(value: string): string {
  return value.replace(/[^]/g, (unit) => {
    const upper = unit.toUpperCase();
    if (upper.length === 1) return upper;
    return getSimpleUppercaseOverrides().get(unit) ?? unit;
  });
}
function normalizePathForComparison(
  inputPath: string,
  options: PathCompareOptions = {}
): string {
  const platform = options.platform ?? process.platform;
  const pathMod = getPathModule(platform);

  let resolved = pathMod.resolve(inputPath);
  resolved = stripTrailingSeparators(resolved, platform);
  return platform === 'win32' ? foldWindowsCase(resolved) : resolved;
}

/**
 * Whether two paths refer to the same location after normalization: each side
 * is resolved to an absolute path with the platform's path module, trailing
 * separators are stripped (except on a bare root like `/` or `C:\`), and
 * comparison is case-insensitive on Windows. `null`/`undefined` only equal
 * themselves. Use this for identity checks (same folder, same file); use
 * `isPathEqualOrDescendant` for containment.
 */
export function arePathsEqual(
  a: string | null | undefined,
  b: string | null | undefined,
  options: PathCompareOptions = {}
): boolean {
  if (a == null || b == null) return a === b;
  return (
    normalizePathForComparison(a, options) ===
    normalizePathForComparison(b, options)
  );
}

/**
 * Whether `candidatePath` is `ancestorPath` itself or lives anywhere beneath
 * it. Both sides get the same normalization as `arePathsEqual` (absolute
 * resolution, trailing-separator stripping, Windows case folding), and the
 * descendant check is component-aware: the ancestor is extended with a
 * separator before prefix matching, so `/foo/bar` never matches
 * `/foo/barbaz`. Use this for scope/containment checks (trust boundaries,
 * sandbox roots, worktree membership).
 */
export function isPathEqualOrDescendant(
  candidatePath: string,
  ancestorPath: string,
  options: PathCompareOptions = {}
): boolean {
  const platform = options.platform ?? process.platform;
  const pathMod = getPathModule(platform);
  const candidate = normalizePathForComparison(candidatePath, options);
  const ancestor = normalizePathForComparison(ancestorPath, options);

  if (candidate === ancestor) return true;

  const isRootAncestor = pathMod.parse(ancestor).root === ancestor;
  const prefix = isRootAncestor
    ? ancestor
    : ancestor.endsWith(pathMod.sep)
      ? ancestor
      : ancestor + pathMod.sep;
  return candidate.startsWith(prefix);
}

/**
 * Whether `candidatePath` lives strictly beneath `ancestorPath`, with the same
 * normalization as `isPathEqualOrDescendant`. Use this where the ancestor
 * itself must be rejected, such as a root that a delete must never target.
 */
export function isPathDescendant(
  candidatePath: string,
  ancestorPath: string,
  options: PathCompareOptions = {}
): boolean {
  return (
    !arePathsEqual(candidatePath, ancestorPath, options) &&
    isPathEqualOrDescendant(candidatePath, ancestorPath, options)
  );
}
