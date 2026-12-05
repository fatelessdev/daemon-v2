import { z } from 'zod';

import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

import { PrincipalRefSchema } from '../service-accounts/schemas';
import { GIT_OBJECT_ID_PATTERN } from '../shared/constants';
import {
  DATASET_DESCRIPTION_MAX_LENGTH,
  DATASET_BUNDLE_MAX_BYTES,
  DATASET_FORMAT,
  DATASET_GIT_COMMIT_SHA1_PATTERN,
  DATASET_GIT_URL_MAX_LENGTH,
  DATASET_NAME_MAX_LENGTH,
  DATASET_NAME_PATTERN,
  DATASET_SHA256_DIGEST_PATTERN,
  DATASET_SNAPSHOT_MAX_BYTES,
  DATASET_TASK_DIGEST_PATTERN,
  DATASET_TASK_NAME_MAX_LENGTH,
  DATASET_TASK_NAME_PATTERN,
  DATASET_TASK_PATH_MAX_LENGTH,
  DATASET_TASK_PATH_PATTERN,
  DATASET_TAG_MAX_LENGTH,
  DATASET_TAG_PATTERN,
  DATASET_LATEST_TAG,
  DATASET_TASK_FILE_MAX_BYTES,
  DATASET_TASK_FILES_MAX_BYTES,
  DATASET_TASK_FILES_MAX_COUNT,
  DATASET_VERSION_MAX_LENGTH,
  DATASET_VERSION_PATTERN,
  FACTORY_DATASET_REF_PREFIX,
  FACTORY_DATASET_S3_BUCKET_PATTERN,
  FACTORY_DATASET_S3_GIT_PREFIX_PATTERN,
} from './constants';
import { FactoryTaskMetadataSchema } from './contracts.generated';
import { DatasetVisibility } from './enums';

const DatasetNameSchema = z
  .string()
  .min(1)
  .max(DATASET_NAME_MAX_LENGTH)
  .regex(DATASET_NAME_PATTERN, {
    message:
      'Dataset names are <name> or <org>/<name>, of letters, digits, ".", "_", and "-".',
  });

export const DatasetTagSchema = z
  .string()
  .max(DATASET_TAG_MAX_LENGTH)
  .regex(DATASET_TAG_PATTERN, {
    message:
      'Tags are lowercase letters, digits, ".", and "-", and not only digits.',
  });

/** A tag, or the `sha256:` digest of one snapshot of the tasks, as text. */
export const DatasetVersionRefTextSchema = z.union([
  z.string().regex(DATASET_SHA256_DIGEST_PATTERN),
  DatasetTagSchema,
]);

/**
 * What `@<ref>` selects, as Harbor's `VersionRef` parses it without
 * revisions: a tag, or the `sha256:` digest of one snapshot of the tasks.
 */
export const DatasetVersionRefSchema = DatasetVersionRefTextSchema.transform(
  (ref): { digest: string } | { tag: string } =>
    DATASET_SHA256_DIGEST_PATTERN.test(ref) ? { digest: ref } : { tag: ref }
);

/** Tags a publish points at its tasks; `latest` always moves. */
const PublishTagsSchema = z
  .array(
    DatasetTagSchema.refine((tag) => tag !== DATASET_LATEST_TAG, {
      message: 'Every publish moves latest; list only other tags.',
    })
  )
  .max(32)
  .default([])
  .describe(
    'Tags to point at the published tasks besides `latest`, which every publish moves. A tag that points elsewhere moves here.'
  );

/** Harbor's registry format requires a version; Factory sets it to the commit of the bundle that holds the tasks. */
const HarborVersionSchema = z
  .string()
  .min(1)
  .max(DATASET_VERSION_MAX_LENGTH)
  .regex(DATASET_VERSION_PATTERN, {
    message: 'Versions must not contain "@".',
  });

