import { readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
  CONTEXT_BODY_MAX_BYTES,
  CONTEXT_PAGE_MAX_LIMIT,
  DOC_COMMENTS_PREFIX,
  DOC_COMMENTS_READ_EVENTS_LOG,
  parseDocCommentEventPath,
} from '@factory/droid-sdk-core/protocol/context';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import {
  createContextDocument,
  getContextDocument,
  getContextDocumentByPath,
  listContextDocuments,
} from '@factory/droid-sdk-ext/node';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getAuthedUser } from '@factory/runtime/auth';
import {
  getErrorCode,
  isMissingPathError,
} from '@factory/utils/errors/errorCode';
import { mapConcurrently } from '@factory/utils/promise';
import {
  docCommentReplyEvent,
  isHiddenThread,
  localDocCommentDocumentId,
  localDocCommentEventFile,
  newDocCommentEventFile,
  placeThreads,
  reduceDocThreads,
  sameWriter,
} from '@factory/utils/text';

import type {
  DocCommentRef,
  DocCommentsClient,
  DocCommentsContextApi,
  DocCommentWriter,
  PlacedDocThread,
  ThreadResolutionResult,
} from '@/entrypoints/space/types';
import { getRuntimeAuthConfig } from '@/environment';
import {
  hasErrorCode,
  isDefiniteRejection,
  isNotFound,
  runWrite,
  unknownOutcome,
} from '@/services/space-sync/api';
import { readBoundedRegularFile } from '@/utils/boundedFileRead';

import type {
  ContextDocument,
  DocComment,
  DocCommentAttribution,
  DocCommentEvent,
  DocRef,
  DocThread,
  ListContextDocumentsResponse,
} from '@factory/droid-sdk-core/protocol/context';
import type { ContextApiOptions } from '@factory/droid-sdk-ext/node';
import type { DocCommentEventFile } from '@factory/utils/text';
import type { Dirent } from 'node:fs';

type ContextDocumentListItem = ListContextDocumentsResponse['items'][number];

export function premContextApi(
  apiOptions: ContextApiOptions
): DocCommentsContextApi {
  return {
    listDocuments: (query) =>
      listContextDocuments({
        ...apiOptions,
        ...query,
        include: 'body',
        limit: CONTEXT_PAGE_MAX_LIMIT,
      }),
    getDocument: (query) => getContextDocument({ ...apiOptions, ...query }),
    getDocumentByPath: (query) =>
      getContextDocumentByPath({ ...apiOptions, ...query }),
    createDocument: (request) =>
      createContextDocument({ ...apiOptions, ...request }),
  };
}

/**
 * Prem records the writer from the credential itself, so a credentials hiccup
 * here never blocks a write: the email only labels a comment, and readers
 * still check the writer of an edit or delete.
 */
async function loginUser(): Promise<
  Pick<DocCommentWriter, 'userId' | 'email'>
> {
  try {
    const user = await getAuthedUser(getRuntimeAuthConfig());

    return { userId: user?.userId || null, email: user?.email || null };
  } catch (error) {
    logWarn('[DocComments] Could not read the login', { cause: error });

    return { userId: null, email: null };
  }
}

/** The agent's session when an agent runs the CLI, and the login's user and email when they're known. */
export async function currentDocCommentWriter(): Promise<DocCommentWriter> {
  return {
    sessionId: process.env.FACTORY_SESSION_ID || null,
    ...(await loginUser()),
  };
}

function bodyBytes(files: ContextDocumentListItem[]): number {
  let total = 0;

  for (const file of files) total += Buffer.byteLength(file.body ?? '');

  return total;
}

function threadNotFound(
  threadId: string,
  where: 'space' | 'folder'
): MetaError {
  return new MetaError(`No thread ${threadId} in this ${where}`, {
    reason: 'thread_not_found',
  });
}

function commentNotFound(commentId: string, threadId: string): MetaError {
  return new MetaError(`No comment ${commentId} in thread ${threadId}`, {
    reason: 'comment_not_found',
  });
}

/**
 * Names the writer by ids only: an email comes from the event and could hold
 * terminal escapes. A local folder records no user, only the session.
 */
