/**
 * The shared folders ("spaces") Factory keeps on its Context API server
 * (`/api/context`, typed in `@factory/droid-sdk-core/protocol/context`),
 * kept here in one SQLite file so they work on this computer alone: spaces,
 * versioned documents with their revisions, files uploaded in parts, and
 * session transcripts appended by sequence.
 *
 * Every write is a transaction. Versions and sequences are decimal strings
 * on the wire, as the protocol's are, and integers here.
 */
import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import {
  CONTEXT_FILE_MAX_BYTES,
  CONTEXT_FILE_PART_MAX_BYTES,
  CONTEXT_FILE_PENDING_TTL_SECONDS,
} from '@factory/droid-sdk-core/protocol/context/constants';
import { contextFilePathMatchesType } from '@factory/droid-sdk-core/protocol/context/schemas';

import { mergeText } from './merge';

import type {
  ContextDocumentMetadataSchema,
  ContextDocumentSchema,
  ContextFileUploadSchema,
  ContextSessionSchema,
  ContextSpaceSchema,
} from '@factory/droid-sdk-core/protocol/context/schemas';
import type { z } from 'zod';

// The protocol's shapes (its type exports are not in the recovered source).
type ContextSpace = z.infer<typeof ContextSpaceSchema>;
type ContextDocumentMetadata = z.infer<typeof ContextDocumentMetadataSchema>;
type ContextDocument = z.infer<typeof ContextDocumentSchema>;
type ContextFileUpload = z.infer<typeof ContextFileUploadSchema>;
type ContextSession = z.infer<typeof ContextSessionSchema>;

/** Who wrote it: this computer has one person, Droid's airgapped user. */
const PRINCIPAL = { kind: 'human', id: 'airgapped-user' } as const;

/** A refusal in the protocol's terms (`ContextErrorResponseSchema`). */
export class ContextStoreError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    detail: string,
    readonly extra: { expectedVersion?: string; currentVersion?: string; currentSequence?: string } = {}
  ) {
    super(detail);
  }
}

const notFound = (what: string) => new ContextStoreError(404, 'not_found', `${what} not found.`);

