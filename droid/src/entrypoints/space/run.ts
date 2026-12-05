import { isUtf8 } from 'buffer';
import * as fs from 'fs';

import {
  CONTEXT_FILE_CONTENT_TYPES,
  CONTEXT_FILE_MAX_BYTES,
  CONTEXT_FILE_SIGNATURE_BYTES,
  CONTEXT_BODY_MAX_BYTES,
  CONTEXT_SESSION_BATCH_MAX_BYTES,
  contextFilePathMatchesType,
  detectContextFileContentType,
  isDocCommentPath,
} from '@factory/droid-sdk-core/protocol/context';
import {
  appendContextSession,
  ContextApiError,
  createContextDocument,
  createContextSpace,
  deleteContextDocument,
  getContextDocument,
  getContextDocumentByPath,
  getContextSession,
  getContextSpace,
  listContextSessions,
  listContextSpaces,
  readContextSessionRecords,
  registerContextSession,
  updateContextDocument,
} from '@factory/droid-sdk-ext/node';
import { MetaError } from '@factory/logging/errors';
import { stripImageMetadata } from '@factory/utils/files';

import type {
  AppendSessionCommandOptions,
  CreateSpaceCommandOptions,
  DeleteDocumentCommandOptions,
  DocumentBodyCommandOptions,
  GetDocumentCommandOptions,
  ListSessionsCommandOptions,
  PushSessionCommandOptions,
  ReadSessionCommandOptions,
  RegisterSessionCommandOptions,
  SpaceGlobalOptions,
  SpacePageOptions,
  UpdateDocumentCommandOptions,
} from '@/entrypoints/space/types';
import {
  createSpaceSyncApi,
  listDocumentsOfEveryKind,
  resolveContextApiOptions,
  runWrite,
} from '@/services/space-sync/api';
import { SharedDocWriteError } from '@/services/space-sync/errors';
import { decodeUtf8 } from '@/services/space-sync/files';
import { SpaceDocCopy } from '@/services/space-sync/SpaceDocCopy';
import {
  planTranscriptBatches,
  readWhileStable,
} from '@/services/space-sync/transcripts';
import type { BinaryContent } from '@/services/space-sync/types';
import { exitWithCode } from '@/utils/exitWithCode';

import type { ContextApiOptions } from '@factory/droid-sdk-ext/node';

export function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export function printErrorJson(error: unknown): void {
  const payload: Record<string, unknown> = { ok: false };

  if (error instanceof ContextApiError) {
    payload.error = error.message;
    payload.status = error.status;
    payload.code = error.code;
    payload.currentSequence = error.currentSequence;
    payload.currentVersion = error.currentVersion;
    payload.expectedVersion = error.expectedVersion;
    payload.requestId = error.requestId;

    if (error.code === 'reserved_path') {
      payload.hint =
        'Files under .comments/ are comment events, which never change once written.';
    }
  } else if (error instanceof SharedDocWriteError) {
    payload.error = error.message;
    Object.assign(payload, error.details);
  } else if (error instanceof MetaError) {
    payload.error = error.message;
    if (error.metadata !== undefined) payload.metadata = error.metadata;
  } else {
    payload.error = error instanceof Error ? error.message : String(error);
  }

  process.stderr.write(`${JSON.stringify(payload)}\n`);
}

export async function runAndExit(action: () => Promise<void>): Promise<void> {
  try {
    await action();
    await exitWithCode(0);
  } catch (error) {
    printErrorJson(error);
    await exitWithCode(1);
  }
}

async function resolveApiOptions(
  options: SpaceGlobalOptions
): Promise<ContextApiOptions> {
  return await resolveContextApiOptions(options.baseUrl);
}

function inputTooLarge(maxBytes: number): MetaError {
  return new MetaError(`Input exceeds the ${maxBytes}-byte limit`, {
    reason: 'input_too_large',
    limit: maxBytes,
  });
}

