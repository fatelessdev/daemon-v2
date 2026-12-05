import * as fs from 'fs';
import * as path from 'path';

import {
  ContextPathPortabilityProblem,
  findContextPathPortabilityProblem,
} from '@factory/droid-sdk-core/protocol/context';
import { ContextApiError } from '@factory/droid-sdk-ext/node';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { nextRetryDelay } from '@factory/utils/function';

import { isNotFound } from '@/services/space-sync/api';
import { FILE_RETRY_SCHEDULE } from '@/services/space-sync/constants';
import {
  DocSyncOutcome,
  LocalCopyGap,
  LocalCopyKind,
} from '@/services/space-sync/enums';
import {
  CopyGapTracker,
  downloadFile,
  ensureDirectory,
  errorMessage,
  ensurePrivateDirectory,
  isFileMismatch,
  makeWritable,
  permissionBits,
  readJsonFile,
  removeAll,
  removeTempFiles,
  resolveInside,
  scanFiles,
  sha256,
  withFileLock,
  writeFileAtomic,
  writeJsonFile,
} from '@/services/space-sync/files';
import { getSpaceLayout } from '@/services/space-sync/layout';
import {
  type DocEntry,
  type DocManifest,
  DocManifestSchema,
} from '@/services/space-sync/schema';
import type {
  CopiedDocument,
  CopyGapCounts,
  DocCopySyncResult,
  SpaceLayout,
  SpaceSyncApi,
} from '@/services/space-sync/types';

import type {
  ContextDocument,
  ContextDocumentMetadata,
} from '@factory/droid-sdk-core/protocol/context';

const READ_ONLY_MODE = 0o444;

const DEFAULT_APPLY_LOCK_WAIT_MS = 5_000;

/** An empty document-copy sync result with fresh arrays on each call. */
export function emptyDocCopySyncResult(): DocCopySyncResult {
  return { updated: [], restored: [], removed: [], skipped: [], locked: false };
}

/** Why syncing one document failed: on the server's side, or writing it here. */
function gapOf(error: unknown): LocalCopyGap {
  if (isFileMismatch(error)) return LocalCopyGap.FileMismatch;
  if (
    error instanceof MetaError &&
    error.metadata?.reason === LocalCopyGap.FileRetryPending
  ) {
    return LocalCopyGap.FileRetryPending;
  }
  if (error instanceof ContextApiError) return LocalCopyGap.ReadFailed;
  // File system errors carry an errno code such as EACCES or ENOTDIR.
  return /^E[A-Z]+$/.test(getErrorCode(error) ?? '')
    ? LocalCopyGap.WriteFailed
    : LocalCopyGap.ReadFailed;
}

/**
 * Windows doesn't refuse all of these: Node writes `name:x` to a hidden
 * stream of `name`, and creates names like `CON.md` or `drafts.` that most
 * Windows programs can't open. A name over 255 UTF-8 bytes is left to the
 * write, since NTFS limits names by UTF-16 code units instead.
 */
function windowsCannotStore(docPath: string): boolean {
  if (process.platform !== 'win32') return false;
  const problem = findContextPathPortabilityProblem(docPath);
  return (
    problem !== undefined &&
    problem !== ContextPathPortabilityProblem.NameTooLong
  );
}

/**
 * Lowercased paths that are also folders of other paths, and the paths
 * inside them. Letter case is ignored, as macOS and Windows disks keep
 * `Notes` and `notes/plan.md` in one place.
 */
function fileFolderConflicts(paths: ReadonlySet<string>): Set<string> {
  const lowered = new Set(
    Array.from(paths, (docPath) => docPath.toLowerCase())
  );
  const conflicts = new Set<string>();
  for (const docPath of lowered) {
    for (
      let end = docPath.indexOf('/');
      end !== -1;
      end = docPath.indexOf('/', end + 1)
    ) {
      const folder = docPath.slice(0, end);
      if (lowered.has(folder)) {
        conflicts.add(folder);
        conflicts.add(docPath);
      }
    }
  }
  return conflicts;
}

/** rmdir, never recursive deletion, preserves nonempty conflicting paths. */
async function pruneEmptyDirectories(directory: string): Promise<void> {
  for (const entry of await fs.promises.readdir(directory, {
    withFileTypes: true,
  })) {
    if (!entry.isDirectory()) continue;
    const child = path.join(directory, entry.name);
    await pruneEmptyDirectories(child);
    try {
      await fs.promises.rmdir(child);
    } catch (error) {
      if (
        getErrorCode(error) !== 'ENOTEMPTY' &&
        getErrorCode(error) !== 'EEXIST'
      )
        throw error;
    }
  }
}

