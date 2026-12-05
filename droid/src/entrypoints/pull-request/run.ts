import { execFile } from 'node:child_process';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, posix } from 'node:path';
import { promisify } from 'node:util';

import {
  PULL_REQUEST_LEASE_REVISION_PAIR_MESSAGE,
  PullRequestDiffCoverageSchema,
  PullRequestDiffSide,
  PullRequestLayerManifestLeaseIdentitySchema,
  PullRequestLayerManifestLeaseRequestSchema,
  PullRequestLayerManifestRunOutcome,
  PullRequestLayerManifestSchema,
  PullRequestLayerManifestSubmissionSchema,
  PullRequestLayerValidationStatus,
} from '@factory/common/api/pull-requests';
import { EnvironmentVariable } from '@factory/environment';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';
import { getErrorCode, getErrorKind } from '@factory/utils/errors/errorCode';
import {
  buildPullRequestDiffCoverage,
  getPullRequestOmittedFileSectionId,
  getPullRequestOverviewContent,
  getPullRequestUnassignedSegments,
  orderPullRequestWalkthroughChanges,
  parsePullRequestDiff,
  validatePullRequestLayerManifest,
} from '@factory/utils/pull-requests';

import { fetchAuthenticatedBackend } from '@/api/fetchBackend';
import {
  beginPullRequestLayerManifest,
  getPullRequestLayers,
  submitPullRequestLayerManifest,
} from '@/api/pullRequests';
import {
  COMMIT_ID_PATTERN,
  MANIFEST_REJECTED_CODE,
  MAX_READ_CITED_FILE_BYTES,
} from '@/entrypoints/pull-request/constants';
import {
  citeArchitectureMembers,
  collectPullRequestCodeRefFiles,
  describeArchitectureLabelProblems,
  getPriorLayerRangePaths,
  mapPullRequestWalkthroughRefs,
  movePriorLayerRanges,
  validatePullRequestWalkthroughInsights,
} from '@/entrypoints/pull-request/grounding';
import { ManifestReadOptionsSchema } from '@/entrypoints/pull-request/schemas';
import type {
  CheckedManifest,
  ManifestBeginResult,
  ManifestCheckResult,
  ManifestSubmitResult,
} from '@/entrypoints/pull-request/types';
import { readGitBlobs, readGitBlobSizes } from '@/services/git-operations';
import { exitWithCode } from '@/utils/exitWithCode';

import type {
  PullRequestCodeRef,
  PullRequestLayerManifest,
  PullRequestLayerManifestPutRequest,
  PullRequestLayerManifestPutResponse,
  PullRequestLayersReadResponse,
  PullRequestWalkthroughChangeImpact,
} from '@factory/common/api/pull-requests';
import type { PullRequestParsedDiffFile } from '@factory/utils/pull-requests';
import type { ZodError, ZodType, ZodTypeDef } from 'zod';

interface ManifestBeginOptions {
  url: string;
  sessionId: string;
  baseSha?: string;
  headSha?: string;
}

interface ManifestSubmitOptions {
  sessionId: string;
  leaseId: string;
}

interface ManifestReadOptions {
  url: string;
  layer?: string;
}

const execFileAsync = promisify(execFile);
const MAX_MANIFEST_INPUT_BYTES = 2 * 1024 * 1024;
const SUBMISSION_FAILURES = {
  invalid: {
    code: MANIFEST_REJECTED_CODE,
    message:
      'The server rejected the manifest after local validation. Inspect its validation details before retrying.',
  },
  stale: {
    code: 'stale_revision',
    message:
      'The pull request moved. Run manifest-begin again for the live revisions before regenerating.',
  },
  unavailable: {
    code: 'provider_unavailable',
    message:
      'The server could not read the pull request. Check provider access before retrying.',
  },
} satisfies Record<
  Exclude<PullRequestLayerManifestPutResponse['status'], 'ok'>,
  { code: string; message: string }
>;

type WriteError = (output: string) => unknown;

interface InputIssue {
  path: string;
  code: string;
  option?: string;
  message?: string;
}

/**
 * Caller input rejected before any Git or backend call. It carries only field
 * paths and Zod issue codes: Zod messages can quote the received value, and
 * manifests hold user content.
 */
class ManifestInputError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly issues?: InputIssue[]
  ) {
    super(message);
    this.name = 'ManifestInputError';
  }
}

