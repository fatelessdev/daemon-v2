import { stat } from 'node:fs/promises';

import {
  CONTEXT_BODY_MAX_BYTES,
  DOC_COMMENT_BODY_MAX_CHARS,
  isDocCommentPath,
} from '@factory/droid-sdk-core/protocol/context';
import { MetaError } from '@factory/logging/errors';
import { getWorkstreamSharedFolderPath } from '@factory/runtime/cli/home';
import { isMissingPathError } from '@factory/utils/errors/errorCode';
import { formatShellCommand } from '@factory/utils/git';
import {
  docCommentAuthorLabel,
  docCommentReplyLine,
  formatDocCommentThread,
  threadQuote,
  threadStatus,
} from '@factory/utils/text';

import {
  currentDocCommentWriter,
  localDocCommentsClient,
  premContextApi,
  premDocCommentsClient,
} from '@/entrypoints/space/comments-client';
import { readTextInput, runAndExit } from '@/entrypoints/space/run';
import { ListCursorSchema } from '@/entrypoints/space/schemas';
import type {
  DocCommentRef,
  DocCommentsClient,
  DocCommentWriter,
  GetCommentCommandOptions,
  ListCommentsCommandOptions,
  PlacedDocThread,
  ReplyCommentCommandOptions,
  SpaceGlobalOptions,
} from '@/entrypoints/space/types';
import { resolveContextApiOptions } from '@/services/space-sync/api';
import { isContextId } from '@/services/space-sync/layout';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type { DocCommentAttribution } from '@factory/droid-sdk-core/protocol/context';
import type { z } from 'zod';

const LIST_DEFAULT_LIMIT = 20;

const LIST_MAX_LIMIT = 100;

const RESOLVED_LEFT_OUT_TEXT =
  'Resolved threads are left out. Run with --include-resolved to see them.';

const RESOLVED_LEFT_OUT_JSON =
  'Resolved threads are left out; add --include-resolved to see them';

interface ListScope {
  path: string | null;
  includeResolved: boolean;
}

type ListCursor = z.infer<typeof ListCursorSchema>;

type CommentOutputFormat = 'json' | 'xml' | 'text';

/** JSON when asked; otherwise XML for an agent, whose every command has a session id, and text for a person. */
function outputFormat(options: { json?: boolean }): CommentOutputFormat {
  if (options.json) return 'json';

  if (process.env.FACTORY_SESSION_ID) return 'xml';

  return 'text';
}

function invalidInput(message: string): MetaError {
  return new MetaError(message, { reason: 'invalid_input' });
}

function invalidCursor(): MetaError {
  return new MetaError(
    "This cursor isn't valid. Copy it from the last output, or run it again without --cursor.",
    { reason: 'invalid_cursor' }
  );
}

/** Any cursor that decodes is valid, whatever --path or --include-resolved it's reused with. */
function decodeCursor(cursor: string): ListCursor {
  let json: unknown;

  try {
    json = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }

  const parsed = ListCursorSchema.safeParse(json);

  if (!parsed.success) throw invalidCursor();

  return parsed.data;
}