/**
 * Read-only local copy of a space's documents, shared by every session on
 * the machine. The server is the only source of truth: sync downloads new
 * and changed documents, rewrites files that were modified locally, and
 * removes files that are not documents. Agents change documents through the
 * context API, and `apply` then writes the published version here so the
 * writer sees it without waiting for the next sync.
 */
export class SpaceDocCopy {
  readonly layout: SpaceLayout;

  private queue: Promise<unknown> = Promise.resolve();

  private readonly gaps: CopyGapTracker;

  constructor(
    readonly spaceId: string,
    private readonly api: SpaceSyncApi,
    root?: string
  ) {
    this.layout = getSpaceLayout(spaceId, root);
    this.gaps = new CopyGapTracker(spaceId, LocalCopyKind.Documents);
  }

  private get manifestPath(): string {
    return path.join(this.layout.syncDir, 'docs.json');
  }

  private get lockPath(): string {
    return path.join(this.layout.syncDir, 'docs.lock');
  }

  docFile(docPath: string): string {
    return resolveInside(this.layout.docsDir, docPath);
  }

  /** Serializes operations on this copy within the process. */
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async loadManifest(): Promise<DocManifest | undefined> {
    return await readJsonFile(this.manifestPath, DocManifestSchema);
  }

  /**
   * Deletes the copy and its manifest under the copy's lock, so no sync in
   * any process writes into it meanwhile. False when another process held
   * the lock for the whole wait.
   */
  async clear(lockWaitMs = 0): Promise<boolean> {
    return await this.enqueue(async () => {
      const outcome = await withFileLock(this.lockPath, lockWaitMs, () =>
        removeAll([this.layout.docsDir, this.manifestPath])
      );
      return outcome !== undefined;
    });
  }

  async sync(lockWaitMs = 0): Promise<DocCopySyncResult> {
    return await this.enqueue(async () => {
      await ensurePrivateDirectory(this.layout.spaceDir);
      const outcome = await withFileLock(this.lockPath, lockWaitMs, () =>
        this.syncLocked()
      );
      return outcome?.value ?? { ...emptyDocCopySyncResult(), locked: true };
    });
  }

