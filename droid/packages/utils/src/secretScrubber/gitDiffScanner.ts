/**
 * Pure functions for scanning git diffs for secrets
 * These functions are runtime-agnostic and can be used in any environment
 */

import { parse as parseToml, TomlError } from 'smol-toml';

import {
  DROID_SHIELD_CONTEXT_RADIUS,
  DROID_SHIELD_MAX_CONTEXTS_PER_TASK,
  DROID_SHIELD_MAX_EXTENSION_LENGTH,
} from '@factory/common/droid-shield';

import { unquoteCStyle } from '../pull-requests/generated-files';
import {
  buildSecretContext,
  matchesPossiblyTruncatedContextLine,
  scrubSecretContext,
} from './context';
import { ScanLimitExceededError } from './errors';
import { findSecrets } from './matchSecrets';
import { GitleaksConfigSchema, GitleaksPathAllowlistSchema } from './schema';

import type {
  SecretFinding,
  GitExecutor,
  GitScanOperation,
  GitStreamExecutor,
  SecretScanContext,
  SecretScanOptions,
  SecretScanWithContextsResult,
} from './types';

const MAX_GITLEAKS_ALLOWLIST_PATH_PATTERN_LENGTH = 512;
const FINDING_SNIPPET_MAX_LENGTH = 200;

const COMMON_PATH_PROBE_GROUPS = [
  ['src/index.ts', 'src/config.ts'],
  [
    'apps/cli/src/index.ts',
    'apps/web/src/App.tsx',
    'apps/backend/src/server.ts',
  ],
  [
    'packages/utils/src/index.ts',
    'packages/common/src/index.ts',
    'packages/frontend/src/index.ts',
  ],
  ['docs/README.md', 'docs/security/secrets.md'],
  ['.github/workflows/ci.yml', '.github/actions/setup/action.yml'],
] as const;

const SENSITIVE_PATH_PROBES = [
  '.env',
  '.env.local',
  '.env.production',
  'src/.env',
  'apps/backend/.env',
  'apps/backend/.env.production',
  'config/credentials.json',
  'config/secrets.yml',
  'secrets.json',
  'src/credentials.ts',
  'src/secrets.ts',
  '.ssh/id_rsa',
] as const;

// Intentionally no \b word boundaries: the leading \b failed to match
// after underscores or uppercase camelCase boundaries, causing misses on
// common shapes like OPENAI_API_KEY, MY_SECRET, and githubToken. This is a
// recall-first heuristic gate for the risk classifier, so over-matching
// (a few extra contexts sent to the model) is cheap while under-matching
// (a real secret skipped) is dangerous.
const COMMON_SECRET_IDENTIFIER_PATTERN =
  /(?:api[_-]?key|apikey|auth(?:entication|orization)?|bearer|client[_-]?secret|credential|database[_-]?(?:url|password)|db[_-]?pass(?:word)?|password|private[_-]?key|refresh[_-]?token|secret|session[_-]?token|token)/i;

const OBVIOUS_MATCH_ALL_PATTERNS = new Set([
  '',
  '.',
  '.*',
  '.*$',
  '^',
  '^.*',
  '^.*$',
  '[\\s\\S]*',
  '^[\\s\\S]*$',
]);

function hasObviousNestedQuantifier(pattern: string): boolean {
  return /\((?:\\.|[^()\\])*[+*](?:\\.|[^()\\])*\)\s*[+*{]/.test(pattern);
}

function tryCreateRegex(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern);
    // eslint-disable-next-line factory/require-catch-handling
  } catch (error) {
    void error;
    return null;
  }
}

function isSafeAllowlistPathPattern(pattern: string, regex: RegExp): boolean {
  const trimmedPattern = pattern.trim();
  if (trimmedPattern.length === 0) return false;
  if (trimmedPattern.length > MAX_GITLEAKS_ALLOWLIST_PATH_PATTERN_LENGTH) {
    return false;
  }
  if (OBVIOUS_MATCH_ALL_PATTERNS.has(trimmedPattern)) return false;
  if (hasObviousNestedQuantifier(trimmedPattern)) return false;

  if (
    COMMON_PATH_PROBE_GROUPS.some((group) =>
      group.every((path) => regex.test(path))
    )
  ) {
    return false;
  }

  return !SENSITIVE_PATH_PROBES.some((path) => regex.test(path));
}

