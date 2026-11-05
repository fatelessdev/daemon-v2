/**
 * The Context API's HTTP surface (`/api/context`), as Droid's own client
 * (`packages/droid-sdk-ext/src/context-api.ts`) calls it, answered from the
 * local store. Requests are checked with the protocol's request schemas, and
 * refusals use its error shape (`ContextErrorResponseSchema`), so space sync
 * reads `revision_conflict`, `path_exists` and `sequence_gap` as it would
 * from Factory's server.
 */
import { CONTEXT_API_PATH } from '@factory/droid-sdk-core/protocol/context/constants';
import {
  AppendContextSessionRequestSchema,
  ContextDocumentPathQuerySchema,
  ContextFilePartParamsSchema,
  CreateContextDocumentRequestSchema,
  CreateContextFileRequestSchema,
  CreateContextSpaceRequestSchema,
  DeleteContextDocumentRequestSchema,
  ListContextDocumentsQuerySchema,
  ListContextSessionsQuerySchema,
  ListContextSpacesQuerySchema,
  ReadContextSessionRecordsQuerySchema,
  RegisterContextSessionRequestSchema,
  UpdateContextDocumentRequestSchema,
} from '@factory/droid-sdk-core/protocol/context/schemas';

import { ContextStoreError, type ContextStore } from './store';

import type { z } from 'zod';

const TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  413: 'Payload Too Large',
  500: 'Internal Server Error',
};

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function refusal(error: ContextStoreError): Response {
  return json(
    {
      detail: error.message,
      status: error.status,
      title: TITLES[error.status] ?? 'Error',
      code: error.code,
      ...error.extra,
    },
    error.status
  );
}

const invalid = (detail: string) => new ContextStoreError(400, 'invalid_request', detail);

function parse<S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw invalid(parsed.error.issues.map((issue) => issue.message).join('; '));
  }
  return parsed.data;
}

async function jsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw invalid('The request body is not JSON.');
  }
}

function query(url: URL): Record<string, string> {
  return Object.fromEntries(url.searchParams.entries());
}

/**
 * Answers a request under `/api/context`, or `undefined` for any other path
 * so the caller can route it elsewhere.
 */
export async function handleContextRequest(
  request: Request,
  store: ContextStore,
  token: string
): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (url.pathname !== CONTEXT_API_PATH && !url.pathname.startsWith(`${CONTEXT_API_PATH}/`)) {
    return undefined;
  }
  try {
    if (request.headers.get('authorization') !== `Bearer ${token}`) {
      throw new ContextStoreError(401, 'unauthorized', 'A valid token is required.');
    }
    const parts = url.pathname
      .slice(CONTEXT_API_PATH.length)
      .split('/')
      .filter(Boolean)
      .map(decodeURIComponent);
    return await route(request, url, parts, store);
  } catch (error) {
    if (error instanceof ContextStoreError) return refusal(error);
    const detail = error instanceof Error ? error.message : String(error);
    return refusal(new ContextStoreError(500, 'internal_error', detail));
  }
}

async function route(request: Request, url: URL, parts: string[], store: ContextStore): Promise<Response> {
  const method = request.method;
  const [root, spaceId, kind, id, sub, partIndex] = parts;
  const notAllowed = () => new ContextStoreError(405, 'method_not_allowed', 'This method is not allowed here.');
  if (root !== 'spaces') throw new ContextStoreError(404, 'not_found', 'No such route.');

  // /spaces
  if (spaceId === undefined) {
    if (method === 'GET') {
      const q = parse(ListContextSpacesQuerySchema, query(url));
      return json(store.listSpaces(q.limit, q.cursor));
    }
    if (method === 'POST') {
      const body = parse(CreateContextSpaceRequestSchema, await jsonBody(request));
      return json(store.createSpace(body.name, body.accessScope), 201);
    }
    throw notAllowed();
  }

  // /spaces/:spaceId
  if (kind === undefined) {
    if (method === 'GET') return json(store.getSpace(spaceId));
    throw notAllowed();
  }

  if (kind === 'documents') {
    if (id === undefined) {
      if (method === 'GET') {
        const q = parse(ListContextDocumentsQuerySchema, query(url));
        const kinds = (q.kinds?.split(',') ?? ['text']) as ('text' | 'binary')[];
        return json(store.listDocuments(spaceId, { limit: q.limit, cursor: q.cursor, state: q.state, kinds }));
      }
      if (method === 'POST') {
        const body = parse(CreateContextDocumentRequestSchema, await jsonBody(request));
        return json(store.createDocument(spaceId, body.path, { body: body.body, fileId: body.fileId }), 201);
      }
      throw notAllowed();
    }
    if (id === 'by-path' && sub === undefined) {
      if (method !== 'GET') throw notAllowed();
      const q = parse(ContextDocumentPathQuerySchema, query(url));
      return json(store.getDocumentByPath(spaceId, q.path));
    }
    if (sub === undefined) {
      if (method === 'GET') return json(store.getDocument(spaceId, id));
      if (method === 'PUT') {
        const body = parse(UpdateContextDocumentRequestSchema, await jsonBody(request));
        return json(
          store.updateDocument(spaceId, id, {
            expectedVersion: body.expectedVersion,
            body: body.body,
            fileId: body.fileId,
            merge: body.merge,
          })
        );
      }
      if (method === 'DELETE') {
        const body = parse(DeleteContextDocumentRequestSchema, await jsonBody(request));
        return json(store.deleteDocument(spaceId, id, body.expectedVersion));
      }
      throw notAllowed();
    }
  }

  if (kind === 'files') {
    if (id === undefined) {
      if (method !== 'POST') throw notAllowed();
      const body = parse(CreateContextFileRequestSchema, await jsonBody(request));
      return json(store.createFile(spaceId, body), 201);
    }
    if (sub === undefined) {
      if (method !== 'DELETE') throw notAllowed();
      store.deleteFile(spaceId, id);
      return new Response(null, { status: 204 });
    }
    if (sub === 'parts' && partIndex !== undefined && parts.length === 6) {
      const params = parse(ContextFilePartParamsSchema, { spaceId, fileId: id, partIndex });
      if (method === 'PUT') {
        store.putFilePart(spaceId, id, params.partIndex, new Uint8Array(await request.arrayBuffer()));
        return new Response(null, { status: 204 });
      }
      if (method === 'GET') {
        return new Response(store.readFilePart(spaceId, id, params.partIndex), {
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      }
      throw notAllowed();
    }
  }

  if (kind === 'sessions') {
    if (id === undefined) {
      if (method !== 'GET') throw notAllowed();
      const q = parse(ListContextSessionsQuerySchema, query(url));
      return json(store.listSessions(spaceId, q));
    }
    if (sub === undefined) {
      if (method === 'GET') return json(store.getSession(spaceId, id));
      if (method === 'PUT') {
        const body = parse(RegisterContextSessionRequestSchema, await jsonBody(request));
        return json(store.registerSession(spaceId, id, body.parentSessionId));
      }
      throw notAllowed();
    }
    if (sub === 'append' && parts.length === 5) {
      if (method !== 'POST') throw notAllowed();
      const body = parse(AppendContextSessionRequestSchema, await jsonBody(request));
      return json(store.appendSession(spaceId, id, body.startSequence, body.contentJsonl));
    }
    if (sub === 'records' && parts.length === 5) {
      if (method !== 'GET') throw notAllowed();
      const q = parse(ReadContextSessionRecordsQuerySchema, query(url));
      return json(store.readSessionRecords(spaceId, id, q));
    }
  }

  throw new ContextStoreError(404, 'not_found', 'No such route.');
}