const HarborGitUrlSchema = z
  .string()
  .max(DATASET_GIT_URL_MAX_LENGTH)
  .url()
  .refine(
    (value) => {
      if (!URL.canParse(value)) return false;
      const parsed = new URL(value);
      const common =
        parsed.username === '' &&
        parsed.password === '' &&
        parsed.search === '' &&
        parsed.hash === '' &&
        parsed.pathname !== '/' &&
        parsed.pathname !== '';
      if (parsed.protocol === 's3:') {
        return (
          common &&
          FACTORY_DATASET_S3_BUCKET_PATTERN.test(parsed.hostname) &&
          FACTORY_DATASET_S3_GIT_PREFIX_PATTERN.test(parsed.pathname.slice(1))
        );
      }
      return common && parsed.protocol === 'https:' && parsed.hostname !== '';
    },
    {
      message:
        'Git URL must be HTTPS or a Factory-managed S3 Git URL without credentials, a query, or a fragment.',
    }
  );

const HarborTaskPathSchema = z
  .string()
  .max(DATASET_TASK_PATH_MAX_LENGTH)
  .regex(DATASET_TASK_PATH_PATTERN, {
    message: 'Task path must be a safe relative POSIX path without traversal.',
  });

const DatasetFormatSchema = z.literal(DATASET_FORMAT);

const HarborMetricConfigSchema = z
  .object({
    type: z.enum(['sum', 'min', 'max', 'mean', 'uv-script']).default('mean'),
    kwargs: z.record(z.unknown()).default({}),
  })
  .strict();

function isHttpUrlWithoutCredentials(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
  );
}

const SOURCE_URL_MESSAGE = 'Source must be an HTTP(S) URL without credentials.';