function createAllowlistRegexes(options?: SecretScanOptions): RegExp[] {
  return (options?.gitleaksAllowlistPathPatterns ?? []).flatMap((pattern) => {
    const regex = tryCreateRegex(pattern);
    return regex && isSafeAllowlistPathPattern(pattern, regex) ? [regex] : [];
  });
}

function isAllowlistedFile(
  file: string | undefined,
  allowlistRegexes: RegExp[]
): boolean {
  if (!file) return false;
  return allowlistRegexes.some((regex) => regex.test(file));
}

// Generated, binary-encoded, or dependency-lock content: long high-entropy
// runs are the norm and never credentials the author typed.
const NON_SOURCE_EXTENSIONS = new Set([
  'avif',
  'bmp',
  'eot',
  'gif',
  'gz',
  'ico',
  'jar',
  'jpeg',
  'jpg',
  'lock',
  'mp3',
  'mp4',
  'otf',
  'pdf',
  'png',
  'pyc',
  'svg',
  'tar',
  'tgz',
  'ttf',
  'wasm',
  'webp',
  'woff',
  'woff2',
  'zip',
]);
const LOCK_FILE_NAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'bun.lockb',
  'go.sum',
]);

// Keeps Git from diffing files the parser drops anyway; a push otherwise
// re-diffs lockfile churn in every commit. Mirrors `isNonSourceFile` (`?`
// matches `getExtension` ignoring a leading dot).
const SKIPPED_PATH_PATHSPECS = [
  ...[...LOCK_FILE_NAMES].map((name) => `:(top,exclude,glob)**/${name}`),
  ...[...NON_SOURCE_EXTENSIONS].map(
    (extension) => `:(top,exclude,glob,icase)**/?*.${extension}`
  ),
];

function getExtension(file: string | undefined): string {
  if (!file) return '';
  const base = file.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base
    .slice(dot + 1)
    .toLowerCase()
    .slice(0, DROID_SHIELD_MAX_EXTENSION_LENGTH);
}

function isNonSourceFile(file: string | undefined): boolean {
  if (!file) return false;
  return (
    NON_SOURCE_EXTENSIONS.has(getExtension(file)) ||
    LOCK_FILE_NAMES.has(file.slice(file.lastIndexOf('/') + 1))
  );
}

function hasCommonSecretIdentifier(content: string): boolean {
  return COMMON_SECRET_IDENTIFIER_PATTERN.test(content);
}

function buildScanContext(
  id: string,
  file: string | undefined,
  line: number | undefined,
  sourceLines: string[],
  sourceIndex: number,
  scrubLines: boolean
): SecretScanContext {
  const context = buildSecretContext(sourceLines, sourceIndex);
  return {
    id,
    file,
    line,
    input: {
      extension: getExtension(file),
      lines: scrubLines ? scrubSecretContext(context.lines) : context.lines,
      focus_line: context.focusLine,
    },
  };
}

// A scanned line is held whole until it ends.
const MAX_SCANNED_LINE_LENGTH = 64 * 1024 * 1024;

// Git C-quotes a path that has a byte outside printable ASCII, `"` or `\`.
const QUOTED_PATH = String.raw`"(?:[^"\\]|\\.)*"`;
const DIFF_HEADER = new RegExp(
  String.raw`^diff --(?:git (?:${QUOTED_PATH}|a\/.+?) (${QUOTED_PATH}|b\/.+)|(?:combined|cc) (.+))$`
);
// Git never writes a malformed quoted path; one is left unnamed, so no skip
// rule applies to it.
function unquoteGitPath(path: string): string | undefined {
  if (!path.startsWith('"')) return path;
  const bytes = unquoteCStyle(path)?.[0];
  // A combined header's path has no `b/` prefix, so a leading BOM is its own.
  return bytes && new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
}

type LineRole = 'header' | 'scan' | 'drop';

interface HunkLine {
  kind: 'context' | 'add';
  content: string;
  line?: number;
}

type DiffScanResult = SecretScanWithContextsResult & {
  materialByFinding: Map<SecretFinding, string>;
};

/**
 * Parses diff output as it arrives. Hunks of skipped files are dropped when
 * read, and a source hunk keeps only the lines a context window can still
 * reach, so memory does not grow with the size of the diff.
 */