function writerName(author: DocCommentAttribution): string {
  if (author.sessionId) return `agent ${author.sessionId}`;

  return author.userId ? `user ${author.userId}` : 'a person at a terminal';
}

function notCommentAuthor(comment: DocComment): MetaError {
  return new MetaError(
    `Comment ${comment.id} was written by ${writerName(comment.author)}; only its writer can edit or delete it`,
    { reason: 'not_comment_author' }
  );
}

function threadDeleted(threadId: string): MetaError {
  return new MetaError(`Every comment on thread ${threadId} was deleted`, {
    reason: 'thread_deleted',
  });
}

function commentDeleted(commentId: string): MetaError {
  return new MetaError(`Comment ${commentId} was deleted`, {
    reason: 'comment_deleted',
  });
}

/** The fields every event the CLI posts on a thread carries. */
function threadEventFields({
  documentId,
  threadId,
  writer: { email, sessionId },
}: {
  documentId: string;
  threadId: string;
  writer: DocCommentWriter;
}) {
  return {
    v: 1,
    eventId: crypto.randomUUID(),
    documentId,
    threadId,
    sessionId,
    toolCallId: null,
    authorEmail: email,
  } as const;
}

function documentRetired(documentId: string): MetaError {
  return new MetaError('The doc this thread is on was deleted', {
    reason: 'document_retired',
    docId: documentId,
  });
}

/** A doc with every comment event file it has. */
interface CommentedDocument {
  /** The id in its event files' paths and bodies. */
  id: string;
  /** Its path in the space or folder, `/`-separated. */
  path: string;
  body: string;
  /** The version comment anchors name. */
  version: string;
  /** What its threads point readers to. */
  doc: DocRef;
  events: DocCommentEventFile[];
}

/**
 * Where a comments client reads docs and their comment event files, and
 * creates new event files: a Prem space, or a local shared folder on this
 * disk. Threads, replies and their rules are the client's, the same for
 * either.
 */
interface DocCommentsStore {
  /** What errors call it. */
  kind: 'space' | 'folder';
  /** Whether it records who wrote each file, as Prem records the login; a disk doesn't. */
  recordsWriter: boolean;
  /** The doc at `path`; throws when no doc is there. */
  documentAt(path: string): Promise<CommentedDocument>;
  /** Every doc with comment events. A doc that is gone takes its threads with it. */
  commentedDocuments(): Promise<CommentedDocument[]>;
  /** The ids of docs with a folder for this thread under `.comments/`. */
  threadDocumentIds(threadId: string): AsyncIterable<string>;
  /** The doc, or undefined when it is gone. */
  commentedDocument(documentId: string): Promise<CommentedDocument | undefined>;
  /**
   * The doc's event files, read again after a change to `threadId`, once
   * that thread's files read the same twice in a row where a read alone
   * might miss one.
   */
  settledDocumentEvents(
    documentId: string,
    threadId: string
  ): Promise<DocCommentEventFile[]>;
  /** Creates the file, and returns it as stored. */
  createEventFile(file: {
    path: string;
    body: string;
  }): Promise<DocCommentEventFile>;
}

function documentThreads(
  document: CommentedDocument,
  events: readonly DocCommentEventFile[] = document.events
): DocThread[] {
  return reduceDocThreads(events, {
    documentId: document.id,
    doc: document.doc,
    path: document.path,
    version: document.version,
  });
}

/** Each of `threads`, the doc's by default, with where it sits in its body. */
function placeDocThreads(
  document: CommentedDocument,
  threads: DocThread[] = documentThreads(document)
): PlacedDocThread[] {
  const placements = placeThreads(document.body, document.version, threads);

  return threads.map((thread) => ({
    thread,
    placement: placements.get(thread.id) ?? {
      state: 'outdated',
      docVersion: document.version,
    },
  }));
}

/** The doc's threads `list` shows: a hidden thread is left out. */
function listedDocThreads(document: CommentedDocument): PlacedDocThread[] {
  return placeDocThreads(
    document,
    documentThreads(document).filter((thread) => !isHiddenThread(thread))
  );
}