  private async syncLocked(): Promise<DocCopySyncResult> {
    const result = emptyDocCopySyncResult();
    const manifest = (await this.loadManifest()) ?? {
      version: 1,
      documents: {},
    };
    const remote: ContextDocumentMetadata[] = [];
    let textOnly = false;
    let omittedItems = 0;
    const omittedPaths = new Set<string>();
    let unnamedOmissions = 0;
    let cursor: string | undefined;
    do {
      const page = await this.api.listDocuments(cursor);
      remote.push(...page.items);
      textOnly ||= page.textOnly === true;
      omittedItems += page.omittedItems ?? 0;
      for (const docPath of page.omittedPaths ?? []) omittedPaths.add(docPath);
      unnamedOmissions +=
        (page.omittedItems ?? 0) - (page.omittedPaths?.length ?? 0);
      cursor = page.nextCursor;
    } while (cursor);
    // Code-unit order, so which case-colliding path wins never depends on
    // the machine's locale.
    remote.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    // An incomplete listing can't say a missing document was deleted: a
    // text-only one never names images and PDFs, and an omitted entry is
    // still that path's document. Their copies stay until a complete listing
    // settles it. Only an omitted entry without a readable path could be
    // any document, so then every unlisted copy stays.
    const remotePaths = new Set(remote.map((item) => item.path));
    const keptUnlisted = Object.entries(manifest.documents)
      .filter(
        ([docPath, entry]) =>
          !remotePaths.has(docPath) &&
          (unnamedOmissions > 0 ||
            omittedPaths.has(docPath) ||
            (textOnly && entry.contentType !== undefined))
      )
      .map(([docPath]) => docPath)
      .sort();
    if (keptUnlisted.length > 0) result.keptUnlisted = keptUnlisted;
    const unlisted = new Set(keptUnlisted);

    await ensureDirectory(this.layout.docsDir);
    // Remove obsolete blockers before writes so file/directory transitions
    // converge in one pass. Keep every live remote path, including conflicts.
    const strays = await this.removeStrays(
      new Set([...remotePaths, ...unlisted])
    );
    result.removed.push(...strays.removed);
    if (strays.temps > 0) result.orphanTempsRemoved = strays.temps;
    // Paths that differ only by letter case cannot coexist on
    // case-insensitive file systems (macOS, Windows); the first one wins,
    // and a kept copy came first.
    const caseOwners = new Map(
      keptUnlisted.map((docPath) => [docPath.toLowerCase(), docPath])
    );
    const kept = new Set(unlisted);
    let conflicts: Set<string> | undefined;
    for (const metadata of remote) {
      if (windowsCannotStore(metadata.path)) {
        result.skipped.push({
          path: metadata.path,
          reason: "Windows can't store this path",
          code: LocalCopyGap.NonPortablePath,
        });
        continue;
      }
      const key = metadata.path.toLowerCase();
      const owner = caseOwners.get(key);
      if (owner !== undefined) {
        result.skipped.push({
          path: metadata.path,
          reason: `differs only by letter case from ${owner}`,
          code: LocalCopyGap.CaseCollision,
        });
        continue;
      }
      caseOwners.set(key, metadata.path);
      try {
        const outcome = await this.syncDocument(metadata, manifest);
        if (outcome !== DocSyncOutcome.Unchanged) {
          delete manifest.unreadable?.[metadata.path];
        }
        if (outcome === DocSyncOutcome.Updated) {
          result.updated.push({
            path: metadata.path,
            version: manifest.documents[metadata.path]?.version ?? '',
          });
        } else if (outcome === DocSyncOutcome.Restored) {
          result.restored.push(metadata.path);
        }
        if (outcome !== DocSyncOutcome.Gone) kept.add(metadata.path);
      } catch (error) {
        if (isFileMismatch(error)) {
          const previous = manifest.unreadable?.[metadata.path];
          const attempts =
            previous?.documentId === metadata.id &&
            previous.version === metadata.version
              ? (previous.attempts ?? 1) + 1
              : 1;
          manifest.unreadable ??= {};
          manifest.unreadable[metadata.path] = {
            documentId: metadata.id,
            version: metadata.version,
            attempts,
            // The schedule counts retries from zero, so the first failed
            // download (`attempts` 1) waits its base delay.
            retryAt:
              Date.now() +
              (nextRetryDelay(FILE_RETRY_SCHEDULE, error, attempts - 1) ??
                FILE_RETRY_SCHEDULE.maxDelay),
          };
        }
        // One unwritable path (e.g. a document named like an existing
        // directory) must not stop the rest of the copy from syncing. A
        // failed read keeps the previous version rather than dropping it.
        if (manifest.documents[metadata.path]) kept.add(metadata.path);
        let code = gapOf(error);
        if (code === LocalCopyGap.WriteFailed) {
          conflicts ??= fileFolderConflicts(remotePaths);
          if (conflicts.has(metadata.path.toLowerCase())) {
            code = LocalCopyGap.PathConflict;
          }
        }
        result.skipped.push({
          path: metadata.path,
          reason: errorMessage(error),
          code,
        });
      }
    }

    // Files of dropped entries are removed with the other strays below.
    for (const docPath of Object.keys(manifest.documents)) {
      if (!kept.has(docPath)) delete manifest.documents[docPath];
    }
    // A failed version is forgotten once the space holds a different one.
    const live = new Map(remote.map((item) => [item.path, item]));
    for (const [docPath, failed] of Object.entries(manifest.unreadable ?? {})) {
      if (unlisted.has(docPath)) continue;
      const item = live.get(docPath);
      if (item?.id !== failed.documentId || item.version !== failed.version) {
        delete manifest.unreadable?.[docPath];
      }
    }
    if (Object.keys(manifest.unreadable ?? {}).length === 0) {
      delete manifest.unreadable;
    }
    const finalStrays = await this.removeStrays(
      new Set(Object.keys(manifest.documents))
    );
    result.removed.push(...finalStrays.removed);
    result.removed.sort();
    await writeJsonFile(this.manifestPath, manifest);
    this.reportGaps(result, { textOnly, omittedItems });
    return result;
  }

  /** Logs the pass's gaps, by count only, when they changed since the last pass logged. */
  private reportGaps(
    result: DocCopySyncResult,
    listing: { textOnly: boolean; omittedItems: number }
  ): void {
    const counts: CopyGapCounts = {};
    for (const { code } of result.skipped)
      counts[code] = (counts[code] ?? 0) + 1;
    if (listing.textOnly) counts[LocalCopyGap.TextOnlyListing] = 1;
    if (listing.omittedItems > 0) {
      counts[LocalCopyGap.OmittedListingEntries] = listing.omittedItems;
    }
    if (result.keptUnlisted) {
      counts[LocalCopyGap.KeptUnlisted] = result.keptUnlisted.length;
    }
    this.gaps.report(counts, result.skipped.length);
  }

