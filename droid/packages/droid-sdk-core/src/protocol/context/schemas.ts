import { z } from 'zod';

import { filterInvalidArrayEntries, isPostgresText } from '../shared/schemas';
import {
  CONTEXT_FILE_CONTENT_TYPES,
  CONTEXT_FILE_EXTENSIONS,
  CONTEXT_FILE_MAX_BYTES,
  CONTEXT_FILE_PART_MAX_BYTES,
  CONTEXT_BODY_MAX_BYTES,
  CONTEXT_MAX_VERSION,
  CONTEXT_NAME_MAX_LENGTH,
  CONTEXT_PAGE_DEFAULT_LIMIT,
  CONTEXT_PAGE_MAX_LIMIT,
  CONTEXT_PATH_MAX_BYTES,
  CONTEXT_PATH_SEGMENT_MAX_BYTES,
  CONTEXT_SESSION_BATCH_MAX_BYTES,
  CONTEXT_SESSION_BATCH_MAX_RECORDS,
  CONTEXT_SESSION_RECORD_MAX_BYTES,
  DOC_COMMENTS_PREFIX,
} from './constants';
import { ContextPathPortabilityProblem } from './enums';

const ContextPrincipalKindSchema = z.enum(['human', 'service']);

const encoder = new TextEncoder();

const ContextIdSchema = z.string().uuid();
export const ContextVersionSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .refine(
    (value) =>
      value.length < CONTEXT_MAX_VERSION.length || value <= CONTEXT_MAX_VERSION,
    {
      message: 'Version exceeds the supported range.',
    }
  );
export const ContextPathSchema = z
  .string()
  .min(1)
  .max(CONTEXT_PATH_MAX_BYTES)
  .refine(
    (value) =>
      isPostgresText(value) &&
      encoder.encode(value).byteLength <= CONTEXT_PATH_MAX_BYTES &&
      !/[\\\p{Cc}]/u.test(value) &&
      !/^[a-z]:/i.test(value) &&
      value
        .split('/')
        .every((part) => part !== '' && part !== '.' && part !== '..'),
    {
      message:
        'Path must be a relative, forward-slash-separated document name.',
    }
  );

// Windows ignores spaces after a device name, so `CON .md` is `CON` too.
const WINDOWS_RESERVED_NAME =
  /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(\..*)?$/i;
const WINDOWS_INVALID_CHARACTER = /[<>:"|?*]/;

/**
 * Why a path that {@link ContextPathSchema} accepts can't be stored as a
 * file everywhere a shared folder is copied, or `undefined` when it can.
 * Existing documents may have such paths. Every name is checked for what
 * Windows can't store before any is checked for length, so a path reported
 * as {@link ContextPathPortabilityProblem.NameTooLong} has no other problem.
 */
export function findContextPathPortabilityProblem(
  path: string
): ContextPathPortabilityProblem | undefined {
  const segments = path.split('/');
  for (const segment of segments) {
    if (WINDOWS_RESERVED_NAME.test(segment)) {
      return ContextPathPortabilityProblem.ReservedName;
    }
    if (WINDOWS_INVALID_CHARACTER.test(segment)) {
      return ContextPathPortabilityProblem.InvalidCharacter;
    }
    if (segment.endsWith('.') || segment.endsWith(' ')) {
      return ContextPathPortabilityProblem.TrailingDotOrSpace;
    }
  }
  return segments.some(
    (segment) =>
      encoder.encode(segment).byteLength > CONTEXT_PATH_SEGMENT_MAX_BYTES
  )
    ? ContextPathPortabilityProblem.NameTooLong
    : undefined;
}

/**
 * Whether a path sits in the comment events folder, which Prem reserves for
 * comment events and leaves out of document lists by default.
 */
export function isDocCommentPath(path: string): boolean {
  return path.startsWith(DOC_COMMENTS_PREFIX);
}

export const ContextBodySchema = z
  .string()
  .max(CONTEXT_BODY_MAX_BYTES)
  .refine(isPostgresText, {
    message: 'Body must be valid PostgreSQL UTF-8 text.',
  })
  .refine(
    (value) => encoder.encode(value).byteLength <= CONTEXT_BODY_MAX_BYTES,
    {
      message: 'Body exceeds the byte limit.',
    }
  );

export const CreateContextSpaceRequestSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(CONTEXT_NAME_MAX_LENGTH)
      .refine(isPostgresText),
    accessScope: z.enum(['organization', 'members']),
  })
  .strict();
