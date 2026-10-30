import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { logWarn } from '@factory/logging';
import { isErrnoException } from '@factory/utils/errors';

import type { DaemonGetFolderStarterSignalsResult } from '@factory/droid-sdk-core/protocol/daemon';

type GitCommandRunner = (
  args: string[],
  cwd: string,
  maxOutputSize?: number
) => Promise<string | null>;

/** Large monorepos list hundreds of thousands of paths; a prefix is enough to rank languages, not to rule out tests. */
const MAX_LS_FILES_BYTES = 4 * 1024 * 1024;
const MAX_STATUS_BYTES = 256 * 1024;
const MAX_MANIFEST_BYTES = 512 * 1024;

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: 'TypeScript',
  tsx: 'TypeScript',
  mts: 'TypeScript',
  cts: 'TypeScript',
  js: 'JavaScript',
  jsx: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  py: 'Python',
  go: 'Go',
  rs: 'Rust',
  rb: 'Ruby',
  java: 'Java',
  kt: 'Kotlin',
  swift: 'Swift',
  cs: 'C#',
  cpp: 'C++',
  cc: 'C++',
  hpp: 'C++',
  c: 'C',
  php: 'PHP',
  scala: 'Scala',
  dart: 'Dart',
  ex: 'Elixir',
  exs: 'Elixir',
};

const TEST_PATH_PATTERN =
  /(^|\/)(tests?|__tests__|spec|specs)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$|(^|\/)tests?\.py$|_spec\.rb$|Tests?\.(java|kt|cs|swift)$/;

/**
 * Rust keeps unit tests inside source files (`#[cfg(test)]`), so no test-named
 * path proves a crate has none.
 */
const INLINE_TEST_EXTENSIONS = new Set(['rs']);

/** npm init writes this placeholder; it is not a real test suite. */
const NPM_PLACEHOLDER_TEST = /no test specified/;

const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'] as const;
type PackageManager = (typeof PACKAGE_MANAGERS)[number];

interface PackageJsonInfo {
  scripts: Record<string, string>;
  /** From the `packageManager` field, e.g. `yarn@4.1.0`. */
  packageManager: PackageManager | undefined;
}

interface FolderCommands {
  testCommand?: string;
  lintCommand?: string;
}

const UNREADABLE_FILE_MESSAGE =
  '[Daemon] Could not read a folder file for starter signals';

function getErrorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}

async function statIfPresent(filePath: string) {
  try {
    return await stat(filePath);
  } catch (error) {
    // Absent manifests are the common case, not a failure.
    if (
      isErrnoException(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    ) {
      return undefined;
    }
    logWarn(UNREADABLE_FILE_MESSAGE, { errorName: getErrorName(error) });
    return undefined;
  }
}

async function exists(filePath: string): Promise<boolean> {
  return (await statIfPresent(filePath)) !== undefined;
}

async function readSmallFile(filePath: string): Promise<string | undefined> {
  const info = await statIfPresent(filePath);
  if (!info?.isFile() || info.size > MAX_MANIFEST_BYTES) return undefined;
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    logWarn(UNREADABLE_FILE_MESSAGE, { errorName: getErrorName(error) });
    return undefined;
  }
}

async function detectLockfileManager(
  dir: string
): Promise<PackageManager | undefined> {
  const [pnpm, yarn, bunLockb, bunLock, npmLock, npmShrinkwrap] =
    await Promise.all([
      exists(path.join(dir, 'pnpm-lock.yaml')),
      exists(path.join(dir, 'yarn.lock')),
      exists(path.join(dir, 'bun.lockb')),
      exists(path.join(dir, 'bun.lock')),
      exists(path.join(dir, 'package-lock.json')),
      exists(path.join(dir, 'npm-shrinkwrap.json')),
    ]);
  if (pnpm) return 'pnpm';
  if (yarn) return 'yarn';
  if (bunLockb || bunLock) return 'bun';
  // A nested npm project is independent of a Yarn or pnpm root above it.
  if (npmLock || npmShrinkwrap) return 'npm';
  return undefined;
}

function parsePackageManager(value: unknown): PackageManager | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.split('@')[0];
  return PACKAGE_MANAGERS.find((manager) => manager === name);
}

function readPackageJson(packageJson: string): PackageJsonInfo {
  const empty: PackageJsonInfo = { scripts: {}, packageManager: undefined };
  try {
    const parsed: unknown = JSON.parse(packageJson);
    if (typeof parsed !== 'object' || parsed === null) return empty;
    const packageManager =
      'packageManager' in parsed
        ? parsePackageManager(parsed.packageManager)
        : undefined;
    const scripts = 'scripts' in parsed ? parsed.scripts : undefined;
    if (typeof scripts !== 'object' || scripts === null) {
      return { scripts: {}, packageManager };
    }
    return {
      scripts: Object.fromEntries(
        Object.entries(scripts).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string'
        )
      ),
      packageManager,
    };
  } catch (error) {
    logWarn(UNREADABLE_FILE_MESSAGE, { errorName: getErrorName(error) });
    return empty;
  }
}

