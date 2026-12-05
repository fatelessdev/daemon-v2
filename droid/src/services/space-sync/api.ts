import {
  appendContextSession,
  ContextApiError,
  createContextFile,
  createContextDocument,
  createContextSpace,
  deleteContextDocument,
  deleteContextFile,
  getContextDocument,
  getContextDocumentByPath,
  getContextSession,
  getContextSpace,
  listContextDocuments,
  listContextSpaces,
  listContextSessions,
  readContextFilePart,
  readContextSessionRecords,
  registerContextSession,
  updateContextDocument,
  uploadContextFilePart,
} from '@factory/droid-sdk-ext/node';
import { localContextApiOrigin } from '@factory/daemon-core/context-store/origin';
import { MetaError } from '@factory/logging/errors';
import { getAuthTokenOrThrow, getPremBaseHost } from '@factory/runtime/auth';
import { AirgapBlockedError } from '@factory/utils/api';

import { getAuthHeadersOrThrow } from '@/api/config';
import { getRuntimeAuthConfig } from '@/environment';
import type {
  DocumentListingPage,
  SpaceSyncApi,
} from '@/services/space-sync/types';

import type { ContextSpace } from '@factory/droid-sdk-core/protocol/context';
import type {
  ContextApiOptions,
  ListContextDocumentsOptions,
  ListContextDocumentsResult,
} from '@factory/droid-sdk-ext/node';

/**
 * Resolves the Prem host and CLI credentials for context API calls. The host
 * defaults to the organization's Prem host; `baseUrl` overrides it.
 */
export async function resolveContextApiOptions(
  baseUrl?: string
): Promise<ContextApiOptions> {
  const runtimeAuthConfig = getRuntimeAuthConfig();
  // Our build: airgapped, the shared folders are this computer's: `droid daemon`
  // serves the Context API (`packages/daemon-core/src/context-store`). A host
  // an attachment recorded before Airgap Mode was turned on is never called.
  if (
    runtimeAuthConfig.airgapEnabled &&
    baseUrl !== undefined &&
    new URL(baseUrl).origin !== new URL(localContextApiOrigin()).origin
  ) {
    throw new AirgapBlockedError(baseUrl);
  }
  const host =
    baseUrl ??
    (runtimeAuthConfig.airgapEnabled
      ? localContextApiOrigin()
      : await getPremBaseHost(runtimeAuthConfig));
  if (!host) {
    throw new MetaError(
      'No Prem host is configured for this organization; pass --base-url',
      { reason: 'prem_host_unavailable' }
    );
  }
  return {
    baseUrl: new URL(host).toString().replace(/\/+$/, ''),
    apiKey: await getAuthTokenOrThrow(runtimeAuthConfig),
    headers: await getAuthHeadersOrThrow(),
  };
}

const KINDS_RECHECK_MS = 10 * 60_000;

/** Hosts that rejected `kinds`, until when to stop asking. */
const kindsUnsupportedUntil = new Map<string, number>();

const EVERY_KIND = ['text', 'binary'] as const;

/** A page from Prem that predates images and PDFs, which holds only text. */
function textOnlyPage(page: ListContextDocumentsResult): DocumentListingPage {
  return { ...page, textOnly: true };
}

/** Prem without binary documents answers `kinds` with a 400. */
function isKindsRejection(error: unknown): boolean {
  return error instanceof ContextApiError && error.status === 400;
}

/**
 * Lists text and binary documents. Prem without binary documents rejects
 * `kinds` with a 400 and holds only text, so the page is read again without
 * it, and marked text-only. That answer is remembered per host for a while
 * and then checked again, so a Prem upgrade is picked up without a restart.
 */
export async function listDocumentsOfEveryKind(
  options: ListContextDocumentsOptions
): Promise<DocumentListingPage> {
  if ((kindsUnsupportedUntil.get(options.baseUrl) ?? 0) > Date.now()) {
    return textOnlyPage(await listContextDocuments(options));
  }
  try {
    return await listContextDocuments({ ...options, kinds: EVERY_KIND });
  } catch (error) {
    if (!isKindsRejection(error)) throw error;
    // That Prem's 400 doesn't name the parameter. Only the same page
    // succeeding without `kinds` and then failing with it again shows the
    // 400 was about `kinds` rather than a one-off; another 400 propagates
    // and nothing is remembered.
    const page = await listContextDocuments(options);
    try {
      return await listContextDocuments({ ...options, kinds: EVERY_KIND });
    } catch (retryError) {
      if (!isKindsRejection(retryError)) throw retryError;
    }
    kindsUnsupportedUntil.set(options.baseUrl, Date.now() + KINDS_RECHECK_MS);
    return textOnlyPage(page);
  }
}

/**
 * Binds the context client to one space. `getOptions` runs per call so a
 * long-lived sync (the daemon) always sends current credentials.
 */