function encodeCursor(cursor: ListCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

/** What `list` prints, checked before any request. */
function parseListRequest(options: ListCommentsCommandOptions): {
  scope: ListScope;
  limit: number | null;
  cursor: ListCursor | null;
} {
  const path = options.path ?? null;

  if (path !== null && isDocCommentPath(path)) {
    throw new MetaError(
      'Comments live under .comments/. Use droid space comment.',
      { reason: 'reserved_path' }
    );
  }

  if (
    options.all &&
    (options.limit !== undefined || options.cursor !== undefined)
  ) {
    throw invalidInput("--all can't be combined with --limit or --cursor");
  }

  if (options.limit !== undefined && options.limit > LIST_MAX_LIMIT) {
    throw invalidInput(`--limit can be at most ${LIST_MAX_LIMIT}`);
  }

  const cursor =
    options.cursor === undefined ? null : decodeCursor(options.cursor);

  return {
    scope: { path, includeResolved: options.includeResolved === true },
    limit: options.all ? null : (options.limit ?? LIST_DEFAULT_LIMIT),
    cursor,
  };
}

/** Where a thread sits in `list`; a cursor holds the last printed thread's. */
function listPosition({ thread }: PlacedDocThread): ListCursor {
  return { createdAt: thread.createdAt, threadId: thread.id };
}

/** Code-unit order, so every machine pages the same way whatever its locale. */
function compareText(a: string, b: string): number {
  if (a === b) return 0;

  return a < b ? -1 : 1;
}

/**
 * Oldest first by Prem's createdAt of the thread's first event, so editing a
 * doc never moves a thread across a cursor; the id breaks ties.
 */
function comparePositions(a: ListCursor, b: ListCursor): number {
  return (
    compareText(a.createdAt, b.createdAt) || compareText(a.threadId, b.threadId)
  );
}

function compareThreads(a: PlacedDocThread, b: PlacedDocThread): number {
  return comparePositions(listPosition(a), listPosition(b));
}

/** The same list command with the next page's cursor. */
function nextPageCommand({
  cursor,
  options,
  spaceId,
}: {
  cursor: string;
  options: ListCommentsCommandOptions;
  spaceId: string;
}): string {
  const args = ['droid', 'space', 'comment', 'list', spaceId];

  if (options.path !== undefined) args.push('--path', options.path);

  if (options.includeResolved) args.push('--include-resolved');

  if (options.limit !== undefined) args.push('--limit', String(options.limit));

  if (options.baseUrl !== undefined) args.push('--base-url', options.baseUrl);

  args.push('--cursor', cursor);

  return formatShellCommand(args);
}
function threadJson({ thread, placement }: PlacedDocThread) {
  return {
    id: thread.id,
    documentId: thread.doc.kind === 'space' ? thread.doc.documentId : null,
    documentPath: thread.documentPath,
    documentVersion: thread.documentVersion,
    status: threadStatus(thread, placement),
    line: placement.state === 'found' ? placement.line : null,
    quote: threadQuote(thread, placement),
    resolvedAt: thread.resolvedAt,
    createdAt: thread.createdAt,
    comments: thread.comments.map(
      ({ id, author, body, createdAt, editedAt, deletedAt }) => ({
        id,
        author,
        body,
        createdAt,
        editedAt,
        deletedAt,
      })
    ),
  };
}

/** `2026-10-30 09:14`, in UTC. */
function utcMinute(timestamp: string): string {
  return new Date(timestamp).toISOString().slice(0, 16).replace('T', ' ');
}

/** Pushes one at a time: a spread of a long comment's lines can pass the engine's argument limit. */
function pushIndented({
  first,
  lines,
  rest,
  text,
}: {
  first: string;
  lines: string[];
  rest: string;
  text: string;
}): void {
  text.split('\n').forEach((line, index) => {
    lines.push(`${index === 0 ? first : rest}${line}`);
  });
}

/** Keeps tabs so a printed quote still matches the doc source an edit targets. */
function clean(text: string): string {
  return sanitizeTerminalDisplayText(text, {
    stripSgr: true,
    preserveTabs: true,
  });
}

function cleanAuthor(author: DocCommentAttribution): DocCommentAttribution {
  return {
    ...author,
    userId: clean(author.userId),
    sessionId: author.sessionId && clean(author.sessionId),
    email: author.email && clean(author.email),
  };
}

/**
 * Comments are untrusted: an escape sequence in one could rewrite the reader's
 * screen or clipboard. Each printed field is cleaned on its own, so an
 * unterminated sequence can only swallow the rest of that field. JSON keeps
 * the stored values.
 */
function displayedThread({
  placement,
  thread,
}: PlacedDocThread): PlacedDocThread {
  return {
    placement:
      placement.state === 'found'
        ? { ...placement, text: clean(placement.text) }
        : placement,
    thread: {
      ...thread,
      id: clean(thread.id),
      documentPath: clean(thread.documentPath),
      documentVersion: clean(thread.documentVersion),
      anchor: thread.anchor && {
        ...thread.anchor,
        sourceText: clean(thread.anchor.sourceText),
      },
      comments: thread.comments.map((comment) => ({
        ...comment,
        id: clean(comment.id),
        author: cleanAuthor(comment.author),
        body: clean(comment.body),
      })),
    },
  };
}

function threadText({ thread, placement }: PlacedDocThread): string[] {
  const where =
    placement.state === 'found' ? `line ${placement.line}` : 'Outdated';

  const resolved = thread.resolvedAt ? ' · Resolved' : '';

  // A local file's version is its modification time, which says nothing to a reader.
  const version =
    thread.doc.kind === 'space' ? ` (v${thread.documentVersion})` : '';

  const lines = [
    `  ${thread.id} · ${thread.documentPath}${version} · ${where}${resolved}`,
  ];

  const quote = threadQuote(thread, placement) ?? '';

  if (quote !== '') {
    pushIndented({ first: '  > ', lines, rest: '    ', text: quote });
  }

  thread.comments.forEach((comment, index) => {
    if (comment.deletedAt && index > 0) return;

    lines.push(
      `    ${docCommentAuthorLabel(comment.author)} · ${utcMinute(comment.createdAt)}`
    );

    if (comment.deletedAt) {
      lines.push('      (deleted)');

      return;
    }

    pushIndented({
      first: '      ',
      lines,
      rest: '      ',
      text: comment.body,
    });
  });

  return lines;
}

function threadCountText(count: number, includeResolved: boolean): string {
  const noun = count === 1 ? 'thread' : 'threads';

  const threads = includeResolved
    ? `${count} ${noun}`
    : `${count} open ${noun}`;

  return `${threads}, oldest first`;
}

/** A count line, then one block per thread headed by its full id, doc and line. */
function threadsText(threads: PlacedDocThread[], countLine: string): string[] {
  const lines = [countLine, ''];

  for (const placed of threads) {
    for (const line of threadText(displayedThread(placed))) lines.push(line);

    lines.push('');
  }

  return lines;
}

function outputLines(lines: string[]): string {
  return `${lines.join('\n')}\n`;
}

/** `droid space comment list`, as the text it prints. */
export async function listComments({
  client,
  options,
  spaceId,
}: {
  client: DocCommentsClient;
  options: ListCommentsCommandOptions;
  spaceId: string;
}): Promise<string> {
  const { scope, limit, cursor } = parseListRequest(options);
  const threads = await client.listThreads({ path: scope.path });

  const listed = threads
    .filter(({ thread }) => scope.includeResolved || !thread.resolvedAt)
    .sort(compareThreads);

  const remaining = cursor
    ? listed.filter(
        (placed) => comparePositions(listPosition(placed), cursor) > 0
      )
    : listed;

  const page = limit === null ? remaining : remaining.slice(0, limit);
  const last = page.at(-1);

  const nextCursor =
    last && page.length < remaining.length
      ? encodeCursor(listPosition(last))
      : null;

  const format = outputFormat(options);

  if (format === 'json') {
    const result: {
      items: ReturnType<typeof threadJson>[];
      total: number;
      nextCursor: string | null;
      note?: string;
    } = { items: page.map(threadJson), total: listed.length, nextCursor };

    if (!scope.includeResolved) result.note = RESOLVED_LEFT_OUT_JSON;

    return `${JSON.stringify(result, null, 2)}\n`;
  }

  const nextPage =
    nextCursor === null
      ? null
      : nextPageCommand({ cursor: nextCursor, options, spaceId });

  const resolvedNote = scope.includeResolved ? [] : [RESOLVED_LEFT_OUT_TEXT];
  const empty = scope.includeResolved ? 'No threads.' : 'No open threads.';

  if (format === 'xml') {
    const lines =
      page.length === 0
        ? [empty]
        : page.map((placed) => formatDocCommentThread(displayedThread(placed)));

    if (nextPage) {
      lines.push(
        `More threads (${page.length} of ${listed.length} shown). Next page: ${nextPage}`
      );
    }
    lines.push(...resolvedNote);

    if (page.length > 0)
      lines.push(docCommentReplyLine({ baseUrl: options.baseUrl, spaceId }));

    return outputLines(lines);
  }

  const lines =
    page.length === 0
      ? [empty, '']
      : threadsText(
          page,
          threadCountText(listed.length, scope.includeResolved)
        );

  lines.push(...resolvedNote);

  if (nextPage) {
    lines.push(
      `Showing ${page.length} of ${listed.length} threads. Next page: ${nextPage}`
    );
  }

  return outputLines(lines);
}

/** `droid space comment get`, as the text it prints. Resolved threads print too. */
export async function getComment({
  client,
  options,
  spaceId,
  threadId,
}: {
  client: DocCommentsClient;
  options: GetCommentCommandOptions;
  spaceId: string;
  threadId: string;
}): Promise<string> {
  const placed = await client.getThread(threadId);
  const format = outputFormat(options);

  if (format === 'json')
    return `${JSON.stringify(threadJson(placed), null, 2)}\n`;

  const displayed = displayedThread(placed);

  if (format === 'xml') {
    return outputLines([
      formatDocCommentThread(displayed),
      docCommentReplyLine({
        baseUrl: options.baseUrl,
        spaceId,
        threadId: displayed.thread.id,
      }),
    ]);
  }

  return outputLines(threadText(displayed));
}

/**
 * Never prompts: with neither --text nor --file, a terminal stdin fails with
 * missing_input. Trailing whitespace is dropped, so the newline `echo` or a
 * heredoc ends with doesn't print as an empty last line of the comment.
 * Emptiness is checked here, not by readTextInput, so an empty --text, file
 * or stdin all fail with the same invalid_input.
 */
async function readCommentText(
  options: Pick<ReplyCommentCommandOptions, 'text' | 'file'>,
  noun: 'reply' | 'comment'
): Promise<string> {
  const input =
    options.text ??
    (await readTextInput(options.file, {
      allowEmpty: true,
      maxBytes: CONTEXT_BODY_MAX_BYTES,
    }));

  const body = input.trimEnd();

  if (body === '') throw invalidInput(`A ${noun} cannot be empty`);

  if (body.length > DOC_COMMENT_BODY_MAX_CHARS) {
    throw invalidInput(
      `A ${noun} can be at most ${DOC_COMMENT_BODY_MAX_CHARS} characters`
    );
  }

  return body;
}

/**
 * `droid space comment reply`, as the text it prints. It never asks first: a
 * reply to a resolved thread reopens it and says so.
 */
export async function replyComment({
  client,
  options,
  threadId,
}: {
  client: () => Promise<DocCommentsClient>;
  options: ReplyCommentCommandOptions;
  threadId: string;
}): Promise<string> {
  // The reply is checked before the login is resolved or Prem is asked.
  const body = await readCommentText(options, 'reply');
  const comments = await client();

  const { comment, reopened } = await comments.addComment({ threadId, body });

  if (options.json) {
    return `${JSON.stringify({ threadId, commentId: comment.id, reopened }, null, 2)}\n`;
  }

  const author = clean(docCommentAuthorLabel(comment.author));
  const reopenedNote = reopened ? ' and reopened it' : '';

  return `Replied to ${threadId} as ${author}${reopenedNote}\n`;
}

/** `droid space comment edit`, as the text it prints. Only the comment's writer can edit it. */
export async function editComment({
  client,
  options,
  ref,
}: {
  client: () => Promise<DocCommentsClient>;
  options: ReplyCommentCommandOptions;
  ref: DocCommentRef;
}): Promise<string> {
  // The text is checked before the login is resolved or Prem is asked.
  const body = await readCommentText(options, 'comment');
  const comment = await (await client()).editComment({ ...ref, body });

  if (options.json) {
    return `${JSON.stringify({ threadId: ref.threadId, commentId: comment.id, editedAt: comment.editedAt }, null, 2)}\n`;
  }

  return `Edited ${clean(comment.id)} as ${clean(docCommentAuthorLabel(comment.author))}\n`;
}

/**
 * `droid space comment delete`, as the text it prints. A comment already
 * deleted posts nothing and still succeeds, so a repeated delete is safe.
 */
export async function deleteComment({
  client,
  options,
  ref,
}: {
  client: DocCommentsClient;
  options: GetCommentCommandOptions;
  ref: DocCommentRef;
}): Promise<string> {
  const { comment, alreadyDeleted } = await client.deleteComment(ref);

  if (options.json) {
    return `${JSON.stringify({ threadId: ref.threadId, commentId: comment.id, deletedAt: comment.deletedAt, alreadyDeleted }, null, 2)}\n`;
  }

  if (alreadyDeleted) return `${clean(comment.id)} was already deleted\n`;

  return `Deleted ${clean(comment.id)} as ${clean(docCommentAuthorLabel(comment.author))}\n`;
}

/** The writer as the author of the event it posts; no user when the login can't be read. */
function writerAsAuthor({
  email,
  sessionId,
  userId,
}: DocCommentWriter): DocCommentAttribution {
  return {
    principalKind: 'human',
    userId: userId ?? '',
    sessionId,
    toolCallId: null,
    email,
  };
}

/**
 * `droid space comment resolve` and `reopen`, as the text they print. A
 * thread already resolved, or already open, posts nothing and still
 * succeeds, so running either again is safe.
 */
export async function setThreadResolved({
  client,
  options,
  resolved,
  threadId,
  writer,
}: {
  client: DocCommentsClient;
  options: GetCommentCommandOptions;
  resolved: boolean;
  threadId: string;
  writer: () => Promise<DocCommentWriter>;
}): Promise<string> {
  const { thread, changed } = resolved
    ? await client.resolveThread(threadId)
    : await client.reopenThread(threadId);

  if (options.json) {
    return `${JSON.stringify({ threadId, resolvedAt: thread.resolvedAt, changed }, null, 2)}\n`;
  }

  if (!changed) {
    return `${threadId} was already ${resolved ? 'resolved' : 'open'}\n`;
  }

  const name = clean(docCommentAuthorLabel(writerAsAuthor(await writer())));
  const by = name ? ` as ${name}` : '';

  return `${resolved ? 'Resolved' : 'Reopened'} ${threadId}${by}\n`;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (isMissingPathError(error)) return false;

    throw error;
  }
}