async function readPackageManagerAt(
  dir: string
): Promise<PackageManager | undefined> {
  const packageJson = await readSmallFile(path.join(dir, 'package.json'));
  return packageJson === undefined
    ? undefined
    : readPackageJson(packageJson).packageManager;
}

/**
 * A package inside a workspace inherits the workspace root's manager: a Yarn
 * Plug'n'Play monorepo keeps `yarn.lock` and `packageManager` only at its
 * root, and `npm test` there cannot resolve dependencies. The nearest
 * declaration or lockfile wins.
 */
async function detectPackageManager(
  workspaceDirs: readonly string[],
  ownPackageManager: PackageManager | undefined
): Promise<PackageManager> {
  for (const [index, dir] of workspaceDirs.entries()) {
    const declared =
      index === 0 ? ownPackageManager : await readPackageManagerAt(dir);
    if (declared) return declared;
    const locked = await detectLockfileManager(dir);
    if (locked) return locked;
  }
  return 'npm';
}

async function getNodeCommands(
  workspaceDirs: readonly string[],
  packageJson: string
): Promise<FolderCommands> {
  const { scripts, packageManager } = readPackageJson(packageJson);
  const manager = await detectPackageManager(workspaceDirs, packageManager);
  const run = (script: string) =>
    manager === 'npm' ? `npm run ${script}` : `${manager} run ${script}`;
  const test = scripts.test;
  return {
    testCommand:
      test !== undefined && !NPM_PLACEHOLDER_TEST.test(test)
        ? // `bun test` is Bun's own runner, not the package script.
          manager === 'bun'
          ? 'bun run test'
          : `${manager} test`
        : undefined,
    lintCommand: scripts.lint !== undefined ? run('lint') : undefined,
  };
}

async function getPythonCommands(
  cwd: string,
  hasTests: boolean | undefined
): Promise<FolderCommands> {
  const [uvLock, poetryLock, pyproject] = await Promise.all([
    exists(path.join(cwd, 'uv.lock')),
    exists(path.join(cwd, 'poetry.lock')),
    readSmallFile(path.join(cwd, 'pyproject.toml')),
  ]);
  const prefix = uvLock ? 'uv run ' : poetryLock ? 'poetry run ' : '';
  return {
    testCommand: hasTests !== false ? `${prefix}pytest` : undefined,
    lintCommand: pyproject?.includes('[tool.ruff')
      ? `${prefix}ruff check .`
      : undefined,
  };
}

/** The first toolchain found wins; a folder rarely has two at its root. */
async function getFolderCommands({
  cwd,
  parentDirs,
  hasTests,
  hasSpecDir,
}: {
  cwd: string;
  /** Each parent up to the repository root, nearest first. */
  parentDirs: readonly string[];
  hasTests: boolean | undefined;
  hasSpecDir: boolean;
}): Promise<FolderCommands> {
  const packageJson = await readSmallFile(path.join(cwd, 'package.json'));
  if (packageJson !== undefined) {
    return await getNodeCommands([cwd, ...parentDirs], packageJson);
  }

  const [cargo, goMod, pyproject, setupPy, requirements, gemfile, pom] =
    await Promise.all(
      [
        'Cargo.toml',
        'go.mod',
        'pyproject.toml',
        'setup.py',
        'requirements.txt',
        'Gemfile',
        'pom.xml',
      ].map((file) => exists(path.join(cwd, file)))
    );
  if (cargo) return { testCommand: 'cargo test', lintCommand: 'cargo clippy' };
  if (goMod)
    return { testCommand: 'go test ./...', lintCommand: 'go vet ./...' };
  if (pyproject || setupPy || requirements) {
    return await getPythonCommands(cwd, hasTests);
  }
  if (gemfile) {
    return {
      testCommand: hasSpecDir ? 'bundle exec rspec' : 'bundle exec rake test',
    };
  }
  if (pom) return { testCommand: 'mvn test' };
  const [gradle, gradleKts, gradlew] = await Promise.all(
    ['build.gradle', 'build.gradle.kts', 'gradlew'].map((file) =>
      exists(path.join(cwd, file))
    )
  );
  if (gradle || gradleKts) {
    return { testCommand: gradlew ? './gradlew test' : 'gradle test' };
  }
  return {};
}

/**
 * Summarizes NUL-delimited `git ls-files -z` output, which keeps non-ASCII
 * paths unquoted. A listing cut at the size cap still ranks languages, but
 * finding no test there proves nothing, so `hasTests` is then unknown. The
 * same holds for languages whose tests live inside source files.
 */
