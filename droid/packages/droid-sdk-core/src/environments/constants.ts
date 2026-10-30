import { SandboxEnvironmentBuildStatus } from './enums';

// Values and opaque IDs are stable across the Environment and /templates contracts.
export const SANDBOX_ENVIRONMENT_NAME_MAX_LENGTH = 63;
export const SANDBOX_ENVIRONMENT_FAILURE_REASON_MAX_LENGTH = 4_000;
export const SANDBOX_ENVIRONMENT_DIAGNOSTIC_EXCERPT_MAX_LENGTH = 4_000;
export const SANDBOX_ENVIRONMENT_SETUP_SCRIPT_MAX_LENGTH = 10_000;
export const SANDBOX_ENVIRONMENT_REPOSITORY_LIMIT = 200;
/** Build states that still occupy the mutable candidate slot. */
export const SANDBOX_ENVIRONMENT_IN_PROGRESS_STATUSES = [
  SandboxEnvironmentBuildStatus.Queued,
  SandboxEnvironmentBuildStatus.Building,
  SandboxEnvironmentBuildStatus.Validating,
] as const;
/** Combined UTF-8 size of repository scripts stored inline in one definition. */
export const SANDBOX_ENVIRONMENT_REPOSITORY_SCRIPTS_MAX_BYTES = 256 * 1024;
export const DEFAULT_SANDBOX_ENVIRONMENT_NAME = 'droid-environment';
export const DEFAULT_SANDBOX_ENVIRONMENT_SOURCE_ID = 'factory-default';
export const DEFAULT_SANDBOX_ENVIRONMENT_SOURCE_NAME = 'Factory default';
export const FACTORY_MANAGED_SANDBOX_ENVIRONMENT_PROVIDER_ID =
  'factory-managed';
export const OPENCOMPUTE_BUILD_SOURCE_ID_PREFIX = 'opencompute-build:';
/** OpenCompute Beta driver environment built from a tracked or digest-pinned base image. */
export const OPENCOMPUTE_BASE_IMAGE_SOURCE_ID_PREFIX =
  'opencompute-base-image:';
/** Alpha provider-template environment qualified by deployment and driver. */
export const OPENCOMPUTE_TEMPLATE_SOURCE_ID_PREFIX = 'opencompute-environment:';
export const OPENCOMPUTE_PROVIDER_ID_PREFIX = 'opencompute-provider:';
/** Deployment-level provider identity, distinct from driver-qualified IDs. */
export const OPENCOMPUTE_DEPLOYMENT_PROVIDER_ID_PREFIX = 'opencompute:';
/** Catalog marker used when OpenCompute deployment discovery fails globally. */
export const OPENCOMPUTE_UNAVAILABLE_PROVIDER_ID = `${OPENCOMPUTE_DEPLOYMENT_PROVIDER_ID_PREFIX}unavailable`;

export const SANDBOX_ENVIRONMENT_NAME_REGEX =
  /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
export const SANDBOX_ENVIRONMENT_NAME_REGEX_HUMAN_MESSAGE =
  'Name must start with a lowercase letter and contain only lowercase letters, numbers, and hyphens.';