/** Task display metadata as dataset reads return it, without the publisher limits. */
const DatasetTaskMetadataResponseSchema = z.object({
  title: z.string().optional(),
  category: z.string().optional(),
  difficulty: z.string().optional(),
  tags: z.array(z.string()).optional(),
  sourceUrl: z.string().url().optional(),
  limits: z
    .object({
      agentTimeoutSeconds: z.number().finite().nonnegative().optional(),
      verifierTimeoutSeconds: z.number().finite().nonnegative().optional(),
      buildTimeoutSeconds: z.number().finite().nonnegative().optional(),
      cpus: z.number().int().nonnegative().optional(),
      memoryMb: z.number().int().nonnegative().optional(),
      storageMb: z.number().int().nonnegative().optional(),
      gpus: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

/** Publisher-provided display metadata, never task instructions or environment secrets. */
export const DatasetTaskMetadataSchema =
  DatasetTaskMetadataResponseSchema.extend({
    title: FactoryTaskMetadataSchema.shape.title,
    category: FactoryTaskMetadataSchema.shape.category,
    difficulty: FactoryTaskMetadataSchema.shape.difficulty,
    tags: FactoryTaskMetadataSchema.shape.tags,
    sourceUrl: z
      .string()
      .max(2048)
      .url()
      .refine(isHttpUrlWithoutCredentials, SOURCE_URL_MESSAGE)
      .optional(),
  });

function staysInTaskDirectory(path: string): boolean {
  return (
    !/[\\:]/.test(path) &&
    [...path].every((character) => {
      const code = character.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    }) &&
    path
      .split('/')
      .every(
        (part) =>
          part !== '' &&
          part !== '.' &&
          part !== '..' &&
          part.toLowerCase() !== '.git'
      )
  );
}

const TASK_FILE_PATH_MESSAGE = 'File path must stay inside the task directory.';

/** A task file path the server lists in a preview. */
export const DatasetTaskFilePathSchema = wireRole(
  z
    .string()
    .min(1)
    .max(2_048)
    .refine(staysInTaskDirectory, TASK_FILE_PATH_MESSAGE),
  'write'
);

export const DatasetTaskFileSchema = z.object({
  path: z.string().min(1).refine(staysInTaskDirectory, TASK_FILE_PATH_MESSAGE),
  size: z.number().int().nonnegative(),
  content: z
    .string()
    .refine(
      (value) =>
        new TextEncoder().encode(value).byteLength <=
        DATASET_TASK_FILE_MAX_BYTES
    )
    .optional()
    .describe(
      'Text of the file, at most 64 KiB of UTF-8. Present exactly when reason is absent.'
    ),
  reason: z
    .enum(['binary', 'too-large', 'symlink'])
    .optional()
    .describe(
      'Why the file has no content. Present exactly when content is absent.'
    ),
});

/** A task file preview as dataset reads publish it. */
export const PublishedDatasetTaskFilesResponseSchema = z
  .object({
    files: z.array(
      DatasetTaskFileSchema.refine(
        (file) => (file.content !== undefined) !== (file.reason !== undefined),
        'A file needs content or an unavailable reason.'
      )
    ),
    truncated: z
      .boolean()
      .describe('True when files were left out of the preview.'),
  })
  .refine(
    (value) =>
      new Set(value.files.map((file) => file.path)).size ===
        value.files.length &&
      new TextEncoder().encode(JSON.stringify(value)).byteLength <=
        DATASET_TASK_FILES_MAX_BYTES,
    'Task files must be unique and fit the preview size limit.'
  );

/**
 * A task file preview the server builds. The published preview leaves the
 * file count and path length open; a built one stays within both.
 */
export const DatasetTaskFilesResponseSchema = wireRole(
  PublishedDatasetTaskFilesResponseSchema.and(
    z.object({
      files: z
        .array(z.object({ path: DatasetTaskFilePathSchema }))
        .max(DATASET_TASK_FILES_MAX_COUNT),
    })
  ),
  'write'
);

export const DatasetTaskNameSchema = z
  .string()
  .min(1)
  .max(DATASET_TASK_NAME_MAX_LENGTH)
  .regex(DATASET_TASK_NAME_PATTERN);

/** A task name, path, or qualified reference such as `<org>/<package>/<name>`, parsed to `<name>`. */
export const DatasetTaskRefSchema = z
  .string()
  .transform((ref) => ref.slice(ref.lastIndexOf('/') + 1))
  .pipe(DatasetTaskNameSchema);

const HarborTaskIdentityObjectSchema = z.object({
  name: DatasetTaskNameSchema,
  path: HarborTaskPathSchema,
  metadata: DatasetTaskMetadataSchema.optional(),
});

function validateTaskIdentity(
  task: { name: string; path: string },
  context: z.RefinementCtx
): void {
  const basename = task.path.split('/').at(-1);
  if (task.name !== basename) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['name'],
      message: 'Task name must equal the basename of its path.',
    });
  }
}

function validateUniqueTasks(
  tasks: readonly { name: string; path: string }[],
  context: z.RefinementCtx
): void {
  const names = new Set<string>();
  const paths = new Set<string>();
  tasks.forEach((task, index) => {
    if (names.has(task.name)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['tasks', index, 'name'],
        message: 'Harbor datasets require unique task names.',
      });
    }
    names.add(task.name);
    if (paths.has(task.path)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['tasks', index, 'path'],
        message: 'Harbor datasets require unique task paths.',
      });
    }
    paths.add(task.path);
  });
}

const HarborTaskIdentitySchema =
  HarborTaskIdentityObjectSchema.superRefine(validateTaskIdentity);

const HarborGitTaskLocatorSchema = HarborTaskIdentityObjectSchema.extend({
  git_url: HarborGitUrlSchema,
  git_commit_id: z.string().regex(GIT_OBJECT_ID_PATTERN),
}).superRefine((task, context) => {
  validateTaskIdentity(task, context);
  if (
    new URL(task.git_url).protocol === 's3:' &&
    !task.git_url.endsWith(`/git/${task.git_commit_id}`)
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['git_url'],
      message: 'Factory-managed S3 Git URL must match the task commit.',
    });
  }
});

/** Harbor registry entry. */
export const HarborDatasetSpecSchema = z
  .object({
    name: DatasetNameSchema,
    version: HarborVersionSchema,
    description: z.string().max(DATASET_DESCRIPTION_MAX_LENGTH),
    tasks: z.array(HarborGitTaskLocatorSchema).min(1),
    metrics: z.array(HarborMetricConfigSchema).default([]),
  })
  .strict()
  .superRefine((dataset, context) =>
    validateUniqueTasks(dataset.tasks, context)
  );