/** Lists, gets and replies to the threads `store` holds. */
function docCommentsClient(
  store: DocCommentsStore,
  writer: () => Promise<DocCommentWriter>
): DocCommentsClient {
  /**
   * The thread, with its doc. A hidden thread, whose every comment is
   * deleted, fails with its own reason rather than as not found, so a caller
   * holding its id knows to stop; `includeHidden` finds it, so deleting its
   * last comment again, as a retry after an unknown outcome does, says it was
   * already deleted.
   */
  async function findThread(
    threadId: string,
    { includeHidden = false } = {}
  ): Promise<{ document: CommentedDocument; placed: PlacedDocThread }> {
    let retiredDocumentId: string | null = null;

    // A stray event can put this thread id under another doc's folder; the
    // thread is where its events rebuild it. Every event of the doc is read,
    // not just this thread's folder: comment ids are unique per doc, so a
    // thread reusing one is dropped here as it is in list.
    for await (const documentId of store.threadDocumentIds(threadId)) {
      const document = await store.commentedDocument(documentId);

      if (!document) {
        retiredDocumentId ??= documentId;
        continue;
      }

      const placed = placeDocThreads(document).find(
        ({ thread }) => thread.id === threadId
      );

      if (!placed) continue;

      if (!includeHidden && isHiddenThread(placed.thread)) {
        throw threadDeleted(threadId);
      }

      return { document, placed };
    }

    if (retiredDocumentId !== null) throw documentRetired(retiredDocumentId);

    throw threadNotFound(threadId, store.kind);
  }

  /** Creates the file for `event`, after every event the doc had when read. */
  async function createEvent(
    document: CommentedDocument,
    event: DocCommentEvent
  ): Promise<DocCommentEventFile> {
    return await store.createEventFile(
      newDocCommentEventFile({
        event,
        follows: document.events,
        recordsWriter: store.recordsWriter,
      })
    );
  }

  /** Creates `event` on its thread, and the thread rebuilt with it. */
  async function postToThread(
    document: CommentedDocument,
    event: DocCommentEvent
  ): Promise<DocThread> {
    const stored = await createEvent(document, event);
    const thread = documentThreads(document, [...document.events, stored]).find(
      ({ id }) => id === event.threadId
    );

    if (!thread) throw threadNotFound(event.threadId, store.kind);

    return thread;
  }

  async function setResolved(
    threadId: string,
    resolved: boolean
  ): Promise<ThreadResolutionResult> {
    const { document, placed } = await findThread(threadId);

    if ((placed.thread.resolvedAt !== null) === resolved) {
      return { thread: placed.thread, changed: false };
    }

    const thread = await postToThread(document, {
      ...threadEventFields({
        documentId: document.id,
        threadId,
        writer: await writer(),
      }),
      type: resolved ? 'thread.resolved' : 'thread.reopened',
    });

    return { thread, changed: true };
  }

  /**
   * The comment, refused unless the caller wrote it. Without the login's user,
   * only the session is checked here; on Prem, readers check the rest after
   * the post. `writerVerified` is false when that left nothing to check: no
   * login user and a comment written from a terminal, where every session is
   * null. A store that records no writer reads every event as the machine
   * owner's, so readers there match the session alone, as this check does.
   */
  async function findOwnComment(
    { threadId, commentId }: DocCommentRef,
    options?: { includeHidden?: boolean }
  ) {
    const { document, placed } = await findThread(threadId, options);
    const comment = placed.thread.comments.find(({ id }) => id === commentId);

    if (!comment) throw commentNotFound(commentId, threadId);

    const caller = await writer();

    if (
      comment.author.sessionId !== caller.sessionId ||
      (store.recordsWriter &&
        caller.userId !== null &&
        comment.author.userId !== caller.userId)
    ) {
      throw notCommentAuthor(comment);
    }

    const writerVerified =
      !store.recordsWriter ||
      caller.userId !== null ||
      comment.author.sessionId !== null;

    return { caller, comment, document, writerVerified };
  }

  /**
   * Posts an edit or delete of `comment` and returns the comment as readers
   * rebuild it from the doc's events read again after the post, since a
   * delete from another terminal can land between the first read and the
   * post. `deletedFirst` says such a delete came before this change, which
   * readers then ignore. Readers apply a change only from the comment's own
   * writer, which `findOwnComment` can't fully check, so any other change
   * they ignore fails here. Once the post lands, a failed read leaves only
   * the outcome unknown, even when the store refuses the read.
   */
  async function postCommentChange({
    comment,
    document,
    event,
  }: {
    comment: DocComment;
    document: CommentedDocument;
    event: DocCommentEvent;
  }): Promise<{ changed: DocComment; deletedFirst: boolean }> {
    const posted = await createEvent(document, event);
    let eventFiles: DocCommentEventFile[];

    try {
      eventFiles = await store.settledDocumentEvents(
        document.id,
        comment.threadId
      );
    } catch (error) {
      throw unknownOutcome('reread', error);
    }

    const others = eventFiles.filter(({ path }) => path !== posted.path);
    const commentIn = (files: DocCommentEventFile[]) =>
      documentThreads(document, files)
        .find(({ id }) => id === comment.threadId)
        ?.comments.find(({ id }) => id === comment.id);
    // Whether readers applied this change rests only on the events before
    // it, in the reducer's order, so a later change from the same writer
    // can't hide it.
    const postedTime = Date.parse(posted.createdAt);
    const before = others.filter((file) => {
      const time = Date.parse(file.createdAt);
      const eventId = parseDocCommentEventPath(file.path)?.eventId ?? '';

      return (
        time < postedTime ||
        (time === postedTime && eventId.localeCompare(event.eventId) < 0)
      );
    });
    const prior = commentIn(before);
    const applied = commentIn([...before, posted]);
    const changed = commentIn([...others, posted]);

    // An earlier change at the same moment can leave the timestamp this one
    // would set, so it only counts while the comment was live before it and
    // from the comment's writer as the store recorded the post.
    if (
      prior &&
      !prior.deletedAt &&
      sameWriter(prior.author, {
        principalKind: posted.createdByPrincipalKind,
        userId: posted.createdByPrincipalId,
        sessionId: event.sessionId,
      }) &&
      applied &&
      changed &&
      (event.type === 'comment.edited'
        ? applied.editedAt === posted.createdAt
        : applied.deletedAt === posted.createdAt)
    ) {
      return { changed, deletedFirst: false };
    }

    if (changed?.deletedAt) return { changed, deletedFirst: true };

    throw notCommentAuthor(comment);
  }

  return {
    async listThreads({ path }) {
      if (path !== null) return listedDocThreads(await store.documentAt(path));

      return (await store.commentedDocuments()).flatMap(listedDocThreads);
    },

    async getThread(threadId) {
      return (await findThread(threadId)).placed;
    },

    async addComment({ threadId, body }) {
      const { document, placed } = await findThread(threadId);

      const event = docCommentReplyEvent({
        documentId: document.id,
        threadId,
        body,
        writer: await writer(),
      });

      const thread = await postToThread(document, event);
      const comment = thread.comments.find(({ id }) => id === event.commentId);

      if (!comment) throw threadNotFound(threadId, store.kind);

      return { comment, reopened: placed.thread.resolvedAt !== null };
    },

    async resolveThread(threadId) {
      return await setResolved(threadId, true);
    },

    async reopenThread(threadId) {
      return await setResolved(threadId, false);
    },

    async editComment({ body, ...ref }) {
      const { caller, comment, document, writerVerified } =
        await findOwnComment(ref);
      // No post settles who wrote a deleted comment, so an unverified writer is refused.
      const refuseDeleted = () =>
        writerVerified ? commentDeleted(comment.id) : notCommentAuthor(comment);

      if (comment.deletedAt) throw refuseDeleted();

      let change: { changed: DocComment; deletedFirst: boolean };

      try {
        change = await postCommentChange({
          comment,
          document,
          event: {
            ...threadEventFields({
              documentId: document.id,
              threadId: comment.threadId,
              writer: caller,
            }),
            type: 'comment.edited',
            commentId: comment.id,
            body,
          },
        });
      } catch (error) {
        // Prem refuses an edit of a comment deleted before the post.
        if (hasErrorCode(error, 'comment_deleted')) throw refuseDeleted();

        throw error;
      }

      if (change.deletedFirst) throw refuseDeleted();

      return change.changed;
    },

    async deleteComment(ref) {
      const { caller, comment, document, writerVerified } =
        await findOwnComment(ref, { includeHidden: true });
      const alreadyDeleted = (deleted: DocComment) => {
        if (!writerVerified) throw notCommentAuthor(comment);

        return { comment: deleted, alreadyDeleted: true };
      };

      if (comment.deletedAt) return alreadyDeleted(comment);

      const { changed, deletedFirst } = await postCommentChange({
        comment,
        document,
        event: {
          ...threadEventFields({
            documentId: document.id,
            threadId: comment.threadId,
            writer: caller,
          }),
          type: 'comment.deleted',
          commentId: comment.id,
        },
      });

      if (deletedFirst) return alreadyDeleted(changed);

      return { comment: changed, alreadyDeleted: false };
    },
  };
}