interface SpaceRow {
  id: string;
  name: string;
  access_scope: 'organization' | 'members';
  created_at: string;
  updated_at: string;
}
interface DocumentRow {
  id: string;
  space_id: string;
  path: string;
  version: number;
  body: string;
  file_id: string | null;
  retired_at: string | null;
  created_at: string;
  updated_at: string;
}
interface FileRow {
  id: string;
  space_id: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  part_count: number;
  expires_at: string;
  committed: number;
}
interface SessionRow {
  space_id: string;
  session_id: string;
  parent_session_id: string | null;
  last_sequence: number;
  created_at: string;
  updated_at: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS spaces (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, access_scope TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL, path TEXT NOT NULL,
  version INTEGER NOT NULL, body TEXT NOT NULL, file_id TEXT,
  retired_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS documents_live_path
  ON documents (space_id, path) WHERE retired_at IS NULL;
CREATE TABLE IF NOT EXISTS revisions (
  document_id TEXT NOT NULL, revision INTEGER NOT NULL, path TEXT NOT NULL,
  body TEXT NOT NULL, file_id TEXT, is_deleted INTEGER NOT NULL,
  created_at TEXT NOT NULL, PRIMARY KEY (document_id, revision));
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL, content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, part_count INTEGER NOT NULL,
  expires_at TEXT NOT NULL, committed INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS file_parts (
  file_id TEXT NOT NULL, part_index INTEGER NOT NULL, bytes BLOB NOT NULL,
  PRIMARY KEY (file_id, part_index));
CREATE TABLE IF NOT EXISTS sessions (
  space_id TEXT NOT NULL, session_id TEXT NOT NULL, parent_session_id TEXT,
  last_sequence INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (space_id, session_id));
CREATE TABLE IF NOT EXISTS session_records (
  space_id TEXT NOT NULL, session_id TEXT NOT NULL, sequence INTEGER NOT NULL,
  line TEXT NOT NULL, PRIMARY KEY (space_id, session_id, sequence));
`;

const now = () => new Date().toISOString();

function attribution(created: string, updated: string) {
  return {
    createdByPrincipalKind: PRINCIPAL.kind,
    createdByPrincipalId: PRINCIPAL.id,
    updatedByPrincipalKind: PRINCIPAL.kind,
    updatedByPrincipalId: PRINCIPAL.id,
    createdAt: created,
    updatedAt: updated,
  };
}

export class ContextStore {
  private readonly db: Database;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // Spaces -----------------------------------------------------------------

  createSpace(name: string, accessScope: 'organization' | 'members'): ContextSpace {
    const at = now();
    const row: SpaceRow = { id: randomUUID(), name: name.trim(), access_scope: accessScope, created_at: at, updated_at: at };
    this.db
      .query('INSERT INTO spaces VALUES ($id, $name, $scope, $at, $at)')
      .run({ $id: row.id, $name: row.name, $scope: accessScope, $at: at });
    return this.spaceOf(row);
  }

  listSpaces(limit: number, cursor?: string): { items: ContextSpace[]; nextCursor?: string } {
    const rows = this.db
      .query<SpaceRow, [string, number]>('SELECT * FROM spaces WHERE id > ? ORDER BY id LIMIT ?')
      .all(cursor ?? '', limit + 1);
    return page(rows.map((r) => this.spaceOf(r)), limit, (s) => s.id);
  }

  getSpace(spaceId: string): ContextSpace {
    return this.spaceOf(this.spaceRow(spaceId));
  }

  private spaceRow(spaceId: string): SpaceRow {
    const row = this.db.query<SpaceRow, [string]>('SELECT * FROM spaces WHERE id = ?').get(spaceId);
    if (!row) throw notFound('Space');
    return row;
  }

  private spaceOf(row: SpaceRow): ContextSpace {
    return { id: row.id, name: row.name, accessScope: row.access_scope, ...attribution(row.created_at, row.updated_at) };
  }

  // Documents ----------------------------------------------------------------

  listDocuments(
    spaceId: string,
    options: { limit: number; cursor?: string; state?: 'active' | 'deleted' | 'all'; kinds: ('text' | 'binary')[] }
  ): { items: ContextDocumentMetadata[]; nextCursor?: string } {
    this.spaceRow(spaceId);
    const state = options.state ?? 'active';
    const rows = this.db
      .query<DocumentRow, [string, string]>('SELECT * FROM documents WHERE space_id = ? AND path > ? ORDER BY path, version')
      .all(spaceId, options.cursor ?? '')
      .filter((r) => (state === 'all' ? true : state === 'active' ? r.retired_at === null : r.retired_at !== null))
      .filter((r) => options.kinds.includes(r.file_id ? 'binary' : 'text'));
    return page(rows.slice(0, options.limit + 1).map((r) => this.metadataOf(r)), options.limit, (d) => d.path);
  }

  createDocument(spaceId: string, path: string, content: { body?: string; fileId?: string }): ContextDocumentMetadata {
    this.spaceRow(spaceId);
    return this.db.transaction(() => {
      if (this.liveAt(spaceId, path)) {
        throw new ContextStoreError(409, 'path_exists', 'A document already exists at this path.');
      }
      const fileId = content.fileId ? this.commitFile(spaceId, content.fileId, path) : null;
      const at = now();
      const row: DocumentRow = {
        id: randomUUID(), space_id: spaceId, path, version: 1, body: content.body ?? '',
        file_id: fileId, retired_at: null, created_at: at, updated_at: at,
      };
      this.db
        .query('INSERT INTO documents VALUES ($id, $space, $path, 1, $body, $file, NULL, $at, $at)')
        .run({ $id: row.id, $space: spaceId, $path: path, $body: row.body, $file: fileId, $at: at });
      this.recordRevision(row, false);
      return this.metadataOf(row);
    })();
  }

  getDocument(spaceId: string, documentId: string): ContextDocument {
    return this.documentOf(this.documentRow(spaceId, documentId));
  }

  getDocumentByPath(spaceId: string, path: string): ContextDocument {
    this.spaceRow(spaceId);
    const row = this.liveAt(spaceId, path);
    if (!row) throw notFound('Document');
    return this.documentOf(row);
  }

  /**
   * A write from `expectedVersion`: strict wants the current version; auto
   * also merges changes made since it when they touch other lines.
   */
  updateDocument(
    spaceId: string,
    documentId: string,
    write: { expectedVersion: string; body?: string; fileId?: string; merge?: 'auto' | 'strict' }
  ): ContextDocument {
    return this.db.transaction(() => {
      const row = this.documentRow(spaceId, documentId);
      if (row.retired_at) throw notFound('Document');
      const expected = Number(write.expectedVersion);
      let body = write.body ?? '';
      if (expected !== row.version) {
        const base = write.merge === 'auto' && write.fileId === undefined && !row.file_id
          ? this.revisionBody(row.id, expected)
          : undefined;
        const merged = base === undefined ? undefined : mergeText(base, body, row.body);
        if (merged === undefined) throw this.conflict(write.expectedVersion, row.version);
        body = merged;
      }
      const fileId = write.fileId ? this.commitFile(spaceId, write.fileId, row.path) : null;
      const next: DocumentRow = { ...row, version: row.version + 1, body: fileId ? '' : body, file_id: fileId, updated_at: now() };
      this.db
        .query('UPDATE documents SET version = $v, body = $body, file_id = $file, updated_at = $at WHERE id = $id')
        .run({ $v: next.version, $body: next.body, $file: fileId, $at: next.updated_at, $id: row.id });
      this.recordRevision(next, false);
      return this.documentOf(next);
    })();
  }

  deleteDocument(spaceId: string, documentId: string, expectedVersion: string): ContextDocumentMetadata {
    return this.db.transaction(() => {
      const row = this.documentRow(spaceId, documentId);
      if (row.retired_at) throw notFound('Document');
      if (Number(expectedVersion) !== row.version) throw this.conflict(expectedVersion, row.version);
      const at = now();
      const next: DocumentRow = { ...row, version: row.version + 1, retired_at: at, updated_at: at };
      this.db
        .query('UPDATE documents SET version = $v, retired_at = $at, updated_at = $at WHERE id = $id')
        .run({ $v: next.version, $at: at, $id: row.id });
      this.recordRevision(next, true);
      return this.metadataOf(next);
    })();
  }

  private conflict(expected: string, current: number): ContextStoreError {
    return new ContextStoreError(409, 'revision_conflict', 'The document changed since the expected version.', {
      expectedVersion: expected,
      currentVersion: String(current),
    });
  }

  private liveAt(spaceId: string, path: string): DocumentRow | null {
    return this.db
      .query<DocumentRow, [string, string]>('SELECT * FROM documents WHERE space_id = ? AND path = ? AND retired_at IS NULL')
      .get(spaceId, path);
  }

  private documentRow(spaceId: string, documentId: string): DocumentRow {
    this.spaceRow(spaceId);
    const row = this.db
      .query<DocumentRow, [string, string]>('SELECT * FROM documents WHERE id = ? AND space_id = ?')
      .get(documentId, spaceId);
    if (!row) throw notFound('Document');
    return row;
  }

  private revisionBody(documentId: string, revision: number): string | undefined {
    return (
      this.db
        .query<{ body: string }, [string, number]>('SELECT body FROM revisions WHERE document_id = ? AND revision = ?')
        .get(documentId, revision)?.body ?? undefined
    );
  }

  private recordRevision(row: DocumentRow, deleted: boolean): void {
    this.db
      .query('INSERT INTO revisions VALUES ($doc, $rev, $path, $body, $file, $deleted, $at)')
      .run({ $doc: row.id, $rev: row.version, $path: row.path, $body: row.body, $file: row.file_id, $deleted: deleted ? 1 : 0, $at: row.updated_at });
  }

  private metadataOf(row: DocumentRow): ContextDocumentMetadata {
    const file = row.file_id ? this.fileRow(row.space_id, row.file_id) : undefined;
    return {
      id: row.id,
      spaceId: row.space_id,
      path: row.path,
      version: String(row.version),
      retiredAt: row.retired_at,
      ...attribution(row.created_at, row.updated_at),
      ...(file
        ? {
            file: {
              fileId: file.id,
              contentType: file.content_type,
              sizeBytes: file.size_bytes,
              sha256: file.sha256,
              partSizeBytes: CONTEXT_FILE_PART_MAX_BYTES,
              partCount: file.part_count,
            },
          }
        : {}),
    };
  }

  private documentOf(row: DocumentRow): ContextDocument {
    return { ...this.metadataOf(row), body: row.body };
  }

  // Files ------------------------------------------------------------------

  createFile(spaceId: string, request: { contentType: string; sizeBytes: number; sha256: string }): ContextFileUpload {
    this.spaceRow(spaceId);
    const max = CONTEXT_FILE_MAX_BYTES[request.contentType as keyof typeof CONTEXT_FILE_MAX_BYTES];
    if (max === undefined || request.sizeBytes > max) {
      throw new ContextStoreError(413, 'file_too_large', 'The file is larger than this type allows.');
    }
    this.dropExpiredUploads();
    const id = randomUUID();
    const partCount = Math.ceil(request.sizeBytes / CONTEXT_FILE_PART_MAX_BYTES);
    const expiresAt = new Date(Date.now() + CONTEXT_FILE_PENDING_TTL_SECONDS * 1000).toISOString();
    this.db
      .query('INSERT INTO files VALUES ($id, $space, $type, $size, $sha, $parts, $expires, 0)')
      .run({ $id: id, $space: spaceId, $type: request.contentType, $size: request.sizeBytes, $sha: request.sha256, $parts: partCount, $expires: expiresAt });
    return { fileId: id, partSizeBytes: CONTEXT_FILE_PART_MAX_BYTES, partCount, expiresAt };
  }

  putFilePart(spaceId: string, fileId: string, partIndex: number, bytes: Uint8Array): void {
    const file = this.fileRow(spaceId, fileId);
    if (file.committed) throw new ContextStoreError(409, 'file_committed', 'The file is already committed.');
    if (partIndex >= file.part_count || bytes.byteLength > CONTEXT_FILE_PART_MAX_BYTES) {
      throw new ContextStoreError(400, 'invalid_part', 'This part does not belong to the file.');
    }
    this.db.query('INSERT OR REPLACE INTO file_parts VALUES (?, ?, ?)').run(fileId, partIndex, bytes);
  }

  readFilePart(spaceId: string, fileId: string, partIndex: number): Uint8Array<ArrayBuffer> {
    const file = this.fileRow(spaceId, fileId);
    if (!file.committed) throw notFound('File');
    const part = this.db
      .query<{ bytes: Uint8Array }, [string, number]>('SELECT bytes FROM file_parts WHERE file_id = ? AND part_index = ?')
      .get(fileId, partIndex);
    if (!part) throw notFound('File part');
    return new Uint8Array(part.bytes);
  }

  deleteFile(spaceId: string, fileId: string): void {
    const file = this.fileRow(spaceId, fileId);
    if (file.committed) throw new ContextStoreError(409, 'file_committed', 'A committed file is removed with its document.');
    this.db.transaction(() => {
      this.db.query('DELETE FROM file_parts WHERE file_id = ?').run(fileId);
      this.db.query('DELETE FROM files WHERE id = ?').run(fileId);
    })();
  }

  /**
   * Uploads nobody committed in time can never be committed (`commitFile`
   * refuses them), so their bytes go: without this an abandoned upload of up
   * to 10 MB stayed in the database for good.
   */
  private dropExpiredUploads(): void {
    const at = now();
    this.db.transaction(() => {
      this.db
        .query('DELETE FROM file_parts WHERE file_id IN (SELECT id FROM files WHERE committed = 0 AND expires_at < ?)')
        .run(at);
      this.db.query('DELETE FROM files WHERE committed = 0 AND expires_at < ?').run(at);
    })();
  }

  /** A pending file becomes a document's contents: whole, matching, in time. */
  private commitFile(spaceId: string, fileId: string, path: string): string {
    const file = this.fileRow(spaceId, fileId);
    const refuse = (detail: string) => new ContextStoreError(400, 'invalid_file', detail);
    if (file.committed) throw refuse('The file is already committed.');
    if (Date.parse(file.expires_at) < Date.now()) throw refuse('The upload expired.');
    if (!contextFilePathMatchesType(path, file.content_type)) {
      // The code the desktop app reads (`Aau`, R:898123).
      throw new ContextStoreError(400, 'file_extension_mismatch', "The path's extension does not match the file type.");
    }
    const parts = this.db
      .query<{ bytes: Uint8Array }, [string]>('SELECT bytes FROM file_parts WHERE file_id = ? ORDER BY part_index')
      .all(fileId);
    if (parts.length !== file.part_count) throw refuse('Not every part was uploaded.');
    const hash = createHash('sha256');
    let size = 0;
    for (const part of parts) {
      hash.update(part.bytes);
      size += part.bytes.byteLength;
    }
    if (size !== file.size_bytes || hash.digest('hex') !== file.sha256) throw refuse('The uploaded bytes do not match.');
    this.db.query('UPDATE files SET committed = 1 WHERE id = ?').run(fileId);
    return fileId;
  }

  private fileRow(spaceId: string, fileId: string): FileRow {
    const row = this.db.query<FileRow, [string, string]>('SELECT * FROM files WHERE id = ? AND space_id = ?').get(fileId, spaceId);
    if (!row) throw notFound('File');
    return row;
  }

  // Sessions ---------------------------------------------------------------

  /** Registers a session, or confirms an identical earlier registration. */
  registerSession(spaceId: string, sessionId: string, parentSessionId?: string): ContextSession {
    this.spaceRow(spaceId);
    const existing = this.sessionRowOrNull(spaceId, sessionId);
    if (existing) {
      if ((existing.parent_session_id ?? undefined) !== parentSessionId) {
        throw new ContextStoreError(409, 'session_parent_mismatch', 'The session is registered under another parent.');
      }
      return this.sessionOf(existing);
    }
    const at = now();
    const row: SessionRow = { space_id: spaceId, session_id: sessionId, parent_session_id: parentSessionId ?? null, last_sequence: 0, created_at: at, updated_at: at };
    this.db
      .query('INSERT INTO sessions VALUES ($space, $session, $parent, 0, $at, $at)')
      .run({ $space: spaceId, $session: sessionId, $parent: row.parent_session_id, $at: at });
    return this.sessionOf(row);
  }

  listSessions(spaceId: string, options: { limit: number; cursor?: string; parentSessionId?: string }) {
    this.spaceRow(spaceId);
    const rows = this.db
      .query<SessionRow, [string, string]>('SELECT * FROM sessions WHERE space_id = ? AND session_id > ? ORDER BY session_id')
      .all(spaceId, options.cursor ?? '')
      .filter((r) =>
        options.parentSessionId === undefined
          ? true
          : options.parentSessionId === 'root'
            ? r.parent_session_id === null
            : r.parent_session_id === options.parentSessionId
      );
    return page(rows.slice(0, options.limit + 1).map((r) => this.sessionOf(r)), options.limit, (s) => s.sessionId);
  }

  getSession(spaceId: string, sessionId: string): ContextSession {
    this.spaceRow(spaceId);
    const row = this.sessionRowOrNull(spaceId, sessionId);
    if (!row) throw notFound('Session');
    return this.sessionOf(row);
  }

  /**
   * Appends records from `startSequence`. A batch the server already holds
   * line for line is a no-op, so a lost response can be retried; anything
   * else not starting right after the last record is a `sequence_gap`.
   */
  appendSession(spaceId: string, sessionId: string, startSequence: string, contentJsonl: string) {
    return this.db.transaction(() => {
      const row = this.sessionRowOrNull(spaceId, sessionId);
      if (!row) throw notFound('Session');
      const records = contentJsonl.slice(0, -1).split('\n');
      const start = Number(startSequence);
      const last = row.last_sequence;
      const gap = () =>
        new ContextStoreError(409, 'sequence_gap', 'The batch does not continue the transcript.', { currentSequence: String(last) });
      if (start > last + 1) throw gap();
      // The part already held must match it exactly.
      const held = Math.min(records.length, last - start + 1);
      for (let k = 0; k < held; k++) {
        const stored = this.db
          .query<{ line: string }, [string, string, number]>('SELECT line FROM session_records WHERE space_id = ? AND session_id = ? AND sequence = ?')
          .get(spaceId, sessionId, start + k);
        if (stored?.line !== records[k]) throw gap();
      }
      const fresh = records.slice(held);
      const insert = this.db.query('INSERT INTO session_records VALUES (?, ?, ?, ?)');
      fresh.forEach((line, k) => insert.run(spaceId, sessionId, last + 1 + k, line));
      const lastSequence = last + fresh.length;
      if (fresh.length > 0) {
        this.db
          .query('UPDATE sessions SET last_sequence = ?, updated_at = ? WHERE space_id = ? AND session_id = ?')
          .run(lastSequence, now(), spaceId, sessionId);
      }
      return {
        lastSequence: String(lastSequence),
        acceptedThroughSequence: String(start + records.length - 1),
        appendedRecords: fresh.length,
      };
    })();
  }

  readSessionRecords(spaceId: string, sessionId: string, options: { afterSequence: string; limit: number; maxBytes: number }) {
    const row = this.sessionRowOrNull(spaceId, sessionId);
    if (!row) throw notFound('Session');
    const after = Number(options.afterSequence);
    const rows = this.db
      .query<{ sequence: number; line: string }, [string, string, number, number]>(
        'SELECT sequence, line FROM session_records WHERE space_id = ? AND session_id = ? AND sequence > ? ORDER BY sequence LIMIT ?'
      )
      .all(spaceId, sessionId, after, options.limit);
    let content = '';
    let cursor = after;
    for (const record of rows) {
      const next = `${record.line}\n`;
      if (content && Buffer.byteLength(content + next) > options.maxBytes) break;
      content += next;
      cursor = record.sequence;
    }
    return {
      contentJsonl: content,
      lastSequence: String(row.last_sequence),
      nextCursor: String(cursor),
      hasMore: cursor < row.last_sequence,
    };
  }

  private sessionRowOrNull(spaceId: string, sessionId: string): SessionRow | null {
    return this.db
      .query<SessionRow, [string, string]>('SELECT * FROM sessions WHERE space_id = ? AND session_id = ?')
      .get(spaceId, sessionId);
  }

  private sessionOf(row: SessionRow): ContextSession {
    return {
      sessionId: row.session_id,
      spaceId: row.space_id,
      parentSessionId: row.parent_session_id,
      ownerKind: PRINCIPAL.kind,
      ownerId: PRINCIPAL.id,
      lastSequence: String(row.last_sequence),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}

/** A page of `limit` items and the cursor after it when more follow. */
function page<T>(items: T[], limit: number, key: (item: T) => string): { items: T[]; nextCursor?: string } {
  if (items.length <= limit) return { items };
  const shown = items.slice(0, limit);
  return { items: shown, nextCursor: key(shown[shown.length - 1]!) };
}