  /** Removes local files that aren't kept documents, and leftover temp files; returns what it removed. */
  private async removeStrays(
    kept: ReadonlySet<string>
  ): Promise<{ removed: string[]; temps: number }> {
    const removed: string[] = [];
    const scan = await scanFiles(this.layout.docsDir);
    const localPaths = new Set([
      ...scan.files.map((file) => file.relativePath),
      ...scan.temps,
    ]);
    const caseOwners = new Map(
      Array.from(kept, (docPath) => [docPath.toLowerCase(), docPath])
    );
    // Case-insensitive filesystems may retain the old spelling on rename,
    // such as a directory's, so a path that differs only by case from a kept
    // one is that document while the kept spelling is absent. On
    // case-sensitive filesystems, remove a loser beside the exact winner.
    const isKept = (relativePath: string): boolean => {
      if (kept.has(relativePath)) return true;
      const owner = caseOwners.get(relativePath.toLowerCase());
      return owner !== undefined && !localPaths.has(owner);
    };
    // A document may be named like a temp file; only unkept ones are leftovers.
    const temps = await removeTempFiles(
      this.spaceId,
      scan.temps
        .filter((temp) => !isKept(temp))
        .map((temp) => this.docFile(temp))
    );
    for (const stray of scan.symlinks) {
      await fs.promises.rm(this.docFile(stray), { force: true });
      removed.push(stray);
    }
    for (const { relativePath } of scan.files) {
      if (isKept(relativePath)) continue;
      const filePath = this.docFile(relativePath);
      await makeWritable(filePath);
      await fs.promises.rm(filePath, { force: true });
      removed.push(relativePath);
    }
    await pruneEmptyDirectories(this.layout.docsDir);
    return { removed, temps };
  }

