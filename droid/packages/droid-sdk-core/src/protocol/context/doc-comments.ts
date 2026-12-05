import { z } from 'zod';

import { isPostgresText } from '../shared/schemas';
import { wireRole } from '../shared/wire-role';
import {
  DOC_COMMENT_BODY_MAX_CHARS,
  DOC_COMMENT_NEIGHBOR_TEXT_MAX_CHARS,
  DOC_COMMENT_ROW_CELLS_MAX,
  DOC_COMMENT_TOOL_CALL_ID_MAX_LENGTH,
  DOC_COMMENTS_PREFIX,
} from './constants';
import { DocCommentsFolderEventRefusal } from './enums';

import type { DocCommentsFolderEventParse } from './types';

const IdSchema = z.string().uuid();

/**
 * Which doc a thread is on. Only shared-folder docs exist today; local plan
 * files join as another kind, so code keys on the whole ref, never on spaceId.
 */
export const DocRefSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('space'),
    spaceId: IdSchema,
    documentId: IdSchema,
  }),
  z.object({
    kind: z.literal('local'),
    machineId: z.string().min(1),
    path: z.string().min(1),
  }),
]);

const TextSchema = z.string().refine(isPostgresText, {
  message: 'Text cannot be stored.',
});

/**
 * For a point in a table cell: its table (counted from the doc's first),
 * row (the header is row 0) and column, the text of each cell in its row,
 * and, when other rows read the same as its row at save, which of those
 * rows it was, counted from the doc's first. A reader that knows it finds
 * the point only in that column of a row whose cells all read the same:
 * the one such row or, for a row that had copies, the same copy at the
 * same place. Without it, a cell is found by its neighbors like any block.
 */
const DocCommentCellSchema = z.object({
  table: z.number().int().min(0),
  row: z.number().int().min(0),
  column: z.number().int().min(0),
  rowCells: z.array(z.string()),
  rowCopy: z.number().int().min(0).optional(),
});

/** One end of an anchored selection, located by its block. */
const DocCommentBlockPointSchema = z.object({
  blockType: z.string().min(1),
  blockText: z.string(),
  previousBlockText: z.string().nullable(),
  nextBlockText: z.string().nullable(),
  offset: z.number().int().min(0),
  sourceOffset: z.number().int().min(0),
  cell: DocCommentCellSchema.optional(),
});

/**
 * Where a thread sits, as clients build it. Readers drop unknown keys; a new
 * anchor format ships as a new `v`, which older readers show as Outdated.
 */
const DocCommentAnchorSchema = z.object({
  v: z.literal(1),
  scope: z.enum(['range', 'block']),
  selectedText: z.string(),
  sourceText: z.string(),
  /** Opaque: clients only compare two versions for equality. */
  docVersion: z.string().min(1),
  start: DocCommentBlockPointSchema,
  end: DocCommentBlockPointSchema,
  image: z
    .object({ documentId: IdSchema, version: z.string().min(1) })
    .optional(),
});

/**
 * A stored anchor, or null when this reader does not know its format. Any
 * unknown field value, a new `scope` included, makes the whole anchor null so
 * the thread shows as Outdated; a per-field fallback would place it wrongly.
 * The anchor parses inside a transform because the wire-schema check does not
 * credit a fallback on the anchor as covering the enums inside it.
 */
const StoredDocCommentAnchorSchema = z.unknown().transform((value) => {
  const parsed = DocCommentAnchorSchema.safeParse(value);

  if (!parsed.success) return null;

  return parsed.data;
});

const NeighborTextSchema = TextSchema.pipe(
  z.string().max(DOC_COMMENT_NEIGHBOR_TEXT_MAX_CHARS)
).nullable();

const DocCommentBlockPointWriteSchema = DocCommentBlockPointSchema.extend({
  blockType: z.string().min(1).max(64),
  blockText: TextSchema,
  previousBlockText: NeighborTextSchema,
  nextBlockText: NeighborTextSchema,
  cell: DocCommentCellSchema.extend({
    rowCells: z
      .array(
        TextSchema.pipe(z.string().max(DOC_COMMENT_NEIGHBOR_TEXT_MAX_CHARS))
      )
      .max(DOC_COMMENT_ROW_CELLS_MAX),
  }).optional(),
});