function createDiffScanner(options?: SecretScanOptions): {
  write: (chunk: string) => void;
  end: () => DiffScanResult;
} {
  const findings: SecretFinding[] = [];
  const riskContexts: SecretScanContext[] = [];
  const downgradeContexts: SecretScanContext[] = [];
  const materialByFinding = new Map<SecretFinding, string>();
  const allowlistRegexes = createAllowlistRegexes(options);

  let currentFile: string | undefined;
  let currentAddLine = 0;
  let inHunk = false;
  let skipHunk = false;
  // Prefix column width for the current hunk. Unified diffs (@@) use 1
  // column; combined diffs (@@@, @@@@, …) use one column per parent (N-1
  // where N is the number of @ signs). Unified diff is just the degenerate
  // case, so a single classification block handles both formats.
  let prefixWidth = 1;
  // Lines of the current hunk from DROID_SHIELD_CONTEXT_RADIUS before
  // `next`, the first line not yet scanned, to the newest line read.
  const window: HunkLine[] = [];
  let next = 0;
  let partial = '';
  let partialRole: LineRole | undefined;

  function scanHunkLine(index: number) {
    const hunkLine = window[index]!;
    if (hunkLine.kind !== 'add') return;
    const sourceLines = () => window.map((line) => line.content);

    const match = findSecrets(hunkLine.content, { purpose: 'git' }).find(
      ({ blocking }) => blocking
    );
    if (match) {
      const contextId =
        downgradeContexts.length < DROID_SHIELD_MAX_CONTEXTS_PER_TASK
          ? `downgrade:${downgradeContexts.length}`
          : undefined;
      const finding: SecretFinding = {
        file: currentFile,
        line: hunkLine.line,
        snippet: hunkLine.content.slice(0, FINDING_SNIPPET_MAX_LENGTH),
        contextId,
        ruleId: match.ruleId,
      };
      findings.push(finding);
      materialByFinding.set(
        finding,
        hunkLine.content.slice(match.start, match.end)
      );
      if (contextId) {
        downgradeContexts.push(
          buildScanContext(
            contextId,
            currentFile,
            hunkLine.line,
            sourceLines(),
            index,
            true
          )
        );
      }
      return;
    }

    if (
      hasCommonSecretIdentifier(hunkLine.content) &&
      riskContexts.length < DROID_SHIELD_MAX_CONTEXTS_PER_TASK
    ) {
      riskContexts.push(
        buildScanContext(
          `risk:${riskContexts.length}`,
          currentFile,
          hunkLine.line,
          sourceLines(),
          index,
          false
        )
      );
    }
  }

  function pushHunkLine(hunkLine: HunkLine) {
    window.push(hunkLine);
    if (window.length - next <= DROID_SHIELD_CONTEXT_RADIUS) return;
    scanHunkLine(next);
    next += 1;
    if (next > DROID_SHIELD_CONTEXT_RADIUS) {
      window.shift();
      next -= 1;
    }
  }

  function flushHunk() {
    for (; next < window.length; next += 1) scanHunkLine(next);
    window.length = 0;
    next = 0;
  }

  // Hunk lines start with their prefix columns and headers with `diff` or
  // `@@`, so a line's role is known from its first characters.
  function roleOf(text: string): LineRole {
    if (!inHunk || text[0] === 'd' || text[0] === '@') return 'header';
    // A line is an addition if any prefix column is '+', context if all are
    // spaces, and removed otherwise.
    const prefix = text.slice(0, prefixWidth);
    return !skipHunk && (prefix.includes('+') || prefix.trim() === '')
      ? 'scan'
      : 'drop';
  }

  function handleHeader(line: string) {
    // File headers: `diff --git a/<old> b/<new>` for unified diffs,
    // `diff --combined <file>` / `diff --cc <file>` for merge diffs. Both
    // reset the parser to a new file.
    const header = line.match(DIFF_HEADER);
    if (header) {
      flushHunk();
      currentFile = header[1]
        ? unquoteGitPath(header[1])?.slice('b/'.length)
        : unquoteGitPath(header[2] ?? '') || undefined;
      inHunk = false;
      skipHunk = false;
      currentAddLine = 0;
      return;
    }
    if (line.startsWith('@@')) {
      flushHunk();
      const atSigns = line.match(/^@+/)?.[0].length ?? 2;
      prefixWidth = atSigns > 2 ? atSigns - 1 : 1;
      // Result start line = the +N group (the only +N in both unified and
      // combined headers; -N groups don't match +N).
      const plus = line.match(/\+(\d+)(?:,(\d+))?/);
      currentAddLine = plus?.[1] !== undefined ? parseInt(plus[1], 10) : 0;
      inHunk = true;
      skipHunk =
        isAllowlistedFile(currentFile, allowlistRegexes) ||
        isNonSourceFile(currentFile);
    }
  }

  function append(piece: string) {
    if (partialRole === 'drop') return;
    partial += piece;
    if (partialRole === undefined && partial.length >= prefixWidth) {
      partialRole = roleOf(partial);
    }
    if (partialRole === 'drop') {
      partial = '';
    } else if (
      partialRole === 'scan' &&
      partial.length > MAX_SCANNED_LINE_LENGTH
    ) {
      throw new ScanLimitExceededError();
    }
  }

  function endLine() {
    const text = partial;
    const role = partialRole ?? roleOf(text);
    partial = '';
    partialRole = undefined;
    if (role === 'header') {
      handleHeader(text);
    } else if (role === 'scan') {
      pushHunkLine({
        kind: text.slice(0, prefixWidth).includes('+') ? 'add' : 'context',
        content: text.slice(prefixWidth),
        line: currentAddLine || undefined,
      });
      currentAddLine += 1;
    }
  }

  return {
    write(chunk) {
      let start = 0;
      for (
        let newline = chunk.indexOf('\n');
        newline !== -1;
        newline = chunk.indexOf('\n', start)
      ) {
        append(chunk.slice(start, newline));
        endLine();
        start = newline + 1;
      }
      append(chunk.slice(start));
    },
    end() {
      endLine();
      flushHunk();
      return { findings, riskContexts, downgradeContexts, materialByFinding };
    },
  };
}

