import {
  AppendContextSessionResponseSchema,
  CONTEXT_API_PATH,
  ContextFileUploadSchema,
  ContextDocumentMetadataSchema,
  ContextDocumentSchema,
  ContextPathSchema,
  ContextSessionSchema,
  ContextSpaceSchema,
  ListContextDocumentsResponseSchema,
  ListContextSessionsResponseSchema,
  ListContextSpacesResponseSchema,
  ReadContextSessionRecordsResponseSchema,
} from '@factory/droid-sdk-core/protocol/context';

import { ContextApiError } from './errors.js';
import { factoryFetch, factoryFetchBytes, parseResponse } from './rest.js';

import type {
  AppendContextSessionOptions,
  ContextApiOptions,
  ContextFileApiOptions,
  ContextFilePartApiOptions,
  CreateContextFileOptions,
  ContextSessionApiOptions,
  ContextSpaceApiOptions,
  CreateContextDocumentOptions,
  CreateContextSpaceOptions,
  DeleteContextDocumentOptions,
  GetContextDocumentByPathOptions,
  GetContextDocumentOptions,
  GetContextSessionOptions,
  GetContextSpaceOptions,
  ListContextDocumentsOptions,
  ListContextSessionsOptions,
  ListContextSpacesOptions,
  ReadContextSessionRecordsOptions,
  RegisterContextSessionOptions,
  UpdateContextDocumentOptions,
  UploadContextFilePartOptions,
} from './rest-types.js';
import type {
  AppendContextSessionResponse,
  ContextFileUpload,
  ContextDocument,
  ContextDocumentMetadata,
  ContextSession,
  ContextSpace,
  ListContextDocumentsResponse,
  ListContextSessionsResponse,
  ListContextSpacesResponse,
  ReadContextSessionRecordsResponse,
} from '@factory/droid-sdk-core/protocol/context';

type ContextMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

const CONTEXT_REQUEST_TIMEOUT_MS = 30_000;

function toContextApiError(status: number, body: unknown): Error {
  return new ContextApiError(status, body);
}

function withQuery(
  path: string,
  query: Record<string, string | number | undefined>
): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value != null) params.set(key, String(value));
  }
  const serialized = params.toString();
  return serialized ? `${path}?${serialized}` : path;
}

function spacePath(options: ContextSpaceApiOptions): string {
  return `${CONTEXT_API_PATH}/spaces/${encodeURIComponent(options.spaceId)}`;
}

function documentPath(options: GetContextDocumentOptions): string {
  return `${spacePath(options)}/documents/${encodeURIComponent(options.documentId)}`;
}

function sessionPath(options: ContextSessionApiOptions): string {
  return `${spacePath(options)}/sessions/${encodeURIComponent(options.sessionId)}`;
}

function filePath(options: ContextFileApiOptions): string {
  return `${spacePath(options)}/files/${encodeURIComponent(options.fileId)}`;
}

function filePartPath(options: ContextFilePartApiOptions): string {
  return `${filePath(options)}/parts/${options.partIndex}`;
}

function requestOptions(options: ContextApiOptions, method: ContextMethod) {
  return {
    method,
    headers: options.headers,
    toError: toContextApiError,
    signal: AbortSignal.timeout(
      options.timeoutMs ?? CONTEXT_REQUEST_TIMEOUT_MS
    ),
    // Credentials are sent to an org-configured host; never follow it elsewhere.
    redirect: 'error' as const,
  };
}

/** Unlike `instanceof`, also recognizes bytes created in another realm, such as an iframe. */
function isBytes(
  body: Record<string, unknown> | Uint8Array
): body is Uint8Array {
  return ArrayBuffer.isView(body);
}

async function contextFetch(
  options: ContextApiOptions,
  path: string,
  method?: ContextMethod,
  body?: Record<string, unknown> | Uint8Array
): Promise<unknown> {
  return await factoryFetch(path, options.apiKey, options.baseUrl, {
    ...requestOptions(options, method ?? 'GET'),
    ...(body && isBytes(body) ? { rawBody: body } : { body }),
  });
}

export async function listContextSpaces(
  options: ListContextSpacesOptions
): Promise<ListContextSpacesResponse> {
  const path = withQuery(`${CONTEXT_API_PATH}/spaces`, {
    limit: options.limit,
    cursor: options.cursor,
  });
  const body = await contextFetch(options, path);
  return parseResponse(body, ListContextSpacesResponseSchema);
}

