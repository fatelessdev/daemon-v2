import { LEGACY_DENYLIST_EXCLUDED_PATH_PREFIXES } from '@factory/common/policy';
import { logWarnOnce } from '@factory/logging';

import {
  dequoteShellWord,
  extractCommandSegments,
  extractExecutableInvocations,
  extractExecutableInvocationsWithContext,
  extractNormalizedCommands,
  hasCommandSubstitution,
  normalizeCommandExecutables,
  segmentDefinesShellFunction,
  segmentHasUnsafeOutputRedirect,
} from '../shell';
import {
  hasCurrentShellSubstitution,
  namedGrantSegments,
  segmentAssignsVariables,
} from '../shell/commandExtraction';

import type {
  CompiledLegacyPolicy,
  LegacyCommandLists,
  NamedCommandSegment,
  ReadonlyLegacyAllowlist,
} from './types';

type LegacyPatternOverride = (pattern: string, invocation: string) => boolean;

interface MatchedInvocation {
  argv: string[];
  command: string;
  hasUnprovenArgs: boolean;
}

type InvocationOverride = (
  pattern: string,
  invocation: MatchedInvocation
) => boolean;

/**
 * Legacy allowlist entry coverage for built-in defaults and session approvals.
 * A segment reached through `sudo` is covered only by an entry that also
 * reached that command through `sudo`; a `sudo` entry also covers plain use of
 * the same command.
 *
 * Represents legacy entry coverage, not a complete permission decision; callers
 * authorizing commands must use `CommandPolicyEngine`.
 */
export class LegacyAllowlist implements ReadonlyLegacyAllowlist {
  private readonly names = new Set<string>();

  private readonly sudoNames = new Set<string>();

  constructor(entries: readonly string[] = []) {
    for (const entry of entries) this.addEntry(entry);
  }

  addEntry(command: string): void {
    for (const segment of extractCommandSegments(command)) {
      if (segment.normalized === null) continue;
      this.names.add(segment.normalized);
      if (segment.viaSudo) this.sudoNames.add(segment.normalized);
    }
  }

  covers({ normalized, viaSudo }: NamedCommandSegment): boolean {
    return (viaSudo ? this.sudoNames : this.names).has(normalized);
  }
}

/**
 * Load a raw deny/block pattern list into `target` and record any overlapping
 * command names in `prunedNames`, so denied or blocked commands are covered
 * neither plainly nor through `sudo`.
 */
function loadPatternList(
  rawList: string[],
  target: string[],
  prunedNames: Set<string>
): void {
  rawList
    .map((cmd) => cmd?.trim())
    .filter((cmd): cmd is string => !!cmd)
    .forEach((cmd) => {
      target.push(cmd);
      for (const name of extractNormalizedCommands(cmd)) {
        prunedNames.add(name);
      }
    });
}

export function compileLegacyPolicy(
  lists: LegacyCommandLists
): CompiledLegacyPolicy {
  const allowlist = new LegacyAllowlist();
  const denyPatterns: string[] = [];
  const blockPatterns: string[] = [];
  const prunedNames = new Set<string>();

  // Process allowlist
  lists.allowlist
    .map((cmd) => cmd?.trim())
    .filter((cmd): cmd is string => !!cmd)
    .forEach((cmd) => allowlist.addEntry(cmd));

  // Process denylist (always require confirmation) and blocklist (can never
  // run or be approved). Both store their raw patterns for regex matching and
  // prune any overlapping allowlist names so they can't auto-run.
  loadPatternList(lists.denylist, denyPatterns, prunedNames);
  loadPatternList(lists.blocklist, blockPatterns, prunedNames);

  return {
    allowlist: {
      covers: (segment) =>
        !prunedNames.has(segment.normalized) && allowlist.covers(segment),
    },
    denyPatterns,
    blockPatterns,
  };
}

