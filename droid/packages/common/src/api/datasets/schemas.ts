import { z } from 'zod';

import {
  DATASET_DESCRIPTION_MAX_LENGTH,
  DATASET_BUNDLE_MAX_BYTES,
  DATASET_FORMAT,
  DATASET_GIT_COMMIT_PATTERN,
  DATASET_GIT_COMMIT_SHA1_PATTERN,
  DATASET_GIT_URL_MAX_LENGTH,
  DATASET_NAME_MAX_LENGTH,
  DATASET_NAME_PATTERN,
  DATASET_SHA256_DIGEST_PATTERN,
  DATASET_SNAPSHOT_MAX_BYTES,
  DATASET_TASK_NAME_MAX_LENGTH,
  DATASET_TASK_NAME_PATTERN,
  DATASET_TASK_PATH_MAX_LENGTH,
  DATASET_TASK_TOML_MAX_BYTES,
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
import { PrincipalRefSchema } from '../service-accounts/schemas';

const DatasetNameSchema = z
  .string()
  .min(1)
  .max(DATASET_NAME_MAX_LENGTH)
  .regex(DATASET_NAME_PATTERN)
  .refine((value) => !value.includes('@'), {
    message: 'Dataset names must not contain "@".',
  });

const DatasetVersionSchema = z
  .string()
  .min(1)
  .max(DATASET_VERSION_MAX_LENGTH)
  .regex(DATASET_VERSION_PATTERN)
  .refine((value) => !value.includes('@'), {
    message: 'Dataset versions must not contain "@".',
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
  .min(1)
  .max(DATASET_TASK_PATH_MAX_LENGTH)
  .refine(
    (value) => {
      if (
        value.startsWith('/') ||
        value.endsWith('/') ||
        value.includes('\\') ||
        value.includes('\0')
      ) {
        return false;
      }
      const segments = value.split('/');
      return segments.every(
        (segment) =>
          segment !== '' &&
          segment !== '.' &&
          segment !== '..' &&
          segment.toLowerCase() !== '.git' &&
          DATASET_TASK_NAME_PATTERN.test(segment)
      );
    },
    {
      message:
        'Task path must be a safe relative POSIX path without traversal.',
    }
  );

const DatasetFormatSchema = z.literal(DATASET_FORMAT);

const HarborMetricConfigSchema = z
  .object({
    type: z.enum(['sum', 'min', 'max', 'mean', 'uv-script']).default('mean'),
    kwargs: z.record(z.unknown()).default({}),
  })
  .strict();

/** Publisher-provided display metadata, never task instructions or environment secrets. */
export const DatasetTaskMetadataSchema = z.object({
  title: FactoryTaskMetadataSchema.shape.title,
  category: FactoryTaskMetadataSchema.shape.category,
  difficulty: FactoryTaskMetadataSchema.shape.difficulty,
  tags: FactoryTaskMetadataSchema.shape.tags,
  sourceUrl: z
    .string()
    .max(2048)
    .url()
    .refine((value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return (
        ['https:', 'http:'].includes(url.protocol) &&
        !url.username &&
        !url.password
      );
    }, 'Source must be an HTTP(S) URL without credentials.')
    .optional(),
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

export const DatasetTaskTomlResponseSchema = z.object({
  taskToml: z
    .string()
    .refine(
      (value) =>
        new TextEncoder().encode(value).byteLength <=
        DATASET_TASK_TOML_MAX_BYTES,
      'Original task.toml exceeds the 64 KiB limit.'
    ),
});

export const DatasetTaskFilePathSchema = z
  .string()
  .min(1)
  .max(2_048)
  .refine(
    (path) =>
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
        ),
    'File path must stay inside the task directory.'
  );

export const DatasetTaskFileSchema = z.object({
  path: DatasetTaskFilePathSchema,
  size: z.number().int().nonnegative(),
  content: z
    .string()
    .refine(
      (value) =>
        new TextEncoder().encode(value).byteLength <=
        DATASET_TASK_FILE_MAX_BYTES
    )
    .optional(),
  reason: z.enum(['binary', 'too-large', 'symlink']).optional(),
});

export const DatasetTaskFilesResponseSchema = z
  .object({
    files: z
      .array(
        DatasetTaskFileSchema.refine(
          (file) =>
            (file.content !== undefined) !== (file.reason !== undefined),
          'A file needs content or an unavailable reason.'
        )
      )
      .max(DATASET_TASK_FILES_MAX_COUNT),
    truncated: z.boolean(),
  })
  .refine(
    (value) =>
      new Set(value.files.map((file) => file.path)).size ===
        value.files.length &&
      new TextEncoder().encode(JSON.stringify(value)).byteLength <=
        DATASET_TASK_FILES_MAX_BYTES,
    'Task files must be unique and fit the preview size limit.'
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
  git_commit_id: z.string().regex(DATASET_GIT_COMMIT_PATTERN),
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
    version: DatasetVersionSchema,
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

/**
 * One gzip member per task, concatenated in `tasks` order; each member is a tar
 * of the task directory with task-relative paths.
 */
const DatasetTaskArchiveSchema = z
  .object({
    digest: z.string().regex(DATASET_SHA256_DIGEST_PATTERN),
    lengths: z.array(z.number().int().positive()),
  })
  .strict()
  .refine(
    (archive) =>
      archive.lengths.reduce((total, length) => total + length, 0) <=
      DATASET_BUNDLE_MAX_BYTES,
    'Task archive exceeds the size limit.'
  );

/** The uploaded Git snapshot, without the identity a published version adds. */
const DatasetSnapshotUploadShape = {
  git_commit_id: z.string().regex(DATASET_GIT_COMMIT_SHA1_PATTERN),
  bundle_digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  bundle_size: z.number().int().positive().max(DATASET_BUNDLE_MAX_BYTES),
  tasks: z.array(HarborTaskIdentitySchema).min(1),
};

function validateSnapshotUpload(
  request: {
    tasks: z.infer<typeof HarborTaskIdentitySchema>[];
    task_archive: z.infer<typeof DatasetTaskArchiveSchema>;
  },
  context: z.RefinementCtx
): void {
  if (request.task_archive.lengths.length !== request.tasks.length) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['task_archive', 'lengths'],
      message: 'The task archive needs exactly one member per task.',
    });
  }
  validateUniqueTasks(request.tasks, context);
}

export const CreateDatasetUploadRequestSchema = z
  .object({
    format: DatasetFormatSchema,
    name: DatasetNameSchema,
    version: DatasetVersionSchema,
    description: z.string().max(DATASET_DESCRIPTION_MAX_LENGTH),
    ...DatasetSnapshotUploadShape,
    task_archive: DatasetTaskArchiveSchema,
    metrics: z.array(HarborMetricConfigSchema).default([]),
    visibility: z.nativeEnum(DatasetVisibility),
  })
  .strict()
  .superRefine(validateSnapshotUpload);

/** Tasks to run once in the hosted eval sandboxes; the server names the upload. */
export const TaskVerificationUploadRequestSchema = z
  .object(DatasetSnapshotUploadShape)
  .strict()
  .superRefine((request, context) =>
    validateUniqueTasks(request.tasks, context)
  );

const UploadHeadersSchema = z.object({
  'content-type': z.string().min(1),
  'content-length': z.string().regex(/^[1-9][0-9]*$/),
  'x-amz-checksum-sha256': z.string().min(1),
  'if-none-match': z.literal('*'),
});

const BundleUploadResponseShape = {
  upload_id: z.string().uuid(),
  upload_url: z.string().url(),
  upload_headers: UploadHeadersSchema,
  expires_at: z.number().int().nonnegative(),
};

export const TaskVerificationUploadResponseSchema = z.object(
  BundleUploadResponseShape
);

export const CreateDatasetUploadResponseSchema = z.object({
  ...BundleUploadResponseShape,
  task_archive_upload_url: z.string().url(),
  task_archive_upload_headers: UploadHeadersSchema,
});

export const DatasetUploadParamsSchema = z
  .object({
    uploadId: z.string().uuid(),
  })
  .strict();

export const DatasetVersionParamsSchema = z
  .object({
    name: DatasetNameSchema,
    version: DatasetVersionSchema,
  })
  .strict();

export const DatasetTaskParamsSchema = DatasetVersionParamsSchema.extend({
  taskName: DatasetTaskNameSchema,
}).strict();

/** Parses `factory:<name>@<version>` into its validated parts. */
export const FactoryDatasetRefSchema = z
  .string()
  .startsWith(FACTORY_DATASET_REF_PREFIX)
  .transform((ref, context) => {
    const [name, version, ...rest] = ref
      .slice(FACTORY_DATASET_REF_PREFIX.length)
      .split('@');
    const parsed = DatasetVersionParamsSchema.safeParse({ name, version });
    if (rest.length > 0 || !parsed.success) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Factory datasets require 'factory:<name>@<version>'.",
      });
      return z.NEVER;
    }
    return parsed.data;
  });