export async function createContextSpace(
  options: CreateContextSpaceOptions
): Promise<ContextSpace> {
  const body = await contextFetch(
    options,
    `${CONTEXT_API_PATH}/spaces`,
    'POST',
    { name: options.name, accessScope: options.accessScope }
  );
  return parseResponse(body, ContextSpaceSchema);
}

export async function getContextSpace(
  options: GetContextSpaceOptions
): Promise<ContextSpace> {
  const body = await contextFetch(options, spacePath(options));
  return parseResponse(body, ContextSpaceSchema);
}

/** A document listing page, and which of its entries this SDK left out. */
export type ListContextDocumentsResult = ListContextDocumentsResponse & {
  /**
   * Entries left out of `items` because they hold values this SDK version
   * doesn't know, as from a newer server. Absent when none were.
   */
  omittedItems?: number;
  /**
   * The paths of those entries, for each one whose path is readable. Fewer
   * paths than `omittedItems` means some left-out entry could be any path.
   */
  omittedPaths?: string[];
};

/** A session listing page, and how many of its entries this SDK left out. */
export type ListContextSessionsResult = ListContextSessionsResponse & {
  /**
   * Entries left out of `items` because they hold values this SDK version
   * doesn't know, as from a newer server. Absent when none were.
   */
  omittedItems?: number;
};

/** The raw listing entries that `itemSchema` rejects, which the parsed `items` left out. */
function omittedEntries(
  body: unknown,
  itemSchema: { safeParse(entry: unknown): { success: boolean } }
): unknown[] {
  if (
    typeof body !== 'object' ||
    body === null ||
    !('items' in body) ||
    !Array.isArray(body.items)
  ) {
    return [];
  }
  return body.items.filter((entry) => !itemSchema.safeParse(entry).success);
}

function readablePath(entry: unknown): string | undefined {
  if (typeof entry !== 'object' || entry === null || !('path' in entry)) {
    return undefined;
  }
  const parsed = ContextPathSchema.safeParse(entry.path);
  return parsed.success ? parsed.data : undefined;
}

export async function listContextDocuments(
  options: ListContextDocumentsOptions
): Promise<ListContextDocumentsResult> {
  const path = withQuery(`${spacePath(options)}/documents`, {
    limit: options.limit,
    cursor: options.cursor,
    kinds: options.kinds?.join(','),
    pathPrefix: options.pathPrefix,
    include: options.include,
    state: options.state,
  });
  const body = await contextFetch(options, path);
  const page = parseResponse(body, ListContextDocumentsResponseSchema);
  const omitted = omittedEntries(body, ContextDocumentMetadataSchema);
  if (omitted.length === 0) return page;
  return {
    ...page,
    omittedItems: omitted.length,
    omittedPaths: omitted.flatMap((entry) => readablePath(entry) ?? []),
  };
}

export async function createContextDocument(
  options: CreateContextDocumentOptions
): Promise<ContextDocumentMetadata> {
  const body = await contextFetch(
    options,
    `${spacePath(options)}/documents`,
    'POST',
    // Both go to the server, which rejects a request with both or neither.
    { path: options.path, body: options.body, fileId: options.fileId }
  );
  return parseResponse(body, ContextDocumentMetadataSchema);
}

export async function getContextDocument(
  options: GetContextDocumentOptions
): Promise<ContextDocument> {
  const body = await contextFetch(options, documentPath(options));
  return parseResponse(body, ContextDocumentSchema);
}

export async function getContextDocumentByPath(
  options: GetContextDocumentByPathOptions
): Promise<ContextDocument> {
  const path = withQuery(`${spacePath(options)}/documents/by-path`, {
    path: options.path,
  });
  const body = await contextFetch(options, path);
  return parseResponse(body, ContextDocumentSchema);
}

/**
 * Publish edits, automatically merging disjoint concurrent changes unless merge is strict.
 * Adopt the returned body and version together, never the submitted body with the new version.
 * Preserve edits made while this request is in flight. On an uncertain result, reread before retrying.
 * With `fileId`, replaces the document with an uploaded file, strictly.
 */