/**
 * Where a comment command reads, by space id: a local shared folder's space
 * id is its workstream's id, and when that folder is on this machine its
 * comments are files on this disk; any other space is on Prem.
 */
async function commentsClient(
  spaceId: string,
  options: SpaceGlobalOptions,
  writer: () => Promise<DocCommentWriter> = currentDocCommentWriter
): Promise<DocCommentsClient> {
  if (!isContextId(spaceId)) {
    throw new MetaError(
      "Pass a space ID; a local shared folder's is its workstream ID",
      { reason: 'invalid_space' }
    );
  }

  const folder = getWorkstreamSharedFolderPath(spaceId);

  if (await isDirectory(folder)) {
    return localDocCommentsClient(folder, writer);
  }

  return premDocCommentsClient({
    api: premContextApi(await resolveContextApiOptions(options.baseUrl)),
    spaceId,
    writer,
  });
}

export async function runListComments(
  spaceId: string,
  options: ListCommentsCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    // Bad flags fail before the login is resolved or Prem is asked.
    parseListRequest(options);
    process.stdout.write(
      await listComments({
        client: await commentsClient(spaceId, options),
        options,
        spaceId,
      })
    );
  });
}

export async function runGetComment(
  spaceId: string,
  threadId: string,
  options: GetCommentCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    process.stdout.write(
      await getComment({
        client: await commentsClient(spaceId, options),
        options,
        spaceId,
        threadId,
      })
    );
  });
}

