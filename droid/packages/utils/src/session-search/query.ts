import { MetaError } from '@factory/common/errors';
import {
  DEFAULT_SESSION_SEARCH_CONTEXT_CHARS,
  DEFAULT_SESSION_SEARCH_HITS_PER_SESSION,
  DEFAULT_SESSION_SEARCH_SESSIONS,
  MAX_SESSION_SEARCH_CONTEXT_CHARS,
  MAX_SESSION_SEARCH_HITS_PER_SESSION,
  MAX_SESSION_SEARCH_QUERY_LENGTH,
  MAX_SESSION_SEARCH_SESSIONS,
} from '@factory/common/session';
import { logWarn } from '@factory/logging';

import { SessionSearchRegexRejectionReason } from './enums';

import type { SessionSearchRegexPlan } from './types';

/**
 * The query rule and bounds every session-search boundary applies, with the
 * bounds from `@factory/common/session`. A request is normalized once, before
 * either side sees it, so both search the same query with the same limits.
 */

/** The query as every side matches it: without surrounding whitespace. */
export function normalizeSessionSearchQuery(query: string): string {
  return query.trim();
}

function boundedInteger(
  value: number | undefined,
  { fallback, min, max }: { fallback: number; min: number; max: number }
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/**
 * A search request within the shared bounds: the normalized query, and whole
 * limits clamped into range, so no side rejects what the other accepts.
 * Its length is not capped here: each side bounds what it matches.
 * `maxLimit` is the session ceiling the caller selects (default
 * `MAX_SESSION_SEARCH_SESSIONS`); `droid search` opts out of the shared one.
 * It sets no deadline: each side's own scan budget still applies.
 */
export function boundSessionSearchRequest({
  query,
  limit,
  maxLimit = MAX_SESSION_SEARCH_SESSIONS,
  limitHitsPerSession,
  contextChars,
}: {
  query: string;
  limit?: number;
  maxLimit?: number;
  limitHitsPerSession?: number;
  contextChars?: number;
}): {
  query: string;
  limit: number;
  limitHitsPerSession: number;
  contextChars: number;
} {
  return {
    query: normalizeSessionSearchQuery(query),
    limit: boundedInteger(limit, {
      fallback: DEFAULT_SESSION_SEARCH_SESSIONS,
      min: 1,
      max: maxLimit,
    }),
    limitHitsPerSession: boundedInteger(limitHitsPerSession, {
      fallback: DEFAULT_SESSION_SEARCH_HITS_PER_SESSION,
      min: 1,
      max: MAX_SESSION_SEARCH_HITS_PER_SESSION,
    }),
    contextChars: boundedInteger(contextChars, {
      fallback: DEFAULT_SESSION_SEARCH_CONTEXT_CHARS,
      min: 0,
      max: MAX_SESSION_SEARCH_CONTEXT_CHARS,
    }),
  };
}

// Repetition bound past which a bounded quantifier counts as runaway work.
const MAX_BOUNDED_REPEAT = 1000;
// Backtracking paths one top-level alternative may try per start position,
// from alternation and optional atoms; (a|a)(a|a)… is exponential otherwise.
const MAX_REGEX_PATHS = 16;
// Quantifiers above 1 across all alternatives; each can cost one quadratic
// scan of the subject, about 0.6 s on 32 KB.
const MAX_PATTERN_REPEATS = 2;

interface RegexItem {
  /** One literal character, when the atom is exactly that. */
  literal?: string;
  /** A group's alternatives, when the atom is a group. */
  group?: RegexItem[][];
  /** The atom repeats, or contains repetition or alternation. */
  complex: boolean;
  min: number;
  max: number;
  /** Quantifiers with an upper bound above 1, including nested ones. */
  repeats: number;
  /** Alternation and optional choices the item can backtrack through. */
  paths: number;
}

const ATOM = { complex: false, min: 1, max: 1, repeats: 0, paths: 1 };

function branchPaths(branch: readonly RegexItem[]): number {
  return branch.reduce(
    (product, item) => Math.min(product * item.paths, MAX_REGEX_PATHS + 1),
    1
  );
}

function isSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdfff;
}

