/**
 * The local shared-folder server, driven by Droid's own Context API client
 * (`@factory/droid-sdk/context-api`) over a real loopback server and a temp
 * database: what space sync, listeners and the ledger rely on.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  appendContextSession,
  createContextDocument,
  createContextFile,
  createContextSpace,
  deleteContextDocument,
  getContextDocument,
  getContextDocumentByPath,
  getContextSession,
  getContextSpace,
  listContextDocuments,
  listContextSessions,
  listContextSpaces,
  readContextFilePart,
  readContextSessionRecords,
  registerContextSession,
  updateContextDocument,
  uploadContextFilePart,
} from '../../../droid-sdk-ext/src/context-api';
import { ContextApiError } from '../../../droid-sdk-ext/src/errors';

import { ContextStore, handleContextRequest } from './index';
import { refuseBrowserRequest } from './serve';

const TOKEN = 'airgapped-token';
let dir: string;
let store: ContextStore;
let server: ReturnType<typeof Bun.serve>;
let api: { baseUrl: string; apiKey: string };

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'context-store-'));
  store = new ContextStore(join(dir, 'context.db'));
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) =>
      (await handleContextRequest(request, store, TOKEN)) ?? new Response('not here', { status: 404 }),
  });
  api = { baseUrl: `http://127.0.0.1:${server.port}`, apiKey: TOKEN };
});

afterAll(() => {
  server.stop(true);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function rejection(promise: Promise<unknown>): Promise<ContextApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ContextApiError) return error;
    throw error;
  }
  throw new Error('expected the call to be refused');
}

async function newSpace(name = 'Ship v2') {
  return await createContextSpace({ ...api, name, accessScope: 'members' });
}

describe('spaces', () => {
  test('a created space is listed and read back', async () => {
    const space = await newSpace('Listed');
    expect(space.name).toBe('Listed');
    expect(space.accessScope).toBe('members');
    expect((await getContextSpace({ ...api, spaceId: space.id })).id).toBe(space.id);
    const listed = await listContextSpaces({ ...api, limit: 100 });
    expect(listed.items.map((s) => s.id)).toContain(space.id);
  });

  test('another token is refused', async () => {
    const error = await rejection(listContextSpaces({ ...api, apiKey: 'someone-else' }));
    expect(error.status).toBe(401);
  });

  test('an unknown space is not found', async () => {
    const error = await rejection(getContextSpace({ ...api, spaceId: crypto.randomUUID() }));
    expect(error.status).toBe(404);
  });
});

describe('documents', () => {
  test('a document is created, read by id and by path, and listed', async () => {
    const space = await newSpace();
    const made = await createContextDocument({ ...api, spaceId: space.id, path: 'ledger/promise.md', body: '# Promise\n' });
    expect(made.version).toBe('1');
    const byId = await getContextDocument({ ...api, spaceId: space.id, documentId: made.id });
    expect(byId.body).toBe('# Promise\n');
    const byPath = await getContextDocumentByPath({ ...api, spaceId: space.id, path: 'ledger/promise.md' });
    expect(byPath.id).toBe(made.id);
    const listed = await listContextDocuments({ ...api, spaceId: space.id });
    expect(listed.items.map((d) => d.path)).toEqual(['ledger/promise.md']);
  });

  test('a second document at the same path is refused with path_exists', async () => {
    const space = await newSpace();
    await createContextDocument({ ...api, spaceId: space.id, path: 'a.md', body: 'one' });
    const error = await rejection(createContextDocument({ ...api, spaceId: space.id, path: 'a.md', body: 'two' }));
    expect(error.status).toBe(409);
    expect(error.code).toBe('path_exists');
  });

  test('a strict write from a stale version is a revision_conflict', async () => {
    const space = await newSpace();
    const doc = await createContextDocument({ ...api, spaceId: space.id, path: 'b.md', body: 'v1\n' });
    const next = await updateContextDocument({
      ...api, spaceId: space.id, documentId: doc.id, expectedVersion: '1', body: 'v2\n', merge: 'strict',
    });
    expect(next.version).toBe('2');
    const error = await rejection(
      updateContextDocument({ ...api, spaceId: space.id, documentId: doc.id, expectedVersion: '1', body: 'v3\n', merge: 'strict' })
    );
    expect(error.status).toBe(409);
    expect(error.code).toBe('revision_conflict');
    expect(error.currentVersion).toBe('2');
  });

  test('an auto write keeps both sides of disjoint changes', async () => {
    const space = await newSpace();
    const doc = await createContextDocument({ ...api, spaceId: space.id, path: 'c.md', body: 'a\nb\nc\n' });
    await updateContextDocument({ ...api, spaceId: space.id, documentId: doc.id, expectedVersion: '1', body: 'A\nb\nc\n' });
    const merged = await updateContextDocument({
      ...api, spaceId: space.id, documentId: doc.id, expectedVersion: '1', body: 'a\nb\nC\n',
    });
    expect(merged.body).toBe('A\nb\nC\n');
    expect(merged.version).toBe('3');
    const clash = await rejection(
      updateContextDocument({ ...api, spaceId: space.id, documentId: doc.id, expectedVersion: '1', body: 'x\nb\nc\n' })
    );
    expect(clash.code).toBe('revision_conflict');
  });

  test('a deleted document leaves the listing and frees its path', async () => {
    const space = await newSpace();
    const doc = await createContextDocument({ ...api, spaceId: space.id, path: 'd.md', body: 'gone' });
    const deleted = await deleteContextDocument({ ...api, spaceId: space.id, documentId: doc.id, expectedVersion: '1' });
    expect(deleted.retiredAt).toBeTruthy();
    expect((await listContextDocuments({ ...api, spaceId: space.id })).items).toEqual([]);
    const error = await rejection(getContextDocumentByPath({ ...api, spaceId: space.id, path: 'd.md' }));
    expect(error.status).toBe(404);
    await createContextDocument({ ...api, spaceId: space.id, path: 'd.md', body: 'back' });
  });

  test('a binary document is uploaded in parts, committed, and read back', async () => {
    const space = await newSpace();
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const upload = await createContextFile({ ...api, spaceId: space.id, contentType: 'image/png', sizeBytes: bytes.length, sha256 });
    expect(upload.partCount).toBe(1);
    await uploadContextFilePart({ ...api, spaceId: space.id, fileId: upload.fileId, partIndex: 0, content: bytes });
    const doc = await createContextDocument({ ...api, spaceId: space.id, path: 'shot.png', fileId: upload.fileId });
    expect(doc.file?.contentType).toBe('image/png');
    const text = await listContextDocuments({ ...api, spaceId: space.id });
    expect(text.items).toEqual([]);
    const all = await listContextDocuments({ ...api, spaceId: space.id, kinds: ['text', 'binary'] });
    expect(all.items.map((d) => d.path)).toEqual(['shot.png']);
    const read = await readContextFilePart({ ...api, spaceId: space.id, fileId: upload.fileId, partIndex: 0 });
    expect([...read]).toEqual([...bytes]);
  });
});

describe('sessions', () => {
  test('a session registers once, appends in order and reads back', async () => {
    const space = await newSpace();
    const sessionId = crypto.randomUUID();
    const parentSessionId = crypto.randomUUID();
    const made = await registerContextSession({ ...api, spaceId: space.id, sessionId, parentSessionId });
    expect(made.lastSequence).toBe('0');
    expect(made.parentSessionId).toBe(parentSessionId);
    await registerContextSession({ ...api, spaceId: space.id, sessionId, parentSessionId });
    const batch = '{"n":1}\n{"n":2}\n';
    const first = await appendContextSession({ ...api, spaceId: space.id, sessionId, startSequence: '1', contentJsonl: batch });
    expect(first).toEqual({ lastSequence: '2', acceptedThroughSequence: '2', appendedRecords: 2 });
    const again = await appendContextSession({ ...api, spaceId: space.id, sessionId, startSequence: '1', contentJsonl: batch });
    expect(again.appendedRecords).toBe(0);
    expect(again.lastSequence).toBe('2');
    const gap = await rejection(
      appendContextSession({ ...api, spaceId: space.id, sessionId, startSequence: '5', contentJsonl: '{"n":5}\n' })
    );
    expect(gap.code).toBe('sequence_gap');
    expect(gap.currentSequence).toBe('2');
    const records = await readContextSessionRecords({ ...api, spaceId: space.id, sessionId, afterSequence: '1' });
    expect(records).toEqual({ contentJsonl: '{"n":2}\n', lastSequence: '2', nextCursor: '2', hasMore: false });
    expect((await getContextSession({ ...api, spaceId: space.id, sessionId })).lastSequence).toBe('2');
    const listed = await listContextSessions({ ...api, spaceId: space.id, parentSessionId });
    expect(listed.items.map((s) => s.sessionId)).toEqual([sessionId]);
  });
});

test('browser origins and rebound hosts are refused on loopback', () => {
  const req = (headers: Record<string, string>) =>
    new Request('http://127.0.0.1:37643/api/context/spaces', { headers });

  expect(refuseBrowserRequest(req({ Host: 'rebind.example:37643' }), '127.0.0.1')?.status).toBe(403);
  expect(refuseBrowserRequest(req({ Host: 'rebind.example:37643' }), undefined)?.status).toBe(403);
  expect(
    refuseBrowserRequest(req({ Host: '127.0.0.1:37643', Origin: 'http://rebind.example:37643' }), '127.0.0.1')?.status
  ).toBe(403);
  expect(
    refuseBrowserRequest(req({ Host: '127.0.0.1:37643', Origin: 'null' }), '0.0.0.0')?.status
  ).toBe(403);

  expect(refuseBrowserRequest(req({ Host: '127.0.0.1:37643' }), '127.0.0.1')).toBeUndefined();
  expect(refuseBrowserRequest(req({ Host: 'localhost' }), '127.0.0.1')).toBeUndefined();
  expect(refuseBrowserRequest(req({ Host: '[::1]:37643' }), '::1')).toBeUndefined();
  expect(refuseBrowserRequest(req({ Host: '127.0.0.1:37643' }), undefined)).toBeUndefined();
  expect(refuseBrowserRequest(req({ Host: 'rebind.example:37643' }), '0.0.0.0')).toBeUndefined();
});
