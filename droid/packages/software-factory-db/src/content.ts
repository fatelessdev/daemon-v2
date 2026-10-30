import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';

import { z } from 'zod';

import {
  SOFTWARE_FACTORY_PORTABLE_MAX_FILE_BYTES,
  SOFTWARE_FACTORY_PORTABLE_MAX_FILE_COUNT,
  SOFTWARE_FACTORY_PORTABLE_MAX_SERIALIZED_SNAPSHOT_BYTES,
  SOFTWARE_FACTORY_INSTALLS_PUBLISHED_HEADER,
  SOFTWARE_FACTORY_PORTABLE_MAX_TOTAL_BYTES,
  SOFTWARE_FACTORY_PORTABLE_STATE_TOO_LARGE_MAX_PATHS,
  SOFTWARE_FACTORY_SNAPSHOT_TOKEN_HEADER,
  SOFTWARE_FACTORY_TEMPLATE_AUTHORED_PREFIXES,
  SoftwareFactoryWorkstreamContentFileSchema,
  SoftwareFactoryWorkstreamContentPublishResponseSchema,
  SoftwareFactoryWorkstreamContentSchema,
} from '@factory/common/api/software-factory';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { PortableWorkstreamStateTooLargeError } from './errors';
import {
  isMemoryScratchPath,
  readFileIfExists,
  withMemoryWriterLocks,
} from './memory';

import type {
  PortableWorkstreamPublishResult,
  PortableWorkstreamSnapshot,
  SfStoreFetch,
} from './types';
import type { SoftwareFactoryWorkstreamContentFile } from '@factory/common/api/software-factory';
import type { Dirent, Stats } from 'fs';

const PORTABLE_DIRECTORIES = ['memory', 'scripts', 'skills'] as const;
/** The portable roots a creation-template regeneration rewrites. */
export const TEMPLATE_AUTHORED_DIRECTORIES =
  SOFTWARE_FACTORY_TEMPLATE_AUTHORED_PREFIXES.map((prefix) =>
    prefix.slice(0, -1)
  );
const PORTABLE_STATE_FILE = '.portable-state.json';
const STAGING_PREFIX = '.portable-staging-';
const CLAIMED_DIRECTORY = 'claimed';
const SECRET_BASENAMES = new Set([
  '.netrc',
  '.npmrc',
  '.pypirc',
  'credentials',
  'secrets.json',
]);
const SECRET_EXTENSIONS = [
  '.jks',
  '.kdbx',
  '.key',
  '.keystore',
  '.p12',
  '.pem',
  '.pfx',
] as const;

export async function extractSoftwareFactoryErrorDetail(
  response: Response
): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    if (
      body !== null &&
      typeof body === 'object' &&
      'detail' in body &&
      typeof body.detail === 'string'
    ) {
      return body.detail;
    }
  } catch (error) {
    logWarn('Failed to parse Software Factory error body', {
      cause: error,
    });
  }
  return undefined;
}

function isFileNotFoundError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function isSecretPath(relativePath: string): boolean {
  const basename = path.posix.basename(relativePath).toLowerCase();
  return (
    SECRET_BASENAMES.has(basename) ||
    basename.startsWith('credentials.') ||
    /^service-account.*\.json$/.test(basename) ||
    /^id_(?:dsa|ecdsa|ed25519|rsa)(?:$|[._-])/.test(basename) ||
    basename.startsWith('.env') ||
    SECRET_EXTENSIONS.some((extension) => basename.endsWith(extension))
  );
}

function isPortablePath(relativePath: string): boolean {
  if (
    relativePath === '' ||
    path.posix.isAbsolute(relativePath) ||
    relativePath.includes('\\')
  ) {
    return false;
  }
  const normalized = path.posix.normalize(relativePath);
  if (normalized !== relativePath || normalized.startsWith('../')) {
    return false;
  }
  return PORTABLE_DIRECTORIES.some(
    (directory) =>
      normalized === directory || normalized.startsWith(`${directory}/`)
  );
}

function decodeContent(file: SoftwareFactoryWorkstreamContentFile): Buffer {
  if (
    file.encoding === 'base64' &&
    (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      file.content
    ) ||
      file.content.length % 4 !== 0)
  ) {
    throw new MetaError('Portable workstream file has invalid base64');
  }
  const content =
    file.encoding === 'utf8'
      ? Buffer.from(file.content, 'utf8')
      : Buffer.from(file.content, 'base64');
  if (
    content.byteLength !== file.sizeBytes ||
    crypto.createHash('sha256').update(content).digest('hex') !==
      file.fingerprint
  ) {
    throw new MetaError('Portable workstream file failed validation');
  }
  return content;
}

function encodeContent(
  relativePath: string,
  content: Buffer,
  executable: boolean
): SoftwareFactoryWorkstreamContentFile {
  const isUtf8 =
    !content.includes(0) &&
    Buffer.from(content.toString('utf8'), 'utf8').equals(content);
  return {
    path: relativePath,
    content: isUtf8 ? content.toString('utf8') : content.toString('base64'),
    encoding: isUtf8 ? 'utf8' : 'base64',
    executable,
    sizeBytes: content.byteLength,
    fingerprint: crypto.createHash('sha256').update(content).digest('hex'),
  };
}