export const HarborRegistrySnapshotSchema = z
  .array(HarborDatasetSpecSchema)
  .length(1);

/** The uploaded Git snapshot, without the dataset identity a publish adds. */
const DatasetSnapshotUploadShape = {
  git_commit_id: z
    .string()
    .regex(DATASET_GIT_COMMIT_SHA1_PATTERN)
    .describe(
      "The commit the Git bundle's `refs/heads/main` points to. Every task is read from this commit."
    ),
  bundle_digest: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .describe(
      '`sha256:` followed by the lowercase hex SHA-256 of the Git bundle file.'
    ),
  bundle_size: z
    .number()
    .int()
    .positive()
    .max(DATASET_BUNDLE_MAX_BYTES)
    .describe('Size of the Git bundle file in bytes.'),
  tasks: z
    .array(HarborTaskIdentitySchema)
    .min(1)
    .describe(
      'The tasks to publish, in order. `path` is the task directory relative to the repository root, and `name` must equal its last segment. Each path segment matches the task name pattern, so a path cannot be absolute, traverse, or enter `.git`. Names and paths must each be unique across the array.'
    ),
};

/** Publishing it moves dataset `name`'s `latest` to these tasks, or creates the dataset. */
export const CreateDatasetUploadRequestSchema = z
  .object({
    format: DatasetFormatSchema,
    name: DatasetNameSchema,
    description: z.string().max(DATASET_DESCRIPTION_MAX_LENGTH),
    ...DatasetSnapshotUploadShape,
    metrics: z.array(HarborMetricConfigSchema).default([]),
    visibility: z.nativeEnum(DatasetVisibility),
    tags: PublishTagsSchema,
  })
  .superRefine((request, context) =>
    validateUniqueTasks(request.tasks, context)
  );

/**
 * Copies a Harbor source into the dataset of the source's own name: an
 * HTTP(S) Git repository (named `<owner>/<repo>`) or registry.json URL,
 * ending with `#name[@version]` to pick a registry.json dataset, a Harbor Hub
 * `org/name[@ref]`, or a Harbor registry `name@version`.
 */
export const ImportDatasetRequestSchema = z.object({
  source: z.string().trim().min(1).max(DATASET_GIT_URL_MAX_LENGTH),
  visibility: z.nativeEnum(DatasetVisibility),
  tags: PublishTagsSchema,
});

/** Tasks to run once in the hosted eval sandboxes; the server names the upload. */
export const TaskVerificationUploadRequestSchema = z
  .object(DatasetSnapshotUploadShape)
  .strict()
  .superRefine((request, context) =>
    validateUniqueTasks(request.tasks, context)
  );

const UploadHeadersSchema = z.object({
  'content-type': z.string().min(1),
  'content-length': z.string().min(1),
  'x-amz-checksum-sha256': z.string().min(1),
  'if-none-match': z.literal('*'),
});

const BundleUploadResponseShape = {
  upload_id: z.string().uuid(),
  upload_url: z
    .string()
    .url()
    .describe(
      'PUT the Git bundle file here, sending every `upload_headers` header.'
    ),
  upload_headers: UploadHeadersSchema.describe(
    'Headers the signed upload requires. An upload that `if-none-match: *` rejects with 412 was already stored.'
  ),
  expires_at: z
    .number()
    .int()
    .nonnegative()
    .describe(
      'When `upload_url` stops accepting uploads, in seconds since the Unix epoch.'
    ),
};

export const TaskVerificationUploadResponseSchema = z.object(
  BundleUploadResponseShape
);

export const CreateDatasetUploadResponseSchema = z.object(
  BundleUploadResponseShape
);

export const DatasetUploadParamsSchema = z
  .object({
    uploadId: z.string().uuid(),
  })
  .strict();

export const DatasetParamsSchema = z.object({ name: DatasetNameSchema });

export const DatasetTaskParamsSchema = DatasetParamsSchema.extend({
  taskName: DatasetTaskNameSchema,
});