function summarizeTrackedFiles(listing: string | null): {
  primaryLanguage: string | undefined;
  hasTests: boolean | undefined;
  hasSpecDir: boolean;
} {
  const isComplete =
    listing !== null &&
    (listing === '' ||
      (listing.endsWith('\0') &&
        Buffer.byteLength(listing) < MAX_LS_FILES_BYTES));
  const entries = (listing ?? '').split('\0');
  // The last entry of a cut listing is a partial path.
  if (!isComplete) entries.pop();
  const counts = new Map<string, number>();
  let hasTests = false;
  let hasInlineTestSource = false;
  let hasSpecDir = false;
  for (const filePath of entries) {
    if (!filePath) continue;
    const extension = path.extname(filePath).slice(1).toLowerCase();
    const language = Object.hasOwn(LANGUAGE_BY_EXTENSION, extension)
      ? LANGUAGE_BY_EXTENSION[extension]
      : undefined;
    if (language) counts.set(language, (counts.get(language) ?? 0) + 1);
    if (INLINE_TEST_EXTENSIONS.has(extension)) hasInlineTestSource = true;
    if (!hasTests && TEST_PATH_PATTERN.test(filePath)) hasTests = true;
    if (!hasSpecDir && filePath.startsWith('spec/')) hasSpecDir = true;
  }
  let primaryLanguage: string | undefined;
  let best = 0;
  for (const [language, count] of counts) {
    if (count > best) {
      best = count;
      primaryLanguage = language;
    }
  }
  return {
    primaryLanguage,
    hasTests: hasTests
      ? true
      : isComplete && !hasInlineTestSource
        ? false
        : undefined,
    hasSpecDir,
  };
}

async function countCommitsAhead({
  cwd,
  defaultBranch,
  runGitCommand,
}: {
  cwd: string;
  defaultBranch: string;
  runGitCommand: GitCommandRunner;
}): Promise<number | undefined> {
  const output = await runGitCommand(
    ['rev-list', '--count', `refs/heads/${defaultBranch}..HEAD`],
    cwd
  );
  const count = output === null ? Number.NaN : Number.parseInt(output, 10);
  return Number.isInteger(count) && count >= 0 ? count : undefined;
}

/**
 * Each parent of the folder up to the repository root. `rootOffset` is
 * `git rev-parse --show-cdup` output (`../../`), which avoids comparing paths
 * that differ only through symlinks.
 */
function getParentDirsToRoot(cwd: string, rootOffset: string | null): string[] {
  const dirs: string[] = [];
  if (!rootOffset) return dirs;
  const root = path.resolve(cwd, rootOffset);
  let dir = cwd;
  while (dir !== root) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dirs.push(parent);
    dir = parent;
  }
  return dirs;
}

/**
 * Reads a folder's starter-idea signals from local git and manifest files.
 * Never touches the network: no fetch, no remote lookups, no PR provider.
 */
export async function collectFolderStarterSignals({
  cwd,
  runGitCommand,
  getDefaultBranch,
}: {
  cwd: string;
  runGitCommand: GitCommandRunner;
  getDefaultBranch: (repoRoot: string) => Promise<string | undefined>;
}): Promise<DaemonGetFolderStarterSignalsResult> {
  const insideWorkTree = await runGitCommand(
    ['rev-parse', '--is-inside-work-tree'],
    cwd
  );
  if (insideWorkTree !== 'true') {
    // Without a file listing, test presence stays unknown rather than absent.
    const commands = await getFolderCommands({
      cwd,
      parentDirs: [],
      hasTests: undefined,
      hasSpecDir: await exists(path.join(cwd, 'spec')),
    });
    return { isGitRepository: false, ...commands };
  }

  const [branchOutput, defaultBranch, statusOutput, listing, rootOffset] =
    await Promise.all([
      runGitCommand(['branch', '--show-current'], cwd),
      getDefaultBranch(cwd),
      runGitCommand(['status', '--porcelain'], cwd, MAX_STATUS_BYTES),
      runGitCommand(['ls-files', '-z'], cwd, MAX_LS_FILES_BYTES),
      runGitCommand(['rev-parse', '--show-cdup'], cwd),
    ]);
  const currentBranch = branchOutput || undefined;
  const { primaryLanguage, hasTests, hasSpecDir } =
    summarizeTrackedFiles(listing);
  const [commands, commitsAheadOfDefault] = await Promise.all([
    getFolderCommands({
      cwd,
      parentDirs: getParentDirsToRoot(cwd, rootOffset),
      hasTests,
      hasSpecDir,
    }),
    currentBranch && defaultBranch && currentBranch !== defaultBranch
      ? countCommitsAhead({ cwd, defaultBranch, runGitCommand })
      : Promise.resolve(undefined),
  ]);

  return {
    isGitRepository: true,
    ...(currentBranch ? { currentBranch } : {}),
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(statusOutput === null
      ? {}
      : {
          changedFileCount: statusOutput
            .split('\n')
            .filter((line) => line.trim().length > 0).length,
        }),
    ...(commitsAheadOfDefault === undefined ? {} : { commitsAheadOfDefault }),
    ...(primaryLanguage ? { primaryLanguage } : {}),
    ...(hasTests === undefined ? {} : { hasTests }),
    ...commands,
  };
}
