import { z } from 'zod';

import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

import { SessionPrivacyLevel } from '../../../session/enums';
import {
  WIKI_MAX_PAGES,
  WIKI_MAX_PAGE_CONTENT_LENGTH,
  WIKI_MAX_PAGE_TREE_DEPTH,
  WIKI_MAX_IMAGE_SIZE,
  WIKI_MAX_TOTAL_IMAGES_SIZE,
  WIKI_MAX_IMAGE_COUNT,
  WIKI_SUPPORTED_IMAGE_TYPES,
  WIKI_VIDEO_MAX_BYTES,
  WIKI_VIDEO_CONTENT_TYPE,
  WIKI_VIDEO_CAPTION_MAX_BYTES,
  WIKI_VIDEO_CAPTION_CONTENT_TYPE,
} from './constants';

/**
 * Schema for a single page tree node (recursive, with depth validation)
 */

const PageTreeNodeSchema: z.ZodType = z.object({
  pageId: z.string().min(1, 'pageId is required'),
  title: z.string().min(1, 'title is required'),
  path: z.string().min(1, 'path is required'),
  order: z.number().int().min(0),
  children: z.lazy(() => z.array(PageTreeNodeSchema)),
});

/**
 * Validates that a page tree does not exceed the maximum depth
 */
function validatePageTreeDepth(
  nodes: z.infer<typeof PageTreeNodeSchema>[],
  currentDepth: number
): boolean {
  if (currentDepth > WIKI_MAX_PAGE_TREE_DEPTH) {
    return false;
  }
  for (const node of nodes) {
    if (
      node.children &&
      node.children.length > 0 &&
      !validatePageTreeDepth(node.children, currentDepth + 1)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Schema for a single wiki page in the create request
 */
const WikiPageSchema = z.object({
  pageId: z.string().min(1, 'pageId is required'),
  path: z.string().min(1, 'path is required'),
  title: z.string().min(1, 'title is required'),
  content: z
    .string()
    .max(
      WIKI_MAX_PAGE_CONTENT_LENGTH,
      `Page content must not exceed ${WIKI_MAX_PAGE_CONTENT_LENGTH} characters (500KB)`
    ),
  order: z.number().int().min(0),
});

/**
 * Schema for model information
 */
const ModelUsedSchema = z.object({
  id: z.string().min(1),
  reasoningEffort: z.nativeEnum(ReasoningEffort),
});

/**
 * Schema for a single wiki image in the create request.
 * Validates path (no traversal/absolute/null bytes), base64 data,
 * supported content type, and per-image size limit.
 */
export const WikiImageSchema = z.object({
  path: z
    .string()
    .min(1, 'Image path is required')
    .refine((p) => !p.includes('..'), {
      message: 'Image path must not contain directory traversal (..)',
    })
    .refine((p) => !p.startsWith('/'), {
      message: 'Image path must not be absolute',
    })
    .refine((p) => !p.includes('\x00'), {
      message: 'Image path must not contain null bytes',
    }),
  data: z
    .string()
    .min(1, 'Image data is required')
    .max(
      Math.ceil(WIKI_MAX_IMAGE_SIZE / 3) * 4,
      `Image data must not exceed the base64 length for ${WIKI_MAX_IMAGE_SIZE} bytes`
    ),
  contentType: z.enum(WIKI_SUPPORTED_IMAGE_TYPES, {
    errorMap: () => ({
      message: `Unsupported image type. Supported types: ${WIKI_SUPPORTED_IMAGE_TYPES.join(', ')}`,
    }),
  }),
  sizeBytes: z
    .number()
    .int()
    .min(1, 'Image size must be at least 1 byte')
    .max(
      WIKI_MAX_IMAGE_SIZE,
      `Image size must not exceed ${WIKI_MAX_IMAGE_SIZE} bytes (5MB)`
    ),
});

/**
 * Schema for wiki video overview metadata.
 *
 * When `status` is `'ready'`, all fields describing the video artifact
 * (`s3Key`, `sizeBytes`, `contentType`, `generatedAt`, `durationSeconds`,
 * `captionTracks`) are present. For `'failed'` or `'skipped'`, only `status`
 * and `warnings` are required.
 */
const WikiVideoCaptionLanguageSchema = z
  .string()
  .regex(
    /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/,
    'language must be a lowercase BCP 47 language tag'
  );

const WikiVideoCaptionTrackMetadataSchema = z.object({
  language: WikiVideoCaptionLanguageSchema,
  label: z.string().min(1, 'label is required').max(80),
  s3Key: z.string().min(1, 's3Key is required'),
  sizeBytes: z
    .number()
    .int()
    .min(1, 'caption sizeBytes must be at least 1 byte')
    .max(
      WIKI_VIDEO_CAPTION_MAX_BYTES,
      `caption sizeBytes must not exceed ${WIKI_VIDEO_CAPTION_MAX_BYTES} bytes (1MB)`
    ),
  contentType: z.literal(WIKI_VIDEO_CAPTION_CONTENT_TYPE),
});

const WikiVideoCaptionTrackResponseSchema =
  WikiVideoCaptionTrackMetadataSchema.extend({
    playbackUrl: z
      .string()
      .min(1, 'caption playbackUrl is required when status is ready'),
  });

const WikiVideoUploadCaptionTrackRequestSchema = z.object({
  language: WikiVideoCaptionLanguageSchema,
  label: z.string().min(1, 'label is required').max(80),
  contentType: z.literal(WIKI_VIDEO_CAPTION_CONTENT_TYPE, {
    errorMap: () => ({
      message: `caption contentType must be '${WIKI_VIDEO_CAPTION_CONTENT_TYPE}'`,
    }),
  }),
  sizeBytes: z
    .number()
    .int('caption sizeBytes must be an integer')
    .min(1, 'caption sizeBytes must be at least 1 byte')
    .max(
      WIKI_VIDEO_CAPTION_MAX_BYTES,
      `caption sizeBytes must not exceed ${WIKI_VIDEO_CAPTION_MAX_BYTES} bytes (1MB)`
    ),
});

const WikiVideoUploadCaptionTracksRequestSchema = z
  .array(WikiVideoUploadCaptionTrackRequestSchema)
  .min(1, 'At least one caption track is required')
  .max(5, 'At most 5 caption tracks are supported')
  .superRefine((tracks, ctx) => {
    const seen = new Set<string>();
    tracks.forEach((track, index) => {
      if (seen.has(track.language)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, 'language'],
          message: 'Duplicate caption track languages are not allowed',
        });
      }
      seen.add(track.language);
    });
  });

export const WikiVideoOverviewMetadataSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    s3Key: z.string().min(1, 's3Key is required when status is ready'),
    sizeBytes: z
      .number()
      .int()
      .min(1, 'sizeBytes must be at least 1 byte')
      .max(
        WIKI_VIDEO_MAX_BYTES,
        `sizeBytes must not exceed ${WIKI_VIDEO_MAX_BYTES} bytes (100MB)`
      ),
    contentType: z.literal(WIKI_VIDEO_CONTENT_TYPE),
    generatedAt: z
      .string()
      .min(1, 'generatedAt is required when status is ready'),
    durationSeconds: z.number().min(0, 'durationSeconds must be non-negative'),
    captionTracks: z
      .array(WikiVideoCaptionTrackMetadataSchema)
      .min(1, 'At least one caption track is required'),
    warnings: z.array(z.string()),
  }),
  z.object({
    status: z.literal('failed'),
    s3Key: z.string().optional(),
    sizeBytes: z.number().int().optional(),
    contentType: z.literal(WIKI_VIDEO_CONTENT_TYPE).optional(),
    generatedAt: z.string().optional(),
    durationSeconds: z.number().optional(),
    captionTracks: z.array(WikiVideoCaptionTrackMetadataSchema).optional(),
    warnings: z.array(z.string()),
  }),
  z.object({
    status: z.literal('skipped'),
    s3Key: z.string().optional(),
    sizeBytes: z.number().int().optional(),
    contentType: z.literal(WIKI_VIDEO_CONTENT_TYPE).optional(),
    generatedAt: z.string().optional(),
    durationSeconds: z.number().optional(),
    captionTracks: z.array(WikiVideoCaptionTrackMetadataSchema).optional(),
    warnings: z.array(z.string()),
  }),
]);

/**
 * Schema for the video overview in GET responses.
 * When `status === 'ready'`, includes a presigned `playbackUrl`.
 */