const DocCommentAnchorWriteSchema = DocCommentAnchorSchema.extend({
  selectedText: TextSchema,
  sourceText: TextSchema,
  docVersion: z.string().min(1).max(128),
  start: DocCommentBlockPointWriteSchema,
  end: DocCommentBlockPointWriteSchema,
  image: z
    .object({ documentId: IdSchema, version: z.string().min(1).max(128) })
    .optional(),
}).refine((anchor) => anchor.end.sourceOffset >= anchor.start.sourceOffset, {
  message: 'The anchor ends before it starts.',
  path: ['end', 'sourceOffset'],
});

const DocCommentBodyWriteSchema = TextSchema.pipe(
  z.string().max(DOC_COMMENT_BODY_MAX_CHARS)
).refine((value) => value.trim().length > 0, {
  message: 'A comment cannot be empty.',
});

function docCommentEventSchema<
  TAnchor extends z.ZodTypeAny,
  TBody extends z.ZodTypeAny,
>(fields: {
  anchor: TAnchor;
  body: TBody;
  toolCallId: z.ZodTypeAny;
  authorEmail: z.ZodTypeAny;
}) {
  const base = {
    v: z.literal(1),
    /** Must match the event's path, as must documentId and threadId. */
    eventId: IdSchema,
    documentId: IdSchema,
    threadId: IdSchema,
    /** The writing agent's session; null for a person. */
    sessionId: IdSchema.nullable(),
    /** The agent tool call that wrote the event; a label only. */
    toolCallId: fields.toolCallId,
    /** The writer's login email, for readers that cannot look the user up. */
    authorEmail: fields.authorEmail,
  };

  return z.discriminatedUnion('type', [
    z.object({
      ...base,
      type: z.literal('thread.started'),
      commentId: IdSchema,
      anchor: fields.anchor,
      body: fields.body,
    }),
    z.object({
      ...base,
      type: z.literal('comment.added'),
      commentId: IdSchema,
      body: fields.body,
    }),
    z.object({
      ...base,
      type: z.literal('comment.edited'),
      commentId: IdSchema,
      body: fields.body,
    }),
    z.object({
      ...base,
      type: z.literal('comment.deleted'),
      commentId: IdSchema,
    }),
    z.object({ ...base, type: z.literal('thread.resolved') }),
    z.object({ ...base, type: z.literal('thread.reopened') }),
  ]);
}

/**
 * A comment action as a writer submits it, one file per action, never changed.
 * Prem refuses an event that fails this schema, so a new event type ships in
 * Prem before any client writes it.
 */
export const DocCommentEventSchema = wireRole(
  docCommentEventSchema({
    anchor: DocCommentAnchorWriteSchema,
    body: DocCommentBodyWriteSchema,
    toolCallId: z
      .string()
      .min(1)
      .max(DOC_COMMENT_TOOL_CALL_ID_MAX_LENGTH)
      .regex(/^[\x21-\x7e]+$/)
      .nullable(),
    authorEmail: z.string().min(1).max(320).nullable(),
  }),
  'write'
);

/**
 * A stored event as readers parse it: no writer limits, and an anchor whose
 * format this reader does not know read as null, so its thread still shows,
 * as Outdated. An event this reader cannot read, such as a newer type or
 * version, parses as null and is skipped.
 */
export const StoredDocCommentEventSchema = wireRole(
  docCommentEventSchema({
    anchor: StoredDocCommentAnchorSchema,
    body: z.string(),
    toolCallId: z.string().nullable(),
    authorEmail: z.string().nullable(),
  })
    .nullable()
    .catch(null),
  'read'
);

const DocReviewNameWriteSchema = TextSchema.pipe(z.string().min(1).max(256));

/** Prem principal ids are opaque strings, not always UUIDs. */
const DocReviewUserIdWriteSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\x21-\x7e]+$/);

const DOC_REVIEW_REVIEWERS_MAX = 20;

function docReviewEventSchema<
  TUserId extends z.ZodTypeAny,
  TName extends z.ZodTypeAny,
  TDocVersion extends z.ZodTypeAny,
  TAuthorEmail extends z.ZodTypeAny,
  TReviewers extends z.ZodTypeAny,