function isExecutableMode(mode: number): boolean {
  const permissions = mode % 0o1000;
  return [0o100, 0o010, 0o001].some(
    (flag) => Math.floor(permissions / flag) % 2 === 1
  );
}

/** The largest files of a portable set, largest first: the ones to shrink. */
export function largestPortablePaths(
  files: readonly SoftwareFactoryWorkstreamContentFile[]
): string[] {
  return [...files]
    .sort(
      (left, right) =>
        right.sizeBytes - left.sizeBytes || left.path.localeCompare(right.path)
    )
    .slice(0, SOFTWARE_FACTORY_PORTABLE_STATE_TOO_LARGE_MAX_PATHS)
    .map((file) => file.path);
}

/** The bytes a portable set takes as one snapshot in a publish request. */
export function serializedPortableBytes(
  files: readonly SoftwareFactoryWorkstreamContentFile[]
): number {
  return Buffer.byteLength(JSON.stringify(files), 'utf8');
}

function fileOverSizeLimit(
  relativePath: string
): PortableWorkstreamStateTooLargeError {
  return new PortableWorkstreamStateTooLargeError(
    'Portable workstream file exceeds the per-file size limit',
    [relativePath]
  );
}

async function readPortableFile(
  absolutePath: string,
  relativePath: string
): Promise<{ content: Buffer; mode: number }> {
  const handle = await fs.open(absolutePath, fs.constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new MetaError(
        'Portable workstream entries must be regular non-linked files'
      );
    }
    if (stat.size > SOFTWARE_FACTORY_PORTABLE_MAX_FILE_BYTES) {
      throw fileOverSizeLimit(relativePath);
    }
    const content = Buffer.alloc(SOFTWARE_FACTORY_PORTABLE_MAX_FILE_BYTES + 1);
    const { bytesRead } = await handle.read(content, 0, content.byteLength, 0);
    if (bytesRead > SOFTWARE_FACTORY_PORTABLE_MAX_FILE_BYTES) {
      throw fileOverSizeLimit(relativePath);
    }
    return { content: content.subarray(0, bytesRead), mode: stat.mode };
  } finally {
    await handle.close();
  }
}

async function collectDirectoryFiles(
  workstreamDir: string,
  relativeDirectory: string,
  files: SoftwareFactoryWorkstreamContentFile[]
): Promise<void> {
  const absoluteDirectory = path.join(workstreamDir, relativeDirectory);
  let entries;
  try {
    entries = await fs.readdir(absoluteDirectory, { withFileTypes: true });
  } catch (error) {
    if (isFileNotFoundError(error)) return;
    throw error;
  }

  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const relativePath = path.posix.join(relativeDirectory, entry.name);
    if (entry.isSymbolicLink() || isMemoryScratchPath(relativePath)) {
      continue;
    }
    if (isSecretPath(relativePath)) {
      throw new MetaError(
        'Portable workstream state contains a suspected credential file'
      );
    }
    if (entry.isDirectory()) {
      await collectDirectoryFiles(workstreamDir, relativePath, files);
      continue;
    }
    if (!entry.isFile()) continue;
    if (files.length >= SOFTWARE_FACTORY_PORTABLE_MAX_FILE_COUNT) {
      throw new PortableWorkstreamStateTooLargeError(
        'Portable workstream state exceeds the file count limit',
        []
      );
    }
    const absolutePath = path.join(workstreamDir, relativePath);
    const { content, mode } = await readPortableFile(
      absolutePath,
      relativePath
    );
    files.push(encodeContent(relativePath, content, isExecutableMode(mode)));
  }
}

async function collectPortableRootFiles(
  workstreamDir: string,
  relativeDirectory: string,
  files: SoftwareFactoryWorkstreamContentFile[]
): Promise<void> {
  try {
    const stat = await fs.lstat(path.join(workstreamDir, relativeDirectory));
    if (stat.isSymbolicLink()) {
      throw new MetaError(
        'Portable workstream directories must not be symbolic links'
      );
    }
  } catch (error) {
    if (isFileNotFoundError(error)) return;
    throw error;
  }
  await collectDirectoryFiles(workstreamDir, relativeDirectory, files);
}

async function collectRootFiles(
  rootDir: string,
  directories: readonly string[]
): Promise<SoftwareFactoryWorkstreamContentFile[]> {
  const files: SoftwareFactoryWorkstreamContentFile[] = [];
  for (const directory of directories) {
    await collectPortableRootFiles(rootDir, directory, files);
  }
  const totalBytes = files.reduce((total, file) => total + file.sizeBytes, 0);
  if (totalBytes > SOFTWARE_FACTORY_PORTABLE_MAX_TOTAL_BYTES) {
    throw new PortableWorkstreamStateTooLargeError(
      'Portable workstream state exceeds the total size limit',
      largestPortablePaths(files)
    );
  }
  return files;
}

export async function collectWorkstreamContent(
  workstreamDir: string
): Promise<SoftwareFactoryWorkstreamContentFile[]> {
  return await collectRootFiles(workstreamDir, PORTABLE_DIRECTORIES);
}

/**
 * Collects only the template-authored roots (`skills/`, `scripts/`) under
 * `rootDir`, encoded exactly as a portable publish would carry them, so a
 * retained copy and the live directory compare by the same fingerprints.
 */
export async function collectTemplateAuthoredContent(
  rootDir: string
): Promise<SoftwareFactoryWorkstreamContentFile[]> {
  return await collectRootFiles(rootDir, TEMPLATE_AUTHORED_DIRECTORIES);
}