  private async prepareParents(docPath: string): Promise<void> {
    const filePath = this.docFile(docPath);
    await ensureDirectory(this.layout.docsDir);
    const relative = path.relative(this.layout.docsDir, path.dirname(filePath));
    let directory = this.layout.docsDir;
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      directory = path.join(directory, segment);
      await ensureDirectory(directory);
    }
  }

  private async syncDocument(
    metadata: ContextDocumentMetadata,
    manifest: DocManifest
  ): Promise<DocSyncOutcome> {
    const entry = manifest.documents[metadata.path];
    const current =
      entry !== undefined &&
      entry.documentId === metadata.id &&
      entry.version === metadata.version;
    if (current && (await this.isIntact(metadata.path, entry))) {
      return DocSyncOutcome.Unchanged;
    }
    const failed = manifest.unreadable?.[metadata.path];
    if (
      failed?.documentId === metadata.id &&
      failed.version === metadata.version &&
      failed.retryAt !== undefined &&
      Date.now() < failed.retryAt
    ) {
      throw new MetaError(
        'The file did not match its recorded size and SHA-256 when downloaded, so it is downloaded again later',
        { reason: LocalCopyGap.FileRetryPending }
      );
    }
    let document: ContextDocument;
    try {
      document = await this.api.getDocument(metadata.id);
    } catch (error) {
      // Deleted between the listing and this read.
      if (isNotFound(error)) return DocSyncOutcome.Gone;
      throw error;
    }
    manifest.documents[metadata.path] = await this.writeDocument(document);
    return current ? DocSyncOutcome.Restored : DocSyncOutcome.Updated;
  }

  /**
   * True when the file still holds the entry's content. A file whose content
   * is right but whose metadata changed (e.g. `chmod`) is repaired in place.
   */
  private async isIntact(docPath: string, entry: DocEntry): Promise<boolean> {
    await this.prepareParents(docPath);
    const filePath = this.docFile(docPath);
    let stats: fs.Stats;
    try {
      stats = await fs.promises.lstat(filePath);
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') return false;
      throw error;
    }
    if (!stats.isFile()) return false;
    const readOnly = permissionBits(stats.mode) === READ_ONLY_MODE;
    if (
      readOnly &&
      stats.size === entry.size &&
      stats.mtimeMs === entry.mtimeMs
    ) {
      return true;
    }
    if (sha256(await fs.promises.readFile(filePath)) !== entry.hash) {
      return false;
    }
    if (!readOnly) await fs.promises.chmod(filePath, READ_ONLY_MODE);
    const repaired = await fs.promises.stat(filePath);
    entry.size = repaired.size;
    entry.mtimeMs = repaired.mtimeMs;
    return true;
  }

  /**
   * Writes a text document's body, or an image, PDF or ZIP's bytes. The bytes are
   * downloaded unless the caller already has them; either way the file is
   * only replaced once they are complete.
   */
  private async writeDocument(
    document: ContextDocument,
    bytes?: Buffer
  ): Promise<DocEntry> {
    const { file } = document;
    let content: string | Buffer = document.body;
    if (file) {
      content =
        bytes && sha256(bytes) === file.sha256
          ? bytes
          : await downloadFile(this.api, file);
    }
    await this.prepareParents(document.path);
    const filePath = this.docFile(document.path);
    const existing = await fs.promises
      .lstat(filePath)
      .catch((error: unknown) => {
        if (getErrorCode(error) !== 'ENOENT') throw error;
        return undefined;
      });
    if (existing?.isSymbolicLink()) await fs.promises.rm(filePath);
    if (existing?.isDirectory()) {
      await pruneEmptyDirectories(filePath);
      await fs.promises.rmdir(filePath);
    }
    await writeFileAtomic(filePath, content, READ_ONLY_MODE);
    const stats = await fs.promises.stat(filePath);
    return {
      documentId: document.id,
      version: document.version,
      hash: sha256(content),
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      ...(file ? { contentType: file.contentType } : {}),
    };
  }

  /** Whether this machine has synced the copy at least once. */
  async isSynced(): Promise<boolean> {
    return (await this.loadManifest()) !== undefined;
  }

  /**
   * The document at `docPath` as the copy holds it, or `undefined` when the
   * copy does not have it or its file no longer matches what sync wrote.
   */
  async read(docPath: string): Promise<CopiedDocument | undefined> {
    const entry = (await this.loadManifest())?.documents[docPath];
    if (!entry) return undefined;
    const filePath = this.docFile(docPath);
    let bytes: Buffer;
    try {
      bytes = await fs.promises.readFile(filePath);
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
    if (sha256(bytes) !== entry.hash) return undefined;
    return {
      documentId: entry.documentId,
      version: entry.version,
      body: entry.contentType ? '' : bytes.toString('utf-8'),
      filePath,
      hash: entry.hash,
      ...(entry.contentType ? { contentType: entry.contentType } : {}),
    };
  }

  /**
   * Why this machine's copy can never hold a document at `docPath`, so
   * neither `apply` nor a later sync writes it; undefined when they can.
   */
  unstorableReason(docPath: string): string | undefined {
    return windowsCannotStore(docPath)
      ? 'Windows cannot store this path'
      : undefined;
  }

  /**
   * Writes a version the caller just published or read into the copy.
   * Does nothing when the copy has not been synced on this machine, already
   * holds this version intact or a newer one, holds a document whose path
   * differs only by letter case, which sync resolves, or can't store the
   * path on this platform. Returns true when the copy was updated.
   * `bytes`, the content of an image, PDF or ZIP the caller just uploaded, saves
   * downloading it again.
   */
  async apply(
    document: ContextDocument,
    {
      bytes,
      lockWaitMs = DEFAULT_APPLY_LOCK_WAIT_MS,
    }: { bytes?: Buffer; lockWaitMs?: number } = {}
  ): Promise<boolean> {
    return await this.enqueue(async () => {
      await ensurePrivateDirectory(this.layout.spaceDir);
      const outcome = await withFileLock(
        this.lockPath,
        lockWaitMs,
        async () => {
          const manifest = await this.loadManifest();
          if (!manifest || windowsCannotStore(document.path)) return false;
          const key = document.path.toLowerCase();
          const caseClash = Object.keys(manifest.documents).some(
            (docPath) =>
              docPath !== document.path && docPath.toLowerCase() === key
          );
          if (caseClash) return false;
          const entry = manifest.documents[document.path];
          if (
            entry?.documentId === document.id &&
            BigInt(entry.version) >= BigInt(document.version) &&
            // The same version is written again when its file changed locally.
            (entry.version !== document.version ||
              (await this.isIntact(document.path, entry)))
          ) {
            return false;
          }
          manifest.documents[document.path] = await this.writeDocument(
            document,
            bytes
          );
          delete manifest.unreadable?.[document.path];
          await writeJsonFile(this.manifestPath, manifest);
          return true;
        }
      );
      return outcome?.value ?? false;
    });
  }
}