/** How many times a read after an edit or delete may run before giving up on it settling. */
const SETTLE_MAX_READS = 3;

function pathsUnder(
  prefix: string,
  files: ContextDocumentListItem[]
): Set<string> {
  const paths = new Set<string>();

  for (const { path } of files) if (path.startsWith(prefix)) paths.add(path);

  return paths;
}

function samePathsUnder(
  prefix: string,
  a: ContextDocumentListItem[],
  b: ContextDocumentListItem[]
): boolean {
  const pathsA = pathsUnder(prefix, a);
  const pathsB = pathsUnder(prefix, b);

  return (
    pathsA.size === pathsB.size && [...pathsB].every((path) => pathsA.has(path))
  );
}

/**
 * Comment events in a Prem space. A thread's later events (a reply, a
 * resolve) can sit on any page, so every read follows Prem's cursor to the
 * end.
 */
function premDocCommentsStore(
  api: DocCommentsContextApi,
  spaceId: string
): DocCommentsStore {
  async function readEventPages(
    pathPrefix: string
  ): Promise<{ files: ContextDocumentListItem[]; pages: number }> {
    const files: ContextDocumentListItem[] = [];
    let cursor: string | undefined;
    let pages = 0;

    do {
      const page = await api.listDocuments({ spaceId, pathPrefix, cursor });

      pages += 1;
      files.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);

    logInfo(DOC_COMMENTS_READ_EVENTS_LOG, {
      count: files.length,
      size: bodyBytes(files),
    });

    return { files, pages };
  }

  async function readEvents(
    pathPrefix: string
  ): Promise<ContextDocumentListItem[]> {
    return (await readEventPages(pathPrefix)).files;
  }

  function commented(
    document: ContextDocument,
    events: DocCommentEventFile[]
  ): CommentedDocument {
    return {
      id: document.id,
      path: document.path,
      body: document.body,
      version: document.version,
      doc: {
        kind: 'space',
        spaceId: document.spaceId,
        documentId: document.id,
      },
      events,
    };
  }

  async function withEvents(
    document: ContextDocument
  ): Promise<CommentedDocument> {
    return commented(
      document,
      await readEvents(`${DOC_COMMENTS_PREFIX}${document.id}/`)
    );
  }

  /** Prem's copy of an event file, once posted. */
  async function postEventOnce(file: {
    path: string;
    body: string;
  }): Promise<ContextDocumentListItem> {
    try {
      const metadata = await api.createDocument({ spaceId, ...file });

      return { ...metadata, body: file.body };
    } catch (error) {
      if (!hasErrorCode(error, 'path_exists')) throw error;

      // An earlier try landed and only its answer was lost. Prem lists by
      // folder only, so this reads the event's thread folder to find it.
      const folder = file.path.slice(0, file.path.lastIndexOf('/') + 1);
      let cursor: string | undefined;

      do {
        const page = await api.listDocuments({
          spaceId,
          pathPrefix: folder,
          cursor,
        });
        const landed = page.items.find((item) => item.path === file.path);

        if (landed) return landed;

        cursor = page.nextCursor;
      } while (cursor);

      throw error;
    }
  }

  return {
    kind: 'space',
    recordsWriter: true,

    async documentAt(path) {
      return await withEvents(await api.getDocumentByPath({ spaceId, path }));
    },

    async commentedDocuments() {
      const eventsByDocument = new Map<string, ContextDocumentListItem[]>();

      for (const file of await readEvents(DOC_COMMENTS_PREFIX)) {
        const documentId = parseDocCommentEventPath(file.path)?.documentId;

        if (!documentId) continue;

        const events = eventsByDocument.get(documentId) ?? [];

        events.push(file);
        eventsByDocument.set(documentId, events);
      }

      const perDocument = await Promise.all(
        [...eventsByDocument].map(async ([documentId, events]) => {
          try {
            const document = await api.getDocument({ spaceId, documentId });

            return [commented(document, events)];
          } catch (error) {
            // Prem answers 404 for a retired doc; its threads are gone with it.
            if (isNotFound(error)) return [];

            throw error;
          }
        })
      );

      return perDocument.flat();
    },

    async *threadDocumentIds(threadId) {
      const seen = new Set<string>();
      let cursor: string | undefined;
      let pages = 0;

      do {
        const page = await api.listDocuments({
          spaceId,
          pathPrefix: DOC_COMMENTS_PREFIX,
          cursor,
        });

        pages += 1;

        for (const file of page.items) {
          const ids = parseDocCommentEventPath(file.path);

          if (ids?.threadId !== threadId || seen.has(ids.documentId)) continue;

          seen.add(ids.documentId);

          if (seen.size === 1) {
            logInfo('doc_comments.cli_thread_lookup_pages', { count: pages });
          }

          yield ids.documentId;
        }

        cursor = page.nextCursor;
      } while (cursor);
    },

    async commentedDocument(documentId) {
      let document: ContextDocument;

      try {
        document = await api.getDocument({ spaceId, documentId });
      } catch (error) {
        if (isNotFound(error)) return undefined;

        throw error;
      }

      return await withEvents(document);
    },

    /**
     * One page is one consistent read; across pages, an event a slow-clocked
     * writer names with an early time can land behind the cursor and be
     * missed. The whole doc is read, as comment ids are unique per doc, but
     * only the thread's folder must settle, so activity elsewhere in the doc
     * doesn't keep the reads going.
     */
    async settledDocumentEvents(documentId, threadId) {
      const pathPrefix = `${DOC_COMMENTS_PREFIX}${documentId}/`;
      const threadPrefix = `${pathPrefix}${threadId}/`;
      const first = await readEventPages(pathPrefix);

      if (first.pages === 1) return first.files;

      let files = first.files;

      for (let read = 1; read < SETTLE_MAX_READS; read += 1) {
        const again = await readEvents(pathPrefix);

        if (samePathsUnder(threadPrefix, files, again)) return again;

        files = again;
      }

      throw new MetaError(
        `The comment events changed on each of ${SETTLE_MAX_READS} reads`,
        { reason: 'events_unsettled' }
      );
    },

    /** Posts the same path once more when the first answer is lost, so the event lands at most once. */
    async createEventFile(file) {
      return await runWrite('reread', async () => {
        try {
          return await postEventOnce(file);
        } catch (error) {
          if (isDefiniteRejection(error)) throw error;

          try {
            return await postEventOnce(file);
          } catch (retryError) {
            // The first try may have landed, so a refused retry leaves the outcome unknown too.
            throw isDefiniteRejection(retryError) ? error : retryError;
          }
        }
      });
    },
  };
}