export function validateWorkstreamContentFiles(
  files: SoftwareFactoryWorkstreamContentFile[]
): void {
  if (files.length > SOFTWARE_FACTORY_PORTABLE_MAX_FILE_COUNT) {
    throw new PortableWorkstreamStateTooLargeError(
      'Portable workstream state exceeds the file count limit',
      []
    );
  }
  const totalBytes = files.reduce((total, file) => total + file.sizeBytes, 0);
  if (totalBytes > SOFTWARE_FACTORY_PORTABLE_MAX_TOTAL_BYTES) {
    throw new PortableWorkstreamStateTooLargeError(
      'Portable workstream state exceeds the total size limit',
      largestPortablePaths(files)
    );
  }
  if (
    serializedPortableBytes(files) >
    SOFTWARE_FACTORY_PORTABLE_MAX_SERIALIZED_SNAPSHOT_BYTES
  ) {
    throw new PortableWorkstreamStateTooLargeError(
      'Serialized portable workstream state exceeds the request size limit',
      largestPortablePaths(files)
    );
  }
  if (new Set(files.map((file) => file.path)).size !== files.length) {
    throw new MetaError('Portable workstream file paths must be unique');
  }
  for (const file of files) {
    if (!isPortablePath(file.path) || isSecretPath(file.path)) {
      throw new MetaError('Unsafe portable workstream path');
    }
    if (file.sizeBytes > SOFTWARE_FACTORY_PORTABLE_MAX_FILE_BYTES) {
      throw fileOverSizeLimit(file.path);
    }
    decodeContent(file);
  }
}

function isValidSnapshotToken(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value
  );
}

/**
 * An install that began changing files and did not finish: the published
 * snapshot it converges to and the files the publish sent, so a retry can
 * tell a path still at its pre-install state from one already installed.
 */
const PendingContentInstallSchema = z.object({
  collected: z.array(SoftwareFactoryWorkstreamContentFileSchema),
  generation: z.number().int().nonnegative(),
  files: z.array(SoftwareFactoryWorkstreamContentFileSchema),
  snapshotToken: z.string().refine(isValidSnapshotToken).optional(),
});

type PendingContentInstall = z.infer<typeof PendingContentInstallSchema>;

const WorkstreamContentMarkerSchema = z.object({
  generation: z.number().int().nonnegative(),
  baseFiles: z.array(SoftwareFactoryWorkstreamContentFileSchema).optional(),
  // A malformed token is dropped rather than refused: without base files the
  // marker still fences on its generation alone.
  snapshotToken: z.unknown().optional(),
  pending: PendingContentInstallSchema.optional(),
});

type WorkstreamContentMarker = {
  generation: number;
  baseFiles?: SoftwareFactoryWorkstreamContentFile[];
  snapshotToken?: string;
  pending?: PendingContentInstall;
};

export async function readWorkstreamContentMarker(
  workstreamDir: string
): Promise<WorkstreamContentMarker> {
  let raw: string;
  try {
    raw = await fs.readFile(
      path.join(workstreamDir, PORTABLE_STATE_FILE),
      'utf8'
    );
  } catch (error) {
    if (isFileNotFoundError(error)) return { generation: 0 };
    throw error;
  }
  const parsed = WorkstreamContentMarkerSchema.safeParse(JSON.parse(raw));
  const snapshotToken =
    parsed.success &&
    typeof parsed.data.snapshotToken === 'string' &&
    isValidSnapshotToken(parsed.data.snapshotToken)
      ? parsed.data.snapshotToken
      : undefined;
  if (!parsed.success || (parsed.data.baseFiles && !snapshotToken)) {
    throw new MetaError('Portable workstream state marker is malformed');
  }
  const { generation, baseFiles, pending } = parsed.data;
  for (const files of [baseFiles, pending?.collected, pending?.files]) {
    if (files) validateWorkstreamContentFiles(files);
  }
  return {
    generation,
    ...(baseFiles ? { baseFiles } : {}),
    ...(snapshotToken ? { snapshotToken } : {}),
    ...(pending ? { pending } : {}),
  };
}