// Diff context width matches the classifier's context window radius so
// every flagged line ships with a full ±radius window.
const DIFF_CONTEXT_ARG = `--unified=${DROID_SHIELD_CONTEXT_RADIUS}`;

// Repository config can route diff output through external drivers or
// textconv filters (hiding content) and drop the a/ b/ prefixes the parser
// keys file names on. Pin the output shape regardless of config.
//
// Similarity rename/copy detection is quadratic in file count and size, and
// `diff.renames=copies` or `diff.renameLimit` can widen it until the read hits
// the scanner's time limit. Exact renames stay (hash-based and cheap), so
// pure moves remain compact; a renamed and edited file is read as a new file,
// which scans all of its content rather than less.
const STABLE_DIFF_ARGS = [
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--find-renames=100%',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  DIFF_CONTEXT_ARG,
];

function remotesArg(
  operation: Extract<GitScanOperation, { kind: 'push' }>
): string {
  return operation.remoteName
    ? `--remotes=${operation.remoteName}`
    : '--remotes';
}

async function getGitDiffArgs(
  operation: GitScanOperation,
  cwd: string,
  execGit: GitExecutor,
  options?: SecretScanOptions
): Promise<string[]> {
  const excluded = options?.excludeSkippedPaths ? SKIPPED_PATH_PATHSPECS : [];
  // Every revision list ends with `--`: without it Git exits 128 when a
  // file or directory in cwd shares a revision's name (`src/main/` beside
  // `main`, or `head/` beside HEAD on a case-insensitive filesystem).
  if (operation.kind === 'commit') {
    const paths = ['--', ...excluded];
    const mergeHead = (
      await execGit({
        args: ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'],
        cwd,
        okExitCodes: [1],
      })
    ).trim();
    if (!mergeHead) {
      return ['diff', '--cached', ...STABLE_DIFF_ARGS, ...paths];
    }
    // Against HEAD alone, a merge's staged diff carries everything the merged
    // branch brings in. The combined diff against both parents keeps only
    // what the result takes from neither: conflict resolutions and manual
    // edits. The merged branch's own commits are scanned when they are
    // pushed. `write-tree` records the tree the commit itself is about to.
    const tree = (await execGit({ args: ['write-tree'], cwd })).trim();
    return [
      'diff',
      '--cc',
      ...STABLE_DIFF_ARGS,
      tree,
      'HEAD',
      mergeHead,
      ...paths,
    ];
  }
  return [
    'log',
    '--no-show-signature',
    // Only patches are scanned. Don't spend the deadline rendering commit
    // messages or local notes (which Git shows with its default format).
    '--format=',
    '-p',
    '--cc',
    // A conservative read must include roots even with log.showRoot=false.
    ...(operation.includePublishedHistory ? ['--root'] : []),
    // A pathspec otherwise prunes side-branch commits a merge leaves out.
    ...(excluded.length > 0 ? ['--full-history'] : []),
    ...STABLE_DIFF_ARGS,
    operation.sourceRef,
    ...(operation.includePublishedHistory
      ? []
      : ['--not', remotesArg(operation)]),
    '--',
    ...excluded,
  ];
}

