import * as fs from 'fs';
import * as path from 'path';

import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { isNotFound } from '@/services/space-sync/api';
import { DocSyncOutcome } from '@/services/space-sync/enums';
import {
  downloadFile,
  ensureDirectory,
  ensurePrivateDirectory,
  isFileMismatch,
  makeWritable,
  permissionBits,
  readJsonFile,
  removeAll,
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emptyResult(): DocCopySyncResult {
  return { updated: [], restored: [], removed: [], skipped: [], locked: false };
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

  constructor(
    readonly spaceId: string,
    private readonly api: SpaceSyncApi,
    root?: string
  ) {
    this.layout = getSpaceLayout(spaceId, root);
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
      return outcome?.value ?? { ...emptyResult(), locked: true };
    });
  }

  private async syncLocked(): Promise<DocCopySyncResult> {
    const result = emptyResult();
    const manifest = (await this.loadManifest()) ?? {
      version: 1,
      documents: {},
    };
    const remote: ContextDocumentMetadata[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.api.listDocuments(cursor);
      remote.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    // Code-unit order, so which case-colliding path wins never depends on
    // the machine's locale.
    remote.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    await ensureDirectory(this.layout.docsDir);
    // Remove obsolete blockers before writes so file/directory transitions
    // converge in one pass. Keep every live remote path, including conflicts.
    const remotePaths = new Set(remote.map((item) => item.path));
    result.removed.push(...(await this.removeStrays(remotePaths)));
    // Paths that differ only by letter case cannot coexist on
    // case-insensitive file systems (macOS, Windows); the first one wins.
    const caseOwners = new Map<string, string>();
    const kept = new Set<string>();
    for (const metadata of remote) {
      const key = metadata.path.toLowerCase();
      const owner = caseOwners.get(key);
      if (owner !== undefined) {
        result.skipped.push({
          path: metadata.path,
          reason: `differs only by letter case from ${owner}`,
        });
        continue;
      }
      caseOwners.set(key, metadata.path);
      try {
        const outcome = await this.syncDocument(metadata, manifest);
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
          manifest.unreadable ??= {};
          manifest.unreadable[metadata.path] = {
            documentId: metadata.id,
            version: metadata.version,
          };
        }
        // One unwritable path (e.g. a document named like an existing
        // directory) must not stop the rest of the copy from syncing. A
        // failed read keeps the previous version rather than dropping it.
        if (manifest.documents[metadata.path]) kept.add(metadata.path);
        result.skipped.push({
          path: metadata.path,
          reason: errorMessage(error),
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
      const item = live.get(docPath);
      if (item?.id !== failed.documentId || item.version !== failed.version) {
        delete manifest.unreadable?.[docPath];
      }
    }
    if (Object.keys(manifest.unreadable ?? {}).length === 0) {
      delete manifest.unreadable;
    }
    result.removed.push(
      ...(await this.removeStrays(new Set(Object.keys(manifest.documents))))
    );
    result.removed.sort();
    await writeJsonFile(this.manifestPath, manifest);
    return result;
  }

  private async removeStrays(kept: ReadonlySet<string>): Promise<string[]> {
    const removed: string[] = [];
    const scan = await scanFiles(this.layout.docsDir);
    const localPaths = new Set(scan.files.map((file) => file.relativePath));
    const caseOwners = new Map(
      Array.from(kept, (docPath) => [docPath.toLowerCase(), docPath])
    );
    for (const stray of scan.symlinks) {
      await fs.promises.rm(this.docFile(stray), { force: true });
      removed.push(stray);
    }
    for (const { relativePath } of scan.files) {
      if (kept.has(relativePath)) continue;
      // Case-insensitive filesystems may retain the old spelling on rename.
      // On case-sensitive filesystems, remove a loser beside the exact winner.
      const owner = caseOwners.get(relativePath.toLowerCase());
      if (owner !== undefined && !localPaths.has(owner)) continue;
      const filePath = this.docFile(relativePath);
      await makeWritable(filePath);
      await fs.promises.rm(filePath, { force: true });
      removed.push(relativePath);
    }
    await pruneEmptyDirectories(this.layout.docsDir);
    return removed;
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
      failed.version === metadata.version
    ) {
      throw new MetaError(
        'The file did not match its recorded size and SHA-256 when downloaded, so it is not downloaded again until the document changes',
        { reason: 'file_mismatch' }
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
   * Writes a text document's body, or an image or PDF's bytes. The bytes are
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
   * Writes a version the caller just published or read into the copy.
   * Does nothing when the copy has not been synced on this machine, already
   * holds this version intact or a newer one, or holds a document whose path
   * differs only by letter case, which sync resolves. Returns true when the
   * copy was updated.
   * `bytes`, the content of an image or PDF the caller just uploaded, saves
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
          if (!manifest) return false;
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
