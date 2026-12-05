import { randomUUID } from 'crypto';
import * as path from 'path';

import shellQuote from 'shell-quote';

import {
  CONTEXT_FILE_EXTENSIONS,
  contextFilePathMatchesType,
} from '@factory/droid-sdk-core/protocol/context';
import { ContextApiError } from '@factory/droid-sdk-ext/node';
import { logWarn } from '@factory/logging';

import {
  hasErrorCode,
  isDefiniteRejection,
  isNotFound,
  runWrite,
} from '@/services/space-sync/api';
import { SharedDocWriteError } from '@/services/space-sync/errors';
import {
  discardFile,
  errorMessage,
  uploadFile,
  ensurePrivateDirectory,
  resolveInside,
  sha256,
  writeFileAtomic,
} from '@/services/space-sync/files';
import type { SpaceDocCopy } from '@/services/space-sync/SpaceDocCopy';
import type {
  BinaryContent,
  CopiedDocument,
  SharedDocWriteResult,
  SpaceSyncApi,
} from '@/services/space-sync/types';

import type {
  ContextDocument,
  ContextDocumentMetadata,
} from '@factory/droid-sdk-core/protocol/context';

/** How many newer versions an edit is re-applied onto before giving up. */
const MAX_EDIT_ATTEMPTS = 3;

interface DocEditContext {
  api: SpaceSyncApi;
  copy: SpaceDocCopy;
}

interface BaseDocument {
  documentId: string;
  version: string;
  body: string;
  /** Set for an image, PDF or ZIP, which has no text to edit. */
  contentType?: string;
}

function toBase(document: ContextDocument): BaseDocument {
  return {
    documentId: document.id,
    version: document.version,
    body: document.body,
    ...(document.file ? { contentType: document.file.contentType } : {}),
  };
}

function countOccurrences(body: string, text: string): number {
  let count = 0;
  for (
    let index = body.indexOf(text);
    index !== -1;
    index = body.indexOf(text, index + text.length)
  ) {
    count++;
  }
  return count;
}

/**
 * Replaces `oldText` in `body`. Without `replaceAll`, `oldText` must occur
 * exactly once so the edit lands where the caller meant it to.
 */
export function replaceText(
  body: string,
  oldText: string,
  newText: string,
  replaceAll = false
): { body: string } | { matches: number } {
  const matches = countOccurrences(body, oldText);
  if (matches === 0 || (matches > 1 && !replaceAll)) return { matches };
  return {
    body: replaceAll
      ? body.split(oldText).join(newText)
      : body.replace(oldText, () => newText),
  };
}

async function localCopyPath(
  copy: SpaceDocCopy,
  docPath: string
): Promise<string | undefined> {
  return (await copy.read(docPath))?.filePath;
}

const REREAD_FOR_REPLACEMENT =
  'Read the document with droid space doc get <spaceId> --path <path>, merge your changes into that body, and write again with --document-id and --expected-version set to the id and version of that read.';
const REREAD_FOR_MERGE =
  'read it with droid space doc get <spaceId> --path <path>, merge your content into that body, and run doc write with --document-id and --expected-version set to the id and version of that read.';

/**
 * The command that reads a document's published version. It ends the
 * message it is in, with no punctuation after it, so it runs as printed.
 */
function docGetCommand(spaceId: string, docPath: string): string {
  return `droid space doc get ${shellQuote.quote([spaceId])} --path ${shellQuote.quote([docPath])}`;
}

type CopyState = Pick<
  SharedDocWriteResult,
  'localCopyPath' | 'localCopyStale' | 'localCopyError'
>;

/**
 * Where the local copy of a just-published document is, and whether it still
 * holds an older version: applying waits a bounded time for a concurrent
 * sync, which may still hold the copy's lock; `refreshError` says why
 * applying failed; and a copy that can never hold the path says why. The
 * outcome is settled, so failing to inspect the copy is reported the same way
 * rather than thrown.
 */