async function readInputBytes(
  file: string | undefined,
  maxBytes: number
): Promise<Buffer<ArrayBuffer>> {
  if (!file && process.stdin.isTTY) {
    throw new MetaError('Pass --file or pipe content on stdin', {
      reason: 'missing_input',
    });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of file ? fs.createReadStream(file) : process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > maxBytes) throw inputTooLarge(maxBytes);
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function decodeTextInput(
  file: string | undefined,
  bytes: Buffer,
  allowEmpty: boolean
): string {
  const content = decodeUtf8(bytes);
  if (content.length === 0 && !allowEmpty) {
    throw new MetaError(
      file
        ? `${file} is empty`
        : 'No input on stdin; pass --file or pipe content',
      { reason: 'empty_input' }
    );
  }
  return content;
}

/**
 * Empty input is rejected unless `allowEmpty` is set: a non-interactive caller
 * that forgets --file reads an empty stdin, which would otherwise publish an
 * empty body (and, for updates, overwrite the document).
 */
export async function readTextInput(
  file: string | undefined,
  { allowEmpty = false, maxBytes }: { allowEmpty?: boolean; maxBytes: number }
): Promise<string> {
  return decodeTextInput(
    file,
    await readInputBytes(file, maxBytes),
    allowEmpty
  );
}

/** ISO BMFF brands of HEIF images (HEIC) and AVIF images. */
const UNSUPPORTED_IMAGE_BRANDS = new Map([
  ...['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs'].map(
    (brand) => [brand, 'HEIC'] as const
  ),
  ['mif1', 'HEIF'],
  ['msf1', 'HEIF'],
  ['avif', 'AVIF'],
  ['avis', 'AVIF'],
]);

/** The name of a common image format documents cannot hold, from its leading bytes. */
function unsupportedImageFormat(bytes: Uint8Array): string | undefined {
  const ascii = (start: number, end: number) =>
    String.fromCharCode(...bytes.subarray(start, end));
  if (ascii(4, 8) === 'ftyp') return UNSUPPORTED_IMAGE_BRANDS.get(ascii(8, 12));
  const head = ascii(0, 4);
  if (head === 'II*\0' || head === 'MM\0*') return 'TIFF';
  // The 14-byte file header ends with a zero reserved field.
  if (
    bytes.length >= 14 &&
    head.startsWith('BM') &&
    bytes.subarray(6, 10).every((byte) => byte === 0)
  )
    return 'BMP';
  return undefined;
}

/**
 * A document to publish: an image, PDF or ZIP when the leading bytes say so
 * (the rule the server applies), otherwise UTF-8 text. Text that merely
 * starts like a PDF stays text when `path` has no image, PDF or ZIP extension.
 */
export async function readDocumentInput(
  file: string | undefined,
  { allowEmpty = false, path }: { allowEmpty?: boolean; path: string }
): Promise<{ body: string } | { binary: BinaryContent }> {
  const bytes = await readInputBytes(
    file,
    Math.max(CONTEXT_BODY_MAX_BYTES, ...Object.values(CONTEXT_FILE_MAX_BYTES))
  );
  const label = file ?? 'The input';
  const text = isUtf8(bytes);
  const contentType = detectContextFileContentType(
    bytes.subarray(0, CONTEXT_FILE_SIGNATURE_BYTES)
  );
  const filePath = CONTEXT_FILE_CONTENT_TYPES.some((type) =>
    contextFilePathMatchesType(path, type)
  );
  if (contentType && (filePath || !text)) {
    const maxBytes = CONTEXT_FILE_MAX_BYTES[contentType];
    if (bytes.byteLength > maxBytes) throw inputTooLarge(maxBytes);
    // Before hashing and upload, so the shared folder never holds the
    // camera, location, or comment metadata.
    const stripped = stripImageMetadata(bytes, contentType);
    if (!stripped) {
      throw new MetaError(
        `${label} could not be read to remove its photo metadata, so nothing was published. Save it again as a standard ${contentType} file and retry.`,
        { reason: 'metadata_not_removed' }
      );
    }
    return {
      binary: {
        bytes: Buffer.from(
          stripped.buffer,
          stripped.byteOffset,
          stripped.byteLength
        ),
        contentType,
      },
    };
  }
  const unsupported = text ? undefined : unsupportedImageFormat(bytes);
  if (unsupported) {
    throw new MetaError(
      `${label} is a ${unsupported} image, which documents cannot hold, so nothing was published. Convert it to PNG, JPEG, GIF or WEBP and retry.`,
      { reason: 'unsupported_file_type' }
    );
  }
  if (bytes.byteLength > CONTEXT_BODY_MAX_BYTES) {
    throw inputTooLarge(CONTEXT_BODY_MAX_BYTES);
  }
  return { body: decodeTextInput(file, bytes, allowEmpty) };
}

/** A comment event is not a document, so `droid space doc` never creates one. */
export function refuseDocCommentPath(path: string): void {
  if (isDocCommentPath(path)) {
    throw new MetaError(
      'Files under .comments/ are comment events. droid space doc does not create them.',
      { reason: 'reserved_path' }
    );
  }
}

function parseScope(scope: string): 'organization' | 'members' {
  if (scope === 'organization' || scope === 'members') return scope;
  throw new MetaError('--scope must be "organization" or "members"', {
    reason: 'invalid_scope',
  });
}

// ── Spaces ───────────────────────────────────────────────────────────────

export async function runListSpaces(options: SpacePageOptions): Promise<void> {
  await runAndExit(async () => {
    printJson(
      await listContextSpaces({
        ...(await resolveApiOptions(options)),
        limit: options.limit,
        cursor: options.cursor,
      })
    );
  });
}

export async function runCreateSpace(
  name: string,
  options: CreateSpaceCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    const accessScope = parseScope(options.scope);
    const apiOptions = await resolveApiOptions(options);
    printJson(
      await runWrite('reread', () =>
        createContextSpace({ ...apiOptions, name, accessScope })
      )
    );
  });
}