/** The `ref` query parameter as a read receives it; `DatasetRefQuerySchema` parses it. */
export const DatasetRefQueryParamsSchema = z.object({
  ref: z
    .string()
    .optional()
    .describe('A tag, or a `sha256:` snapshot digest; defaults to `latest`.'),
});

/** Selects which snapshot of a dataset's tasks a read returns. */
export const DatasetRefQuerySchema = z.object({
  ref: DatasetVersionRefSchema.default(DATASET_LATEST_TAG),
});

/**
 * Parses `[factory:]<name>[@<tag>|@sha256:<digest>]`. Without `@<ref>` it
 * selects `latest`, as Harbor's package references do.
 */
export const FactoryDatasetRefSchema = z
  .string()
  .transform((value) => {
    const ref = value.startsWith(FACTORY_DATASET_REF_PREFIX)
      ? value.slice(FACTORY_DATASET_REF_PREFIX.length)
      : value;
    const at = ref.indexOf('@');
    return at === -1
      ? { name: ref, ref: DATASET_LATEST_TAG }
      : { name: ref.slice(0, at), ref: ref.slice(at + 1) };
  })
  .pipe(z.object({ name: DatasetNameSchema, ref: DatasetVersionRefSchema }));

/** A task as dataset reads return it. */
const DatasetTaskResponseSchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
  /**
   * Harbor's content digest, independent of the containing dataset snapshot.
   * A linked dataset's tasks have none: they are read from its branch without a runner.
   */
  digest: z.string().optional(),
  metadata: DatasetTaskMetadataResponseSchema.optional(),
});

/**
 * A dataset and its current tasks; the shape every dataset read returns.
 * Response shapes carry no write limits, so a raised limit never breaks a
 * client that compiled them in; the backend reads stored manifests with
 * the grammar it writes them under.
 */
export const PublishedDatasetSchema = z.object({
  format: DatasetFormatSchema,
  name: z.string().min(1),
  digest: z.string().min(1),
  taskCount: z.number().int().positive(),
  publishedAt: z
    .number()
    .int()
    .nonnegative()
    .describe(
      'Unix timestamp, in milliseconds, when the tasks were published.'
    ),
  publishedBy: PrincipalRefSchema,
  // Datasets published before visibility existed are organization-wide.
  visibility: z
    .nativeEnum(DatasetVisibility)
    .default(DatasetVisibility.Organization),
  /** The source an imported dataset was copied from, pinned to the revision it copied. */
  importedFrom: z
    .object({
      url: z.string(),
      revision: z.string(),
      skippedTasks: z
        .array(DatasetTaskResponseSchema.omit({ path: true, digest: true }))
        .default([]),
    })
    .optional(),
});

export const PublishDatasetResponseSchema = z.object({
  dataset: PublishedDatasetSchema,
});

export const DatasetSummarySchema = PublishedDatasetSchema.extend({
  // An unknown visibility reads as the most restrictive one.
  visibility: PublishedDatasetSchema.shape.visibility.catch(
    DatasetVisibility.Private
  ),
});

export const ListDatasetsResponseSchema = z.object({
  datasets: z.array(DatasetSummarySchema),
});

export const UpdateDatasetRequestSchema = z.object({
  archived: z.literal(true),
});

/** Where a tag of the dataset points. A linked dataset's tags are its repository's Git tags, which are not listed. */
const DatasetTagPointerSchema = z.object({
  tag: z.string().min(1),
  digest: z.string().min(1),
  taggedAt: z
    .number()
    .int()
    .nonnegative()
    .describe('Unix timestamp, in milliseconds, when the tag moved here.'),
});

/** The snapshot a read selected, with every tag of the dataset. */
const DatasetReadShape = {
  tags: z.array(DatasetTagPointerSchema),
};

export const DatasetTasksResponseSchema = PublishedDatasetSchema.extend({
  ...DatasetReadShape,
  tasks: z.array(DatasetTaskResponseSchema).min(1),
});

/** Every task digest the dataset has held, newest first, with when each was first published. */
export const DatasetTaskDigestsResponseSchema = z.object({
  tasks: z.array(
    DatasetTaskResponseSchema.extend({
      digest: z.string().min(1),
      publishedAt: z.number().int().nonnegative(),
    })
  ),
});