export async function runReplyComment(
  spaceId: string,
  threadId: string,
  options: ReplyCommentCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    process.stdout.write(
      await replyComment({
        client: async () => await commentsClient(spaceId, options),
        options,
        threadId,
      })
    );
  });
}

export async function runEditComment(
  spaceId: string,
  ref: DocCommentRef,
  options: ReplyCommentCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    process.stdout.write(
      await editComment({
        client: async () => await commentsClient(spaceId, options),
        options,
        ref,
      })
    );
  });
}

export async function runDeleteComment(
  spaceId: string,
  ref: DocCommentRef,
  options: GetCommentCommandOptions
): Promise<void> {
  await runAndExit(async () => {
    process.stdout.write(
      await deleteComment({
        client: await commentsClient(spaceId, options),
        options,
        ref,
      })
    );
  });
}

/**
 * Reads the writer at most once, and only for a post, so the line names
 * whoever the client posted as: a reopen leaves no trace of who reopened on
 * the thread to read it from.
 */
export async function runSetThreadResolved(
  spaceId: string,
  threadId: string,
  resolved: boolean,
  options: GetCommentCommandOptions
): Promise<void> {
  let read: Promise<DocCommentWriter> | undefined;
  const writer = async () => {
    read ??= currentDocCommentWriter();
    return await read;
  };

  await runAndExit(async () => {
    process.stdout.write(
      await setThreadResolved({
        client: await commentsClient(spaceId, options, writer),
        options,
        resolved,
        threadId,
        writer,
      })
    );
  });
}