export const WikiVideoOverviewResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    s3Key: z.string(),
    sizeBytes: z.number().int(),
    contentType: z.literal(WIKI_VIDEO_CONTENT_TYPE),
    generatedAt: z.string(),
    durationSeconds: z.number(),
    captionTracks: z
      .array(WikiVideoCaptionTrackResponseSchema)
      .min(1, 'At least one caption track is required'),
    warnings: z.array(z.string()),
    playbackUrl: z
      .string()
      .min(1, 'playbackUrl is required when status is ready'),
  }),
  z.object({
    status: z.literal('failed'),
    s3Key: z.string().optional(),
    sizeBytes: z.number().int().optional(),
    contentType: z.literal(WIKI_VIDEO_CONTENT_TYPE).optional(),
    generatedAt: z.string().optional(),
    durationSeconds: z.number().optional(),
    captionTracks: z.array(WikiVideoCaptionTrackMetadataSchema).optional(),
    warnings: z.array(z.string()),
  }),
  z.object({
    status: z.literal('skipped'),
    s3Key: z.string().optional(),
    sizeBytes: z.number().int().optional(),
    contentType: z.literal(WIKI_VIDEO_CONTENT_TYPE).optional(),
    generatedAt: z.string().optional(),
    durationSeconds: z.number().optional(),
    captionTracks: z.array(WikiVideoCaptionTrackMetadataSchema).optional(),
    warnings: z.array(z.string()),
  }),
]);

/**
 * Schema for POST /api/v0/wiki/video-upload-url - Request
 */
export const WikiVideoUploadUrlRequestSchema = z.object({
  /**
   * Optional UUID minted by the caller to identify this wiki run end-to-end.
   * When provided, the backend signs the upload URL using this id (so the
   * caller can re-use the same id when subsequently calling POST /api/v0/wiki).
   * The backend rejects the request with 409 Conflict if a wiki run with this
   * id already exists for the org. When omitted, the backend mints one.
   */
  wikiRunId: z.string().uuid('wikiRunId must be a valid UUID').optional(),
  repoUrl: z.string().min(1, 'repoUrl is required'),
  video: z.object({
    contentType: z.literal(WIKI_VIDEO_CONTENT_TYPE, {
      errorMap: () => ({
        message: `contentType must be '${WIKI_VIDEO_CONTENT_TYPE}'`,
      }),
    }),
    sizeBytes: z
      .number()
      .int('sizeBytes must be an integer')
      .min(1, 'sizeBytes must be at least 1 byte')
      .max(
        WIKI_VIDEO_MAX_BYTES,
        `sizeBytes must not exceed ${WIKI_VIDEO_MAX_BYTES} bytes (100MB)`
      ),
  }),
  captionTracks: WikiVideoUploadCaptionTracksRequestSchema,
});

const WikiUploadUrlExpiresAtSchema = z
  .number()
  .int()
  .describe('Unix timestamp, in seconds, when the upload URL expires.');

/**
 * Schema for POST /api/v0/wiki/video-upload-url - Response
 */
export const WikiVideoUploadUrlResponseSchema = z.object({
  wikiRunId: z
    .string()
    .min(1)
    .describe('Reserved wiki run id to pass to POST /api/v0/wiki.'),
  video: z
    .object({
      uploadUrl: z.string().min(1).describe('Presigned PUT URL for the video.'),
      s3Key: z
        .string()
        .min(1)
        .describe('Object key to report in `videoOverview.s3Key`.'),
      expiresAt: WikiUploadUrlExpiresAtSchema,
      maxBytes: z.number().int().describe('Maximum accepted video size.'),
      contentType: z.literal(WIKI_VIDEO_CONTENT_TYPE),
    })
    .describe('Upload target for the video overview.'),
  captionTracks: z
    .array(
      z.object({
        language: WikiVideoCaptionLanguageSchema,
        label: z.string().min(1).max(80),
        uploadUrl: z.string().min(1),
        s3Key: z.string().min(1),
        expiresAt: WikiUploadUrlExpiresAtSchema,
        maxBytes: z.number().int(),
        contentType: z.literal(WIKI_VIDEO_CAPTION_CONTENT_TYPE),
      })
    )
    .min(1)
    .describe('Upload targets for each requested caption track.'),
});

/**
 * Schema for POST /api/v0/wiki - Create wiki run request
 */