const LITERAL_ASSIGNMENT =
  /(?:^|[\s;&|(])([A-Za-z_]\w*)=((?:'[^']*'|"[^"$`\\]*"|[^\s;&|()<>'"$`\\])*)/g;
const VARIABLE_REFERENCE = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g;

/**
 * The command with `$name`/`${name}` replaced by the values it assigns
 * literally (`x=rm; $x -rf /` -> `x=rm; rm -rf /`), or null without any.
 * Scope and ordering are ignored: this only widens fail-closed matching.
 */
function expandLiteralAssignments(command: string): string | null {
  const values = new Map<string, string>();
  for (const [, name, value] of command.matchAll(LITERAL_ASSIGNMENT)) {
    values.set(name!, dequoteShellWord(value!));
  }
  if (values.size === 0) return null;
  return command.replace(
    VARIABLE_REFERENCE,
    (reference, braced?: string, bare?: string) =>
      values.get(braced ?? bare ?? '') ?? reference
  );
}

/**
 * Candidate strings an unanchored pattern is tested against. Includes the
 * raw command, a form where each segment's executable token is normalized
 * (quotes and leading path components stripped), and every parsed
 * invocation (including shell-wrapper payloads and command substitution
 * bodies) so patterns can't be bypassed with shell-valid forms like
 * `"rm" -rf /`, `/bin/rm -rf /`, `bash -c "rm -rf /"`, or
 * `echo $(rm -rf /)`.
 *
 * Argument quoting normally marks inert data (`echo "rm -rf /" is
 * dangerous` stays unmatched). When extraction is incomplete, quoted text
 * may be code headed for a shell (`printf 'rm -rf /' | sh`), so arguments
 * are dequoted and literal variable assignments expanded instead.
 */
function getMatchCandidates(command: string, incomplete: boolean): string[] {
  const expanded = incomplete ? expandLiteralAssignments(command) : null;
  const candidates = new Set<string>();
  for (const source of expanded ? [command, expanded] : [command]) {
    candidates.add(source);
    const normalized = normalizeCommandExecutables(source);
    if (normalized) {
      candidates.add(normalized);
    }
    for (const invocation of extractExecutableInvocations(source, {
      dequoteArguments: incomplete,
    })) {
      candidates.add(invocation);
    }
  }
  return [...candidates];
}

/**
 * Build the regex for a denylist/blocklist pattern's tokens. Anchored mode
 * requires the first token at the start of the candidate (the executable
 * position of a parsed invocation); unanchored mode accepts any command
 * boundary, including `(` and backtick so substitutions match.
 */
function buildPatternRegex(
  tokens: string[],
  options: { anchored: boolean }
): RegExp | null {
  const firstToken = tokens[0];
  const originalLastToken = tokens.at(-1);
  if (firstToken === undefined || originalLastToken === undefined) return null;
  const escapedTokens = tokens.map((token) =>
    token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  );

  // One boundary character suffices for a test; a repeated class would
  // backtrack quadratically over long runs like `((((`.
  const leading = options.anchored ? '^' : '(?:^|[\\s;&|(`])';
  // Backtick closes command substitutions, so it is a valid trailing boundary.
  const trailing = '(?:[\\s;&|)`]|$)';
  // Path-like tokens also accept `/` as a boundary so a prefix entry such
  // as `of=/dev` matches deeper targets like `of=/dev/sda`, while word
  // tokens keep the strict boundary (`git` must not match `github`).
  const trailingFor = (token: string) =>
    token.includes('/') ? '(?:[\\s;&|)`/]|$)' : trailing;
  const wordBoundary = /\w$/.test(firstToken) ? '\\b' : '';

  try {
    if (tokens.length === 1) {
      return new RegExp(
        `${leading}${escapedTokens[0]}${wordBoundary}${trailingFor(firstToken)}`,
        'i'
      );
    }

    const patternParts = [`${leading}${escapedTokens[0]}${wordBoundary}`];

    // Build pattern parts for middle tokens (if any exist)
    // For 2-token patterns, this loop doesn't execute (correct behavior)
    for (let i = 1; i < escapedTokens.length - 1; i++) {
      const nextOriginalToken = tokens[i + 1];
      if (nextOriginalToken === '/' || nextOriginalToken?.startsWith('/')) {
        // Limit length to prevent catastrophic backtracking
        patternParts.push(`[^;&|.]{0,100}${escapedTokens[i]}`);
      } else {
        // Limit length to prevent catastrophic backtracking
        patternParts.push(`[^;&|]{0,100}${escapedTokens[i]}`);
      }
    }

    // For the last token, determine the appropriate boundary
    const lastToken = escapedTokens[escapedTokens.length - 1];

    // Special handling for path-based patterns
    if (originalLastToken === '/') {
      // For root (/), ensure it's not preceded by . (to avoid matching ./)
      // Limit length to prevent catastrophic backtracking
      patternParts.push(`[^;&|.]{0,100}${lastToken}`);
    } else if (originalLastToken === '~') {
      // For home (~), match as a path prefix
      // Limit length to prevent catastrophic backtracking
      patternParts.push(`[^;&|]{0,100}${lastToken}`);
    } else if (originalLastToken === '.') {
      // For current directory (.), require it to be followed by a boundary
      // Limit length to prevent catastrophic backtracking
      patternParts.push(`[^;&|]{0,100}${lastToken}${trailing}`);
    } else if (originalLastToken?.startsWith('/')) {
      // For paths starting with /, don't allow . before them
      // Limit length to prevent catastrophic backtracking
      patternParts.push(
        `[^;&|.]{0,100}${lastToken}${trailingFor(originalLastToken)}`
      );
    } else {
      // For other patterns, require a boundary at the end
      // Limit length to prevent catastrophic backtracking
      patternParts.push(
        `[^;&|]{0,100}${lastToken}${trailingFor(originalLastToken)}`
      );
    }

    return new RegExp(patternParts.join(''), 'i');
  } catch (error) {
    // Tokens are regex-escaped above, so this is a safety net.
    logWarnOnce(
      'legacy-policy-pattern-regex-failed',
      'Skipping permission list pattern whose regex failed to compile',
      { cause: error }
    );
    return null;
  }
}

// Only skip known boolean options; other options may consume a value or
// select a different executable (e.g. --package or --call).
function getPackageArgumentIndex(argv: readonly string[]): number {
  let index: number;
  const [command, subcommand] = argv;
  if (command === undefined) return -1;
  if (argv[0] === 'npx' || argv[0] === 'bunx') {
    index = 1;
  } else if (
    (argv[0] === 'npm' &&
      subcommand !== undefined &&
      ['exec', 'x'].includes(subcommand)) ||
    (argv[0] === 'bun' && argv[1] === 'x') ||
    (['pnpm', 'yarn'].includes(command) && argv[1] === 'dlx')
  ) {
    index = 2;
  } else {
    return -1;
  }

  // npm parses options even after positionals, unless separated by --.
  if (argv[0] === 'npm') {
    for (const arg of argv.slice(2)) {
      if (arg === '--') break;
      if (/^(?:--(?:package|call)(?:=|$)|-[pc])/.test(arg)) return -1;
    }
  }

  for (const arg of argv.slice(index)) {
    const booleanOption =
      (['npx', 'npm'].includes(command) &&
        ['-y', '--yes', '--no-install'].includes(arg)) ||
      (['bunx', 'bun'].includes(command) && arg === '--bun');
    if (!booleanOption) break;
    index++;
  }
  if (argv[index] === '--') index++;
  return index;
}

function matchesPackageVersion(
  argv: readonly string[],
  packageName: string | undefined,
  pattern: RegExp
): boolean {
  if (
    !packageName ||
    !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(packageName)
  ) {
    return false;
  }
  const index = getPackageArgumentIndex(argv);
  const packageSpec = argv[index];
  if (!packageSpec?.startsWith(`${packageName}@`)) return false;

  const normalized = [...argv];
  normalized[index] = packageName;
  return pattern.test(normalized.join(' ').trim());
}

/**
 * Shared denylist/blocklist matcher. Matching is anchored to the executable
 * position of every parsed invocation (recursively including shell-wrapper
 * `-c` payloads and command substitutions). Listed names appearing only in
 * inert argument text (e.g. `echo shutdown`, `xcrun simctl shutdown all`)
 * therefore do not match, while real executions cannot evade matching via
 * wrappers, prefixes, substitutions, quoting, or paths. This also means an
 * entry like `mv /` never matches the unrelated subcommand in `git mv /`.
 *
 * A pattern that itself parses into multiple shell segments (e.g. the fork
 * bomb `:(){ :|: & };:`) can never match a single invocation, so it falls
 * back to unanchored matching against the raw command text. Metachars
 * inside one segment (`node -e process.exit()`) do not trigger the
 * fallback: such patterns stay anchored like any other entry. Every pattern
 * also falls back when extraction is incomplete, because the commands it
 * could not list may be the ones a pattern names. Overrides apply only to
 * anchored matches.
 */
function getMatchingListedPattern(
  command: string,
  patterns: readonly string[],
  isOverridden?: InvocationOverride
): string | null {
  if (patterns.length === 0) {
    return null;
  }

  const extraction = extractExecutableInvocationsWithContext(command);
  const invocations: MatchedInvocation[] = extraction.invocations.map(
    ({ argv, hasUnprovenArgs }) => ({
      argv,
      command: argv.join(' ').trim(),
      hasUnprovenArgs,
    })
  );
  // Shared across patterns; computed on first use.
  let rawCandidates: string[] | undefined;
  // Only a parser knows which `}` closes a `${ cmd; }`, so the commands inside
  // one are not listed. A line that holds one is also matched as text, the way
  // an incomplete extraction is.
  const holdsUnlistedCode = hasCurrentShellSubstitution(command);
  let textCandidates: string[] | undefined;

  for (const listedPattern of patterns) {
    // Skip empty or whitespace-only patterns
    if (!listedPattern || !listedPattern.trim()) {
      continue;
    }

    const tokens = listedPattern.split(/\s+/).filter((t) => t.length > 0);

    // Skip if no valid tokens after filtering
    if (tokens.length === 0) {
      continue;
    }

    const unanchored =
      extraction.incomplete || extractCommandSegments(listedPattern).length > 1;
    const pattern = buildPatternRegex(tokens, { anchored: !unanchored });
    if (!pattern) {
      // Skip malformed patterns but continue checking others
      continue;
    }

    if (unanchored) {
      rawCandidates ??= getMatchCandidates(command, extraction.incomplete);
      if (rawCandidates.some((candidate) => pattern.test(candidate))) {
        return listedPattern.trim();
      }
      continue;
    }

    const packageName = tokens[getPackageArgumentIndex(tokens)];
    if (
      invocations.some(
        (invocation) =>
          (pattern.test(invocation.command) ||
            matchesPackageVersion(invocation.argv, packageName, pattern)) &&
          !isOverridden?.(listedPattern.trim(), invocation)
      )
    ) {
      return listedPattern.trim();
    }

    if (holdsUnlistedCode) {
      const text = buildPatternRegex(tokens, { anchored: false });
      textCandidates ??= getMatchCandidates(command, true);
      if (text && textCandidates.some((candidate) => text.test(candidate))) {
        return listedPattern.trim();
      }
    }
  }

  return null;
}

/**
 * Returns the matched blocklist (hard denylist) pattern for a command, or
 * null. Blocked commands can never run and can never be approved, so unlike
 * the denylist this does NOT honor the excluded-path (e.g. /tmp) carve-out.
 */
export function getLegacyBlockedPattern(
  command: string,
  policy: CompiledLegacyPolicy,
  isOverridden?: LegacyPatternOverride
): string | null {
  return getMatchingListedPattern(
    command,
    policy.blockPatterns,
    isOverridden &&
      ((pattern, invocation) => isOverridden(pattern, invocation.command))
  );
}

/**
 * An `rm` whose every operand is a literal path under an excluded prefix
 * (e.g. /tmp), so it flows through normal risk-level confirmation instead.
 */
function targetsOnlyExcludedPaths({
  argv: [executable, ...args],
  hasUnprovenArgs,
}: MatchedInvocation): boolean {
  const paths = args.filter((arg) => !arg.startsWith('-'));
  return (
    executable === 'rm' &&
    !hasUnprovenArgs &&
    paths.length > 0 &&
    paths.every(
      (path) =>
        !path.includes('..') &&
        !/[$`]/.test(path) &&
        LEGACY_DENYLIST_EXCLUDED_PATH_PREFIXES.some(
          (prefix) => path === prefix || path.startsWith(`${prefix}/`)
        )
    )
  );
}

export function getLegacyDeniedPattern(
  command: string,
  policy: CompiledLegacyPolicy,
  isOverridden?: LegacyPatternOverride
): string | null {
  return getMatchingListedPattern(
    command,
    policy.denyPatterns,
    (pattern, invocation) =>
      targetsOnlyExcludedPaths(invocation) ||
      isOverridden?.(pattern, invocation.command) === true
  );
}

/**
 * Matched allowlist names, or undefined when the command is not covered.
 * Every non-neutral segment must be covered; plain neutral filter segments are
 * ignored behind an anchor so `| head` cannot defeat an allowlisted command.
 *
 * The leniency needs a non-neutral segment to anchor it: a command made only
 * of filters (`cat ~/.ssh/id_rsa`) keeps the strict every-segment rule. A
 * neutral filter reached through `sudo` never acts as an anchor, still requires
 * explicit `sudo` coverage behind an anchor, and contributes its normalized
 * name to the returned list. Plain neutral filters behind an anchor are not
 * checked, so they may read files the allowlist never mentions.
 *
 * Checks legacy allowlist entry coverage only; callers authorizing commands
 * must use `CommandPolicyEngine`.
 */
export function getLegacyAllowedPatterns(
  command: string,
  allowlist: ReadonlyLegacyAllowlist,
  neutralFilterCommands: ReadonlySet<string>
): string[] | undefined {
  // Substitution bodies execute but are never parsed into segments, so
  // nothing below can vouch for what they run.
  if (hasCommandSubstitution(command)) {
    return undefined;
  }

  const segments = extractCommandSegments(command);

  const targets = namedGrantSegments(segments);
  if (
    !targets ||
    segments.some((segment) => segmentDefinesShellFunction(segment.raw))
  ) {
    return undefined;
  }

  const anchors: typeof targets = [];
  for (const segment of targets) {
    if (segmentAssignsVariables(segment.raw)) return undefined;

    // A filter that writes a file is no longer neutral. Anchor segments are
    // exempt: an allowlisted command redirecting its own output already
    // auto-runs today, and tightening that is a separate decision.
    const isNeutral =
      neutralFilterCommands.has(segment.normalized) &&
      !segmentHasUnsafeOutputRedirect(segment.raw);

    if (!isNeutral) anchors.push(segment);
  }

  // A filter run through sudo is checked behind an anchor too, and is not one.
  const toCheck = [
    ...(anchors.length > 0 ? anchors : targets),
    ...targets.filter(({ viaSudo }) => viaSudo),
  ];
  return toCheck.every((segment) => allowlist.covers(segment))
    ? [...new Set(toCheck.map(({ normalized }) => normalized))]
    : undefined;
}