/** One immutable published version; the shape every dataset read returns. */
export const PublishedDatasetVersionSchema = z.object({
  format: DatasetFormatSchema,
  name: DatasetNameSchema,
  version: DatasetVersionSchema,
  digest: z.string().regex(DATASET_SHA256_DIGEST_PATTERN),
  taskCount: z.number().int().positive(),
  publishedAt: z.number().int().nonnegative(),
  publishedBy: PrincipalRefSchema,
  // Versions published before visibility existed are organization-wide.
  visibility: z
    .nativeEnum(DatasetVisibility)
    .default(DatasetVisibility.Organization),
});

export const PublishDatasetResponseSchema = z.object({
  dataset: PublishedDatasetVersionSchema,
});

/** Versions sort newest first. */
export const DatasetSummarySchema = z.object({
  name: DatasetNameSchema,
  versions: z.array(PublishedDatasetVersionSchema).min(1),
});

export const ListDatasetsResponseSchema = z.object({
  datasets: z.array(DatasetSummarySchema),
});

export const DatasetTasksResponseSchema = PublishedDatasetVersionSchema.extend({
  tasks: z.array(HarborTaskIdentitySchema).min(1),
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

export const ResolveDatasetResponseSchema =
  PublishedDatasetVersionSchema.extend({
    sourceCommit: z.string().regex(DATASET_GIT_COMMIT_SHA1_PATTERN),
    sourceBundleDigest: z.string().regex(DATASET_SHA256_DIGEST_PATTERN),
    registryJson: EmbeddedDatasetSnapshotSchema,
  });

/** A short-lived download of the version's Git bundle, whose `refs/heads/main` is `commit`. */
export const DatasetSourceResponseSchema = z.object({
  commit: z.string().regex(DATASET_GIT_COMMIT_SHA1_PATTERN),
  bundleDigest: z.string().regex(DATASET_SHA256_DIGEST_PATTERN),
  bundleUrl: z.string().url(),
});