async function writeWorkstreamContentMarker(
  workstreamDir: string,
  marker: WorkstreamContentMarker
): Promise<void> {
  await fs.mkdir(workstreamDir, { recursive: true });
  const markerPath = path.join(workstreamDir, PORTABLE_STATE_FILE);
  const temporaryPath = `${markerPath}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(temporaryPath, `${JSON.stringify(marker, null, 2)}\n`, {
    mode: 0o600,
  });
  await fs.rename(temporaryPath, markerPath);
}

export async function writeWorkstreamContentGeneration(
  workstreamDir: string,
  generation: number,
  baseFiles?: SoftwareFactoryWorkstreamContentFile[],
  snapshotToken?: string
): Promise<void> {
  if (!Number.isInteger(generation) || generation < 0) {
    throw new MetaError('Portable workstream generation must be non-negative');
  }
  if (baseFiles && snapshotToken) validateWorkstreamContentFiles(baseFiles);
  if (snapshotToken !== undefined && !isValidSnapshotToken(snapshotToken)) {
    throw new MetaError('Portable workstream snapshot token is malformed');
  }
  await writeWorkstreamContentMarker(workstreamDir, {
    generation,
    ...(baseFiles && snapshotToken ? { baseFiles, snapshotToken } : {}),
  });
}

function resolvePortablePath(rootDir: string, relativePath: string): string {
  const absolutePath = path.resolve(rootDir, relativePath);
  if (!absolutePath.startsWith(`${path.resolve(rootDir)}${path.sep}`)) {
    throw new MetaError('Unsafe portable workstream path');
  }
  return absolutePath;
}

/**
 * Makes `directories` under `rootDir` hold exactly `files`: every listed root
 * is removed first, so a file absent from `files` disappears rather than
 * lingering next to the written set. Callers validate `files` beforehand.
 */
export async function replaceContentDirectories({
  rootDir,
  directories,
  files,
}: {
  rootDir: string;
  directories: readonly string[];
  files: SoftwareFactoryWorkstreamContentFile[];
}): Promise<void> {
  await fs.mkdir(rootDir, { recursive: true });
  await Promise.all(
    directories.map((directory) =>
      fs.rm(path.join(rootDir, directory), {
        force: true,
        recursive: true,
      })
    )
  );
  for (const file of files) {
    const content = decodeContent(file);
    const absolutePath = resolvePortablePath(rootDir, file.path);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, content, {
      mode: file.executable ? 0o755 : 0o644,
    });
  }
}

export async function hydrateWorkstreamContent({
  workstreamDir,
  files,
}: {
  workstreamDir: string;
  files: SoftwareFactoryWorkstreamContentFile[];
}): Promise<void> {
  validateWorkstreamContentFiles(files);

  await replaceContentDirectories({
    rootDir: workstreamDir,
    directories: PORTABLE_DIRECTORIES,
    files,
  });
}

type ContentInstallStep = {
  relativePath: string;
  absolutePath: string;
  /** What the path held when the plan checked it: the collected file, or `undefined`. */
  collected: SoftwareFactoryWorkstreamContentFile | undefined;
  /** The file to write, or `undefined` to delete the path. */
  file: SoftwareFactoryWorkstreamContentFile | undefined;
};

type LocalFileState = { fingerprint: string; executable: boolean };

/** `undefined` also when an ancestor is a file, which the plan may replace. */
async function lstatIfExists(absolutePath: string): Promise<Stats | undefined> {
  try {
    return await fs.lstat(absolutePath);
  } catch (error) {
    if (isFileNotFoundError(error) || getErrorCode(error) === 'ENOTDIR') {
      return undefined;
    }
    throw error;
  }
}

async function readLocalFileState(
  absolutePath: string,
  stat: Stats
): Promise<LocalFileState | undefined> {
  const content = await readFileIfExists(absolutePath);
  return (
    content && {
      fingerprint: crypto.createHash('sha256').update(content).digest('hex'),
      executable: isExecutableMode(stat.mode),
    }
  );
}

function holdsFile(
  local: LocalFileState | undefined,
  file: SoftwareFactoryWorkstreamContentFile | undefined
): boolean {
  if (local === undefined || file === undefined) return local === file;
  return (
    local.fingerprint === file.fingerprint &&
    local.executable === file.executable
  );
}

/**
 * Whether every entry under a directory a published file replaces is a
 * planned deletion, so removing them empties the directory. Each such file's
 * own plan step verifies it still holds its collected bytes.
 */
async function holdsOnlyPlannedDeletions(
  workstreamDir: string,
  relativeDirectory: string,
  deletions: ReadonlySet<string>
): Promise<boolean> {
  const entries = await fs.readdir(
    path.join(workstreamDir, relativeDirectory),
    {
      withFileTypes: true,
    }
  );
  for (const entry of entries) {
    const relativePath = path.posix.join(relativeDirectory, entry.name);
    if (entry.isDirectory()) {
      if (
        !(await holdsOnlyPlannedDeletions(
          workstreamDir,
          relativePath,
          deletions
        ))
      ) {
        return false;
      }
    } else if (!entry.isFile() || !deletions.has(relativePath)) {
      return false;
    }
  }
  return true;
}

/** The paths whose bytes or executability differ between two file sets. */
function changedContentPaths(
  collectedByPath: ReadonlyMap<string, SoftwareFactoryWorkstreamContentFile>,
  publishedByPath: ReadonlyMap<string, SoftwareFactoryWorkstreamContentFile>
): string[] {
  return [...new Set([...collectedByPath.keys(), ...publishedByPath.keys()])]
    .sort()
    .filter((relativePath) => {
      const sent = collectedByPath.get(relativePath);
      const stored = publishedByPath.get(relativePath);
      return !(
        sent &&
        stored &&
        sent.fingerprint === stored.fingerprint &&
        sent.executable === stored.executable
      );
    });
}

/**
 * Plans the changes that take the portable roots from `collected` to
 * `published`. A path already holding the published state needs nothing, one
 * still holding the collected state gets a step, and any other local state
 * is a miss. Every path and ancestor is inspected without following
 * symbolic links, and a link anywhere is a miss: the publish has already
 * committed, so the install declines rather than failing it.
 */
async function planContentInstall({
  workstreamDir,
  collectedByPath,
  publishedByPath,
  paths,
}: {
  workstreamDir: string;
  collectedByPath: ReadonlyMap<string, SoftwareFactoryWorkstreamContentFile>;
  publishedByPath: ReadonlyMap<string, SoftwareFactoryWorkstreamContentFile>;
  paths: string[];
}): Promise<{ steps: ContentInstallStep[]; misses: string[] }> {
  const deletions = new Set(
    paths.filter((relativePath) => !publishedByPath.has(relativePath))
  );
  const steps: ContentInstallStep[] = [];
  const misses: string[] = [];
  const ancestors = new Map<string, Stats | undefined>();
  for (const relativePath of paths) {
    const sent = collectedByPath.get(relativePath);
    const stored = publishedByPath.get(relativePath);
    const absolutePath = resolvePortablePath(workstreamDir, relativePath);
    const segments = relativePath.split('/');
    let blocked = false;
    let absentBeneathFile = false;
    for (let depth = 1; depth < segments.length; depth += 1) {
      const ancestor = segments.slice(0, depth).join('/');
      if (!ancestors.has(ancestor)) {
        ancestors.set(
          ancestor,
          await lstatIfExists(path.join(workstreamDir, ancestor))
        );
      }
      const stat = ancestors.get(ancestor);
      if (stat?.isSymbolicLink()) {
        blocked = true;
        break;
      }
      // A file in an ancestor's place is fine while this plan deletes it, and
      // a path the publish removes is already gone beneath one (an install
      // resumed after it put a file where this path's directory was).
      if (stat && !stat.isDirectory() && !deletions.has(ancestor)) {
        if (stored === undefined) absentBeneathFile = true;
        else blocked = true;
        break;
      }
    }
    if (blocked) {
      misses.push(relativePath);
      continue;
    }
    if (absentBeneathFile) continue;
    const stat = await lstatIfExists(absolutePath);
    let local: LocalFileState | undefined;
    if (stat?.isFile()) {
      local = await readLocalFileState(absolutePath, stat);
    } else if (stat?.isDirectory() && stored === undefined) {
      // A path the publish removes is already absent where a directory
      // stands (an install resumed after it created one in this file's place).
      continue;
    } else if (
      stat !== undefined &&
      !(
        stat.isDirectory() &&
        sent === undefined &&
        (await holdsOnlyPlannedDeletions(
          workstreamDir,
          relativePath,
          deletions
        ))
      )
    ) {
      misses.push(relativePath);
      continue;
    }
    if (holdsFile(local, stored)) continue;
    if (holdsFile(local, sent)) {
      steps.push({ relativePath, absolutePath, collected: sent, file: stored });
    } else {
      misses.push(relativePath);
    }
  }
  return { steps, misses };
}

/**
 * A file an install moved aside: where it went, its path, its stat when the
 * claim checked it, and the inode of the file the install placed there.
 */
type ClaimedFile = {
  aside: string;
  absolutePath: string;
  checked: Stats;
  placedIno?: number;
};

function installConflict(): MetaError {
  return new MetaError(
    'A portable workstream file changed while its publish was being installed; hydrate this workstream again before publishing'
  );
}

/** Links a moved-aside file back, unless a newer write already took its path. */
async function restoreClaimedFile(
  aside: string,
  absolutePath: string
): Promise<void> {
  try {
    await fs.link(aside, absolutePath);
  } catch (error) {
    if (getErrorCode(error) === 'EEXIST') return;
    throw error;
  }
}

/**
 * Whether an interrupted install never replaced `target`: it is absent, and
 * nothing above it inside `workstreamDir` is a file or link. A file there
 * means the install already replaced that directory, so the moved file was
 * meant to go.
 */
async function canRestoreClaimedFile(
  workstreamDir: string,
  target: string
): Promise<boolean> {
  const root = path.resolve(workstreamDir);
  for (
    let current = path.dirname(target);
    current !== root;
    current = path.dirname(current)
  ) {
    const stat = await lstatIfExists(current);
    if (stat && !stat.isDirectory()) return false;
  }
  return (await lstatIfExists(target)) === undefined;
}

async function restoreClaimedTree(
  workstreamDir: string,
  directory: string,
  relativeDirectory: string
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isFileNotFoundError(error)) return;
    throw error;
  }
  for (const entry of entries) {
    const relativePath = path.posix.join(relativeDirectory, entry.name);
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await restoreClaimedTree(workstreamDir, absolutePath, relativePath);
    } else if (entry.isFile()) {
      const target = resolvePortablePath(workstreamDir, relativePath);
      if (await canRestoreClaimedFile(workstreamDir, target)) {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await restoreClaimedFile(absolutePath, target);
      }
    }
  }
}

/**
 * Claims a step's path before it changes, failing the install, which stays
 * pending, when the path no longer holds what the plan checked.
 *
 * A path under its memory writer lock is checked in place: no writer can
 * change it, and it stays readable throughout. Any other path (skills and
 * scripts have no writer lock) is moved aside into `stagingDir` and the moved
 * file is checked: an edit that landed before the move is linked back, and
 * one after it recreates the path, which the caller's no-replace link refuses
 * to overwrite. Returns the moved file, under the staging directory's
 * `claimed/` tree at its own relative path, so an install that stops before
 * replacing it can put it back.
 */
async function claimCollectedPath(
  step: ContentInstallStep,
  stagingDir: string,
  locked: boolean
): Promise<ClaimedFile | undefined> {
  const stat = await lstatIfExists(step.absolutePath);
  if (locked) {
    const local = stat?.isFile()
      ? await readLocalFileState(step.absolutePath, stat)
      : undefined;
    if (stat?.isSymbolicLink() || !holdsFile(local, step.collected)) {
      throw installConflict();
    }
    return undefined;
  }
  if (stat === undefined || stat.isDirectory()) {
    if (step.collected !== undefined) throw installConflict();
    return undefined;
  }
  const aside = path.join(stagingDir, CLAIMED_DIRECTORY, step.relativePath);
  await fs.mkdir(path.dirname(aside), { recursive: true });
  await fs.rename(step.absolutePath, aside);
  const moved = await fs.lstat(aside);
  const local = moved.isFile()
    ? await readLocalFileState(aside, moved)
    : undefined;
  if (moved.isFile() && holdsFile(local, step.collected)) {
    return { aside, absolutePath: step.absolutePath, checked: moved };
  }
  await restoreClaimedFile(aside, step.absolutePath);
  throw installConflict();
}

/**
 * Puts back each file the install moved aside that changed after its check,
 * as a write through a descriptor opened before the move does: at its empty
 * path, or over the copy this install placed there, but never over a newer
 * write or beneath a file that replaced its directory. Returns whether any
 * changed. Runs once per install, before staging is removed, whether the
 * install finished or failed: a file put back changes again by being linked.
 */
async function restoreLateClaimedEdits(
  workstreamDir: string,
  claims: readonly ClaimedFile[],
  stagingDir: string
): Promise<boolean> {
  let edited = false;
  for (const { aside, absolutePath, checked, placedIno } of claims) {
    const current = await fs.lstat(aside);
    if (
      current.size === checked.size &&
      current.mtimeMs === checked.mtimeMs &&
      current.ctimeMs === checked.ctimeMs
    ) {
      continue;
    }
    edited = true;
    if ((await lstatIfExists(absolutePath)) !== undefined) {
      if (placedIno === undefined) continue;
      const displaced = path.join(stagingDir, crypto.randomUUID());
      await fs.rename(absolutePath, displaced);
      if ((await fs.lstat(displaced)).ino !== placedIno) {
        await restoreClaimedFile(displaced, absolutePath);
        continue;
      }
    } else if (!(await canRestoreClaimedFile(workstreamDir, absolutePath))) {
      continue;
    }
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await restoreClaimedFile(aside, absolutePath);
  }
  return edited;
}

/**
 * Puts back every file an interrupted install moved aside and never replaced,
 * so the plan sees each path as that install found it, then removes the
 * leftover staging directories. The caller holds the marker's lock, so no
 * other install's staging directory is live.
 */
async function restoreInterruptedClaims(workstreamDir: string): Promise<void> {
  for (const entry of await fs.readdir(workstreamDir, {
    withFileTypes: true,
  })) {
    if (!entry.isDirectory() || !entry.name.startsWith(STAGING_PREFIX)) {
      continue;
    }
    const stagingDir = path.join(workstreamDir, entry.name);
    await restoreClaimedTree(
      workstreamDir,
      path.join(stagingDir, CLAIMED_DIRECTORY),
      ''
    );
    await fs.rm(stagingDir, { force: true, recursive: true });
  }
}

/** Removes `directory` and its now-empty parents, stopping inside `workstreamDir`. */
async function removeEmptyDirectories(
  workstreamDir: string,
  directory: string
): Promise<void> {
  const root = path.resolve(workstreamDir);
  for (
    let current = directory;
    current !== root && current.startsWith(`${root}${path.sep}`);
    current = path.dirname(current)
  ) {
    try {
      await fs.rmdir(current);
    } catch (error) {
      if (isFileNotFoundError(error)) continue;
      if (getErrorCode(error) === 'ENOTEMPTY') return;
      throw error;
    }
  }
}

/**
 * Removes a directory tree that holds only directories; a file anywhere in
 * it fails the removal (`ENOTEMPTY`) instead of being deleted.
 */
async function removeEmptyTree(directory: string): Promise<void> {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      await removeEmptyTree(path.join(directory, entry.name));
    }
  }
  await fs.rmdir(directory);
}

/**
 * Stages the step's file outside the portable roots, where an interrupted
 * write is never collected, claims the path, then puts the staged file in
 * place: renamed over a locked path, or linked where the claim moved the
 * path aside, without replacing anything that appeared there since.
 */
async function writeContentFile(
  step: ContentInstallStep & { file: SoftwareFactoryWorkstreamContentFile },
  stagingDir: string,
  locked: boolean,
  claims: ClaimedFile[]
): Promise<void> {
  const { absolutePath, file } = step;
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  if ((await lstatIfExists(absolutePath))?.isDirectory()) {
    await removeEmptyTree(absolutePath);
  }
  const mode = file.executable ? 0o755 : 0o644;
  const temporaryPath = path.join(stagingDir, crypto.randomUUID());
  const handle = await fs.open(temporaryPath, 'wx', mode);
  try {
    await handle.writeFile(decodeContent(file));
    await handle.chmod(mode);
  } finally {
    await handle.close();
  }
  const claim = await claimCollectedPath(step, stagingDir, locked);
  if (locked) {
    await fs.rename(temporaryPath, absolutePath);
    return;
  }
  const { ino } = await fs.lstat(temporaryPath);
  try {
    await fs.link(temporaryPath, absolutePath);
  } catch (error) {
    if (getErrorCode(error) === 'EEXIST') throw installConflict();
    if (claim) await restoreClaimedFile(claim.aside, absolutePath);
    throw error;
  }
  if (claim) claims.push({ ...claim, placedIno: ino });
}

/**
 * Creates the missing directories that hold a memory file's lock, one level
 * at a time, so a writer arriving during the install contends for the same
 * lock. Returns `false`, creating nothing more, at a symbolic link or file:
 * the plan then misses or replaces that path, and no lock lands through it.
 */
async function prepareLockDirectory(
  workstreamDir: string,
  relativePath: string
): Promise<boolean> {
  const segments = relativePath.split('/');
  for (let depth = 1; depth < segments.length; depth += 1) {
    const directory = path.join(workstreamDir, ...segments.slice(0, depth));
    let stat = await lstatIfExists(directory);
    if (stat === undefined) {
      await fs.mkdir(directory, { recursive: true });
      // Re-read without following links: one may have appeared meanwhile.
      stat = await lstatIfExists(directory);
    }
    if (!stat?.isDirectory()) return false;
  }
  return true;
}

function hasPublishedAncestor(
  relativePath: string,
  publishedByPath: ReadonlyMap<string, SoftwareFactoryWorkstreamContentFile>
): boolean {
  const segments = relativePath.split('/');
  for (let depth = 1; depth < segments.length; depth += 1) {
    if (publishedByPath.has(segments.slice(0, depth).join('/'))) return true;
  }
  return false;
}

/**
 * Converges the portable roots from `pending.collected` to `pending.files`
 * whole or not at all, holding the writer lock of every memory file it
 * inspects, except one inside a directory a published file replaces, across
 * the check and the changes. Returns the paths holding
 * neither state; when there are any, nothing was changed and the marker is
 * untouched. Otherwise `pending` is recorded in the marker before the first
 * change, so an interrupted install can be finished later, and the marker
 * moves to the published snapshot once every change has landed.
 */
async function convergeContent({
  workstreamDir,
  marker,
  pending,
}: {
  workstreamDir: string;
  marker: WorkstreamContentMarker;
  pending: PendingContentInstall;
}): Promise<string[]> {
  const collectedByPath = new Map(
    pending.collected.map((file) => [file.path, file])
  );
  const publishedByPath = new Map(
    pending.files.map((file) => [file.path, file])
  );
  const paths = changedContentPaths(collectedByPath, publishedByPath);
  const memoryFiles: string[] = [];
  for (const relativePath of paths) {
    if (
      relativePath.startsWith('memory/') &&
      // A lock beside a file in a directory a published file replaces would
      // keep that directory from emptying, so such a file is deleted
      // unlocked; a writer's lock arriving there declines the plan instead.
      !hasPublishedAncestor(relativePath, publishedByPath) &&
      (await prepareLockDirectory(workstreamDir, relativePath))
    ) {
      memoryFiles.push(resolvePortablePath(workstreamDir, relativePath));
    }
  }
  // The marker's lock serializes installs in one directory, which share the
  // pending record, whatever paths they change.
  const locks = [path.join(workstreamDir, PORTABLE_STATE_FILE), ...memoryFiles];
  const lockedPaths = new Set(memoryFiles);
  return await withMemoryWriterLocks(locks, async () => {
    await restoreInterruptedClaims(workstreamDir);
    const { steps, misses } = await planContentInstall({
      workstreamDir,
      collectedByPath,
      publishedByPath,
      paths,
    });
    if (misses.length > 0) return misses;
    if (steps.length > 0) {
      await writeWorkstreamContentMarker(workstreamDir, { ...marker, pending });
      const depth = (step: ContentInstallStep) =>
        step.relativePath.split('/').length;
      const stagingDir = await fs.mkdtemp(
        path.join(workstreamDir, STAGING_PREFIX)
      );
      const claims: ClaimedFile[] = [];
      let lateEditsRestored = false;
      try {
        for (const step of steps
          .filter((candidate) => candidate.file === undefined)
          .sort((left, right) => depth(right) - depth(left))) {
          const locked = lockedPaths.has(step.absolutePath);
          const claim = await claimCollectedPath(step, stagingDir, locked);
          if (claim) claims.push(claim);
          if (locked) await fs.rm(step.absolutePath, { force: true });
          await removeEmptyDirectories(
            workstreamDir,
            path.dirname(step.absolutePath)
          );
        }
        for (const step of steps) {
          if (step.file) {
            await writeContentFile(
              { ...step, file: step.file },
              stagingDir,
              lockedPaths.has(step.absolutePath),
              claims
            );
          }
        }
        lateEditsRestored = true;
        if (await restoreLateClaimedEdits(workstreamDir, claims, stagingDir)) {
          throw installConflict();
        }
      } catch (error) {
        if (!lateEditsRestored) {
          await restoreLateClaimedEdits(workstreamDir, claims, stagingDir);
        }
        throw error;
      } finally {
        await fs.rm(stagingDir, { force: true, recursive: true });
      }
    }
    await writeWorkstreamContentMarker(workstreamDir, {
      generation: pending.generation,
      ...(pending.snapshotToken
        ? { baseFiles: pending.files, snapshotToken: pending.snapshotToken }
        : {}),
    });
    return [];
  });
}

/**
 * After a publish, brings the portable roots from `collected` (what the
 * publish sent) to `published` (what the backend stored), then moves the
 * marker to the published generation. If any file changed between
 * collection and install, nothing is installed and the marker stays on the
 * old base, so the next publish merges that write instead of re-sending a
 * stale copy of the rest.
 */
export async function installPublishedContent({
  workstreamDir,
  collected,
  published,
}: {
  workstreamDir: string;
  collected: SoftwareFactoryWorkstreamContentFile[];
  published: PortableWorkstreamPublishResult;
}): Promise<void> {
  validateWorkstreamContentFiles(published.files);
  const marker = await readWorkstreamContentMarker(workstreamDir);
  const misses = await convergeContent({
    workstreamDir,
    marker,
    pending: {
      collected,
      generation: published.generation,
      files: published.files,
      ...(published.snapshotToken
        ? { snapshotToken: published.snapshotToken }
        : {}),
    },
  });
  if (misses.length > 0) {
    logWarn('Portable workstream files changed during publication', {
      count: misses.length,
    });
  }
}

/**
 * Finishes an install the marker records as interrupted, before the next
 * publish collects. A path already at the published state is done, one still
 * at the state the publish sent is installed, and any other state refuses the
 * publish: the directory no longer matches either side of its last publish.
 */
export async function finishPendingContentInstall(
  workstreamDir: string
): Promise<void> {
  const marker = await readWorkstreamContentMarker(workstreamDir);
  if (!marker.pending) return;
  const misses = await convergeContent({
    workstreamDir,
    marker,
    pending: marker.pending,
  });
  if (misses.length > 0) {
    throw new MetaError(
      'Portable workstream files changed during an interrupted install; hydrate this workstream again before publishing',
      { count: misses.length }
    );
  }
}

export async function getRemoteWorkstreamContent(
  fetch: SfStoreFetch,
  workstreamId: string
): Promise<PortableWorkstreamSnapshot> {
  let response = await fetch(
    `/api/v1/software-factory/workstreams/${encodeURIComponent(workstreamId)}/content`,
    { method: 'GET' }
  );
  for (let attempt = 1; response.status === 409 && attempt < 3; attempt++) {
    response = await fetch(
      `/api/v1/software-factory/workstreams/${encodeURIComponent(workstreamId)}/content`,
      { method: 'GET' }
    );
  }
  if (!response.ok) {
    throw new MetaError('Failed to read portable workstream state', {
      statusCode: response.status,
    });
  }
  const content = SoftwareFactoryWorkstreamContentSchema.parse(
    await response.json()
  );
  const snapshotToken = response.headers.get(
    SOFTWARE_FACTORY_SNAPSHOT_TOKEN_HEADER
  );
  return {
    ...content,
    ...(snapshotToken && isValidSnapshotToken(snapshotToken)
      ? { snapshotToken }
      : {}),
  };
}

export async function publishRemoteWorkstreamContent(
  fetch: SfStoreFetch,
  {
    workstreamId,
    expectedGeneration,
    computerId,
    files,
    baseFiles,
    baseSnapshotToken,
    templateRegeneration,
  }: {
    workstreamId: string;
    expectedGeneration: number;
    computerId: string;
    files: SoftwareFactoryWorkstreamContentFile[];
    baseFiles?: SoftwareFactoryWorkstreamContentFile[];
    baseSnapshotToken?: string;
    /**
     * Declares the publication the output of a creation-template regeneration.
     * The backend then treats the template-authored directories as owned by
     * this publication, and holds its skills to the template's contracts.
     */
    templateRegeneration?: boolean;
  }
): Promise<PortableWorkstreamPublishResult> {
  validateWorkstreamContentFiles(files);
  if (baseFiles) validateWorkstreamContentFiles(baseFiles);
  const response = await fetch(
    `/api/v1/software-factory/workstreams/${encodeURIComponent(workstreamId)}/content`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [SOFTWARE_FACTORY_INSTALLS_PUBLISHED_HEADER]: 'true',
      },
      body: JSON.stringify({
        expectedGeneration,
        computerId,
        files,
        ...(baseFiles ? { baseFiles } : {}),
        ...(baseSnapshotToken ? { baseSnapshotToken } : {}),
        ...(templateRegeneration ? { templateRegeneration } : {}),
      }),
    }
  );
  if (!response.ok) {
    const message =
      (await extractSoftwareFactoryErrorDetail(response)) ??
      'Failed to publish portable workstream state';
    const metadata = { statusCode: response.status };
    // The backend refuses a merged set over a limit. What this publish sent
    // stands in for that set, which also holds other Computers' writes.
    if (response.status === 413) {
      throw new PortableWorkstreamStateTooLargeError(
        message,
        largestPortablePaths(files),
        metadata
      );
    }
    throw new MetaError(message, metadata);
  }
  const result = SoftwareFactoryWorkstreamContentPublishResponseSchema.parse(
    await response.json()
  );
  const snapshot = await getRemoteWorkstreamContent(fetch, workstreamId);
  if (snapshot.generation < result.generation) {
    throw new MetaError(
      'Portable workstream state regressed after publication completed'
    );
  }
  return {
    generation: snapshot.generation,
    fileCount: snapshot.files.length,
    totalBytes: snapshot.files.reduce(
      (total, file) => total + file.sizeBytes,
      0
    ),
    files: snapshot.files,
    ...(snapshot.snapshotToken
      ? { snapshotToken: snapshot.snapshotToken }
      : {}),
  };
}
