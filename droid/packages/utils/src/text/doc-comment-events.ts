import dayjs from 'dayjs';
import customParseFormat from 'dayjs/plugin/customParseFormat';
import utc from 'dayjs/plugin/utc';

import {
  DocCommentEventSchema,
  StoredDocCommentEventSchema,
  docCommentEventPath,
  parseDocCommentEventPath,
} from '@factory/droid-sdk-core/protocol/context';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { assertNever } from '../errors';
import { sha256Hex } from '../files/utils';
import { LOCAL_DOC_COMMENT_DOCUMENT_ID_NAMESPACE } from './constants';

import type {
  DocCommentEventAuthor,
  DocCommentEventFile,
  DocCommentWriter,
  ReadDocCommentEvent,
} from './types';
import type {
  DocComment,
  DocCommentEvent,
  DocRef,
  DocThread,
} from '@factory/droid-sdk-core/protocol/context';

dayjs.extend(customParseFormat);
dayjs.extend(utc);

/** How an event path's name writes its time, as `docCommentEventPath` does. */
const EVENT_PATH_TIME_FORMAT = 'YYYYMMDD[T]HHmmssSSS[Z]';

function readEvent(
  file: DocCommentEventFile,
  documentId: string
): ReadDocCommentEvent | undefined {
  const ids = parseDocCommentEventPath(file.path);

  if (file.version !== '1' || file.body === undefined || !ids) return;
  let json: unknown;

  try {
    json = JSON.parse(file.body);
  } catch (error) {
    // The parse error can quote the body, so log only its name.
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    logWarn('Skipped a doc comment event that is not JSON', { errorName });

    return;
  }

  const event = StoredDocCommentEventSchema.parse(json);

  if (
    !event ||
    event.documentId !== documentId ||
    event.documentId !== ids.documentId ||
    event.threadId !== ids.threadId ||
    event.eventId !== ids.eventId
  ) {
    return;
  }

  return {
    event,
    createdAt: file.createdAt,
    author: {
      principalKind: file.createdByPrincipalKind,
      userId: file.createdByPrincipalId,
      sessionId: event.sessionId,
      toolCallId: event.toolCallId,
      email: event.authorEmail,
    },
  };
}

/**
 * Whether two writers are one for editing and deleting comments: the same
 * kind of principal, the same user and the same session. Readers apply an
 * edit or delete only from the comment's writer.
 */
export function sameWriter(a: DocCommentWriter, b: DocCommentWriter): boolean {
  return (
    a.principalKind === b.principalKind &&
    a.userId === b.userId &&
    a.sessionId === b.sessionId
  );
}

/**
 * The document id of a file in a local shared folder, which has no stored
 * id: a version 8 UUID from the SHA-256 of the file's path in the folder, so
 * every client and machine finds the same `.comments/<documentId>/` folder
 * for a path. Threads stay with the path, so a renamed file leaves its
 * threads under the old name.
 */
