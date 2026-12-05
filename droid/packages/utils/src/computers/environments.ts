import { z } from 'zod';

import {
  AvailableComputerProvider,
  ComputerRepositoryCheckoutSource,
} from '@factory/common/api/v0/computers';
import {
  SandboxEnvironmentScope,
  FACTORY_MANAGED_SANDBOX_ENVIRONMENT_PROVIDER_ID,
} from '@factory/common/api/v0/environments';
import { SANDBOX_ENVIRONMENT_IN_PROGRESS_STATUSES } from '@factory/common/api/v0/environments/constants';
import { SESSION_TAG_ENVIRONMENT_SETUP } from '@factory/common/session';
import {
  getSandboxEnvironmentLaunchRepositories,
  getSandboxEnvironmentLaunchSource,
} from '@factory/droid-sdk-core/environments';

import { getClonedRepoDirectories } from './repos';

import type { ComputerRepositoryCheckout } from '@factory/common/api/v0/computers';
import type { SandboxEnvironment } from '@factory/common/api/v0/environments';
import type { SandboxEnvironmentBuildStatus } from '@factory/common/api/v0/environments/enums';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

const setupTagDefinition = z.object({
  name: z.string().min(1),
  scope: z.nativeEnum(SandboxEnvironmentScope).optional(),
  repositories: z.array(z.object({ url: z.string().min(1) })).min(1),
});

/** Decode display context, not authority. Never import scripts or write options from a tag. */
export function decodeEnvironmentSetupTag(
  tags: readonly SessionTag[] | undefined,
  sessionId: string | undefined
) {
  const matching = tags?.filter(
    ({ name }) => name === SESSION_TAG_ENVIRONMENT_SETUP
  );
  const metadata = matching?.length === 1 ? matching[0]?.metadata : undefined;
  if (
    !sessionId ||
    metadata?.sessionId !== sessionId ||
    !metadata.computerId ||
    !metadata.userId ||
    !metadata.organizationId ||
    !metadata.definition
  )
    return;
  let value: unknown;
  try {
    value = JSON.parse(metadata.definition);
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  const parsed = setupTagDefinition.safeParse(value);
  if (!parsed.success) return;
  return {
    sessionId,
    computerId: metadata.computerId,
    userId: metadata.userId,
    organizationId: metadata.organizationId,
    definition: {
      name: parsed.data.name,
      scope: parsed.data.scope ?? SandboxEnvironmentScope.User,
      repositoryUrls: parsed.data.repositories.map(({ url }) => url),
    },
  };
}

/** Whether a build still occupies the mutable candidate slot. Safe for browser consumers. */
export function isSandboxEnvironmentBuildInProgress(
  status: SandboxEnvironmentBuildStatus | undefined
): boolean {
  return (
    status !== undefined &&
    SANDBOX_ENVIRONMENT_IN_PROGRESS_STATUSES.some(
      (candidate) => candidate === status
    )
  );
}

/**
 * Launch checkout pairs for an Environment: frozen build checkouts verbatim
 * (including an explicit empty array), or legacy basename paths derived via
 * `getClonedRepoDirectories`. Callers that already canonicalized legacy launch
 * URLs (such as `previewComputerRepositorySelection`) can pass
 * `fallbackRepositoryUrls` to preserve their URL-identity semantics.
 */
export function getSandboxEnvironmentLaunchRepositoryCheckouts(
  environment: Pick<
    SandboxEnvironment,
    'activeRepositoryCheckouts' | 'activeRepositories' | 'repositories'
  >,
  fallbackRepositoryUrls?: readonly string[]
): ComputerRepositoryCheckout[] {
  if (environment.activeRepositoryCheckouts !== undefined) {
    return environment.activeRepositoryCheckouts.map(({ repoUrl, path }) => ({
      repoUrl,
      path,
      source: ComputerRepositoryCheckoutSource.Template,
    }));
  }

  const urls =
    fallbackRepositoryUrls ??
    getSandboxEnvironmentLaunchRepositories(environment).map(({ url }) => url);
  return urls.flatMap((repoUrl) =>
    getClonedRepoDirectories([repoUrl]).map((path) => ({
      repoUrl,
      path,
      source: ComputerRepositoryCheckoutSource.Template,
    }))
  );
}

/** Repository folders shown before a Computer has been created. */
export function getSandboxEnvironmentLaunchRepositoryDirectories(
  environment: Pick<
    SandboxEnvironment,
    'activeRepositoryCheckouts' | 'activeRepositories' | 'repositories'
  >
): string[] {
  const paths = getSandboxEnvironmentLaunchRepositoryCheckouts(environment).map(
    ({ path }) => path
  );
  return environment.activeRepositoryCheckouts !== undefined
    ? paths
    : [...new Set(paths)];
}

/**
 * The provider family an Environment's runs are provisioned on: the
 * Factory-managed source provisions a Droid Computer, any other source an
 * OpenCompute one. The public environment type exposes only an opaque
 * provider id, so the browser cannot tell which OpenCompute generation the
 * backend will select.
 */
export function getSandboxEnvironmentComputerProviderFamily(
  environment: Pick<SandboxEnvironment, 'activeSource' | 'source'>
): AvailableComputerProvider {
  return getSandboxEnvironmentLaunchSource(environment).provider.id ===
    FACTORY_MANAGED_SANDBOX_ENVIRONMENT_PROVIDER_ID
    ? AvailableComputerProvider.E2B
    : AvailableComputerProvider.OpenCompute;
}