async function copyState(
  copy: SpaceDocCopy,
  published: Pick<ContextDocumentMetadata, 'id' | 'path' | 'version' | 'file'>,
  refreshError?: string
): Promise<CopyState> {
  const stale = (cause: {
    refreshError?: string;
    unstorable?: string;
  }): CopyState => {
    const { refreshError: failed, unstorable } = cause;
    if (failed === undefined && unstorable === undefined) {
      return { localCopyStale: true };
    }
    const why =
      unstorable === undefined
        ? `This machine's copy was not updated (${failed})`
        : `This machine's copy can't hold this path (${unstorable}), and a later sync won't bring it here either`;
    // `doc get` refreshes an image's copy the same way, so it can't help.
    return {
      localCopyStale: true,
      localCopyError: published.file
        ? `${why}, so the published file is not on this machine.`
        : `${why}. To read this version, run: ${docGetCommand(copy.spaceId, published.path)}`,
    };
  };
  let copied: CopiedDocument | undefined;
  try {
    copied = await copy.read(published.path);
    if (!copied) {
      if (!(await copy.isSynced())) return {};
      return refreshError === undefined
        ? stale({ unstorable: copy.unstorableReason(published.path) })
        : stale({ refreshError });
    }
  } catch (error) {
    return stale({ refreshError: errorMessage(error) });
  }
  const current =
    copied.documentId === published.id &&
    BigInt(copied.version) >= BigInt(published.version);
  return current
    ? { localCopyPath: copied.filePath }
    : { localCopyPath: copied.filePath, ...stale({ refreshError }) };
}

/**
 * How a rejected edit tells the caller to read the version it lost to: the
 * copy's file only when the copy holds that version, and `doc get` with why
 * the copy is behind otherwise.
 */
async function latestVersionHint(
  copy: SpaceDocCopy,
  latest: Pick<ContextDocumentMetadata, 'id' | 'path' | 'version'>,
  refreshError: string | undefined
): Promise<{ hint: string; state: CopyState }> {
  const state = await copyState(copy, latest, refreshError);
  if (state.localCopyPath !== undefined && !state.localCopyStale) {
    return {
      hint: `Read the latest version at ${state.localCopyPath}, then redo your edit on top of it.`,
      state,
    };
  }
  return {
    hint: `Redo your edit on top of the latest version. ${state.localCopyError ?? `To read it, run: ${docGetCommand(copy.spaceId, latest.path)}`}`,
    state,
  };
}

/**
 * Keeps content the server did not accept so no work is lost. The Read tool
 * picks image and PDF handling by the last extension, so a saved file keeps
 * its extension last, and saved text never ends in one, even when the
 * document became an image.
 */
async function saveRejected(
  copy: SpaceDocCopy,
  docPath: string,
  body: string | Uint8Array
): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const extension = typeof body === 'string' ? '' : path.posix.extname(docPath);
  const stem = docPath.slice(0, docPath.length - extension.length);
  const savedPath = resolveInside(
    copy.layout.rejectedDir,
    `${stem}.${stamp}-${randomUUID().slice(0, 8)}${extension}`
  );
  await ensurePrivateDirectory(copy.layout.spaceDir);
  await writeFileAtomic(savedPath, body);
  return savedPath;
}