function matchesSnippet(line: string, snippet: string): boolean {
  // A max-length snippet is a truncation of the original line, so any line
  // sharing that prefix matches; shorter snippets are complete lines.
  return snippet.length === FINDING_SNIPPET_MAX_LENGTH
    ? line.startsWith(snippet)
    : line === snippet;
}

function findNearestMatchingLine(
  lines: string[],
  matchesLine: (line: string) => boolean,
  near: number | undefined
): number | undefined {
  let best: number | undefined;
  for (let i = 0; i < lines.length; i++) {
    if (!matchesLine(lines[i] ?? '')) continue;
    const lineNumber = i + 1;
    if (
      best === undefined ||
      (near !== undefined &&
        Math.abs(lineNumber - near) < Math.abs(best - near))
    ) {
      best = lineNumber;
    }
  }
  return best;
}

/**
 * Push scans read per-commit diffs (`git log -p`), so a finding's line number
 * is valid at the commit that introduced it, not in the tree being pushed:
 * later commits in the range can shift the line. Re-anchor every reported
 * line against the pushed source ref so locations shown to the user match
 * the files as they are being published. Lines whose content no longer
 * exists there (e.g. a secret added and removed within the pushed range)
 * keep their per-commit number.
 *
 * Mutates the `line` fields of `result` in place.
 */
async function remapLinesToSource(
  result: SecretScanWithContextsResult,
  sourceRef: string,
  cwd: string,
  execGit: GitExecutor
): Promise<void> {
  const files = new Set(
    [...result.findings, ...result.riskContexts].flatMap((entry) =>
      entry.file ? [entry.file] : []
    )
  );
  const headLinesByFile = new Map<string, string[]>();
  await Promise.all(
    [...files].map(async (file) => {
      // Remapping is purely cosmetic; never let it fail the scan (the CLI
      // executor throws ScanUnavailableError when output exceeds its buffer).
      const content = await execGit({
        args: ['show', `${sourceRef}:${file}`],
        cwd,
      }).catch(() => undefined);
      if (content) headLinesByFile.set(file, content.split('\n'));
    })
  );

  const lineByContextId = new Map<string, number>();
  for (const finding of result.findings) {
    const headLines = finding.file
      ? headLinesByFile.get(finding.file)
      : undefined;
    if (!headLines) continue;
    const remapped = findNearestMatchingLine(
      headLines,
      (line) => matchesSnippet(line, finding.snippet),
      finding.line
    );
    if (remapped === undefined) continue;
    finding.line = remapped;
    if (finding.contextId) lineByContextId.set(finding.contextId, remapped);
  }

  // Downgrade context windows are scrubbed, so their focus content cannot be
  // matched against the HEAD blob; reuse the remap of the paired finding.
  for (const context of result.downgradeContexts) {
    const remapped = lineByContextId.get(context.id);
    if (remapped !== undefined) context.line = remapped;
  }

  for (const context of result.riskContexts) {
    const headLines = context.file
      ? headLinesByFile.get(context.file)
      : undefined;
    if (!headLines) continue;
    const focus = context.input.lines[context.input.focus_line];
    if (!focus) continue;
    const remapped = findNearestMatchingLine(
      headLines,
      (line) => matchesPossiblyTruncatedContextLine(line, focus),
      context.line
    );
    if (remapped !== undefined) context.line = remapped;
  }
}