/** The task digest Harbor's trial lock records, without its `sha256:` prefix. */
export const DatasetTaskDigestSchema = z
  .string()
  .regex(DATASET_TASK_DIGEST_PATTERN);

/** Reads one digest the task has held instead of its current one. */
export const DatasetTaskDigestQuerySchema = z.object({
  digest: DatasetTaskDigestSchema.optional().describe(
    'A digest from listDatasetTaskDigests; defaults to the current one.'
  ),
});

/** Selections resolve only within the digests the caller can read from the source dataset. */
export const DatasetTaskSelectionSchema = z.object({
  name: DatasetTaskNameSchema,
  digest: DatasetTaskDigestSchema,
});

/** Publishes the selected task digests as the tasks of dataset `name`, this one or another. */
export const ComposeDatasetRequestSchema = z
  .object({
    name: DatasetNameSchema,
    tasks: z.array(DatasetTaskSelectionSchema).min(1).max(10_000),
    tags: PublishTagsSchema,
  })
  .superRefine(({ tasks }, context) => {
    if (new Set(tasks.map((task) => task.name)).size !== tasks.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['tasks'],
        message: 'A dataset must contain unique task names.',
      });
    }
  });

/**
 * A serialized registry snapshot, capped as it travels: embedded as a JSON
 * string inside a response body, so escaping counts. That form is never
 * smaller than the raw one.
 */
export const EmbeddedDatasetSnapshotSchema = z
  .string()
  .superRefine((snapshot, context) => {
    const byteLength = new TextEncoder().encode(
      JSON.stringify(snapshot)
    ).byteLength;
    if (byteLength > DATASET_SNAPSHOT_MAX_BYTES) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          `Dataset snapshot exceeds the ${DATASET_SNAPSHOT_MAX_BYTES / 1_048_576} MiB ` +
          `byte limit as embedded in a response (${byteLength} bytes).`,
      });
    }
  });

export const ResolveDatasetResponseSchema = PublishedDatasetSchema.extend({
  ...DatasetReadShape,
  sourceCommit: z.string().min(1),
  sourceBundleDigest: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The Git bundle's digest. Absent for a dataset linked to a GitHub repository, which has no bundle."
    ),
  registryJson: EmbeddedDatasetSnapshotSchema,
});

/** A short-lived download of the dataset's Git bundle, whose `refs/heads/main` is `commit`. */
export const DatasetSourceResponseSchema = z.object({
  commit: z.string().min(1),
  bundleDigest: z.string().min(1),
  bundleUrl: z.string().url(),
});

const LINK_URL_MESSAGE =
  'Repository URL must be a GitHub repository URL like https://github.com/org/repo, without credentials, a query, a fragment, or a /tree/ path.';

function isRepositoryUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  const segments = url.pathname.split('/').filter(Boolean);
  return (
    url.protocol === 'https:' &&
    url.hostname !== '' &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === '' &&
    segments.length >= 2 &&
    // A browser URL of a folder: GitHub's /tree/ or GitLab's /-/tree/.
    segments[2] !== 'tree' &&
    !segments.includes('-')
  );
}

/** A GitHub repository a new dataset named `<owner>/<repo>` follows. */
export const CreateDatasetLinkRequestSchema = z.object({
  url: z
    .string()
    .trim()
    .max(DATASET_GIT_URL_MAX_LENGTH)
    .refine(isRepositoryUrl, LINK_URL_MESSAGE)
    .describe(
      "A repository the organization's Factory GitHub App covers. Reads and runs of `latest` use the newest commit of its default branch, and `@<tag>` the commit of that Git tag; its tasks are the subfolders of tasks/ that hold a task.toml."
    ),
});

/**
 * A dataset that follows a GitHub repository, named after it. Only
 * principals who can read the repository see it.
 */
export const DatasetLinkSchema = z.object({
  name: z.string().min(1),
  url: z.string().min(1).describe("The repository's current URL."),
});

export const ListDatasetLinksResponseSchema = z.object({
  links: z.array(DatasetLinkSchema),
});