export const CreateContextDocumentRequestSchema = z
  .object({
    path: ContextPathSchema,
    body: ContextBodySchema.optional(),
    fileId: ContextIdSchema.optional().describe(
      'Commit a pending file as the contents of a binary document instead of sending a text body. The path must end with an extension that matches the file type.'
    ),
  })
  .refine((value) => (value.body === undefined) !== !value.fileId, {
    message: 'Provide exactly one of body or fileId.',
  });
/** SHA-256 of exact UTF-8 input bodies, including whitespace and line endings. */
export const ContextDocumentMergeInputHashesSchema = z
  .object({
    local: z.string().regex(/^[a-f0-9]{64}$/),
    remote: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
/** Provenance of a completed merge; it does not request or prove a merge. */
export const ContextDocumentMergeProvenanceSchema = z
  .object({
    baseRevision: ContextVersionSchema,
    mergeInputHashes: ContextDocumentMergeInputHashesSchema,
  })
  .strict();
export const UpdateContextDocumentRequestSchema = z
  .object({
    expectedVersion: ContextVersionSchema,
    body: ContextBodySchema.optional(),
    fileId: ContextIdSchema.optional().describe(
      'Replace the document with a pending file. Binary replacements are always strict, and the path must end with an extension that matches the file type.'
    ),
    merge: z
      .enum(['auto', 'strict'])
      .optional()
      .describe(
        'Use auto to merge disjoint changes since expectedVersion and adopt the returned body and version together. Strict or omitted requires the exact current version.'
      ),
    ...ContextDocumentMergeProvenanceSchema.partial().shape,
  })
  .refine((value) => (value.body === undefined) !== !value.fileId, {
    message: 'Provide exactly one of body or fileId.',
  })
  .refine(
    (value) => !value.fileId || (value.merge !== 'auto' && !value.baseRevision),
    {
      message: 'A file replacement cannot be merged.',
      path: ['merge'],
    }
  )
  .refine((value) => !!value.baseRevision === !!value.mergeInputHashes, {
    message: 'Merge provenance requires a base revision and both input hashes.',
  })
  .refine(
    ({ baseRevision, expectedVersion }) =>
      !baseRevision ||
      baseRevision.length < expectedVersion.length ||
      (baseRevision.length === expectedVersion.length &&
        baseRevision <= expectedVersion),
    {
      message: 'The merge base must not follow the expected version.',
      path: ['baseRevision'],
    }
  );
export const DeleteContextDocumentRequestSchema = z
  .object({ expectedVersion: ContextVersionSchema })
  .strict();
export const RestoreContextDocumentRequestSchema = z
  .object({
    expectedVersion: ContextVersionSchema,
    sourceRevision: ContextVersionSchema,
  })
  .strict();
export const ContextSpaceParamsSchema = z.object({ spaceId: ContextIdSchema });
export const ContextDocumentParamsSchema = ContextSpaceParamsSchema.extend({
  documentId: ContextIdSchema,
});
export const ContextDocumentRevisionParamsSchema =
  ContextDocumentParamsSchema.extend({
    revision: ContextVersionSchema,
  });
export const ContextFileParamsSchema = ContextSpaceParamsSchema.extend({
  fileId: ContextIdSchema,
});
/** The last part of the largest allowed file, well inside PostgreSQL's integer range. */
const CONTEXT_FILE_MAX_PART_INDEX =
  Math.ceil(
    Math.max(...Object.values(CONTEXT_FILE_MAX_BYTES)) /
      CONTEXT_FILE_PART_MAX_BYTES
  ) - 1;
export const ContextFilePartParamsSchema = ContextFileParamsSchema.extend({
  // A digit string, not z.coerce, which also accepts null and so reads as optional in OpenAPI.
  partIndex: z
    .string()
    .regex(/^(0|[1-9][0-9]*)$/)
    .transform(Number)
    .pipe(z.number().int().max(CONTEXT_FILE_MAX_PART_INDEX)),
});
export const ContextDocumentPathQuerySchema = z
  .object({ path: ContextPathSchema })
  .strict();

const paginationShape = {
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(CONTEXT_PAGE_MAX_LIMIT)
    .default(CONTEXT_PAGE_DEFAULT_LIMIT),
};
export const ListContextSpacesQuerySchema = z
  .object({ ...paginationShape, cursor: ContextIdSchema.optional() })
  .strict();

export const ListContextDocumentsQuerySchema = z.object({
  ...paginationShape,
  cursor: ContextPathSchema.optional(),
  state: z.enum(['active', 'deleted', 'all']).optional(),
  kinds: z
    .string()
    .regex(/^(text|binary)(,(text|binary))*$/)
    .optional()
    .describe(
      'Comma-separated document kinds to list: text, binary, or both. Defaults to text, so clients that predate binary documents never list one.'
    ),
  pathPrefix: z
    .string()
    .max(CONTEXT_PATH_MAX_BYTES)
    .refine(
      (value) =>
        value.endsWith('/') &&
        ContextPathSchema.safeParse(value.slice(0, -1)).success,
      { message: 'A path prefix must be a folder path ending with "/".' }
    )
    .optional()
    .describe(
      'List only documents under this folder. Without a prefix under .comments/, comment event files are left out.'
    ),
  include: z
    .enum(['body'])
    .optional()
    .describe(
      'Include text bodies. A page then also stops before its bodies exceed 1 MiB, and always holds at least one document.'
    ),
  since: z
    .string()
    .datetime()
    .optional()
    .describe(
      'List only documents created at or after this time, compared with createdAt. A document created at the same moment as one already read is listed again, so callers dedupe by path.'
    ),
});

export const ListContextDocumentRevisionsQuerySchema = z
  .object({ ...paginationShape, cursor: ContextVersionSchema.optional() })
  .strict();

export const ContextFileContentTypeSchema = z.enum(CONTEXT_FILE_CONTENT_TYPES);

const startsWith = (bytes: Uint8Array, signature: number[], offset = 0) =>
  signature.every((byte, index) => bytes[offset + index] === byte);

/**
 * Recognizes an allowed file type from its first `CONTEXT_FILE_SIGNATURE_BYTES`
 * bytes, so clients refuse a file with the same rule the server enforces.
 */
export function detectContextFileContentType(
  head: Uint8Array
): z.infer<typeof ContextFileContentTypeSchema> | undefined {
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return 'image/png';
  if (startsWith(head, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (
    startsWith(head, [0x47, 0x49, 0x46, 0x38]) &&
    (head[4] === 0x37 || head[4] === 0x39) &&
    head[5] === 0x61
  )
    return 'image/gif';
  if (
    startsWith(head, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(head, [0x57, 0x45, 0x42, 0x50], 8)
  )
    return 'image/webp';
  if (startsWith(head, [0x25, 0x50, 0x44, 0x46, 0x2d]))
    return 'application/pdf';
  // "PK" then a local file header (03 04), the end of an empty archive
  // (05 06), or the marker that starts a spanned archive (07 08).
  if (
    startsWith(head, [0x50, 0x4b]) &&
    ((head[2] === 0x03 && head[3] === 0x04) ||
      (head[2] === 0x05 && head[3] === 0x06) ||
      (head[2] === 0x07 && head[3] === 0x08))
  )
    return 'application/zip';
  return undefined;
}

/** Whether a binary document at `path` has an extension that matches its content type. */
export function contextFilePathMatchesType(
  path: string,
  contentType: string
): boolean {
  const parsed = ContextFileContentTypeSchema.safeParse(contentType);
  if (!parsed.success) return false;
  const lower = path.toLowerCase();
  return CONTEXT_FILE_EXTENSIONS[parsed.data].some((extension) =>
    lower.endsWith(extension)
  );
}

export const CreateContextFileRequestSchema = z
  .object({
    contentType: ContextFileContentTypeSchema,
    sizeBytes: z.number().int().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .describe(
    'Start an upload. Send parts with PUT .../parts/{partIndex}, then commit the file through a document create or replace with fileId before expiresAt.'
  );
/** Upload instructions for a pending file. */
export const ContextFileUploadSchema = z.object({
  fileId: z.string(),
  partSizeBytes: z.number(),
  partCount: z.number(),
  expiresAt: z.string(),
});
/** Immutable facts about the bytes of a binary document or revision. */
export const ContextFileMetadataSchema = z.object({
  fileId: z.string(),
  contentType: z.string(),
  sizeBytes: z.number(),
  sha256: z.string(),
  partSizeBytes: z.number(),
  partCount: z.number(),
});

const attributionShape = {
  createdByPrincipalKind: ContextPrincipalKindSchema,
  createdByPrincipalId: z.string().min(1),
  updatedByPrincipalKind: ContextPrincipalKindSchema,
  updatedByPrincipalId: z.string().min(1),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
};
export const ContextSpaceSchema = z.object({
  id: ContextIdSchema,
  name: z.string(),
  accessScope: z.enum(['organization', 'members']),
  ...attributionShape,
});
export const ContextDocumentMetadataSchema = z.object({
  id: ContextIdSchema,
  spaceId: ContextIdSchema,
  path: ContextPathSchema,
  version: ContextVersionSchema,
  retiredAt: z.string().datetime().nullable().optional(),
  ...attributionShape,
  /** Present for binary documents, whose body is empty. */
  file: ContextFileMetadataSchema.optional(),
});
export const ContextDocumentSchema = ContextDocumentMetadataSchema.extend({
  body: ContextBodySchema,
});
/** Full immutable document state, including tombstones; attribution never grants access. */
export const ContextDocumentRevisionDataSchema = z
  .object({
    path: ContextPathSchema,
    body: ContextBodySchema,
    isDeleted: z.boolean(),
    updatedByPrincipalKind: ContextPrincipalKindSchema,
    updatedByPrincipalId: z.string().min(1),
  })
  .strict();
export const ContextDocumentRevisionMetadataSchema = z.object({
  documentId: ContextIdSchema,
  spaceId: ContextIdSchema,
  revision: ContextVersionSchema,
  createdAt: z.string().datetime(),
  ...ContextDocumentMergeProvenanceSchema.partial().shape,
  data: ContextDocumentRevisionDataSchema.omit({ body: true }),
  /** Present for binary revisions, whose body is empty. */
  file: ContextFileMetadataSchema.optional(),
});
export const ContextDocumentRevisionSchema =
  ContextDocumentRevisionMetadataSchema.extend({
    data: ContextDocumentRevisionDataSchema,
  });
export const ListContextDocumentRevisionsResponseSchema = z.object({
  currentVersion: ContextVersionSchema,
  retiredAt: z.string().datetime().nullable(),
  items: filterInvalidArrayEntries(ContextDocumentRevisionMetadataSchema),
  nextCursor: ContextVersionSchema.optional(),
});
export const ListContextSpacesResponseSchema = z.object({
  items: filterInvalidArrayEntries(ContextSpaceSchema),
  nextCursor: ContextIdSchema.optional(),
});

export const ListContextDocumentsResponseSchema = z.object({
  items: filterInvalidArrayEntries(
    z.intersection(
      ContextDocumentMetadataSchema,
      /** Present only with include=body. */
      z.object({ body: z.string().optional() })
    )
  ),
  nextCursor: ContextPathSchema.optional(),
});

export const ContextErrorResponseSchema = z.object({
  detail: z.string(),
  status: z.number().int(),
  title: z.string(),
  requestId: z.string().optional(),
  code: z.string().optional(),
  expectedVersion: ContextVersionSchema.optional(),
  currentVersion: ContextVersionSchema.optional(),
  currentSequence: z.union([z.literal('0'), ContextVersionSchema]).optional(),
});

/** Zero denotes an empty transcript; sequences otherwise count accepted records. */
export const ContextSequenceSchema = z.union([
  z.literal('0'),
  ContextVersionSchema,
]);
export const ContextSessionParamsSchema = ContextSpaceParamsSchema.extend({
  sessionId: ContextIdSchema,
});
export const RegisterContextSessionRequestSchema = z
  .object({ parentSessionId: ContextIdSchema.optional() })
  .strict();

/** Complete JSON objects, one per newline, preserved byte-for-byte for retries. */
export const ContextJsonlSchema = z
  .string()
  .min(1)
  .max(CONTEXT_SESSION_BATCH_MAX_BYTES)
  .refine(isPostgresText)
  .refine((value) => {
    if (
      !value.endsWith('\n') ||
      encoder.encode(value).byteLength > CONTEXT_SESSION_BATCH_MAX_BYTES
    ) {
      return false;
    }
    const lines = value.slice(0, -1).split('\n');
    if (lines.length > CONTEXT_SESSION_BATCH_MAX_RECORDS) return false;
    return lines.every((line) => {
      if (
        encoder.encode(`${line}\n`).byteLength >
        CONTEXT_SESSION_RECORD_MAX_BYTES
      )
        return false;
      try {
        return z.record(z.unknown()).safeParse(JSON.parse(line)).success;
      } catch (error) {
        if (error instanceof SyntaxError) return false;
        throw error;
      }
    });
  }, 'Expected a bounded batch of complete JSONL object records.');
export const AppendContextSessionRequestSchema = z
  .object({
    startSequence: ContextVersionSchema,
    contentJsonl: ContextJsonlSchema,
  })
  .strict()
  .refine(
    (request) =>
      ContextVersionSchema.safeParse(request.startSequence).success &&
      BigInt(request.startSequence) +
        BigInt(request.contentJsonl.split('\n').length - 2) <=
        BigInt(CONTEXT_MAX_VERSION),
    'Batch exceeds the supported sequence range.'
  );
export const ListContextSessionsQuerySchema = z
  .object({
    ...paginationShape,
    cursor: ContextIdSchema.optional(),
    parentSessionId: z.union([ContextIdSchema, z.literal('root')]).optional(),
  })
  .strict();
export const ReadContextSessionRecordsQuerySchema = z
  .object({
    ...paginationShape,
    afterSequence: ContextSequenceSchema.default('0'),
    maxBytes: z.coerce
      .number()
      .int()
      .min(1)
      .max(CONTEXT_SESSION_BATCH_MAX_BYTES)
      .default(CONTEXT_SESSION_BATCH_MAX_BYTES),
  })
  .strict();
export const ContextSessionSchema = z.object({
  sessionId: ContextIdSchema,
  spaceId: ContextIdSchema,
  parentSessionId: ContextIdSchema.nullable(),
  ownerKind: ContextPrincipalKindSchema,
  ownerId: z.string().min(1),
  lastSequence: ContextSequenceSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export const ListContextSessionsResponseSchema = z.object({
  items: filterInvalidArrayEntries(ContextSessionSchema),
  nextCursor: ContextIdSchema.optional(),
});
export const AppendContextSessionResponseSchema = z.object({
  lastSequence: ContextSequenceSchema,
  acceptedThroughSequence: ContextVersionSchema,
  appendedRecords: z
    .number()
    .int()
    .min(0)
    .max(CONTEXT_SESSION_BATCH_MAX_RECORDS),
});
export const ReadContextSessionRecordsResponseSchema = z.object({
  contentJsonl: z.string(),
  lastSequence: ContextSequenceSchema,
  nextCursor: ContextSequenceSchema,
  hasMore: z.boolean(),
});