function reject(reason: SessionSearchRegexRejectionReason): never {
  throw new MetaError('Session search regex is outside the supported subset', {
    source: 'session-search-regex',
    reason,
  });
}

/** Rejection codes are bounded; never include the pattern. */
function rejected(
  reason: SessionSearchRegexRejectionReason
): SessionSearchRegexPlan {
  logWarn('Session search regex rejected by planner', { reason });
  return { ok: false, reason };
}

// Characters that serialize verbatim in JSON, so a run of them can prefilter
// the serialized index text with ILIKE.
function isJsonVerbatim(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return code >= 0x20 && char !== '"' && char !== '\\';
}
// ECMAScript `/ui` folds each of these together with a letter whose
// lowercase differs, but PostgreSQL ILIKE compares lowercase forms, so none
// can prefilter a case-insensitive regex. Greek classes are excluded on both
// sides (final sigma, micro sign, symbol variants such as \u03d1 and \u03f5).
// Accepted residual: the ordinary partners of archaic forms (ASCII s for long
// s, Cyrillic letters for old Cyrillic forms, \u1e61 for \u1e9b) stay usable.
const AMBIGUOUS_FOLDS = new Set(
  '\u00b5\u017f\u0345\u03c2\u03c3\u03a3\u03bc\u039c\u03d0\u03b2\u0392\u03d1\u03f4\u03b8\u0398\u03d5\u03c6\u03a6\u03d6\u03c0\u03a0\u03f0\u03ba\u039a\u03f1\u03c1\u03a1\u03f5\u03b5\u0395\u1fbe\u03b9\u0399\u1c80\u1c81\u1c82\u1c83\u1c84\u1c85\u1c86\u1c87\u1c88\u1e9b'
);
const SIMPLE_ESCAPES: Record<string, string> = {
  n: '\n',
  r: '\r',
  t: '\t',
  f: '\f',
  v: '\v',
};

/** A recursive-descent reader of the supported ECMAScript subset. */
class RegexSubsetParser {
  public readonly sources: string[] = [];

  private at = 0;

  private readonly source: string;

  private readonly caseSensitive: boolean;

  public constructor(source: string, caseSensitive: boolean) {
    this.source = source;
    this.caseSensitive = caseSensitive;
  }

  public parse(): RegexItem[][] {
    const branches = this.alternatives();
    if (this.at !== this.source.length)
      reject(SessionSearchRegexRejectionReason.Invalid);
    // Two repeats in one alternative can split the same run quadratically or
    // worse: a{1,1000}a{1,1000}x, \s*\s*x, .*.*x. Each alternative rescans
    // the subject, so the pattern as a whole is capped too.
    const repeats = branches.map((branch) =>
      branch.reduce((sum, item) => sum + item.repeats, 0)
    );
    if (
      repeats.some((count) => count > 1) ||
      repeats.reduce((sum, count) => sum + count, 0) > MAX_PATTERN_REPEATS ||
      branches.some((branch) => branchPaths(branch) > MAX_REGEX_PATHS)
    )
      reject(SessionSearchRegexRejectionReason.Unsupported);
    return branches;
  }

  private alternatives(): RegexItem[][] {
    const topLevel = this.at === 0;
    const start = this.at;
    const branches = [this.branch()];
    if (topLevel) this.sources.push(this.source.slice(start, this.at));
    while (this.source.charAt(this.at) === '|') {
      const branchStart = ++this.at;
      branches.push(this.branch());
      if (topLevel) this.sources.push(this.source.slice(branchStart, this.at));
    }
    return branches;
  }

  private branch(): RegexItem[] {
    const items: RegexItem[] = [];
    while (
      this.at < this.source.length &&
      !'|)'.includes(this.source.charAt(this.at))
    )
      items.push(this.quantified(this.atom()));
    return items;
  }