export const CreateWikiRunRequestSchema = z
  .object({
    sessionId: z.string().min(1, 'sessionId is required').optional(),
    repoUrl: z.string().min(1, 'repoUrl is required'),
    commitHash: z.string().min(1, 'commitHash is required'),
    branch: z.string().min(1, 'branch is required'),
    hasLocalChanges: z.boolean(),
    hasNonRemoteCommits: z.boolean(),
    modelUsed: ModelUsedSchema.optional(),
    droidVersion: z.string().optional(),
    /** Reserved wikiRunId from the video-upload-url reservation endpoint */
    wikiRunId: z.string().min(1, 'wikiRunId must be non-empty').optional(),
    /** Video overview metadata to persist on the wiki run */
    videoOverview: WikiVideoOverviewMetadataSchema.optional(),
    /**
     * Copy video overview from an existing wiki run instead of uploading a new video.
     * When set, the backend resolves the source run's video metadata server-side,
     * verifies access, and re-references the same S3 object on the new run.
     * Mutually exclusive with `videoOverview`.
     */
    copyFromWikiRunId: z
      .string()
      .min(1, 'copyFromWikiRunId must be non-empty')
      .optional(),
    pages: z
      .array(WikiPageSchema)
      .min(1, 'At least one page is required')
      .max(
        WIKI_MAX_PAGES,
        `Pages array must not exceed ${WIKI_MAX_PAGES} entries`
      ),
    pageTree: z
      .array(PageTreeNodeSchema)
      .min(1, 'Page tree must have at least one node')
      .refine((nodes) => validatePageTreeDepth(nodes, 1), {
        message: `Page tree must not exceed ${WIKI_MAX_PAGE_TREE_DEPTH} levels of depth`,
      }),
    images: z
      .array(WikiImageSchema)
      .max(
        WIKI_MAX_IMAGE_COUNT,
        `Images array must not exceed ${WIKI_MAX_IMAGE_COUNT} entries`
      )
      .refine(
        (images) => {
          const totalSize = images.reduce((sum, img) => sum + img.sizeBytes, 0);
          return totalSize <= WIKI_MAX_TOTAL_IMAGES_SIZE;
        },
        {
          message: `Total image size must not exceed ${WIKI_MAX_TOTAL_IMAGES_SIZE} bytes (50MB)`,
        }
      )
      .refine(
        (images) => {
          const paths = images.map((img) => img.path);
          return new Set(paths).size === paths.length;
        },
        {
          message: 'Duplicate image paths are not allowed',
        }
      )
      .optional(),
  })
  .refine((data) => !(data.copyFromWikiRunId && data.videoOverview), {
    path: ['copyFromWikiRunId'],
    message: 'copyFromWikiRunId and videoOverview are mutually exclusive',
  });

/**
 * Schema for POST /api/v0/wiki - Create wiki run response
 */
export const CreateWikiRunResponseSchema = z.object({
  wikiRunId: z.string().describe('Id of the created wiki run.'),
});

/**
 * Schema for a wiki run in list responses (without page content)
 */
export const WikiRunSummarySchema = z.object({
  wikiRunId: z.string().describe('Id of the wiki run.'),
  createdAt: z
    .number()
    .int()
    .describe('Unix ms timestamp of when the wiki was generated.'),
  sourceSessionId: z
    .string()
    .optional()
    .describe('Session that generated the wiki.'),
  ownerUserId: z
    .string()
    .optional()
    .describe('User id of the uploader who owns the wiki run.'),
  repoUrl: z.string().describe('Normalized repository URL.'),
  commitHash: z.string().describe('Git commit the wiki was generated from.'),
  branch: z.string().describe('Git branch the wiki was generated from.'),
  hasLocalChanges: z
    .boolean()
    .describe('Whether the checkout had uncommitted local changes.'),
  hasNonRemoteCommits: z
    .boolean()
    .describe('Whether the checkout had commits not pushed to the remote.'),
  modelUsed: ModelUsedSchema.optional().describe(
    'Model and reasoning effort used to generate the wiki.'
  ),
  droidVersion: z
    .string()
    .optional()
    .describe('Version of the CLI that generated the wiki.'),
  privacyLevel: z
    .nativeEnum(SessionPrivacyLevel)
    .optional()
    .describe('Visibility of the wiki run; private when absent.'),
  isRepoCoveredByOrgIntegration: z
    .boolean()
    .optional()
    .describe(
      'Whether the repository is covered by an organization SCM integration.'
    ),
  canUpdatePrivacy: z
    .boolean()
    .optional()
    .describe("Whether the caller can change this wiki run's privacy level."),
  pageCount: z.number().int().describe('Number of pages in the wiki run.'),
  pageTree: z
    .array(PageTreeNodeSchema)
    .describe('Hierarchical page tree of the wiki.'),
});