export async function runGetSpace(
  spaceId: string,
  options: SpaceGlobalOptions
): Promise<void> {
  await runAndExit(async () => {
    printJson(
      await getContextSpace({ ...(await resolveApiOptions(options)), spaceId })
    );
  });
}

// ── Documents ────────────────────────────────────────────────────────────

export async function runListDocuments(
  spaceId: string,
  options: SpacePageOptions
): Promise<void> {
  await runAndExit(async () => {
    printJson(
      await listDocumentsOfEveryKind({
        ...(await resolveApiOptions(options)),
        spaceId,
        limit: options.limit,
        cursor: options.cursor,
      })
    );
  });
}

export async function runGetDocument(
  spaceId: string,
  documentId: string | undefined,
  options: GetDocumentCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    if (!documentId === !options.path) {
      throw new MetaError('Pass either <documentId> or --path', {
        reason: 'invalid_document_selector',
      });
    }
    const apiOptions = { ...(await resolveApiOptions(options)), spaceId };
    const document = documentId
      ? await getContextDocument({ ...apiOptions, documentId })
      : await getContextDocumentByPath({
          ...apiOptions,
          path: options.path ?? '',
        });
    if (!document.file) {
      printJson(document);
      return;
    }
    // An image, PDF or ZIP has no body to print; point at its bytes in this
    // machine's copy instead, refreshing that copy first. A machine that never
    // synced the space has no copy, and one read does not download the space.
    const { body: _body, ...metadata } = document;
    const copy = new SpaceDocCopy(
      spaceId,
      createSpaceSyncApi(spaceId, () => Promise.resolve(apiOptions))
    );
    if (await copy.isSynced()) await copy.apply(document);
    const copied = await copy.read(document.path);
    printJson(
      copied?.documentId === document.id && copied.version === document.version
        ? { ...metadata, localCopyPath: copied.filePath }
        : metadata
    );
  });
}

export async function runCreateDocument(
  spaceId: string,
  path: string,
  options: DocumentBodyCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    refuseDocCommentPath(path);

    const body = await readTextInput(options.file, {
      allowEmpty: options.allowEmpty,
      maxBytes: CONTEXT_BODY_MAX_BYTES,
    });
    const apiOptions = await resolveApiOptions(options);
    printJson(
      await runWrite('reread', () =>
        createContextDocument({ ...apiOptions, spaceId, path, body })
      )
    );
  });
}

