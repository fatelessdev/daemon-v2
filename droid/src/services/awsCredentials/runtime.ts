import { writeSync } from 'node:fs';

import { fromNodeProviderChain } from '@aws-sdk/credential-providers';

import { execShellCommand } from '@factory/droid-core/llms/client/shellAuthCommand';
import { MetaError } from '@factory/logging/errors';
import { isBunVirtualFilesystemPath } from '@factory/runtime/cli';

import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import { AWS_CREDENTIAL_HELPER_ENV } from '@/services/awsCredentials/constants';
import {
  awsCredentialHelperRequestSchema,
  awsCredentialHelperResponseSchema,
} from '@/services/awsCredentials/schema';

import type { ScopedAwsCredentialResolver } from '@factory/droid-core/llms';

/**
 * SDK providers may read env, home, metadata endpoints, and credential_process.
 * Run the full official chain in the agent's process context, never mutate the
 * daemon's environment or try to enumerate every SDK provider's ambient inputs.
 * The shared auth runner owns timeout, output bounds, abort, and tree cleanup.
 */
export async function resolveScopedAwsCredentials({
  environment,
  cwd,
  region,
  profile,
  signal,
}: Parameters<ScopedAwsCredentialResolver>[0]): ReturnType<ScopedAwsCredentialResolver> {
  const argv: [string, ...string[]] = isBunVirtualFilesystemPath(Bun.main)
    ? [process.execPath]
    : [process.execPath, '--no-env-file', process.argv[1] ?? Bun.main];
  const result = await execShellCommand(argv, {
    environment: {
      ...environment,
      // Preserve our existing AWS_DEFAULT_PROFILE compatibility alias.
      AWS_PROFILE: environment.AWS_PROFILE ?? environment.AWS_DEFAULT_PROFILE,
      [AWS_CREDENTIAL_HELPER_ENV]: JSON.stringify({ profile, region }),
    },
    cwd,
    signal,
    timeoutMs: 30_000,
    cleanupProcessTreeOnExit: true,
  });
  // Neither raw SDK failures nor helper output may escape into diagnostics:
  // credential_process errors can contain the command or its secret output.
  if (result.exitCode !== 0) {
    throw new MetaError('Isolated AWS credential resolution failed');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    throw new MetaError('Invalid AWS credential helper response');
  }
  const parsed = awsCredentialHelperResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new MetaError('Invalid AWS credential helper response');
  }
  return {
    ...parsed.data,
    expiration: parsed.data.expiration
      ? new Date(parsed.data.expiration)
      : undefined,
  };
}

/** Early CLI redispatch, before any session, settings, or telemetry boot. */
export async function runAwsCredentialHelperEntrypoint(
  request: string
): Promise<number> {
  // Do not redispatch a credential_process that itself invokes Droid.
  getOwnedProcessHost().setEnv(AWS_CREDENTIAL_HELPER_ENV, undefined);
  try {
    const { profile } = awsCredentialHelperRequestSchema.parse(
      JSON.parse(request)
    );
    const credentials = await fromNodeProviderChain({
      ...(profile ? { profile } : {}),
      // Providers own their regions (for example, sso_region), independently
      // of the Bedrock inference region.
    })();
    writeSync(
      1,
      JSON.stringify({
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey,
        sessionToken: credentials.sessionToken,
        expiration: credentials.expiration?.toISOString(),
      })
    );
    return 0;
  } catch {
    // Deliberately discard potentially credential-bearing SDK diagnostics.
    return 1;
  }
}
