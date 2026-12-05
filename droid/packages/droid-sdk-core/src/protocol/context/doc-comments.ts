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

const EVENT_PATH = new RegExp(
  `^\\.comments/(?<documentId>${UUID})/(?<threadId>${UUID})/(?<writtenAt>\\d{8}T\\d{9}Z)-(?<eventId>${UUID})\\.json$`
);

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
  const time = event.writtenAt.toISOString().replace(/[-:.]/g, '');

  return `${DOC_COMMENTS_PREFIX}${event.documentId}/${event.threadId}/${time}-${event.eventId}.json`;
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
  const groups = EVENT_PATH.exec(path)?.groups;

  if (
    !groups?.documentId ||
    !groups.threadId ||
    !groups.eventId ||
    !groups.writtenAt
  ) {
    return undefined;
  }

  return {
    documentId: groups.documentId,
    threadId: groups.threadId,
    eventId: groups.eventId,
    writtenAt: groups.writtenAt,
  };
}