/**
 * Schema for GET /api/v0/wiki - List latest wiki runs response
 */
export const ListWikiRunsResponseSchema = z.object({
  wikiRuns: z
    .array(WikiRunSummarySchema)
    .describe(
      'Latest wiki run per repository among the runs the caller can read.'
    ),
});

/**
 * Schema for GET /api/v0/wiki/[wikiRunId] - Get wiki run response
 * Same shape as WikiRunSummarySchema plus optional videoOverview
 */
export const GetWikiRunResponseSchema = WikiRunSummarySchema.extend({
  videoOverview: WikiVideoOverviewResponseSchema.optional().describe(
    "Video overview of the wiki; includes presigned playback URLs when status is 'ready'."
  ),
});

/**
 * Schema for GET /api/v0/wiki/[wikiRunId]/pages/[pageId] - Get wiki page response
 */
export const GetWikiPageResponseSchema = z.object({
  pageId: z.string().describe('Page id.'),
  path: z.string().describe('Relative file path of the page.'),
  title: z.string().describe('Display title of the page.'),
  content: z
    .string()
    .describe(
      'Markdown content, with uploaded image paths replaced by signed URLs.'
    ),
  order: z.number().int().describe('Sort order among sibling pages.'),
});

/**
 * Schema for GET /api/v0/wiki/history/[repoUrl] - List wiki run history response
 */
export const ListWikiRunHistoryResponseSchema = z.object({
  wikiRuns: z
    .array(WikiRunSummarySchema)
    .describe('Live wiki runs for the repository.'),
});

/**
 * Schema for GET /api/v0/wiki/upload-access - Query parameters
 */
export const WikiUploadAccessQuerySchema = z.object({
  repoUrl: z.string().min(1, 'repoUrl must not be empty'),
});

/**
 * Schema for GET /api/v0/wiki/upload-access - Response body. Denials are 403s,
 * so a 200 always means the upload would be accepted.
 */
export const WikiUploadAccessResponseSchema = z.object({
  allowed: z.literal(true),
});

/**
 * Schema for GET /api/v0/wiki/[wikiRunId]/search - Search query parameters
 */
export const WikiSearchQuerySchema = z.object({
  q: z.string().min(1, 'Search query must not be empty'),
  limit: z
    .number()
    .int('Limit must be an integer')
    .min(1, 'Limit must be at least 1')
    .max(100, 'Limit must be at most 100')
    .default(20),
});

/**
 * Schema for a single search result
 */
export const WikiSearchResultSchema = z.object({
  pageId: z.string().describe('Id of the matching page.'),
  title: z.string().describe('Title of the matching page.'),
  path: z.string().describe('Relative file path of the matching page.'),
  snippet: z
    .string()
    .describe('About 200 characters of content around the first match.'),
  matchCount: z
    .number()
    .int()
    .describe(
      'Case-insensitive occurrences of the query in title and content.'
    ),
});

/**
 * Schema for GET /api/v0/wiki/[wikiRunId]/search - Search response
 */
export const WikiSearchResponseSchema = z.object({
  results: z
    .array(WikiSearchResultSchema)
    .describe('Matching pages; title matches first, then by path.'),
});

/**
 * Schema for GET /api/v0/wiki/[wikiRunId]/export - Export response
 */
export const WikiExportResponseSchema = z.object({
  url: z
    .string()
    .describe('Presigned URL to download the wiki pages as a zip archive.'),
});

/**
 * Schema for DELETE /api/v0/wiki/[wikiRunId] - Delete wiki run response
 */
export const DeleteWikiRunResponseSchema = z.object({
  deleted: z.literal(true),
});

/**
 * Schema for POST /api/v0/wiki/[wikiRunId]/privacy - Request body
 */
export const UpdateWikiRunPrivacyRequestSchema = z.object({
  privacyLevel: z
    .nativeEnum(SessionPrivacyLevel)
    .describe('New visibility of the wiki run.'),
});

/**
 * Schema for POST /api/v0/wiki/[wikiRunId]/privacy - Response
 */
export const UpdateWikiRunPrivacyResponseSchema = z.object({
  success: z.literal(true),
});