export function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export function writeStderr(output: string): unknown {
  return process.stderr.write(output);
}

/** Agents repair from this JSON, so it names the cause instead of a stack. */
export async function writeFailure(
  writeError: WriteError,
  failure: Record<string, unknown>
): Promise<void> {
  writeError(`${JSON.stringify(failure)}\n`);
  process.exitCode = 1;
  await exitWithCode(1);
}

function toOptionFlag(field: string): string {
  return `--${field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

/**
 * Refinement messages verified to be fixed text. Others can interpolate
 * caller input (for example a duplicated layer ID), so they are omitted.
 */
const STATIC_REFINEMENT_MESSAGES: ReadonlySet<string> = new Set([
  PULL_REQUEST_LEASE_REVISION_PAIR_MESSAGE,
]);

function describeIssues(error: ZodError, fromOptions: boolean): InputIssue[] {
  return error.issues.map((issue) => {
    const [field] = issue.path;
    return {
      path: issue.path.join('.') || '(input)',
      code: issue.code,
      ...(fromOptions && typeof field === 'string'
        ? { option: toOptionFlag(field) }
        : {}),
      ...(issue.code === 'custom' &&
      STATIC_REFINEMENT_MESSAGES.has(issue.message)
        ? { message: issue.message }
        : {}),
    };
  });
}

export function parseOptions<T>(
  schema: ZodType<T, ZodTypeDef, unknown>,
  value: unknown
): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issues = describeIssues(parsed.error, true);
  const flags = [
    ...new Set(issues.flatMap((issue) => (issue.option ? [issue.option] : []))),
  ];
  throw new ManifestInputError(
    'invalid_option',
    flags.length > 0
      ? `Invalid value for ${flags.join(', ')}`
      : 'Invalid command options',
    issues
  );
}

/**
 * Reports rejected input as one JSON line in the same shape as validation and
 * submission failures, instead of letting the error escape as a stack trace.
 */
export async function reportInputErrors(
  writeError: WriteError,
  action: () => Promise<void>
): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof ManifestInputError)) throw error;
    await writeFailure(writeError, {
      status: 'invalid',
      stage: 'input',
      code: error.code,
      message: error.message,
      ...(error.issues ? { issues: error.issues } : {}),
    });
  }
}

/**
 * `droid exec` reports success whenever the agent finishes its turn, so a CI
 * step that runs a walkthrough session reads these outcomes to tell whether
 * the session actually submitted one.
 */
export async function recordRunOutcome(
  outcome: PullRequestLayerManifestRunOutcome
): Promise<void> {
  const resultFile =
    process.env[EnvironmentVariable.FACTORY_PULL_REQUEST_MANIFEST_RESULT_FILE];
  if (resultFile) await appendFile(resultFile, `${outcome}\n`);
}

/**
 * The JSON file at `path` parsed by `schema`, or the input error naming
 * what the file given to `option` got wrong.
 */
export async function readManifestFile<T>(
  path: string,
  schema: ZodType<T, ZodTypeDef, unknown>,
  option: string
): Promise<T> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new ManifestInputError(
      'invalid_json',
      `${option} is not a readable JSON file`
    );
  }
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new ManifestInputError(
    'invalid_manifest',
    `${option} does not match the layer manifest schema. Fix the listed fields.`,
    describeIssues(parsed.error, false)
  );
}

async function readJsonFromStdin(
  stdin: AsyncIterable<Buffer | string>
): Promise<unknown> {
  let input = '';
  let inputBytes = 0;
  for await (const chunk of stdin) {
    inputBytes +=
      typeof chunk === 'string'
        ? Buffer.byteLength(chunk, 'utf8')
        : chunk.length;
    if (inputBytes > MAX_MANIFEST_INPUT_BYTES) {
      throw new ManifestInputError(
        'input_too_large',
        'Layer manifest input exceeds the 2 MiB limit'
      );
    }
    input += chunk.toString();
  }
  try {
    return JSON.parse(input);
  } catch {
    throw new ManifestInputError(
      'invalid_json',
      'Layer manifest input on stdin is not valid JSON'
    );
  }
}

/**
 * Where `manifest-begin` keeps the previous manifest for `manifest-submit`,
 * keyed by the generation ID it returns. Generation IDs are never reused, so
 * the file is left for the CLI's temp cleanup.
 */
function previousManifestPath(leaseId: string): string | undefined {
  return PullRequestLayerManifestLeaseIdentitySchema.shape.leaseId.safeParse(
    leaseId
  ).success
    ? getFactoryHomeOperationalPath(
        'temp',
        'pull-request-manifests',
        `${leaseId}.json`
      )
    : undefined;
}

async function savePreviousManifest(
  leaseId: string,
  manifest: PullRequestLayerManifest
): Promise<void> {
  const path = previousManifestPath(leaseId);
  if (!path) return;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(manifest));
  } catch (error) {
    // Without the file, submission only skips moving copied ranges.
    logWarn('Failed to save the previous pull request layer manifest', {
      errorName: getErrorKind(error),
    });
  }
}

/**
 * Begins a generation on the server: what `manifest-begin` prints, or the
 * failure it reports. Invalid options throw a {@link ManifestInputError}, and
 * the request rejects when `signal` aborts.
 */
export async function beginManifestGeneration(
  options: ManifestBeginOptions & { signal?: AbortSignal }
): Promise<ManifestBeginResult> {
  // Pinning the revision makes the backend reject (409) a pull request that
  // moved after the caller prepared its checkout, instead of returning a
  // head the checkout does not hold.
  const request = parseOptions(PullRequestLayerManifestLeaseRequestSchema, {
    url: options.url,
    sessionId: options.sessionId,
    leaseId: crypto.randomUUID(),
    baseSha: options.baseSha,
    headSha: options.headSha,
  });
  const response = await beginPullRequestLayerManifest({
    fetch: fetchAuthenticatedBackend,
    request,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  // Only a backend that still locks generation can refuse.
  if (!response.acquired) {
    return {
      status: 'failed',
      failure: {
        stage: 'begin',
        code: 'generation_in_progress',
        message:
          'Another generation holds this pull request on the server. Stop without submitting.',
      },
    };
  }
  const { baseSha, headSha, previousManifest } = response;
  if (previousManifest) {
    await savePreviousManifest(request.leaseId, previousManifest);
  }
  return {
    status: 'begun',
    generation: {
      baseSha,
      headSha,
      leaseId: request.leaseId,
      ...(previousManifest ? { previousManifest } : {}),
    },
  };
}

export async function runManifestBegin(
  options: ManifestBeginOptions
): Promise<void> {
  await reportInputErrors(writeStderr, async () => {
    const result = await beginManifestGeneration(options);
    if (result.status === 'failed') {
      await writeFailure(writeStderr, result.failure);
      return;
    }
    writeJson(result.generation);
  });
}

// Windows caps a whole command line at 32,767 UTF-16 units.
const MAX_DIFF_PATHSPEC_CHARS =
  process.platform === 'win32' ? 24_000 : 256 * 1024;

/**
 * Coverage needs context: Git trims the common tail of both files only for
 * zero-context diffs, which can pair repeated lines such as comment closers
 * differently than the provider diff the review page shows. `paths` limits
 * the diff to those files, unless they would not fit on one command line.
 */
export async function readLocalDiff(
  baseSha: string,
  headSha: string,
  {
    contextLines = 1,
    paths,
  }: { contextLines?: number; paths?: readonly string[] } = {}
): Promise<string> {
  // Plain pathspecs are globs relative to the working directory, while diff
  // paths are exact and relative to the repository root.
  const pathspecs = paths?.map((path) => `:(top,literal)${path}`) ?? [];
  const pathspecChars = pathspecs.reduce(
    (chars, pathspec) => chars + pathspec.length + 1,
    0
  );
  try {
    return (
      await execFileAsync(
        'git',
        [
          '--no-pager',
          '-c',
          'core.quotePath=false',
          'diff',
          '--no-color',
          '--no-ext-diff',
          '--no-textconv',
          '--ignore-submodules=none',
          '--src-prefix=a/',
          '--dst-prefix=b/',
          '--find-renames',
          '-l1000',
          `--unified=${contextLines}`,
          `${baseSha}..${headSha}`,
          ...(pathspecs.length > 0 && pathspecChars <= MAX_DIFF_PATHSPEC_CHARS
            ? ['--', ...pathspecs]
            : []),
        ],
        { maxBuffer: 100 * 1024 * 1024 }
      )
    ).stdout;
  } catch (error) {
    throw new MetaError('Failed to read the full local pull request diff', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
  }
}

const SUBMODULE_TREE_ENTRY = /^160000 commit [\da-f]+\t/;

/** The `<sha>:<path>` specs among `files` that name a submodule there. */
async function readSubmoduleSpecs(
  files: readonly { sha: string; path: string }[]
): Promise<Set<string>> {
  const paths = new Map<string, string[]>();
  for (const { sha, path } of files) {
    const shaPaths = paths.get(sha) ?? [];
    shaPaths.push(path);
    paths.set(sha, shaPaths);
  }
  const specs = new Set<string>();
  for (const [sha, shaPaths] of paths) {
    let stdout: string;
    try {
      stdout = (
        await execFileAsync(
          'git',
          [
            '--literal-pathspecs',
            'ls-tree',
            '--full-tree',
            '-z',
            sha,
            '--',
            ...shaPaths,
          ],
          { maxBuffer: 10 * 1024 * 1024 }
        )
      ).stdout;
    } catch (error) {
      throw new MetaError('Failed to list cited submodules', {
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }
    for (const entry of stdout.split('\0')) {
      const match = SUBMODULE_TREE_ENTRY.exec(entry);
      if (match) specs.add(`${sha}:${entry.slice(match[0].length)}`);
    }
  }
  return specs;
}

/**
 * Files at commits, in input order. A file missing at its commit, a path that
 * names a directory there, a path that starts with `./` or `../`, or one
 * outside the repository reads as undefined. An existing file holds its
 * content only when `read` asks for it and it fits `budgetBytes`, so a file
 * cited whole is never loaded. A submodule reads as empty: its commit is in
 * another repository, so only a whole-file ref can cite it.
 */
export async function readRevisionFiles(
  files: readonly { sha: string; path: string; read: boolean }[],
  budgetBytes = MAX_READ_CITED_FILE_BYTES
): Promise<Array<{ content: string | undefined } | undefined>> {
  const specs = files.map(({ sha, path }) => `${sha}:${path}`);
  // Git resolves `./` and `../` against the working directory, and a path
  // outside the repository fails the whole batch.
  const readable = files.filter(
    ({ path }) =>
      !/^\.\.?\//.test(path) && !/^(\/|\.\.(\/|$))/.test(posix.normalize(path))
  );
  const sizes = await readGitBlobSizes(
    readable.map(({ sha, path }) => `${sha}:${path}`)
  );
  const wanted = readable
    .flatMap(({ sha, path, read }) => {
      const spec = `${sha}:${path}`;
      const size = sizes.get(spec);
      return read && size !== undefined ? [{ spec, size }] : [];
    })
    .sort((a, b) => a.size - b.size);
  const toRead: string[] = [];
  let budget = budgetBytes;
  for (const { spec, size } of wanted) {
    if (size > budget) break;
    budget -= size;
    toRead.push(spec);
  }
  const blobs = await readGitBlobs(toRead);
  const submodules = await readSubmoduleSpecs(
    readable.filter(
      ({ sha, path }) => sizes.get(`${sha}:${path}`) === undefined
    )
  );
  return specs.map((spec) => {
    if (sizes.get(spec) !== undefined) {
      return { content: blobs.get(spec)?.toString('utf8') };
    }
    return submodules.has(spec) ? { content: '' } : undefined;
  });
}

/** A file's lines, without the empty one after a final newline. */
export function splitLines(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split('\n');
  if (content.endsWith('\n')) lines.pop();
  return lines;
}

/** Collapses `./` and `dir/../` steps that keep the path inside the repository. */
function normalizeCodeRefPath(ref: PullRequestCodeRef): PullRequestCodeRef {
  const path = posix.normalize(ref.path);
  return path === ref.path ||
    path === '.' ||
    path === '..' ||
    path.startsWith('../') ||
    path.startsWith('/')
    ? ref
    : { ...ref, path };
}

/** The lines of the files the insights cite, at the manifest's revisions. */
async function readCodeRefFileLines(
  manifest: PullRequestLayerManifestPutRequest['manifest']
) {
  const files = collectPullRequestCodeRefFiles(manifest);
  const read = await readRevisionFiles(
    files.map(({ path, side, read: wanted }) => ({
      path,
      read: wanted,
      sha:
        side === PullRequestDiffSide.Old ? manifest.baseSha : manifest.headSha,
    }))
  );
  const fileLines = {
    [PullRequestDiffSide.Old]: new Map<string, string[] | undefined>(),
    [PullRequestDiffSide.New]: new Map<string, string[] | undefined>(),
  };
  for (const [index, { path, side }] of files.entries()) {
    const file = read[index];
    if (file === undefined) continue;
    fileLines[side].set(
      path,
      file.content === undefined ? undefined : splitLines(file.content)
    );
  }
  return fileLines;
}

/**
 * Updates often copy unaffected sections from the previous manifest without
 * remapping their line ranges, and such ranges can pass validation while
 * pointing at the wrong lines. Moves them through the changes since the
 * previous revisions wherever the moved ranges still validate.
 */
async function moveCopiedLayerRanges({
  manifest,
  files,
  leaseId,
  readDiff,
}: {
  manifest: PullRequestLayerManifestPutRequest['manifest'];
  files: PullRequestParsedDiffFile[];
  leaseId: string;
  readDiff: typeof readLocalDiff;
}) {
  const path = previousManifestPath(leaseId);
  if (!path) return undefined;
  try {
    const saved = await readFile(path, 'utf8').catch((error: unknown) => {
      // Only generations with a previous manifest save one.
      if (getErrorCode(error) === 'ENOENT') return undefined;
      throw error;
    });
    if (saved === undefined) return undefined;
    const previous = PullRequestLayerManifestSchema.parse(JSON.parse(saved));
    const readChanges = async (
      from: string,
      to: string,
      paths: readonly string[]
    ) => {
      if (from === to || paths.length === 0) return [];
      if (!COMMIT_ID_PATTERN.test(from)) {
        throw new MetaError(
          'Previous layer manifest revisions must be full Git commit IDs'
        );
      }
      // Range moves map edges through zero-context hunks.
      return parsePullRequestDiff(
        await readDiff(from, to, { contextLines: 0, paths })
      );
    };
    // After a rebase, both diffs span every change the base gained, so they
    // read only the files whose ranges can move.
    const rangePaths = getPriorLayerRangePaths({ manifest, files });
    const [headChanges, baseChanges] = await Promise.all([
      readChanges(
        previous.headSha,
        manifest.headSha,
        rangePaths[PullRequestDiffSide.New]
      ),
      readChanges(
        previous.baseSha,
        manifest.baseSha,
        rangePaths[PullRequestDiffSide.Old]
      ),
    ]);
    const moved = movePriorLayerRanges({
      manifest,
      previousManifest: previous,
      files,
      headChanges,
      baseChanges,
    });
    return moved.movedRanges > 0 ? moved : undefined;
  } catch (error) {
    // The submitted manifest is still complete, so it goes through unmoved.
    logWarn('Failed to move copied pull request layer ranges', {
      errorName: getErrorKind(error),
    });
    return undefined;
  }
}

function inputFailure(
  code: string,
  message: string,
  issues: InputIssue[]
): ManifestCheckResult {
  return {
    status: 'invalid',
    failure: { status: 'invalid', stage: 'input', code, message, issues },
  };
}

/**
 * Checks a manifest value as `manifest-validate` does: the schema, full
 * commit IDs, exact coverage of the local Git diff, and grounded insights.
 * With `leaseId`, ranges copied from the generation's previous manifest
 * move first. An invalid manifest returns the failure the command reports.
 */
export async function checkManifest(
  value: unknown,
  {
    readDiff = readLocalDiff,
    leaseId,
  }: { readDiff?: typeof readLocalDiff; leaseId?: string } = {}
): Promise<ManifestCheckResult> {
  const parsed = PullRequestLayerManifestSubmissionSchema.safeParse(value);
  if (!parsed.success) {
    return inputFailure(
      'invalid_manifest',
      'Layer manifest does not match the manifest schema. Fix the listed fields.',
      describeIssues(parsed.error, false)
    );
  }
  const invalidRevisions = (['baseSha', 'headSha'] as const).filter(
    (field) => !COMMIT_ID_PATTERN.test(parsed.data[field])
  );
  if (invalidRevisions.length > 0) {
    return inputFailure(
      'invalid_revision',
      'Layer manifest revisions must be full Git commit IDs',
      invalidRevisions.map((path) => ({ path, code: 'invalid_revision' }))
    );
  }
  const submitted = mapPullRequestWalkthroughRefs(
    parsed.data,
    normalizeCodeRefPath
  );
  let diff: string;
  try {
    diff = await readDiff(submitted.baseSha, submitted.headSha);
  } catch (error) {
    logWarn('Failed to read the local pull request diff', {
      errorName: getErrorKind(error),
    });
    return {
      status: 'invalid',
      failure: {
        status: 'invalid',
        stage: 'local_validation',
        code: 'local_diff_unavailable',
        message:
          "Git could not diff the manifest's baseSha and headSha in the current directory. Run this command from the pull request checkout, where both commits exist.",
        baseSha: submitted.baseSha,
        headSha: submitted.headSha,
      },
    };
  }
  const files = parsePullRequestDiff(diff);
  const coverage = PullRequestDiffCoverageSchema.parse(
    buildPullRequestDiffCoverage(files)
  );
  const moved =
    leaseId === undefined
      ? undefined
      : await moveCopiedLayerRanges({
          manifest: submitted,
          files,
          leaseId,
          readDiff,
        });
  const fileLines = await readCodeRefFileLines(moved?.manifest ?? submitted);
  const manifest = citeArchitectureMembers({
    manifest: moved?.manifest ?? submitted,
    fileLines,
  });
  const insightIssues = validatePullRequestWalkthroughInsights({
    manifest,
    coverage,
    fileLines,
  });
  const labelWarnings = describeArchitectureLabelProblems(
    manifest.architecture
  );
  const validation = validatePullRequestLayerManifest({
    manifest,
    files,
    strict: true,
  });
  const failure =
    validation.status !== PullRequestLayerValidationStatus.Valid
      ? {
          code: 'invalid_coverage',
          message:
            'Repair the reported coverage or empty-segment issues. Section-size warnings are advisory and do not block submission.',
        }
      : insightIssues.length > 0
        ? {
            code: 'invalid_insights',
            message:
              'Repair the reported productChanges, internalChanges, or architecture issues. If an item still fails after two repairs, remove that item.',
          }
        : undefined;
  if (failure) {
    return {
      status: 'invalid',
      failure: {
        status: 'invalid',
        stage: 'local_validation',
        ...failure,
        baseSha: manifest.baseSha,
        headSha: manifest.headSha,
        validation,
        ...(insightIssues.length > 0 ? { insightIssues } : {}),
        ...(labelWarnings.length > 0 ? { labelWarnings } : {}),
      },
    };
  }
  return {
    status: 'valid',
    manifest,
    coverage,
    validation,
    movedRanges: moved?.movedRanges ?? 0,
    labelWarnings,
  };
}

async function validateManifestInput(
  stdin: AsyncIterable<Buffer | string>,
  readDiff: typeof readLocalDiff,
  writeError: WriteError,
  leaseId?: string
) {
  const result = await checkManifest(await readJsonFromStdin(stdin), {
    readDiff,
    leaseId,
  });
  if (result.status === 'valid') return result;
  await writeFailure(writeError, result.failure);
  return undefined;
}

/** Checks exact Git coverage without calling the backend. */
export async function runManifestValidate(
  stdin: AsyncIterable<Buffer | string> = process.stdin,
  readDiff: typeof readLocalDiff = readLocalDiff,
  writeError: WriteError = writeStderr
): Promise<void> {
  await reportInputErrors(writeError, async () => {
    const result = await validateManifestInput(stdin, readDiff, writeError);
    if (!result) return;
    writeJson({
      status: 'valid',
      stage: 'local_validation',
      baseSha: result.manifest.baseSha,
      headSha: result.manifest.headSha,
      validation: result.validation,
      ...(result.labelWarnings.length > 0
        ? { labelWarnings: result.labelWarnings }
        : {}),
    });
  });
}

/**
 * Submits a manifest `checkManifest` passed, recording the run outcome on
 * success: what `manifest-submit` prints, or the failure it reports. The
 * request rejects when `signal` aborts.
 */
export async function submitCheckedManifest({
  sessionId,
  leaseId,
  checked: { coverage, manifest, movedRanges },
  signal,
}: {
  sessionId: string;
  leaseId: string;
  checked: CheckedManifest;
  signal?: AbortSignal;
}): Promise<ManifestSubmitResult> {
  const response = await submitPullRequestLayerManifest({
    fetch: fetchAuthenticatedBackend,
    request: { coverage, manifest, sessionId, leaseId },
    ...(signal ? { signal } : {}),
  });
  if (response.status === 'ok') {
    await recordRunOutcome(PullRequestLayerManifestRunOutcome.Submitted);
    return {
      status: 'submitted',
      output: {
        ...response,
        stage: 'submission',
        ...(movedRanges > 0 ? { movedLayerRanges: movedRanges } : {}),
      },
    };
  }
  const failure =
    response.status === 'invalid' && response.validation.coverageIssues?.length
      ? {
          code: 'provider_coverage_mismatch',
          message:
            'Local Git coverage passed, but the server rejected its inventory. Check backend compatibility; changing layer claims cannot repair this mismatch.',
        }
      : SUBMISSION_FAILURES[response.status];
  return {
    status: 'failed',
    code: failure.code,
    failure: {
      ...response,
      ...failure,
      stage: 'submission',
      baseSha: manifest.baseSha,
      headSha: manifest.headSha,
    },
  };
}

export async function runManifestSubmit(
  options: ManifestSubmitOptions,
  stdin: AsyncIterable<Buffer | string> = process.stdin,
  readDiff: typeof readLocalDiff = readLocalDiff,
  writeError: WriteError = writeStderr
): Promise<void> {
  await reportInputErrors(writeError, async () => {
    const { sessionId, leaseId } = parseOptions(
      PullRequestLayerManifestLeaseIdentitySchema,
      { sessionId: options.sessionId, leaseId: options.leaseId }
    );
    const result = await validateManifestInput(
      stdin,
      readDiff,
      writeError,
      leaseId
    );
    if (!result) return;
    const submitted = await submitCheckedManifest({
      sessionId,
      leaseId,
      checked: result,
    });
    if (submitted.status === 'submitted') writeJson(submitted.output);
    else await writeFailure(writeError, submitted.failure);
  });
}

type Walkthrough = NonNullable<
  Extract<PullRequestLayersReadResponse, { status: 'ok' }>['layers']
>;
type WalkthroughSectionClaims = Pick<
  Walkthrough['manifest']['primaryLayers'][number],
  'id' | 'segments'
>;

// The server checks the stored walkthrough against the live diff, so only
// unassigned ranges follow the live revisions.
const STALE_WALKTHROUGH_MESSAGE =
  'The walkthrough was generated for walkthroughBaseSha and walkthroughHeadSha, not the live revisions. Its layer line ranges refer to those older revisions; unassigned ranges refer to the live baseSha and headSha.';

/**
 * Reads the files each section shows on the page. The page slices the live
 * diff by a section's segments in first-claim order, so a path drops out
 * once none of its segments matches a changed line. A claimed path missing
 * from the parsed diff is listed once, by the section that owns it, as the
 * page shows files the provider left out of the patch; a file a push fully
 * reverts therefore stays listed too. Missing paths keep claim order, since
 * the layers route does not return the provider order the page uses.
 */
function readSectionFiles(
  { primaryLayers }: Walkthrough['manifest'],
  { emptySegments = [] }: Walkthrough['validation']
): {
  getDiffedFiles: (section: WalkthroughSectionClaims) => string[];
  getMissingFiles: (sectionId: string) => string[];
} {
  const missing = new Set(
    emptySegments.flatMap(({ segment, reason }) =>
      reason === 'path_not_in_diff' ? [segment.path] : []
    )
  );
  const missingBySection = new Map<string, string[]>();
  for (const path of missing) {
    const sectionId = getPullRequestOmittedFileSectionId(path, primaryLayers);
    if (sectionId === undefined) continue;
    const members = missingBySection.get(sectionId) ?? [];
    members.push(path);
    missingBySection.set(sectionId, members);
  }
  return {
    getDiffedFiles: ({ id, segments }) => {
      const unmatched = new Map<string, number>();
      for (const { layerId, segment, reason } of emptySegments) {
        if (layerId !== id || reason !== 'no_changed_lines') continue;
        unmatched.set(segment.path, (unmatched.get(segment.path) ?? 0) + 1);
      }
      const claims = new Map<string, number>();
      for (const { path } of segments) {
        if (!missing.has(path)) claims.set(path, (claims.get(path) ?? 0) + 1);
      }
      return [...claims]
        .filter(([path, count]) => count > (unmatched.get(path) ?? 0))
        .map(([path]) => path);
    },
    getMissingFiles: (sectionId) => missingBySection.get(sectionId) ?? [],
  };
}

/** Cards in carousel order, numbered as the page numbers them. */
function numberWalkthroughCards<
  Card extends { impact: PullRequestWalkthroughChangeImpact },
>(cards: readonly Card[] | undefined) {
  return cards
    ? orderPullRequestWalkthroughChanges(cards).map((card, index) => ({
        number: index + 1,
        ...card,
      }))
    : undefined;
}

/**
 * The walkthrough in the page's reading order. Sections list only their
 * files; `--layer` prints one layer's exact line ranges.
 */
function outlineWalkthrough({ manifest, validation }: Walkthrough) {
  const unassigned = getPullRequestUnassignedSegments(validation);
  const overview = getPullRequestOverviewContent(manifest);
  const { getDiffedFiles, getMissingFiles } = readSectionFiles(
    manifest,
    validation
  );
  const getSectionFiles = (section: WalkthroughSectionClaims) => [
    ...getDiffedFiles(section),
    ...getMissingFiles(section.id),
  ];
  return {
    overview: manifest.overview,
    productChanges: numberWalkthroughCards(overview.productChanges),
    internalChanges: numberWalkthroughCards(overview.internalChanges),
    architecture: overview.architecture,
    diagram: overview.diagram,
    layers: manifest.primaryLayers.map((layer, index) => {
      const sublayers = layer.sublayers ?? [];
      if (sublayers.length === 0) {
        return {
          number: index + 1,
          name: layer.name,
          summary: layer.summary,
          files: getSectionFiles(layer),
        };
      }
      // The page shows a layer's sublayers in its place. Lines the layer
      // claims outside them show under unassigned changes, so the layer
      // lists only the missing files it owns, ahead of its sublayers.
      const ownFiles = getMissingFiles(layer.id);
      return {
        number: index + 1,
        name: layer.name,
        summary: layer.summary,
        ...(ownFiles.length > 0 ? { files: ownFiles } : {}),
        sublayers: sublayers.map((sublayer) => ({
          name: sublayer.name,
          files: getSectionFiles(sublayer),
        })),
      };
    }),
    ...(unassigned.length > 0 ? { unassigned } : {}),
    howItFitsTogether: manifest.howItFitsTogether,
  };
}

/**
 * Prints the walkthrough the review page shows for a pull request, so a
 * review chat can find the code behind "layer 2" or "the first product
 * change".
 */
export async function runManifestRead(
  options: ManifestReadOptions
): Promise<void> {
  await reportInputErrors(writeStderr, async () => {
    const { url, layer: layerNumber } = parseOptions(
      ManifestReadOptionsSchema,
      { url: options.url, layer: options.layer }
    );
    const response = await getPullRequestLayers({
      fetch: fetchAuthenticatedBackend,
      url,
    });
    if (response.status === 'unavailable') {
      await writeFailure(writeStderr, {
        ...response,
        stage: 'read',
        code: 'provider_unavailable',
        message: 'The server could not read the pull request; see reason.',
      });
      return;
    }
    if (response.status === 'unreadable') {
      await writeFailure(writeStderr, {
        ...response,
        stage: 'read',
        code: 'unreadable_response',
        message:
          'This droid cannot read the walkthrough the server sent. Update droid and retry.',
      });
      return;
    }
    const { prUrl, baseSha, headSha, layers: walkthrough } = response;
    if (!walkthrough) {
      writeJson({
        status: 'missing',
        prUrl,
        headSha,
        message: 'This pull request has no walkthrough yet.',
      });
      return;
    }
    const { manifest } = walkthrough;
    const stale = manifest.baseSha !== baseSha || manifest.headSha !== headSha;
    const revision = {
      status: 'ok',
      prUrl,
      baseSha,
      headSha,
      walkthroughBaseSha: manifest.baseSha,
      walkthroughHeadSha: manifest.headSha,
      stale,
      ...(stale ? { message: STALE_WALKTHROUGH_MESSAGE } : {}),
    };
    if (layerNumber === undefined) {
      writeJson({ ...revision, ...outlineWalkthrough(walkthrough) });
      return;
    }
    const layer = manifest.primaryLayers[layerNumber - 1];
    if (!layer) {
      throw new ManifestInputError(
        'unknown_layer',
        `--layer must be between 1 and ${manifest.primaryLayers.length}. Run without --layer to list the layers.`
      );
    }
    writeJson({ ...revision, layer: { number: layerNumber, ...layer } });
  });
}