/** Reads and replies to the comments of one Prem space. */
export function premDocCommentsClient({
  api,
  spaceId,
  writer,
}: {
  api: DocCommentsContextApi;
  spaceId: string;
  writer: () => Promise<DocCommentWriter>;
}): DocCommentsClient {
  return docCommentsClient(premDocCommentsStore(api, spaceId), writer);
}

const COMMENTS_FOLDER = DOC_COMMENTS_PREFIX.slice(0, -1);

/** Docs with comments read at once, which bounds open files and held bodies. */
const LOCAL_DOCUMENT_READ_CONCURRENCY = 8;

/**
 * A folder's entries, or none when it isn't there or can't be read, so one
 * private folder doesn't stop the commands reading the rest.
 */
async function entriesOf(directory: string): Promise<Dirent[]> {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissingPathError(error)) return [];

    const code = getErrorCode(error);

    if (code === 'EACCES' || code === 'EPERM') {
      logWarn('Skipped a shared folder directory it cannot read', { code });
      return [];
    }

    throw error;
  }
}

async function subfolderNames(directory: string): Promise<string[]> {
  return (await entriesOf(directory))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

/**
 * `path` as a `/`-separated path inside `folder`, read against the folder as
 * a space's doc path is read against the space.
 */
function pathInFolder(folder: string, path: string): string {
  const inFolder = relative(folder, resolve(folder, path));

  if (
    inFolder === '' ||
    inFolder === '..' ||
    inFolder.startsWith(`..${sep}`) ||
    isAbsolute(inFolder)
  ) {
    throw new MetaError('--path must name a file inside the folder', {
      reason: 'invalid_input',
    });
  }

  return inFolder.split(sep).join('/');
}

/**
 * Comment events in a local shared folder's `.comments/`, the same files a
 * Prem folder holds. A file's document id comes from its path, so finding
 * the doc of a comment folder means hashing the folder's file paths; that
 * walk runs only when some doc has comments. A file's version is its
 * modification time in whole milliseconds, as the daemon's shared folder
 * listing gives it, which is the version the Files tab anchors comments to.
 * Events are created and never changed.
 */
function localDocCommentsStore(folder: string): DocCommentsStore {
  const commentsRoot = join(folder, COMMENTS_FOLDER);
  const onDisk = (path: string) => join(folder, ...path.split('/'));
  let realFolder: Promise<string> | undefined;

  /**
   * Whether `path` in the folder is reached without a symlink, so a read or
   * write there stays inside the folder, as the folder walk does.
   */
  async function isInFolder(path: string): Promise<boolean> {
    try {
      realFolder ??= realpath(folder);
      const real = await realpath(onDisk(path));

      return real === join(await realFolder, ...path.split('/'));
    } catch (error) {
      if (isMissingPathError(error)) return false;

      throw error;
    }
  }

  /**
   * One doc's event files; a file bigger than an event can be is skipped.
   * Thread folders and event files that are symlinks are skipped too, so
   * every event read, and every reply written beside them, is in the folder.
   */
  async function readEvents(
    documentId: string
  ): Promise<DocCommentEventFile[]> {
    const files: DocCommentEventFile[] = [];
    let size = 0;

    if (!(await isInFolder(`${COMMENTS_FOLDER}/${documentId}`))) return files;

    for (const threadId of await subfolderNames(
      join(commentsRoot, documentId)
    )) {
      const threadFolder = join(commentsRoot, documentId, threadId);

      for (const entry of await entriesOf(threadFolder)) {
        if (!entry.isFile()) continue;

        let body: string | undefined;

        try {
          ({ content: body } = await readBoundedRegularFile(
            join(threadFolder, entry.name),
            // A comment event is capped like any document body.
            CONTEXT_BODY_MAX_BYTES
          ));
        } catch (error) {
          if (isMissingPathError(error)) continue;

          throw error;
        }

        if (body === undefined) continue;

        const file = localDocCommentEventFile({
          path: `${DOC_COMMENTS_PREFIX}${documentId}/${threadId}/${entry.name}`,
          body,
        });

        if (!file) continue;

        files.push(file);
        size += Buffer.byteLength(body);
      }
    }

    logInfo(DOC_COMMENTS_READ_EVENTS_LOG, { count: files.length, size });

    return files;
  }

  /** The doc at `path` with its events, or undefined when no regular file is there. */
  async function readDocument(
    path: string
  ): Promise<CommentedDocument | undefined> {
    let bytes: Buffer;
    let modifiedAtMs: number;

    try {
      if (!(await isInFolder(path))) return;

      const info = await stat(onDisk(path));

      // A FIFO or device would block or never end the read.
      if (!info.isFile()) return;

      modifiedAtMs = Math.floor(info.mtimeMs);
      bytes = await readFile(onDisk(path));
    } catch (error) {
      if (isMissingPathError(error)) return;

      throw error;
    }

    const id = await localDocCommentDocumentId(path);

    return {
      id,
      path,
      body: bytes.toString('utf8'),
      version: String(modifiedAtMs),
      doc: { kind: 'local', machineId: LOCAL_MACHINE_ID, path: onDisk(path) },
      events: await readEvents(id),
    };
  }

  /** Paths of the folder's regular files, outside `.comments/`. */
  async function* filePaths(
    directory: string,
    prefix: string
  ): AsyncGenerator<string> {
    for (const entry of await entriesOf(directory)) {
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;

      if (path === COMMENTS_FOLDER) continue;

      if (entry.isDirectory()) {
        yield* filePaths(join(directory, entry.name), path);
      } else if (entry.isFile()) {
        yield path;
      }
    }
  }

  /**
   * The file each of `documentIds` names, for the ids whose file is there.
   * Two files whose paths differ only in Unicode form or separator share an
   * id, and neither gets its threads, since either could be their doc.
   */
  async function documentPaths(
    documentIds: ReadonlySet<string>
  ): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    const shared = new Set<string>();

    if (documentIds.size === 0) return found;

    for await (const path of filePaths(folder, '')) {
      const documentId = await localDocCommentDocumentId(path);

      if (!documentIds.has(documentId)) continue;

      if (found.has(documentId)) shared.add(documentId);
      else found.set(documentId, path);
    }

    for (const documentId of shared) {
      logWarn('Skipped doc comments whose doc id two files share', {
        docId: documentId,
      });
      found.delete(documentId);
    }

    return found;
  }

  return {
    kind: 'folder',
    recordsWriter: false,

    async documentAt(path) {
      const document = await readDocument(pathInFolder(folder, path));

      if (!document) {
        throw new MetaError(`No file at ${path} in this folder`, {
          reason: 'document_not_found',
        });
      }

      // A twin sharing the doc id gets no threads, as in the full list.
      if (
        document.events.length > 0 &&
        !(await documentPaths(new Set([document.id]))).has(document.id)
      ) {
        return { ...document, events: [] };
      }

      return document;
    },

    async commentedDocuments() {
      const paths = await documentPaths(
        new Set(await subfolderNames(commentsRoot))
      );

      const perDocument = await mapConcurrently(
        [...paths.values()],
        LOCAL_DOCUMENT_READ_CONCURRENCY,
        async (path) => {
          const document = await readDocument(path);

          // A file removed since the walk takes its threads with it.
          return document ? [document] : [];
        }
      );

      return perDocument.flat();
    },

    async *threadDocumentIds(threadId) {
      for (const documentId of await subfolderNames(commentsRoot)) {
        const threadFolders = await subfolderNames(
          join(commentsRoot, documentId)
        );

        if (threadFolders.includes(threadId)) yield documentId;
      }
    },

    async commentedDocument(documentId) {
      const path = (await documentPaths(new Set([documentId]))).get(documentId);

      return path === undefined ? undefined : await readDocument(path);
    },

    /** A folder on this disk reads whole, so one read is settled. */
    async settledDocumentEvents(documentId) {
      return await readEvents(documentId);
    },

    async createEventFile({ path, body }) {
      // The thread's folder held the events just read, so it is there, and
      // in the folder; nothing is created on the way.
      await writeFile(onDisk(path), body, { flag: 'wx' });

      const file = localDocCommentEventFile({ path, body });

      // docCommentEventPath names every event with a time it reads back.
      if (!file) throw new MetaError('A written comment event has no time');

      return file;
    },
  };
}

/** Reads and replies to the comments of one local shared folder on this disk. */
export function localDocCommentsClient(
  folder: string,
  writer: () => Promise<DocCommentWriter>
): DocCommentsClient {
  return docCommentsClient(localDocCommentsStore(folder), writer);
}
