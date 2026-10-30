export const DATASET_SCHEMA_VERSION = 0;
export const DATASET_SOURCE_KIND = 's3-git-bundle';
export const DATASET_STORAGE_LAYOUT_VERSION = 'v0';
export const DATASET_FORMAT = 'harbor';
/** Selector prefix for org-private datasets: `factory:<name>@<version>`. */
export const FACTORY_DATASET_REF_PREFIX = 'factory:';
/** Reserved name of the unpublished uploads that task verification runs; never publishable. */
export const TASK_VERIFICATION_DATASET = 'factory-task-verification';

// Selector and task identifiers are length-bounded and delimiter-safe so they
// parse unambiguously and cannot create attacker-controlled storage paths.
export const DATASET_NAME_MAX_LENGTH = 128;
export const DATASET_VERSION_MAX_LENGTH = 128;
export const DATASET_TASK_NAME_MAX_LENGTH = 128;
export const DATASET_TASK_PATH_MAX_LENGTH = 2_048;
export const DATASET_TASK_TOML_MAX_BYTES = 64 * 1_024;
export const DATASET_TASK_FILE_MAX_BYTES = 64 * 1_024;
export const DATASET_TASK_FILES_MAX_BYTES = 256 * 1_024;
export const DATASET_TASK_FILES_MAX_COUNT = 1_000;

// User-authored metadata is read and validated as one request/manifest, so cap
// it before canonicalization, encryption, diagnostics, or URL parsing.
export const DATASET_DESCRIPTION_MAX_LENGTH = 4_096;
export const DATASET_GIT_URL_MAX_LENGTH = 2_048;
// The snapshot travels inside one backend request/response body, so it must
// stay under Vercel's 4.5 MB serverless ceiling with headroom.
export const DATASET_SNAPSHOT_MAX_BYTES = 4 * 1_024 * 1_024;
/** An upload reservation body carries every task identity the snapshot will. */
export const DATASET_UPLOAD_REQUEST_MAX_BYTES = 4 * 1_024 * 1_024;
export const DATASET_BUNDLE_MAX_BYTES = 2 * 1_024 * 1_024 * 1_024;
export const DATASET_BUNDLE_CONTENT_TYPE = 'application/x-git-bundle';
export const DATASET_TASK_ARCHIVE_CONTENT_TYPE = 'application/gzip';

export const DATASET_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const DATASET_VERSION_PATTERN = /^[^@]+$/;
export const DATASET_TASK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const DATASET_GIT_COMMIT_SHA1_PATTERN = /^[0-9a-f]{40}$/;
export const DATASET_GIT_COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const DATASET_SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
export const FACTORY_DATASET_S3_BUCKET_PATTERN =
  /^factory-datasets-(?:dev|prod)$/;
export const FACTORY_DATASET_S3_GIT_PREFIX_PATTERN =
  /^organizations\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/datasets\/v0\/[0-9a-f]{64}\/versions\/[0-9a-f]{64}\/git\/[0-9a-f]{40}$/;