>(fields: {
  userId: TUserId;
  name: TName;
  docVersion: TDocVersion;
  authorEmail: TAuthorEmail;
  reviewers: TReviewers;
}) {
  const base = {
    v: z.literal(1),
    /** Must match the event's path, as must documentId. */
    eventId: IdSchema,
    documentId: IdSchema,
    /** The doc version the writer was looking at; opaque, compared for equality only. */
    docVersion: fields.docVersion,
    /**
     * The writer's principal id; Prem refuses any other. Prem also records
     * the writer, but a local folder records none, and comment events there
     * carry only an email. This id is how a folder's readers tell that the
     * signed-in person approved and look them up in the org.
     */
    userId: fields.userId,
    /**
     * The writer's display name when written, for a reader that cannot look
     * them up, as in a local folder or for someone who has left the org.
     */
    name: fields.name,
    authorEmail: fields.authorEmail,
  };

  return z.discriminatedUnion('type', [
    z.object({
      ...base,
      type: z.literal('review.requested'),
      /** The asking agent's session; null for a person. */
      sessionId: IdSchema.nullable(),
      reviewers: fields.reviewers,
    }),
    z.object({
      ...base,
      type: z.literal('review.approved'),
      /** Only a person approves. */
      sessionId: z.null(),
    }),
  ]);
}

/**
 * A review action as a writer submits it, at `docReviewEventPath`, never
 * changed. As with comment events, Prem refuses an event that fails this
 * schema, so a new review event type ships in Prem first.
 */
export const DocReviewEventSchema = wireRole(
  docReviewEventSchema({
    userId: DocReviewUserIdWriteSchema,
    name: DocReviewNameWriteSchema.nullable(),
    docVersion: z.string().min(1).max(128),
    authorEmail: z.string().min(1).max(320).nullable(),
    // Zod checks every item even past max(), so the length is checked first:
    // a huge array of reviewers would otherwise cost work per item.
    reviewers: z
      .custom<unknown[]>(
        (value) =>
          Array.isArray(value) &&
          value.length >= 1 &&
          value.length <= DOC_REVIEW_REVIEWERS_MAX,
        {
          message: `A review request names 1 to ${DOC_REVIEW_REVIEWERS_MAX} reviewers.`,
        }
      )
      .pipe(
        z.array(
          z.object({
            userId: DocReviewUserIdWriteSchema,
            name: DocReviewNameWriteSchema.nullable(),
          })
        )
      )
      .refine(
        (reviewers) =>
          new Set(reviewers.map(({ userId }) => userId)).size ===
          reviewers.length,
        { message: 'A reviewer is named twice.' }
      ),
  }),
  'write'
);

/**
 * A stored review event as readers parse it, without writer limits. An event
 * this reader cannot read, such as a newer type or version, parses as null
 * and is skipped.
 *
 * @public
 */
export const StoredDocReviewEventSchema = wireRole(
  docReviewEventSchema({
    userId: z.string(),
    name: z.string().nullable(),
    docVersion: z.string(),
    authorEmail: z.string().nullable(),
    reviewers: z.array(
      z.object({ userId: z.string(), name: z.string().nullable() })
    ),
  })
    .nullable()
    .catch(null),
  'read'
);

/**
 * `POST /context/spaces/:spaceId/doc-comments/purge`: erases a deleted
 * comment's text from the event files that carried it, its first event and
 * every edit.
 */
export const PurgeDocCommentRequestSchema = z.object({
  documentId: IdSchema,
  threadId: IdSchema,
  commentId: IdSchema,
});

export const PurgeDocCommentResponseSchema = z.object({
  /** The events this call blanked; empty when the comment was already purged. */
  purgedEventIds: z.array(IdSchema),
});

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * Every event path: a thread event's folder is its thread id, and the doc's
 * review events share the folder `review`, which is never a UUID.
 */
const EVENT_PATH = new RegExp(
  `^\\.comments/(?<documentId>${UUID})/(?<folder>${UUID}|review)/(?<writtenAt>\\d{8}T\\d{9}Z)-(?<eventId>${UUID})\\.json$`
);

const REVIEW_FOLDER = 'review';