export async function updateContextDocument(
  options: UpdateContextDocumentOptions
): Promise<ContextDocument> {
  const { expectedVersion, fileId } = options;
  if (fileId !== undefined) {
    const body = await contextFetch(options, documentPath(options), 'PUT', {
      expectedVersion,
      fileId,
      // Forwarded so the server rejects a request that also sends a body.
      body: options.body,
    });
    // A binary document's body is empty; its bytes are read by file part.
    return {
      ...parseResponse(body, ContextDocumentMetadataSchema),
      body: '',
    };
  }
  const { body: submittedBody, merge = 'auto' } = options;
  const body = await contextFetch(options, documentPath(options), 'PUT', {
    expectedVersion,
    body: submittedBody,
    ...(merge === 'strict' ? {} : { merge }),
  });
  // Strict writes commit exactly this body; older Prem returns only metadata.
  if (merge === 'strict') {
    return {
      ...parseResponse(body, ContextDocumentMetadataSchema),
      // The server accepted the write, so the body was sent.
      body: submittedBody ?? '',
    };
  }
  // A success missing its body is an uncertain outcome, not a usable baseline.
  return parseResponse(body, ContextDocumentSchema);
}

/**
 * Starts an image, PDF or ZIP upload. Upload every part with
 * `uploadContextFilePart`, then commit the file by creating or replacing a
 * document with `fileId` before `expiresAt`.
 */
export async function createContextFile(
  options: CreateContextFileOptions
): Promise<ContextFileUpload> {
  const body = await contextFetch(
    options,
    `${spacePath(options)}/files`,
    'POST',
    {
      contentType: options.contentType,
      sizeBytes: options.sizeBytes,
      sha256: options.sha256,
    }
  );
  return parseResponse(body, ContextFileUploadSchema);
}

/** Stores one part of a pending file. Resending a part replaces it, so a failed upload can be retried. */
export async function uploadContextFilePart(
  options: UploadContextFilePartOptions
): Promise<void> {
  await contextFetch(options, filePartPath(options), 'PUT', options.content);
}

/** Downloads one part of a committed file. */
export async function readContextFilePart(
  options: ContextFilePartApiOptions
): Promise<Uint8Array> {
  return await factoryFetchBytes(
    filePartPath(options),
    options.apiKey,
    options.baseUrl,
    requestOptions(options, 'GET')
  );
}

/** Cancels a pending upload so it stops counting against the space's quota. */
export async function deleteContextFile(
  options: ContextFileApiOptions
): Promise<void> {
  await contextFetch(options, filePath(options), 'DELETE');
}

export async function deleteContextDocument(
  options: DeleteContextDocumentOptions
): Promise<ContextDocumentMetadata> {
  const body = await contextFetch(options, documentPath(options), 'DELETE', {
    expectedVersion: options.expectedVersion,
  });
  return parseResponse(body, ContextDocumentMetadataSchema);
}

/** Registers a session, or confirms an identical earlier registration. */
export async function registerContextSession(
  options: RegisterContextSessionOptions
): Promise<ContextSession> {
  const body = await contextFetch(
    options,
    sessionPath(options),
    'PUT',
    options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}
  );
  return parseResponse(body, ContextSessionSchema);
}

export async function listContextSessions(
  options: ListContextSessionsOptions
): Promise<ListContextSessionsResult> {
  const path = withQuery(`${spacePath(options)}/sessions`, {
    limit: options.limit,
    cursor: options.cursor,
    parentSessionId: options.parentSessionId,
  });
  const body = await contextFetch(options, path);
  const page = parseResponse(body, ListContextSessionsResponseSchema);
  const omittedItems = omittedEntries(body, ContextSessionSchema).length;
  return omittedItems > 0 ? { ...page, omittedItems } : page;
}

export async function getContextSession(
  options: GetContextSessionOptions
): Promise<ContextSession> {
  const body = await contextFetch(options, sessionPath(options));
  return parseResponse(body, ContextSessionSchema);
}

/**
 * Appends records starting at `startSequence`. Resending an identical batch
 * is a no-op, so a batch whose response was lost can be retried unchanged.
 */
export async function appendContextSession(
  options: AppendContextSessionOptions
): Promise<AppendContextSessionResponse> {
  const body = await contextFetch(
    options,
    `${sessionPath(options)}/append`,
    'POST',
    {
      startSequence: options.startSequence,
      contentJsonl: options.contentJsonl,
    }
  );
  return parseResponse(body, AppendContextSessionResponseSchema);
}

export async function readContextSessionRecords(
  options: ReadContextSessionRecordsOptions
): Promise<ReadContextSessionRecordsResponse> {
  const path = withQuery(`${sessionPath(options)}/records`, {
    afterSequence: options.afterSequence,
    limit: options.limit,
    maxBytes: options.maxBytes,
  });
  const body = await contextFetch(options, path);
  return parseResponse(body, ReadContextSessionRecordsResponseSchema);
}