export async function localDocCommentDocumentId(path: string): Promise<string> {
  const name = `${LOCAL_DOC_COMMENT_DOCUMENT_ID_NAMESPACE}${path.replaceAll('\\', '/').normalize('NFC')}`;
  const hex = await sha256Hex(new TextEncoder().encode(name));
  // RFC 9562: version nibble 8, variant bits 10 (a nibble from 8 to b).
  const variant = (8 + (parseInt(hex[16]!, 16) % 4)).toString(16);

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

type ThreadStartedEvent = Extract<DocCommentEvent, { type: 'thread.started' }>;

type CommentAddedEvent = Extract<DocCommentEvent, { type: 'comment.added' }>;

/**
 * A new thread from `writer` on `anchor`. Ids not given are new; a caller
 * that shows the thread before it is stored passes the ids it shows.
 */
export function docCommentThreadEvent({
  documentId,
  anchor,
  body,
  writer,
  threadId = crypto.randomUUID(),
  commentId = crypto.randomUUID(),
  eventId = crypto.randomUUID(),
}: {
  documentId: string;
  anchor: ThreadStartedEvent['anchor'];
  body: string;
  writer: DocCommentEventAuthor;
  threadId?: string;
  commentId?: string;
  eventId?: string;
}): ThreadStartedEvent {
  return {
    v: 1,
    type: 'thread.started',
    eventId,
    documentId,
    threadId,
    commentId,
    anchor,
    body,
    sessionId: writer.sessionId,
    toolCallId: null,
    authorEmail: writer.email,
  };
}

/**
 * A reply to a thread from `writer`. Ids not given are new; a caller that
 * shows the reply before it is stored passes the ids it shows.
 */
export function docCommentReplyEvent({
  documentId,
  threadId,
  body,
  writer,
  commentId = crypto.randomUUID(),
  eventId = crypto.randomUUID(),
}: {
  documentId: string;
  threadId: string;
  body: string;
  writer: DocCommentEventAuthor;
  commentId?: string;
  eventId?: string;
}): CommentAddedEvent {
  return {
    v: 1,
    type: 'comment.added',
    eventId,
    documentId,
    threadId,
    commentId,
    body,
    sessionId: writer.sessionId,
    toolCallId: null,
    authorEmail: writer.email,
  };
}

/**
 * The file a new event is created as, once the event passes the write
 * schema. Its name carries a time after every event in `follows` (the doc's
 * events): a local folder's readers order events by the time in their
 * names, which other writers took from their own clocks. Prem orders by its
 * own time, and there the name only sorts a listing. Where the store keeps
 * no record of who wrote a file (`recordsWriter` false, as on a disk), an
 * event must name its session or email.
 */
export function newDocCommentEventFile({
  event,
  follows,
  recordsWriter,
}: {
  event: DocCommentEvent;
  follows: readonly Pick<DocCommentEventFile, 'createdAt'>[];
  recordsWriter: boolean;
}): { path: string; body: string } {
  if (
    !recordsWriter &&
    event.sessionId === null &&
    event.authorEmail === null
  ) {
    throw new MetaError(
      'A comment needs an author: run it from an agent session, or log in with an account that has an email',
      { reason: 'missing_author' }
    );
  }

  DocCommentEventSchema.parse(event);

  const latest = follows.reduce(
    (time, file) => Math.max(time, Date.parse(file.createdAt)),
    0
  );

  return {
    path: docCommentEventPath({
      ...event,
      writtenAt: new Date(Math.max(Date.now(), latest + 1)),
    }),
    body: JSON.stringify(event),
  };
}

/**
 * A comment event file read from a local shared folder, as the reducers take
 * it, or undefined when its name carries no event time. A disk keeps no
 * record of when or by whom a file was stored, so the event's time is the one
 * in its name (the writer's clock), and its writer is the machine's owner:
 * only the owner writes the folder. Writers create these files and never
 * change them, so each is at version 1.
 */
export function localDocCommentEventFile({
  path,
  body,
}: {
  /** The file's path in the folder, `.comments/…`. */
  path: string;
  body: string;
}): DocCommentEventFile | undefined {
  const writtenAt = parseDocCommentEventPath(path)?.writtenAt;

  if (writtenAt === undefined) return undefined;
  // Strict, so a date past its month's end isn't read as a later day.
  const time = dayjs.utc(writtenAt, EVENT_PATH_TIME_FORMAT, true);

  if (!time.isValid()) return undefined;

  return {
    path,
    body,
    version: '1',
    createdAt: time.toISOString(),
    createdByPrincipalKind: 'human',
    createdByPrincipalId: '',
  };
}

/**
 * The threads one doc's event files describe, oldest first, each carrying
 * `doc`. Files that do not parse, whose ids differ from their path, or that
 * changed after they were written are skipped, as are event types and
 * versions this reader does not know. Events apply in their files' createdAt
 * order (Prem's, or a local file's name time), then by event id, and each
 * shows that createdAt as its time. An edit or delete counts only from the
 * comment's own writer and session; anyone may resolve or reopen, and a reply
 * reopens a resolved thread.
 */
export function reduceDocThreads(
  files: readonly DocCommentEventFile[],
  document: {
    /** The id in the event files' paths and bodies. */
    documentId: string;
    doc: DocRef;
    path: string;
    version: string;
  }
): DocThread[] {
  const events: ReadDocCommentEvent[] = [];

  for (const file of files) {
    const read = readEvent(file, document.documentId);

    if (read) events.push(read);
  }

  events.sort(
    (a, b) =>
      Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
      a.event.eventId.localeCompare(b.event.eventId)
  );
  const threads = new Map<string, DocThread>();
  const comments = new Map<string, DocComment>();

  for (const { event, createdAt, author } of events) {
    const thread = threads.get(event.threadId);

    if (event.type === 'thread.started') {
      if (thread || comments.has(event.commentId)) continue;

      const comment: DocComment = {
        id: event.commentId,
        threadId: event.threadId,
        author,
        body: event.body,
        createdAt,
        editedAt: null,
        deletedAt: null,
      };

      comments.set(comment.id, comment);
      threads.set(event.threadId, {
        id: event.threadId,
        doc: document.doc,
        documentPath: document.path,
        documentVersion: document.version,
        anchor: event.anchor,
        resolvedAt: null,
        resolvedBy: null,
        createdAt,
        comments: [comment],
      });
      continue;
    }

    if (!thread) continue;

    switch (event.type) {
      case 'comment.added': {
        if (comments.has(event.commentId)) break;

        const comment: DocComment = {
          id: event.commentId,
          threadId: thread.id,
          author,
          body: event.body,
          createdAt,
          editedAt: null,
          deletedAt: null,
        };

        comments.set(comment.id, comment);
        thread.comments.push(comment);
        thread.resolvedAt = null;
        thread.resolvedBy = null;
        break;
      }
      case 'comment.edited':
      case 'comment.deleted': {
        const comment = comments.get(event.commentId);

        if (
          !comment ||
          comment.threadId !== thread.id ||
          comment.deletedAt ||
          !sameWriter(comment.author, author)
        ) {
          break;
        }

        if (event.type === 'comment.edited') {
          comment.body = event.body;
          comment.editedAt = createdAt;
        } else {
          comment.body = '';
          comment.deletedAt = createdAt;
        }

        break;
      }
      case 'thread.resolved':
        thread.resolvedAt = createdAt;
        thread.resolvedBy = author;
        break;
      case 'thread.reopened':
        thread.resolvedAt = null;
        thread.resolvedBy = null;
        break;
      default:
        assertNever(event);
    }
  }

  return [...threads.values()];
}

/**
 * Whether every comment on the thread is deleted; such threads are hidden from
 * thread lists.
 */
export function isHiddenThread(thread: Pick<DocThread, 'comments'>): boolean {
  return thread.comments.every(({ deletedAt }) => deletedAt !== null);
}