  private atom(): RegexItem & { zeroWidth?: boolean } {
    const char = this.source.charAt(this.at);
    const item = ATOM;
    if (char === '(') {
      if (this.source.startsWith('(?:', this.at)) this.at += 3;
      else if (this.source.charAt(this.at + 1) === '?')
        reject(SessionSearchRegexRejectionReason.Unsupported);
      else this.at++;
      const group = this.alternatives();
      if (this.source.charAt(this.at) !== ')')
        reject(SessionSearchRegexRejectionReason.Invalid);
      this.at++;
      const complex =
        group.length > 1 ||
        group.some((branch) =>
          branch.some((inner) => inner.complex || inner.max > 1)
        );
      const repeats = group
        .flat()
        .reduce((sum, inner) => sum + inner.repeats, 0);
      const paths = Math.min(
        group.reduce((sum, branch) => sum + branchPaths(branch), 0),
        MAX_REGEX_PATHS + 1
      );
      return { ...item, group, complex, repeats, paths };
    }
    if (char === '[') {
      this.at++;
      while (
        this.at < this.source.length &&
        this.source.charAt(this.at) !== ']'
      ) {
        if (this.source.charAt(this.at) === '\\') this.escape(true);
        else {
          const codePoint = this.source.codePointAt(this.at) ?? 0;
          if (isSurrogate(codePoint))
            reject(SessionSearchRegexRejectionReason.Unsupported);
          this.at += String.fromCodePoint(codePoint).length;
        }
      }
      if (this.at >= this.source.length)
        reject(SessionSearchRegexRejectionReason.Invalid);
      this.at++;
      return item;
    }
    if (char === '.') {
      this.at++;
      return item;
    }
    if (char === '^' || char === '$') {
      this.at++;
      return { ...item, zeroWidth: true };
    }
    if (char === '\\') return this.escape(false);
    if ('*+?{}]'.includes(char))
      reject(SessionSearchRegexRejectionReason.Invalid);
    const codePoint = this.source.codePointAt(this.at) ?? 0;
    // Engines without UTF-16 strings cannot represent a lone surrogate.
    if (isSurrogate(codePoint))
      reject(SessionSearchRegexRejectionReason.Unsupported);
    const literal = String.fromCodePoint(codePoint);
    this.at += literal.length;
    return { ...item, literal };
  }

  private escape(inClass: boolean): RegexItem & { zeroWidth?: boolean } {
    const next = this.source.charAt(this.at + 1);
    const item = ATOM;
    this.at += 2;
    if (/[1-9]/.test(next) || next === 'k')
      reject(SessionSearchRegexRejectionReason.Unsupported);
    if (next === 'b' || next === 'B')
      return inClass ? item : { ...item, zeroWidth: true };
    if ('dDwWsS'.includes(next)) return item;
    if (next === 'P' && !this.caseSensitive)
      reject(SessionSearchRegexRejectionReason.Unsupported);
    if (next === 'p' || next === 'P') {
      const end = this.source.indexOf('}', this.at);
      if (this.source.charAt(this.at) !== '{' || end < 0)
        reject(SessionSearchRegexRejectionReason.Invalid);
      this.at = end + 1;
      return item;
    }
    const simple = SIMPLE_ESCAPES[next];
    if (simple) return { ...item, literal: simple };
    if (next === 'u' || next === 'x') {
      let code = this.hexEscape(next);
      if (code >= 0xd800 && code <= 0xdbff) {
        const low = /^\\u([\da-f]{4})/i.exec(this.source.slice(this.at));
        const lowHex = low?.[1];
        const trail = lowHex ? parseInt(lowHex, 16) : 0;
        if (low && trail >= 0xdc00 && trail <= 0xdfff) {
          this.at += low[0].length;
          code = (code - 0xd800) * 0x400 + (trail - 0xdc00) + 0x10000;
        }
      }
      if (isSurrogate(code))
        reject(SessionSearchRegexRejectionReason.Unsupported);
      return { ...item, literal: String.fromCodePoint(code) };
    }
    if (next && /[\^$\\.*+?()[\]{}|/-]/.test(next))
      return { ...item, literal: next };
    reject(SessionSearchRegexRejectionReason.Invalid);
  }