export function createSpaceSyncApi(
  spaceId: string,
  getOptions: () => Promise<ContextApiOptions>
): SpaceSyncApi {
  const space = async () => ({ ...(await getOptions()), spaceId });
  return {
    getSpace: async () => getContextSpace(await space()),
    listDocuments: async (cursor, options) =>
      listDocumentsOfEveryKind({
        ...(await space()),
        limit: 100,
        cursor,
        ...(options?.includeDeleted ? { state: 'all' as const } : {}),
        ...(options?.pathPrefix ? { pathPrefix: options.pathPrefix } : {}),
      }),
    getDocument: async (documentId) =>
      getContextDocument({ ...(await space()), documentId }),
    getDocumentByPath: async (path) =>
      getContextDocumentByPath({ ...(await space()), path }),
    createDocument: async (path, body) =>
      createContextDocument({ ...(await space()), path, body }),
    updateDocument: async (documentId, expectedVersion, body) =>
      updateContextDocument({
        ...(await space()),
        documentId,
        expectedVersion,
        body,
        // Local-copy publishers reconcile conflicts themselves and retain the submitted body.
        merge: 'strict',
      }),
    retireDocument: async (documentId, expectedVersion) =>
      deleteContextDocument({
        ...(await space()),
        documentId,
        expectedVersion,
      }),
    createBinaryDocument: async (path, fileId) =>
      createContextDocument({ ...(await space()), path, fileId }),
    replaceWithFile: async (documentId, expectedVersion, fileId) =>
      updateContextDocument({
        ...(await space()),
        documentId,
        expectedVersion,
        fileId,
      }),
    createFile: async (request) =>
      createContextFile({ ...(await space()), ...request }),
    uploadFilePart: async (fileId, partIndex, content) =>
      uploadContextFilePart({
        ...(await space()),
        fileId,
        partIndex,
        content,
      }),
    readFilePart: async (fileId, partIndex) =>
      readContextFilePart({ ...(await space()), fileId, partIndex }),
    deleteFile: async (fileId) =>
      deleteContextFile({ ...(await space()), fileId }),
    listSessions: async (cursor) =>
      listContextSessions({ ...(await space()), limit: 100, cursor }),
    readSessionRecords: async (sessionId, afterSequence) =>
      readContextSessionRecords({
        ...(await space()),
        sessionId,
        afterSequence,
      }),
    getSession: async (sessionId) =>
      getContextSession({ ...(await space()), sessionId }),
    registerSession: async (sessionId, parentSessionId) =>
      registerContextSession({
        ...(await space()),
        sessionId,
        parentSessionId,
      }),
    appendSession: async (sessionId, batch) =>
      appendContextSession({ ...(await space()), sessionId, ...batch }),
  };
}

export async function createMembersSpace(
  name: string,
  getOptions: () => Promise<ContextApiOptions>
): Promise<ContextSpace> {
  return await createContextSpace({
    ...(await getOptions()),
    name,
    accessScope: 'members',
  });
}

/** Rejects as every context API call would for this user, such as when the organization turned shared folders off. */
export async function checkContextAccess(
  getOptions: () => Promise<ContextApiOptions>
): Promise<void> {
  await listContextSpaces({ ...(await getOptions()), limit: 1 });
}

/**
 * A 4xx means the server rejected the request. Anything else (5xx, network
 * failure, timeout, unreadable response) leaves a write's outcome unknown.
 */
export function isDefiniteRejection(error: unknown): error is ContextApiError {
  return error instanceof ContextApiError && error.status < 500;
}

const UNKNOWN_OUTCOME_MESSAGES = {
  reread:
    'The write may have been applied. Read the current state before deciding what to do; do not repeat it blindly.',
  resend:
    'The write may have been applied. Resending the same request is safe: the server ignores records it already has.',
} as const;

/** The error for a write that may have been applied, from the `cause` that left it unknown. */
export function unknownOutcome(
  recovery: keyof typeof UNKNOWN_OUTCOME_MESSAGES,
  cause: unknown
): MetaError {
  return new MetaError(UNKNOWN_OUTCOME_MESSAGES[recovery], {
    reason: 'unknown_outcome',
    errorMessage: cause instanceof Error ? cause.message : String(cause),
    // `status` isn't a LogMetadata key, so only a spread can carry it.
    ...(cause instanceof ContextApiError
      ? { status: cause.status, requestId: cause.requestId }
      : {}),
    cause,
  });
}

/**
 * Runs one write. A 4xx is rethrown as is; anything else after the request
 * was sent (5xx, network failure, timeout, unreadable response) leaves the
 * outcome unknown, which callers must not treat as "nothing happened".
 */
export async function runWrite<T>(
  recovery: keyof typeof UNKNOWN_OUTCOME_MESSAGES,
  write: () => Promise<T>
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (isDefiniteRejection(error)) throw error;

    throw unknownOutcome(recovery, error);
  }
}

export function hasErrorCode(error: unknown, ...codes: string[]): boolean {
  return (
    error instanceof ContextApiError &&
    error.code !== undefined &&
    codes.includes(error.code)
  );
}

export function isNotFound(error: unknown): boolean {
  return error instanceof ContextApiError && error.status === 404;
}