export async function runUpdateDocument(
  spaceId: string,
  documentId: string,
  options: UpdateDocumentCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    const body = await readTextInput(options.file, {
      allowEmpty: options.allowEmpty,
      maxBytes: CONTEXT_BODY_MAX_BYTES,
    });
    const apiOptions = await resolveApiOptions(options);
    printJson(
      await runWrite('reread', () =>
        updateContextDocument({
          ...apiOptions,
          spaceId,
          documentId,
          expectedVersion: options.expectedVersion,
          body,
        })
      )
    );
  });
}

export async function runDeleteDocument(
  spaceId: string,
  documentId: string,
  options: DeleteDocumentCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    const apiOptions = await resolveApiOptions(options);
    printJson(
      await runWrite('reread', () =>
        deleteContextDocument({
          ...apiOptions,
          spaceId,
          documentId,
          expectedVersion: options.expectedVersion,
        })
      )
    );
  });
}

// ── Sessions ─────────────────────────────────────────────────────────────

export async function runListSessions(
  spaceId: string,
  options: ListSessionsCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    printJson(
      await listContextSessions({
        ...(await resolveApiOptions(options)),
        spaceId,
        parentSessionId: options.parent,
        limit: options.limit,
        cursor: options.cursor,
      })
    );
  });
}

export async function runGetSession(
  spaceId: string,
  sessionId: string,
  options: SpaceGlobalOptions
): Promise<void> {
  await runAndExit(async () => {
    printJson(
      await getContextSession({
        ...(await resolveApiOptions(options)),
        spaceId,
        sessionId,
      })
    );
  });
}

export async function runRegisterSession(
  spaceId: string,
  sessionId: string,
  options: RegisterSessionCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    const apiOptions = await resolveApiOptions(options);
    printJson(
      await runWrite('resend', () =>
        registerContextSession({
          ...apiOptions,
          spaceId,
          sessionId,
          parentSessionId: options.parent,
        })
      )
    );
  });
}

export async function runAppendSession(
  spaceId: string,
  sessionId: string,
  options: AppendSessionCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    const contentJsonl = await readTextInput(options.file, {
      maxBytes: CONTEXT_SESSION_BATCH_MAX_BYTES,
    });
    const apiOptions = await resolveApiOptions(options);
    printJson(
      await runWrite('resend', () =>
        appendContextSession({
          ...apiOptions,
          spaceId,
          sessionId,
          startSequence: options.startSequence,
          contentJsonl,
        })
      )
    );
  });
}

export async function runPushSession(
  spaceId: string,
  sessionId: string,
  options: PushSessionCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    const bytes = await readWhileStable(options.file, (path) =>
      fs.promises.readFile(path)
    );
    // A live transcript may end mid-record, possibly mid-character; only
    // complete lines are published. 0x0A never occurs inside a UTF-8 sequence.
    const content = decodeUtf8(bytes.subarray(0, bytes.lastIndexOf(0x0a) + 1));
    const apiOptions = {
      ...(await resolveApiOptions(options)),
      spaceId,
      sessionId,
    };
    const session = await getContextSession(apiOptions);
    const batches = planTranscriptBatches(
      content,
      BigInt(session.lastSequence)
    );
    let lastSequence = session.lastSequence;
    let appendedRecords = 0;
    for (const batch of batches) {
      const result = await runWrite('resend', () =>
        appendContextSession({ ...apiOptions, ...batch })
      );
      lastSequence = result.lastSequence;
      appendedRecords += result.appendedRecords;
    }
    printJson({
      sessionId,
      previousSequence: session.lastSequence,
      lastSequence,
      appendedRecords,
      batches: batches.length,
    });
  });
}

export async function runReadSession(
  spaceId: string,
  sessionId: string,
  options: ReadSessionCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    const apiOptions = {
      ...(await resolveApiOptions(options)),
      spaceId,
      sessionId,
      limit: options.limit,
      maxBytes: options.maxBytes,
    };
    if (!options.all) {
      printJson(
        await readContextSessionRecords({
          ...apiOptions,
          afterSequence: options.after,
        })
      );
      return;
    }
    let afterSequence = options.after;
    while (true) {
      const page = await readContextSessionRecords({
        ...apiOptions,
        afterSequence,
      });
      process.stdout.write(page.contentJsonl);
      if (!page.hasMore || page.nextCursor === afterSequence) return;
      afterSequence = page.nextCursor;
    }
  });
}