  /** The code unit or point of a \u or \x escape whose letter was consumed. */
  private hexEscape(kind: string): number {
    const braced = kind === 'u' && this.source.charAt(this.at) === '{';
    const end = braced
      ? this.source.indexOf('}', this.at) + 1
      : this.at + (kind === 'u' ? 4 : 2);
    const hex = this.source.slice(
      this.at + (braced ? 1 : 0),
      braced ? end - 1 : end
    );
    if (!/^[\da-f]+$/i.test(hex))
      reject(SessionSearchRegexRejectionReason.Invalid);
    this.at = end;
    return parseInt(hex, 16);
  }

  private quantified(atom: RegexItem & { zeroWidth?: boolean }): RegexItem {
    const char = this.source.charAt(this.at);
    let bounds: [number, number] | undefined;
    if (char === '*') bounds = [0, Infinity];
    else if (char === '+') bounds = [1, Infinity];
    else if (char === '?') bounds = [0, 1];
    else if (char === '{') {
      const found = /^\{(\d+)(,(\d*))?\}/.exec(this.source.slice(this.at));
      if (!found) reject(SessionSearchRegexRejectionReason.Invalid);
      const min = Number(found[1]);
      const max =
        found[2] === undefined ? min : found[3] ? Number(found[3]) : Infinity;
      if (max < min) reject(SessionSearchRegexRejectionReason.Invalid);
      if (max !== Infinity && max > MAX_BOUNDED_REPEAT)
        reject(SessionSearchRegexRejectionReason.Unsupported);
      bounds = [min, max];
      this.at += found[0].length - 1;
    }
    if (!bounds) return atom;
    this.at++;
    if (this.source.charAt(this.at) === '?') this.at++;
    if (atom.zeroWidth) reject(SessionSearchRegexRejectionReason.Invalid);
    // Repeating something that itself repeats or branches is the
    // catastrophic-backtracking shape: (a+)+, (a|a)*.
    if (bounds[1] > 1 && atom.complex)
      reject(SessionSearchRegexRejectionReason.Unsupported);
    return {
      ...atom,
      min: bounds[0],
      max: bounds[1],
      complex: true,
      repeats: atom.repeats + (bounds[1] > 1 ? 1 : 0),
      paths:
        bounds[1] > 1 || bounds[0] === bounds[1]
          ? atom.paths
          : Math.min(atom.paths + 1, MAX_REGEX_PATHS + 1),
    };
  }
}