async function readLatest(
  api: SpaceSyncApi,
  documentId: string
): Promise<ContextDocument | undefined> {
  try {
    return await api.getDocument(documentId);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/**
 * Brings the copy up to a version the server already holds. The outcome is
 * settled by then, so a failed refresh, such as a failed image download or a
 * path the disk can't hold, is left for the next sync and returned for the
 * result instead of failing the command.
 */
async function refreshCopy(
  copy: SpaceDocCopy,
  document: ContextDocument,
  options?: { bytes?: Buffer }
): Promise<string | undefined> {
  try {
    await copy.apply(document, options);
    return undefined;
  } catch (error) {
    // A file system error's message names the document's path.
    logWarn('[SpaceSync] Failed to refresh a copied document', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return errorMessage(error);
  }
}

async function fetchLatestByPath(
  { api, copy }: DocEditContext,
  docPath: string
): Promise<{ base: BaseDocument; refreshError?: string } | undefined> {
  try {
    const document = await api.getDocumentByPath(docPath);
    // An image, PDF or ZIP cannot be edited as text, so its file is not downloaded.
    const refreshError = document.file
      ? undefined
      : await refreshCopy(copy, document);
    return { base: toBase(document), refreshError };
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/**
 * The context API answers 404 both for a missing document and for a space
 * that is gone or no longer readable, so a missing document is confirmed
 * against the space before the caller is told to create it.
 */
async function documentNotFoundError(
  { api, copy }: DocEditContext,
  docPath: string
): Promise<SharedDocWriteError> {
  try {
    await api.getSpace();
  } catch (error) {
    if (!isNotFound(error)) throw error;
    return new SharedDocWriteError(
      `Space ${copy.spaceId} was not found, or you no longer have access to it, so nothing was published. Check the space ID; droid space list shows the spaces you can use.`,
      { reason: 'space_not_found', path: docPath }
    );
  }
  return new SharedDocWriteError(
    `No document exists at ${docPath}. Create it with droid space doc write.`,
    { reason: 'document_not_found', path: docPath }
  );
}

async function deletedError(
  context: DocEditContext,
  docPath: string,
  attemptedBody: string | Uint8Array
): Promise<SharedDocWriteError> {
  const savedEditPath = await saveRejected(
    context.copy,
    docPath,
    attemptedBody
  );
  return new SharedDocWriteError(
    `The document your change was based on was deleted from ${docPath}, so your change was not published. It was saved to ${savedEditPath}. A different document may now exist at that path: read it with droid space doc get <spaceId> --path ${docPath} before deciding whether to write again.`,
    { reason: 'deleted_remotely', path: docPath, savedEditPath }
  );
}

function binaryDocumentError(
  docPath: string,
  base: BaseDocument,
  savedEditPath?: string
): SharedDocWriteError {
  return new SharedDocWriteError(
    `${docPath} is a binary file (${base.contentType}), and doc edit only replaces text, so nothing was published.${savedEditPath ? ` Your edited text was saved to ${savedEditPath}.` : ''} To replace the file, run droid space doc write <spaceId> ${docPath} --document-id ${base.documentId} --expected-version ${base.version} --file <file>.`,
    {
      reason: 'binary_document',
      path: docPath,
      documentId: base.documentId,
      version: base.version,
      savedEditPath,
    }
  );
}

/**
 * Replaces text in a shared document, starting from the version the local
 * copy currently holds. When other agents published first,
 * the replacement is re-applied to their version as long as `oldText` still
 * matches there; otherwise the edit is saved aside and rejected.
 */
export async function editSharedDocument(
  context: DocEditContext,
  params: {
    path: string;
    oldText: string;
    newText: string;
    replaceAll?: boolean;
  }
): Promise<SharedDocWriteResult> {
  const { api, copy } = context;
  const docPath = params.path;
  let base: BaseDocument | undefined = await copy.read(docPath);
  let refreshError: string | undefined;
  // The copy can lag the server; confirm a miss against the latest version
  // before rejecting an edit that may apply there.
  if (
    !base ||
    'matches' in
      replaceText(base.body, params.oldText, params.newText, params.replaceAll)
  ) {
    const latest = await fetchLatestByPath(context, docPath);
    base = latest?.base;
    refreshError = latest?.refreshError;
  }
  if (!base) throw await documentNotFoundError(context, docPath);
  if (base.contentType) throw binaryDocumentError(docPath, base);
  const readVersion = base.version;
  let intended: string | undefined;
  for (let attempt = 0; attempt < MAX_EDIT_ATTEMPTS; attempt++) {
    const replaced = replaceText(
      base.body,
      params.oldText,
      params.newText,
      params.replaceAll
    );
    if ('matches' in replaced) {
      const latest = await latestVersionHint(
        copy,
        { id: base.documentId, path: docPath, version: base.version },
        refreshError
      );
      if (intended === undefined) {
        throw new SharedDocWriteError(
          replaced.matches === 0
            ? `The text to replace was not found in ${docPath} (version ${base.version}).`
            : `The text to replace occurs ${replaced.matches} times in ${docPath}; include more surrounding text, or pass --replace-all.`,
          {
            reason:
              replaced.matches === 0
                ? 'old_text_not_found'
                : 'old_text_ambiguous',
            path: docPath,
            version: base.version,
            ...latest.state,
          }
        );
      }
      const savedEditPath = await saveRejected(copy, docPath, intended);
      throw new SharedDocWriteError(
        `${docPath} changed from version ${readVersion} to ${base.version} while you worked, and your edit no longer applies to it. Nothing was published. Your intended version was saved to ${savedEditPath}. ${latest.hint}`,
        {
          reason: 'revision_conflict',
          path: docPath,
          documentId: base.documentId,
          baseVersion: readVersion,
          currentVersion: base.version,
          savedEditPath,
          ...latest.state,
        }
      );
    }
    intended ??= replaced.body;
    if (replaced.body === base.body) {
      return {
        path: docPath,
        documentId: base.documentId,
        version: base.version,
        previousVersion: base.version,
        created: false,
        changed: false,
        ...(await copyState(
          copy,
          { id: base.documentId, path: docPath, version: base.version },
          refreshError
        )),
      };
    }
    try {
      const target = base;
      const updated = await runWrite('reread', () =>
        api.updateDocument(target.documentId, target.version, replaced.body)
      );
      refreshError = await refreshCopy(copy, {
        ...updated,
        body: replaced.body,
      });
      return {
        path: docPath,
        documentId: updated.id,
        version: updated.version,
        previousVersion: base.version,
        created: false,
        changed: true,
        ...(base.version !== readVersion ? { rebasedFrom: readVersion } : {}),
        ...(await copyState(copy, updated, refreshError)),
      };
    } catch (error) {
      if (isNotFound(error)) {
        throw await deletedError(context, docPath, intended);
      }
      if (!hasErrorCode(error, 'revision_conflict')) throw error;
      const latest = await readLatest(api, base.documentId);
      if (!latest) throw await deletedError(context, docPath, intended);
      base = toBase(latest);
      if (base.contentType) {
        // Refreshing the copy downloads the file, which can fail, so the edit is saved first.
        const savedEditPath = await saveRejected(copy, docPath, intended);
        await refreshCopy(copy, latest);
        throw binaryDocumentError(docPath, base, savedEditPath);
      }
      refreshError = await refreshCopy(copy, latest);
    }
  }
  const savedEditPath = await saveRejected(copy, docPath, intended ?? '');
  throw new SharedDocWriteError(
    `${docPath} kept changing while your edit was applied, so it was not published. Your intended version was saved to ${savedEditPath}. Read the latest version and try again.`,
    {
      reason: 'revision_conflict',
      path: docPath,
      documentId: base.documentId,
      baseVersion: readVersion,
      currentVersion: base.version,
      savedEditPath,
    }
  );
}

/** How one kind of content is compared, published, and saved aside. */
interface PublishedContent {
  /** Whether a server document already holds exactly this content. */
  matches(document: ContextDocument): boolean;
  /** Whether the local copy already holds exactly this content. */
  matchesCopy(copied: CopiedDocument): boolean;
  create(api: SpaceSyncApi, docPath: string): Promise<ContextDocument>;
  replace(
    api: SpaceSyncApi,
    documentId: string,
    expectedVersion: string
  ): Promise<ContextDocument>;
  /** Refreshes the copy; returns why that failed, if it did. */
  apply(
    copy: SpaceDocCopy,
    document: ContextDocument
  ): Promise<string | undefined>;
  /** What is saved aside when the server does not accept the content. */
  saved: string | Uint8Array;
  /** Set when publishing first uploads the content. */
  uploads?: true;
}

function textContent(body: string): PublishedContent {
  return {
    matches: (document) => !document.file && document.body === body,
    matchesCopy: (copied) => !copied.contentType && copied.body === body,
    create: async (api, docPath) => ({
      ...(await runWrite('reread', () => api.createDocument(docPath, body))),
      body,
    }),
    replace: async (api, documentId, expectedVersion) => ({
      ...(await runWrite('reread', () =>
        api.updateDocument(documentId, expectedVersion, body)
      )),
      body,
    }),
    apply: async (copy, document) => refreshCopy(copy, document),
    saved: body,
  };
}

/**
 * An upload failure says nothing about the document, so it must not reach
 * the 404 and conflict handling of the document write.
 */
async function uploadForWrite(
  api: SpaceSyncApi,
  content: BinaryContent & { sha256: string },
  docPath: string
): Promise<string> {
  try {
    return await uploadFile(api, content);
  } catch (error) {
    // A server older than this client names only the types it knows.
    if (hasErrorCode(error, 'unsupported_content_type')) {
      throw new SharedDocWriteError(
        `This shared folder's server does not take ${content.contentType} files yet, so ${docPath} was not published.`,
        { reason: 'unsupported_content_type', path: docPath }
      );
    }
    throw new SharedDocWriteError(
      `The file for ${docPath} was not uploaded, so nothing was published: ${errorMessage(error)}`,
      {
        reason:
          error instanceof ContextApiError && error.code
            ? error.code
            : 'upload_failed',
        path: docPath,
      }
    );
  }
}

function binaryContent(
  content: BinaryContent,
  documentPath: string
): PublishedContent {
  const digest = sha256(content.bytes);
  const commit = async (
    api: SpaceSyncApi,
    write: (fileId: string) => Promise<ContextDocumentMetadata>
  ): Promise<ContextDocument> => {
    const fileId = await uploadForWrite(
      api,
      { ...content, sha256: digest },
      documentPath
    );
    try {
      return { ...(await runWrite('reread', () => write(fileId))), body: '' };
    } catch (error) {
      // A write with an unknown outcome may have committed the file.
      if (isDefiniteRejection(error)) await discardFile(api, fileId);
      throw error;
    }
  };
  return {
    matches: (document) => document.file?.sha256 === digest,
    matchesCopy: (copied) => !!copied.contentType && copied.hash === digest,
    create: async (api, docPath) =>
      commit(api, (fileId) => api.createBinaryDocument(docPath, fileId)),
    replace: async (api, documentId, expectedVersion) =>
      commit(api, (fileId) =>
        api.replaceWithFile(documentId, expectedVersion, fileId)
      ),
    apply: async (copy, document) =>
      refreshCopy(copy, document, { bytes: content.bytes }),
    saved: content.bytes,
    uploads: true,
  };
}

interface WriteParams {
  path: string;
  expected?: { documentId: string; version: string };
}

async function unchangedResult(
  copy: SpaceDocCopy,
  content: PublishedContent,
  docPath: string,
  document: ContextDocument,
  previousVersion?: string
): Promise<SharedDocWriteResult> {
  const refreshError = await content.apply(copy, document);
  return {
    path: docPath,
    documentId: document.id,
    version: document.version,
    ...(previousVersion ? { previousVersion } : {}),
    created: false,
    changed: false,
    ...(await copyState(copy, document, refreshError)),
  };
}

/** Saves content that a newer version made stale, then refreshes the copy. */
async function staleContentError(
  copy: SpaceDocCopy,
  docPath: string,
  base: { documentId: string; version: string },
  latest: ContextDocument,
  saved: string | Uint8Array
): Promise<SharedDocWriteError> {
  // Refreshing the copy can download a file, which can fail, so the content is saved first.
  const savedEditPath = await saveRejected(copy, docPath, saved);
  const refreshError = await refreshCopy(copy, latest);
  return new SharedDocWriteError(
    `${docPath} changed from version ${base.version} to ${latest.version} after the version your content is based on. Publishing it would discard those changes, so it was not published. Your content was saved to ${savedEditPath}. ${REREAD_FOR_REPLACEMENT}`,
    {
      reason: 'revision_conflict',
      path: docPath,
      documentId: base.documentId,
      baseVersion: base.version,
      currentVersion: latest.version,
      savedEditPath,
      ...(await copyState(copy, latest, refreshError)),
    }
  );
}

async function writeContent(
  context: DocEditContext,
  params: WriteParams,
  content: PublishedContent
): Promise<SharedDocWriteResult> {
  const { api, copy } = context;
  const docPath = params.path;
  const copied = await copy.read(docPath);
  const base = params.expected;

  if (!base) {
    const readExisting = async (): Promise<ContextDocument | undefined> => {
      try {
        return await api.getDocumentByPath(docPath);
      } catch (error) {
        if (!isNotFound(error)) throw error;
        return undefined;
      }
    };
    // An upload costs quota and transfer, and a taken path refuses it anyway.
    let existing = content.uploads ? await readExisting() : undefined;
    if (!existing) {
      try {
        const created = await content.create(api, docPath);
        const refreshError = await content.apply(copy, created);
        return {
          path: docPath,
          documentId: created.id,
          version: created.version,
          created: true,
          changed: true,
          ...(await copyState(copy, created, refreshError)),
        };
      } catch (error) {
        if (!hasErrorCode(error, 'path_exists')) throw error;
      }
      existing = await readExisting();
    }
    if (existing && content.matches(existing)) {
      return await unchangedResult(copy, content, docPath, existing);
    }
    // Refreshing the copy can download a file, which can fail, so the content is saved first.
    const savedEditPath = await saveRejected(copy, docPath, content.saved);
    const state = existing
      ? await copyState(copy, existing, await refreshCopy(copy, existing))
      : { localCopyPath: await localCopyPath(copy, docPath) };
    throw new SharedDocWriteError(
      `A document already exists at ${docPath}${existing ? ` (version ${existing.version})` : ''}, so yours was not published. Without --document-id and --expected-version, doc write only creates documents. Your content was saved to ${savedEditPath}. Use droid space doc edit, or ${REREAD_FOR_MERGE}`,
      {
        reason: 'path_exists',
        path: docPath,
        documentId: existing?.id,
        currentVersion: existing?.version,
        savedEditPath,
        ...state,
      }
    );
  }

  // The copy shows what the caller's version holds only when it holds that
  // document at that version; otherwise the document is read. The ID pins the
  // document the caller read; never write one that a recreation or a wrong ID
  // put at another path.
  if (
    copied?.documentId !== base.documentId ||
    copied.version !== base.version
  ) {
    const current = await readLatest(api, base.documentId);
    if (!current) throw await deletedError(context, docPath, content.saved);
    if (current.path !== docPath) {
      throw new SharedDocWriteError(
        `Document ${base.documentId} is at ${current.path}, not ${docPath}, so nothing was published. Pass the document ID returned by droid space doc get <spaceId> --path ${docPath}.`,
        {
          reason: 'document_path_mismatch',
          path: docPath,
          documentId: base.documentId,
        }
      );
    }
    // The read is the only way to see that the content is already there
    // before uploading it again.
    if (content.matches(current)) {
      return await unchangedResult(
        copy,
        content,
        docPath,
        current,
        base.version
      );
    }
    // A strict replacement of a newer version is refused, so nothing is uploaded.
    if (current.version !== base.version) {
      throw await staleContentError(
        copy,
        docPath,
        base,
        current,
        content.saved
      );
    }
  } else if (content.matchesCopy(copied)) {
    const latest = await readLatest(api, base.documentId);
    if (!latest) throw await deletedError(context, docPath, content.saved);
    if (content.matches(latest)) {
      return await unchangedResult(
        copy,
        content,
        docPath,
        latest,
        base.version
      );
    }
    if (latest.version !== base.version) {
      throw await staleContentError(copy, docPath, base, latest, content.saved);
    }
  }
  try {
    const updated = await content.replace(api, base.documentId, base.version);
    const refreshError = await content.apply(copy, updated);
    return {
      path: docPath,
      documentId: updated.id,
      version: updated.version,
      previousVersion: base.version,
      created: false,
      changed: true,
      ...(await copyState(copy, updated, refreshError)),
    };
  } catch (error) {
    if (isNotFound(error)) {
      throw await deletedError(context, docPath, content.saved);
    }
    if (!hasErrorCode(error, 'revision_conflict')) throw error;
  }
  const latest = await readLatest(api, base.documentId);
  if (!latest) throw await deletedError(context, docPath, content.saved);
  if (content.matches(latest)) {
    return await unchangedResult(copy, content, docPath, latest, base.version);
  }
  throw await staleContentError(copy, docPath, base, latest, content.saved);
}

/**
 * Creates a document without `expected`; replacement requires the document
 * ID and version captured with the body at read time. The mutable local copy
 * cannot establish which document or version the caller read: the path may
 * now hold a recreated document whose version numbering restarted. Conflicting
 * content is saved aside and rejected rather than overwriting newer changes.
 */
export async function writeSharedDocument(
  context: DocEditContext,
  params: WriteParams & { body: string }
): Promise<SharedDocWriteResult> {
  return await writeContent(context, params, textContent(params.body));
}

/**
 * `writeSharedDocument` for an image, PDF or ZIP: the bytes are uploaded as a
 * file, which the document write then commits.
 */
export async function writeSharedBinaryDocument(
  context: DocEditContext,
  params: WriteParams & { content: BinaryContent }
): Promise<SharedDocWriteResult> {
  const { contentType } = params.content;
  if (!contextFilePathMatchesType(params.path, contentType)) {
    const extensions = CONTEXT_FILE_EXTENSIONS[contentType].join(' or ');
    // Office documents, JARs and the like are ZIPs under their own extension.
    const remedy =
      contentType === 'application/zip'
        ? 'If it is a ZIP archive, write it to a .zip path; otherwise put it in a ZIP archive and publish the .zip.'
        : 'Write it to a path with that extension.';
    throw new SharedDocWriteError(
      `${params.path} holds ${contentType} bytes, which must be at a path ending with ${extensions}, so nothing was published. ${remedy}`,
      { reason: 'file_extension_mismatch', path: params.path }
    );
  }
  return await writeContent(
    context,
    params,
    binaryContent(params.content, params.path)
  );
}