/** The parts of an event path, thread or review. */
function parseEventPath(
  path: string
):
  | { documentId: string; folder: string; eventId: string; writtenAt: string }
  | undefined {
  const groups = EVENT_PATH.exec(path)?.groups;

  if (
    !groups?.documentId ||
    !groups.folder ||
    !groups.eventId ||
    !groups.writtenAt
  ) {
    return undefined;
  }

  return {
    documentId: groups.documentId,
    folder: groups.folder,
    eventId: groups.eventId,
    writtenAt: groups.writtenAt,
  };
}

function eventFileName(event: { eventId: string; writtenAt: Date }): string {
  const time = event.writtenAt.toISOString().replace(/[-:.]/g, '');

  return `${time}-${event.eventId}.json`;
}

/**
 * `.comments/<documentId>/<threadId>/<time>-<eventId>.json`. The time is when
 * the writer wrote the event. On Prem it only sorts a folder listing in write
 * order, because an event's time is Prem's createdAt; a local folder has no
 * store to stamp a time, so its readers take this one.
 */
export function docCommentEventPath(event: {
  documentId: string;
  threadId: string;
  eventId: string;
  writtenAt: Date;
}): string {
  return `${DOC_COMMENTS_PREFIX}${event.documentId}/${event.threadId}/${eventFileName(event)}`;
}

/**
 * The ids in an event path, and the time in its name as written: UTC,
 * `YYYYMMDDTHHmmssSSSZ`, digits only checked here.
 */
export function parseDocCommentEventPath(path: string):
  | {
      documentId: string;
      threadId: string;
      eventId: string;
      writtenAt: string;
    }
  | undefined {
  const parts = parseEventPath(path);

  if (!parts || parts.folder === REVIEW_FOLDER) return undefined;

  const { folder: threadId, ...ids } = parts;

  return { ...ids, threadId };
}

/**
 * `.comments/<documentId>/review/<time>-<eventId>.json`, beside the doc's
 * thread folders. `review` is never a thread id, which is a UUID, so readers
 * that only know threads skip it. The time works as in `docCommentEventPath`.
 *
 * @public
 */
export function docReviewEventPath(event: {
  documentId: string;
  eventId: string;
  writtenAt: Date;
}): string {
  return `${DOC_COMMENTS_PREFIX}${event.documentId}/${REVIEW_FOLDER}/${eventFileName(event)}`;
}

/** The ids in a review event path, and the time in its name as written. */
export function parseDocReviewEventPath(
  path: string
): { documentId: string; eventId: string; writtenAt: string } | undefined {
  const parts = parseEventPath(path);

  if (parts?.folder !== REVIEW_FOLDER) return undefined;

  const { folder: _folder, ...ids } = parts;

  return ids;
}

function refused(
  reason: DocCommentsFolderEventRefusal
): DocCommentsFolderEventParse {
  return { kind: 'refused', reason };
}

function namesPathIds(
  event: { documentId: string; eventId: string },
  parts: { documentId: string; eventId: string }
): boolean {
  return (
    event.documentId === parts.documentId && event.eventId === parts.eventId
  );
}

/**
 * The event a new file under `.comments/` holds, checked against its path:
 * a review path takes a review event and a thread path a comment event, with
 * the ids the path names. Every host that stores these files refuses what
 * this refuses, then adds its own checks of the writer. `readJson` runs only
 * for an event path, so a host refuses any other path before it decodes the
 * body, and an error it throws passes through.
 */
export function parseDocCommentsFolderEvent(
  path: string,
  readJson: () => unknown
): DocCommentsFolderEventParse {
  const parts = parseEventPath(path);

  if (!parts) return refused(DocCommentsFolderEventRefusal.NotEventPath);

  if (parts.folder === REVIEW_FOLDER) {
    const parsed = DocReviewEventSchema.safeParse(readJson());

    if (!parsed.success)
      return refused(DocCommentsFolderEventRefusal.InvalidEvent);

    return namesPathIds(parsed.data, parts)
      ? { kind: 'review', event: parsed.data }
      : refused(DocCommentsFolderEventRefusal.IdsMismatch);
  }

  const parsed = DocCommentEventSchema.safeParse(readJson());

  if (!parsed.success)
    return refused(DocCommentsFolderEventRefusal.InvalidEvent);

  return namesPathIds(parsed.data, parts) &&
    parsed.data.threadId === parts.folder
    ? { kind: 'thread', event: parsed.data }
    : refused(DocCommentsFolderEventRefusal.IdsMismatch);
}