const OBJECT_ID = /^(-?)([0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Commits already recorded in the repository that the operation builds on: a
 * commit's parents (HEAD plus any merge, cherry-pick, revert or rebase in
 * progress), or the commits on the target remote a push's history starts from.
 */
async function baseCommits(
  operation: GitScanOperation,
  cwd: string,
  execGit: GitExecutor
): Promise<string[]> {
  if (operation.kind === 'push' && operation.includePublishedHistory) return [];
  const args =
    operation.kind === 'commit'
      ? [
          'rev-list',
          '--no-walk',
          '--ignore-missing',
          'HEAD',
          'MERGE_HEAD',
          'CHERRY_PICK_HEAD',
          'REVERT_HEAD',
          'REBASE_HEAD',
          '--',
        ]
      : [
          'rev-list',
          '--boundary',
          operation.sourceRef,
          '--not',
          remotesArg(operation),
          '--',
        ];
  const output = await execGit({ args, cwd });
  return [
    ...new Set(
      output.split('\n').flatMap((line) => {
        const [, boundary, id] = OBJECT_ID.exec(line.trim()) ?? [];
        return id && (operation.kind === 'commit' || boundary) ? [id] : [];
      })
    ),
  ];
}

/**
 * The subset of `materials` already present anywhere in the base commits.
 * Pinned flags keep the output to bare matches regardless of grep config.
 */
async function materialsInBase(
  operation: GitScanOperation,
  materials: string[],
  cwd: string,
  execGit: GitExecutor
): Promise<Set<string>> {
  const commits = await baseCommits(operation, cwd, execGit);
  if (commits.length === 0) return new Set();
  const output = await execGit({
    args: [
      'grep',
      '-F',
      '-o',
      '-h',
      '-I',
      '--no-color',
      '--no-line-number',
      '--no-column',
      ...materials.flatMap((material) => ['-e', material]),
      ...commits,
      '--',
    ],
    cwd,
    // git grep exits 1 when nothing matches.
    okExitCodes: [1],
  });
  return new Set(output.split('\n'));
}

/**
 * Scan the diff a resolved git commit/push operation would introduce. The
 * diff is read through `streamGit`; other git output through `execGit`.
 *
 * Only material new to the repository is reported: a secret already present
 * in the commits the operation builds on (content inherited through a merge,
 * moved, copied or reformatted) is not exposed further by this operation, so
 * blocking it adds no protection.
 */
export async function scanGitCommandForSecretContexts(
  operation: GitScanOperation,
  cwd: string,
  execGit: GitExecutor,
  streamGit: GitStreamExecutor,
  options?: SecretScanOptions
): Promise<SecretScanWithContextsResult> {
  const scanner = createDiffScanner(options);
  await streamGit(
    { args: await getGitDiffArgs(operation, cwd, execGit, options), cwd },
    scanner.write
  );
  const { materialByFinding, ...result } = scanner.end();
  if (result.findings.length > 0) {
    // Without proof the material already exists, every finding stands.
    const inBase = await materialsInBase(
      operation,
      [...new Set(materialByFinding.values())],
      cwd,
      execGit
    ).catch(() => new Set<string>());
    result.findings = result.findings.filter(
      (finding) => !inBase.has(materialByFinding.get(finding)!)
    );
    const keptContexts = new Set(result.findings.map((f) => f.contextId));
    result.downgradeContexts = result.downgradeContexts.filter((context) =>
      keptContexts.has(context.id)
    );
  }
  if (operation.kind === 'push') {
    await remapLinesToSource(result, operation.sourceRef, cwd, execGit);
  }
  return result;
}

/**
 * Extract only unconditional global path exclusions from repository Gitleaks
 * configuration. Invalid TOML or unsupported allowlists grant no exclusions;
 * content/rule-scoped exceptions must not become whole-file scan bypasses.
 */
export function parseGitleaksAllowlistPathPatterns(config: string): string[] {
  let parsed: unknown;
  try {
    parsed = parseToml(config);
  } catch (error) {
    if (error instanceof TomlError) return [];
    throw error;
  }
  const result = GitleaksConfigSchema.safeParse(parsed);
  if (!result.success) return [];

  return [result.data.allowlist, ...(result.data.allowlists ?? [])].flatMap(
    (entry) => {
      const allowlist = GitleaksPathAllowlistSchema.safeParse(entry);
      if (!allowlist.success) return [];
      const { condition, paths, regexes, stopwords, commits } = allowlist.data;
      const requiresContentOrCommit =
        (condition === 'AND' || condition === '&&') &&
        (regexes.length > 0 || stopwords.length > 0 || commits.length > 0);
      return requiresContentOrCommit ? [] : paths;
    }
  );
}