function compilesAsRegex(pattern: string, flags: string): boolean {
  try {
    return new RegExp(pattern, flags).source.length > 0;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

/** Literal runs every match of this item sequence must contain. */
function requiredRuns(
  items: readonly RegexItem[],
  caseInsensitive: boolean
): string[] {
  const runs: string[] = [];
  let run = '';
  const flush = () => {
    if (/[\p{L}\p{N}]{3}/u.test(run)) runs.push(run);
    run = '';
  };
  for (const item of items) {
    const once = item.min === 1 && item.max === 1;
    if (
      item.literal !== undefined &&
      isJsonVerbatim(item.literal) &&
      !(caseInsensitive && AMBIGUOUS_FOLDS.has(item.literal))
    ) {
      if (item.min >= 1) run += item.literal;
      if (!once) flush();
      continue;
    }
    flush();
    const [only, ...others] = item.group ?? [];
    if (only && !others.length && item.min >= 1)
      runs.push(...requiredRuns(only, caseInsensitive));
  }
  flush();
  return runs;
}

/** Literal sets, one of which every match of this item sequence contains:
 * each required group with alternatives multiplies the sets by its choices,
 * unless a choice has no literal or the product passes the path cap. */
function requiredLiteralSets(
  items: readonly RegexItem[],
  caseInsensitive: boolean
): string[][] {
  let sets = [requiredRuns(items, caseInsensitive)];
  for (const item of items) {
    if (!item.group || item.min < 1) continue;
    const choices = item.group.flatMap((alternative) =>
      requiredLiteralSets(alternative, caseInsensitive)
    );
    if (choices.some((choice) => !choice.length)) continue;
    const next = sets.flatMap((set) =>
      choices.map((choice) => [...set, ...choice])
    );
    if (next.length <= MAX_REGEX_PATHS) sets = next;
  }
  return sets;
}

/**
 * The `terms_any` tokenizer: whitespace-separated terms, kept only when they
 * contain three consecutive Unicode letters or digits (the shortest run a
 * trigram index can use), deduplicated in first-seen order. Punctuation stays
 * inside its term.
 */
export function splitSessionSearchTerms(query: string): string[] {
  return [
    ...new Set(
      query.split(/\s+/u).filter((term) => /[\p{L}\p{N}]{3}/u.test(term))
    ),
  ];
}

/**
 * Validates a search regex against the shared safe subset and extracts the
 * literals that prefilter it. The subset is ECMAScript with the `u` flag:
 * no backreferences, lookaround or named groups, no repeated group that
 * itself repeats or branches, at most one quantifier with an upper bound
 * above 1 per top-level alternative, bounded repeats up to 1000, at most 16
 * alternation and optional paths per alternative, and no lone surrogates.
 * One allowed unbounded quantifier can still backtrack quadratically in the
 * subject length (about 0.6 s on a 32 KB subject), so callers must cap the
 * subject and check their budget between executions. Accepted residual: an
 * ASCII `s` literal still prefilters a case-insensitive regex, so stored
 * archaic long s (U+017F), which `/ui` matches, can be missed.
 */
export function planSessionSearchRegex(
  pattern: string,
  options: { caseSensitive?: boolean } = {}
): SessionSearchRegexPlan {
  if (pattern.length > MAX_SESSION_SEARCH_QUERY_LENGTH)
    return rejected(SessionSearchRegexRejectionReason.TooLong);
  const flags = options.caseSensitive ? 'u' : 'ui';
  if (!compilesAsRegex(pattern, flags))
    return rejected(SessionSearchRegexRejectionReason.Invalid);
  try {
    const parser = new RegexSubsetParser(
      pattern,
      options.caseSensitive === true
    );
    const branches = parser.parse();
    const requiredLiterals = branches.flatMap((branch) =>
      requiredLiteralSets(branch, !options.caseSensitive).map((set) => [
        ...new Set(set),
      ])
    );
    if (requiredLiterals.some((literals) => !literals.length))
      return rejected(SessionSearchRegexRejectionReason.Unconstrained);
    const branch = branches.length === 1 ? branches[0] : undefined;
    const literal = branch?.every(
      (item) => item.literal !== undefined && item.min === 1 && item.max === 1
    )
      ? branch.map((item) => item.literal).join('')
      : undefined;
    // A GET search trims its query, so only an untrimmable literal is
    // equivalent. Outside ASCII, `/ui` folds case beyond a lowercase
    // substring match (Σ also matches ς), so only a case-sensitive one is.
    const literalQuery =
      literal !== undefined &&
      literal.trim() === literal &&
      (options.caseSensitive === true || /^[\x20-\x7e]*$/.test(literal))
        ? literal
        : undefined;
    return {
      ok: true,
      requiredLiterals,
      alternatives: parser.sources,
      ...(literalQuery === undefined ? {} : { literalQuery }),
    };
  } catch (error) {
    if (
      error instanceof MetaError &&
      error.metadata?.source === 'session-search-regex'
    ) {
      const reason = Object.values(SessionSearchRegexRejectionReason).find(
        (member) => member === error.metadata?.reason
      );
      if (reason !== undefined) return rejected(reason);
    }
    throw error;
  }
}
