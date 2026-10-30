/**
 * Shared, transport-agnostic AWS Bedrock core for BYOK custom models.
 *
 * Owns everything that is independent of the wire dialect spoken on top
 * of Bedrock (Anthropic Messages vs. native Converse vs. OpenAI Responses):
 *
 *  - AWS credential resolution (`fromNodeProviderChain`, `awsAuthRefresh`,
 *    `awsCredentialExport`, `AWS_BEARER_TOKEN_BEDROCK`, 1h memoization),
 *    which always yields an identity or a pre-dispatch AuthenticationError
 *  - region + cross-region inference-profile prefix resolution
 *  - `sts:GetCallerIdentity` short-circuit
 *  - `resolveBedrockClientConfig` (creds + region + baseURL +
 *    `cacheFingerprint`) consumed by the Anthropic-on-Bedrock client
 *    (`anthropic.ts`), the Converse adapter (`converse.ts`), and the OpenAI
 *    Responses adapter (`openai.ts`)
 *  - the SDK fetch error-mapping wrapper
 *  - the generic Bedrock event-stream error mapper
 */
import { createHash } from 'node:crypto';
import { isAbsolute, join, resolve as resolvePath } from 'node:path';

import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { Hash } from '@smithy/hash-node';
import {
  getProfileName,
  loadSharedConfigFiles,
} from '@smithy/shared-ini-file-loader';
import { SignatureV4 } from '@smithy/signature-v4';

import {
  ApiProvider,
  ModelProvider,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  CustomModelBedrockAuthMethod,
  getBedrockRequestMetadataViolation,
} from '@factory/droid-sdk-core/protocol/settings';
import { logInfo, logWarn, MetaError } from '@factory/logging';
import { AuthenticationError, isFetchError } from '@factory/logging/errors';
import { findUnresolvedEnvVarRefs } from '@factory/runtime/settings';
import {
  applyBedrockCrossRegionPrefix,
  buildBedrockCustomModelBaseUrl,
} from '@factory/utils/models';

import {
  extractErrorName,
  LLMError,
  LLMInternalError,
  LLMInvalidRequestError,
  LLMThrottlingError,
  LLMUnknownError,
} from '../../errors';
import {
  startAbortableInFlight,
  waitForAbortableInFlight,
} from '../abortableInFlight';
import {
  AuthCommandFailureReason,
  type AmbientBedrockAuthReason,
} from '../enums';
import { createRedirectGuardFetch } from '../redirectGuard';
import {
  createAbortError,
  execShellCommand,
  getAuthCommandFailureReason,
  throwIfAborted,
} from '../shellAuthCommand';

import type {
  BedrockClientConfig,
  CachedCredentials,
  ResolvedCredentials,
  ResolveBedrockClientConfigParams,
  ScopedAwsCredentialResolver,
} from './types';
import type { AbortableInFlight, FetchLike } from '../types';
import type { CustomModelBedrockConfig } from '@factory/common/settings';
import type { AwsCredentialIdentity } from '@smithy/types';

/**
 * Everything a Bedrock SDK client constructor needs, plus a deterministic
 * `cacheFingerprint` that covers region + base URL + auth mode +
 * credential identity. Callers that cache the SDK instance across turns
 * use the fingerprint as the cache key so the instance is rebuilt
 * exactly when either the config or the live credentials rotate, and
 * no sooner.
 */
const CREDENTIAL_TTL_MS = 60 * 60 * 1000; // 1h, matches Claude Code's `Oa()` memoization
const CREDENTIAL_EXPIRATION_BUFFER_MS = 5 * 60 * 1000;
const MAX_CACHED_CREDENTIAL_CONTEXTS = 256;
const credentialCache = new Map<string, CachedCredentials>();

/**
 * Cooldown applied after a failed credential resolution. A failed resolution
 * is expensive (the `awsAuthRefresh` hook can block the send for minutes
 * before failing) and rarely self-heals within seconds, so sends inside the
 * cooldown fail fast with the original actionable error instead of re-running
 * the chain + refresh hook on every turn.
 */
const CREDENTIAL_FAILURE_COOLDOWN_MS = 60 * 1000;

/**
 * Upper bound on the hook-free recovery probe run while a failure cooldown
 * is active. The default chain normally resolves from local state (env vars,
 * `~/.aws` files, cached SSO tokens) in milliseconds, but some links can
 * stall (IMDS on EC2, a slow `credential_process`); past this budget the
 * probe is abandoned in favor of the cached failure.
 */
const CREDENTIAL_PROBE_TIMEOUT_MS = 3000;

interface CachedCredentialFailure {
  failedAt: number;
  error: AuthenticationError;
}

const credentialFailureCache = new Map<string, CachedCredentialFailure>();
const credentialProbeInFlight = new Map<
  string,
  Promise<ResolvedCredentials | null>
>();

const credentialResolutionInFlight = new Map<
  string,
  AbortableInFlight<ResolvedCredentials>
>();

interface AwsCredentialContext {
  environment: Record<string, string | undefined>;
  cwd: string;
  region: string;
  allowAmbientAwsCredentialProviders: boolean;
  resolveScopedAwsCredentials?: ScopedAwsCredentialResolver;
}

function setBoundedCredentialEntry<T>(
  cache: Map<string, T>,
  key: string,
  value: T
): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_CACHED_CREDENTIAL_CONTEXTS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

/** Inactive hooks remain in historical JSON but cannot override an explicit method. */
function getActiveBedrockCredentialConfig(
  bedrock: CustomModelBedrockConfig
): CustomModelBedrockConfig {
  switch (bedrock.authMethod) {
    case CustomModelBedrockAuthMethod.AwsCredentials:
      return { ...bedrock, awsCredentialExport: undefined };
    case CustomModelBedrockAuthMethod.CredentialsCommand:
      return { ...bedrock, awsAuthRefresh: undefined };
    case CustomModelBedrockAuthMethod.EnvironmentApiKey:
      return {
        ...bedrock,
        awsAuthRefresh: undefined,
        awsCredentialExport: undefined,
      };
    default:
      return bedrock;
  }
}

export function getBedrockCredentialCacheKey(
  bedrock: CustomModelBedrockConfig,
  environment: Record<string, string | undefined>,
  cwd = process.cwd(),
  allowAmbientAwsCredentialProviders = false
): string {
  // Hooks can read relative files, so identical config in different logical
  // directories must not share credentials. Use the same active hooks for
  // cache lookups and credential resolution, including cooldown invalidation.
  // Hash the captured context; never retain raw environment secrets in keys.
  return createHash('sha256')
    .update(
      JSON.stringify({
        bedrock: getActiveBedrockCredentialConfig(bedrock),
        cwd,
        allowAmbientAwsCredentialProviders,
        environment: Object.entries(environment)
          .filter(([, value]) => value !== undefined)
          .sort(([left], [right]) => left.localeCompare(right)),
      })
    )
    .digest('hex');
}

/** Clears a proactive-initialization failure so the foreground send can retry. */
export function invalidateBedrockCredentialFailure(
  bedrock: CustomModelBedrockConfig,
  environment: Record<string, string | undefined>,
  cwd?: string,
  allowAmbientAwsCredentialProviders = false
): void {
  if (
    credentialFailureCache.delete(
      getBedrockCredentialCacheKey(
        bedrock,
        environment,
        cwd,
        allowAmbientAwsCredentialProviders
      )
    )
  ) {
    logInfo(
      '[LLM] Cleared AWS credential failure cooldown so the foreground send retries'
    );
  }
}

/**
 * Reports whether the credential cooldown is active, removing expired entries.
 * Proactive initialization uses this to preserve foreground send failures.
 */
export function hasBedrockCredentialFailure(
  bedrock: CustomModelBedrockConfig,
  environment: Record<string, string | undefined>,
  cwd?: string,
  allowAmbientAwsCredentialProviders = false
): boolean {
  const cacheKey = getBedrockCredentialCacheKey(
    bedrock,
    environment,
    cwd,
    allowAmbientAwsCredentialProviders
  );
  const failure = credentialFailureCache.get(cacheKey);
  if (!failure) return false;
  if (Date.now() - failure.failedAt >= CREDENTIAL_FAILURE_COOLDOWN_MS) {
    credentialFailureCache.delete(cacheKey);
    return false;
  }
  return true;
}

function getCachedCredentials(key: string): ResolvedCredentials | null {
  const entry = credentialCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    credentialCache.delete(key);
    return null;
  }
  return {
    accessKeyId: entry.accessKeyId,
    secretAccessKey: entry.secretAccessKey,
    sessionToken: entry.sessionToken,
    expiration: entry.expiration,
  };
}

function setCachedCredentials(
  key: string,
  credentials: ResolvedCredentials
): void {
  const now = Date.now();
  const expiresAt = Math.min(
    now + CREDENTIAL_TTL_MS,
    credentials.expiration
      ? credentials.expiration.getTime() - CREDENTIAL_EXPIRATION_BUFFER_MS
      : Number.POSITIVE_INFINITY
  );
  if (expiresAt <= now) return;
  credentialFailureCache.delete(key);
  setBoundedCredentialEntry(credentialCache, key, {
    ...credentials,
    expiresAt,
  });
}

/**
 * Wraps a credential-resolution failure in a non-retryable
 * {@link AuthenticationError} whose message tells the user how to unblock
 * themselves. `isRetryableLLMError` classifies `AuthenticationError` as
 * non-retryable, so the send-level retry loop surfaces the failure
 * immediately instead of re-running the (potentially minutes-long)
 * resolution on every attempt.
 *
 * The AWS profile name is a configuration identifier users with several
 * profiles need in order to tell which one to fix, but it also identifies
 * the customer's AWS setup, so it travels only in the local diagnostic and
 * never in `message` (which every `cause`-bearing log serializes). Neither
 * text echoes hook command text. Our own structured hook failures travel as
 * `cause`; a raw AWS SDK error is reduced to its name because its message can
 * echo shared-config contents.
 */
function toCredentialResolutionError(
  bedrock: CustomModelBedrockConfig,
  cause: unknown
): AuthenticationError {
  const refreshHint = bedrock.awsAuthRefresh
    ? ' The configured awsAuthRefresh command did not produce working credentials.'
    : '';
  const describe = (profile: string): string =>
    `AWS Bedrock credentials are unavailable or expired${profile}.${refreshHint}` +
    " Re-authenticate with AWS (e.g. run 'aws sso login') and try again.";
  const error = new AuthenticationError(describe(''), {
    reason: 'aws_credentials_unavailable',
    ...(cause instanceof MetaError
      ? { cause, failureReason: getAuthCommandFailureReason(cause) }
      : { errorName: extractErrorName(cause) }),
  });
  return bedrock.awsProfile
    ? LLMError.withLocalDiagnosticMessage(
        error,
        describe(` for AWS profile "${bedrock.awsProfile}"`)
      )
    : error;
}

function hasCredentialHook(bedrock: CustomModelBedrockConfig): boolean {
  return !!(bedrock.awsAuthRefresh || bedrock.awsCredentialExport);
}

function assertBedrockAuthenticationAvailable(
  bedrock: CustomModelBedrockConfig,
  environment: Record<string, string | undefined>
): void {
  if (
    bedrock.authMethod === CustomModelBedrockAuthMethod.CredentialsCommand &&
    !bedrock.awsCredentialExport?.trim()
  ) {
    throw new AuthenticationError(
      'A Bedrock credentials command is required for this model.',
      { reason: 'aws_credentials_unavailable' }
    );
  }
  if (
    bedrock.authMethod === CustomModelBedrockAuthMethod.EnvironmentApiKey &&
    !environment.AWS_BEARER_TOKEN_BEDROCK
  ) {
    throw new AuthenticationError(
      'AWS_BEARER_TOKEN_BEDROCK is required for this Bedrock model.',
      { reason: 'aws_credentials_unavailable' }
    );
  }
}

function resolveAwsContextPath({
  configuredPath,
  cwd,
  homeDirectory,
}: {
  configuredPath: string;
  cwd: string;
  homeDirectory: string;
}): string {
  if (configuredPath.startsWith('~/')) {
    return join(homeDirectory, configuredPath.slice(2));
  }
  return isAbsolute(configuredPath)
    ? configuredPath
    : resolvePath(cwd, configuredPath);
}

function buildAwsSharedConfigPaths(
  environment: Record<string, string | undefined>,
  cwd: string
): { filepath: string; configFilepath: string } {
  const homeDirectory = environment.HOME ?? environment.USERPROFILE ?? cwd;
  return {
    filepath: environment.AWS_SHARED_CREDENTIALS_FILE
      ? resolveAwsContextPath({
          configuredPath: environment.AWS_SHARED_CREDENTIALS_FILE,
          cwd,
          homeDirectory,
        })
      : join(homeDirectory, '.aws', 'credentials'),
    configFilepath: environment.AWS_CONFIG_FILE
      ? resolveAwsContextPath({
          configuredPath: environment.AWS_CONFIG_FILE,
          cwd,
          homeDirectory,
        })
      : join(homeDirectory, '.aws', 'config'),
  };
}

/**
 * Reads the AWS default chain scoped to the configured `awsProfile`. With
 * `fallbackToDefaultChain`, a failed profile read falls back to the unscoped
 * chain.
 *
 * Hook-free models fall back so a stale `awsProfile` next to working captured
 * credentials (`AWS_ACCESS_KEY_ID`, `AWS_PROFILE`, or the `default` profile)
 * still resolves an identity. Hook-configured models do not: their
 * `awsAuthRefresh` / `awsCredentialExport` hook is the explicit repair path
 * for the configured profile, so a hook that cannot produce credentials is
 * the failure to surface.
 *
 * When both chains fail, rejects with the profile-scoped failure: that is
 * the link the user configured, which is what they need to fix. The failed
 * fallback is not logged; the caller wraps the rejection into the single
 * authentication error a failed send reports.
 */
async function resolveChainCredentials({
  bedrock,
  fallbackToDefaultChain,
  environment,
  cwd,
  region,
  allowAmbientAwsCredentialProviders,
  resolveScopedAwsCredentials,
  signal,
}: AwsCredentialContext & {
  bedrock: CustomModelBedrockConfig;
  fallbackToDefaultChain: boolean;
  signal: AbortSignal;
}): Promise<AwsCredentialIdentity> {
  const resolveProvider = (profile?: string) =>
    !allowAmbientAwsCredentialProviders && resolveScopedAwsCredentials
      ? resolveScopedAwsCredentials({
          environment,
          cwd,
          region,
          profile,
          signal,
        })
      : fromNodeProviderChain({ ...(profile ? { profile } : {}) })();
  if (!bedrock.awsProfile) {
    return await resolveProvider();
  }
  try {
    return await resolveProvider(bedrock.awsProfile);
  } catch (profileFailure) {
    if (!fallbackToDefaultChain) throw profileFailure;
    throwIfAborted(signal);
    const credentials = await resolveProvider().catch(() => undefined);
    if (credentials === undefined) throw profileFailure;
    logWarn(
      '[LLM] Configured AWS profile is unavailable; using the default AWS credential chain',
      {
        name: bedrock.awsProfile,
        errorName: extractErrorName(profileFailure),
      }
    );
    return credentials;
  }
}

/**
 * Converts resolved Bedrock credentials into the shape required by SigV4 signing.
 */
export function credentialsForSigning(credentials: ResolvedCredentials): {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
} {
  return {
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    ...(credentials.sessionToken
      ? { sessionToken: credentials.sessionToken }
      : {}),
  };
}

/**
 * Wire binding for Bedrock's `requestMetadata` parameter on InvokeModel /
 * InvokeModelWithResponseStream, whose body is an opaque passthrough of the
 * vendor payload. Converse takes the same data as a body field instead.
 *
 * AWS rejects the request with `InvalidSignatureException` unless this header
 * is part of the SigV4 SignedHeaders, so it must be set before signing. The
 * Anthropic Bedrock SDK signs the full header map in `prepareRequest`, after
 * merging per-request headers, so passing it through as a request header is
 * sufficient.
 */
const BEDROCK_REQUEST_METADATA_HEADER = 'X-Amzn-Bedrock-Request-Metadata';

export function buildBedrockRequestMetadataHeaders(
  requestMetadata: Record<string, string> | undefined
): Record<string, string> {
  if (!requestMetadata || Object.keys(requestMetadata).length === 0) return {};
  return { [BEDROCK_REQUEST_METADATA_HEADER]: JSON.stringify(requestMetadata) };
}

/**
 * Converts web `Headers` into a plain object for Smithy signing utilities.
 */
export function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

/**
 * Rejects `${VAR}` references that survived settings-parse expansion (the
 * variable was not set in this workspace). Without this guard the literal
 * reference reaches the AWS SDK, which fails with an opaque error like
 * `Region not accepted: region="${AWS_REGION}" is not a valid hostname
 * component`.
 */
function throwOnUnresolvedEnvVarRefs(
  fields: Record<string, string | undefined>
): void {
  const [unresolved] = findUnresolvedEnvVarRefs(fields);
  if (unresolved) {
    throw new LLMInvalidRequestError({
      message: `${unresolved.field} references the environment variable "${unresolved.envVar}", which is not set in this workspace. Export ${unresolved.envVar} before starting droid, or replace the reference with a literal value.`,
    });
  }
}

function assertNoUnresolvedEnvVarRefs(
  bedrock: CustomModelBedrockConfig,
  environment: Record<string, string | undefined>
): void {
  // Bearer authentication never uses AWS credentials, but a profile is still
  // needed if it is the only source of the request region.
  const bearerRegionIsConfigured =
    bedrock.authMethod === CustomModelBedrockAuthMethod.EnvironmentApiKey &&
    !!(
      bedrock.awsRegion ||
      environment.AWS_REGION ||
      environment.AWS_DEFAULT_REGION
    );
  throwOnUnresolvedEnvVarRefs({
    'bedrock.awsRegion': bedrock.awsRegion,
    'bedrock.awsProfile': bearerRegionIsConfigured
      ? undefined
      : bedrock.awsProfile,
    'bedrock.bedrockBaseUrl': bedrock.bedrockBaseUrl,
  });
}

/**
 * Rejects metadata AWS would refuse, at the point of use rather than at
 * settings load. `parseBedrockRequestMetadata` cannot throw without
 * discarding the user's whole settings file, so misconfigs are carried
 * through to here, where the blast radius is the single model that declares
 * it. Only labels, variable names and lengths reach the messages, never a
 * metadata value.
 *
 * Called only where the metadata is actually sent (the InvokeModel header and
 * the Converse body). OpenAI Responses never sends it, so its resolver
 * skips this: configuration that has no effect there must not fail the model.
 */
function assertBedrockRequestMetadataUsable(
  bedrock: CustomModelBedrockConfig
): void {
  const { requestMetadata } = bedrock;
  if (requestMetadata === undefined) return;
  // Tags can be chargeback data a customer depends on, so an unresolved
  // reference is reported rather than silently shipped as a literal `${VAR}`.
  // Keys are expanded too, so both sides are checked. Checked before the AWS
  // limits: an unresolved `${VAR}` is also outside Bedrock's charset, and
  // naming the missing variable beats a charset error about its braces.
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(requestMetadata)) {
    fields[`bedrock.requestMetadata key "${key}"`] = key;
    fields[`bedrock.requestMetadata."${key}"`] = value;
  }
  throwOnUnresolvedEnvVarRefs(fields);
  const violation = getBedrockRequestMetadataViolation(requestMetadata);
  if (violation === undefined) return;
  throw new LLMInvalidRequestError({
    message: `bedrock.requestMetadata ${violation}. Bedrock rejects the request otherwise, so correct or remove the tag in your settings file.`,
  });
}

async function resolveProfileRegion(
  bedrock: CustomModelBedrockConfig,
  environment: Record<string, string | undefined>,
  cwd: string
): Promise<string | undefined> {
  const profile = getProfileName({
    profile:
      bedrock.awsProfile ??
      environment.AWS_PROFILE ??
      environment.AWS_DEFAULT_PROFILE ??
      'default',
  });
  try {
    const { configFile } = await loadSharedConfigFiles({
      ...buildAwsSharedConfigPaths(environment, cwd),
    });
    return configFile[profile]?.region;
  } catch (error) {
    logWarn('[LLM] Failed to read AWS shared config for region lookup', {
      cause: error,
    });
    return undefined;
  }
}

/**
 * AWS SDK default region chain (config value, env vars, profile region).
 * Deliberately no terminal default: silently picking a region breaks
 * VPC-endpoint region affinity and surfaces as an opaque per-model Bedrock
 * ValidationException.
 */
async function resolveBedrockRegionOrThrow(
  bedrock: CustomModelBedrockConfig,
  environment: Record<string, string | undefined>,
  cwd: string
): Promise<string> {
  const configuredRegion =
    bedrock.awsRegion ||
    environment.AWS_REGION ||
    environment.AWS_DEFAULT_REGION;
  if (configuredRegion) return configuredRegion;

  const profileRegion = await resolveProfileRegion(bedrock, environment, cwd);
  if (profileRegion) return profileRegion;

  throw new LLMInvalidRequestError({
    message: `No AWS region is configured for this Bedrock custom model. Set bedrock.awsRegion in the model config (supports \${VAR} references), export AWS_REGION or AWS_DEFAULT_REGION, or set a region on your AWS profile in ~/.aws/config.`,
  });
}

// ---------------------------------------------------------------------------
// Error mapping for Bedrock event-stream exceptions
// ---------------------------------------------------------------------------

/**
 * Maps a generic Bedrock event-stream exception into one of our typed
 * `LLMError` subclasses so the retry policy treats Bedrock throttling /
 * model-stream / validation / internal errors the same way as direct
 * provider errors.
 *
 * The Bedrock SDKs surface the raw Bedrock exception name
 * (`ThrottlingException`, `InternalServerException`, `ValidationException`,
 * `ModelStreamErrorException`) in the error message; the Anthropic-on-
 * Bedrock SDK additionally wraps them as `Anthropic.APIError` with an HTTP
 * status. The optional `httpStatus` extractor lets dialect-specific callers
 * pass that status through without coupling shared core to a wire SDK.
 */
export function mapBedrockStreamError(
  error: unknown,
  httpStatus?: (bedrockError: Error) => number | undefined
): Error {
  if (!(error instanceof Error)) {
    return new LLMUnknownError({ cause: new Error(String(error)) });
  }

  const message = error.message ?? '';
  const haystack = `${error.name ?? ''} ${message}`;

  const status = httpStatus?.(error);
  if (typeof status === 'number') {
    if (status === 429)
      return new LLMThrottlingError({ message, cause: error });
    if (status === 400)
      return new LLMInvalidRequestError({ message, cause: error });
    if (status >= 500) return new LLMInternalError({ cause: error });
  }

  if (/ThrottlingException/i.test(haystack)) {
    return new LLMThrottlingError({ message, cause: error });
  }
  if (/ValidationException/i.test(haystack)) {
    return new LLMInvalidRequestError({ message, cause: error });
  }
  if (/(InternalServerException|ServiceUnavailableException)/i.test(haystack)) {
    return new LLMInternalError({ cause: error });
  }
  if (/ModelStreamErrorException/i.test(haystack)) {
    return new LLMUnknownError({ cause: error });
  }
  return error;
}

// ---------------------------------------------------------------------------
// awsAuthRefresh / awsCredentialExport / GetCallerIdentity
// ---------------------------------------------------------------------------

async function runAwsAuthRefresh(
  command: string,
  bedrock: CustomModelBedrockConfig,
  environment: Record<string, string | undefined>,
  signal: AbortSignal,
  cwd: string
): Promise<void> {
  logInfo('[LLM] Running awsAuthRefresh command');
  const result = await execShellCommand(command, {
    signal,
    awsProfile: bedrock.awsProfile,
    environment,
    cwd,
  });
  if (result.exitCode !== 0) {
    throw new MetaError('awsAuthRefresh command failed', {
      failureReason: AuthCommandFailureReason.CommandFailed,
      statusCode: result.exitCode,
    });
  }
}

interface StsCredentialsBlock {
  Credentials?: {
    AccessKeyId?: string;
    SecretAccessKey?: string;
    SessionToken?: string;
    Expiration?: string;
  };
}

function isStsCredentialsBlock(value: unknown): value is StsCredentialsBlock {
  if (typeof value !== 'object' || value === null) return false;
  const creds = (value as StsCredentialsBlock).Credentials;
  return (
    typeof creds === 'object' &&
    creds !== null &&
    typeof creds.AccessKeyId === 'string' &&
    typeof creds.SecretAccessKey === 'string'
  );
}

function parseCredentialExpiration(value: unknown): Date | undefined {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value !== 'string') return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function toResolvedCredentials(
  credentials: AwsCredentialIdentity & { expiration?: Date }
): ResolvedCredentials {
  return {
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    sessionToken: credentials.sessionToken,
    expiration: parseCredentialExpiration(credentials.expiration),
  };
}

async function runAwsCredentialExport(
  command: string,
  bedrock: CustomModelBedrockConfig,
  environment: Record<string, string | undefined>,
  signal: AbortSignal,
  cwd: string
): Promise<ResolvedCredentials> {
  logInfo('[LLM] Running awsCredentialExport command');
  const result = await execShellCommand(command, {
    signal,
    awsProfile: bedrock.awsProfile,
    environment,
    cwd,
  });
  if (result.exitCode !== 0) {
    throw new MetaError('awsCredentialExport command failed', {
      failureReason: AuthCommandFailureReason.CommandFailed,
      statusCode: result.exitCode,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout.trim());
  } catch (cause) {
    // Reduced to the error name: a JSON SyntaxError quotes the offending
    // input, which here is the hook's credential output.
    throw new MetaError(
      'awsCredentialExport command did not return parseable JSON',
      {
        failureReason: AuthCommandFailureReason.InvalidOutput,
        errorName: extractErrorName(cause),
      }
    );
  }
  if (!isStsCredentialsBlock(parsed)) {
    throw new MetaError(
      'awsCredentialExport did not return valid AWS STS output structure',
      {
        failureReason: AuthCommandFailureReason.InvalidOutput,
        value: {
          hint: 'Expected `{ "Credentials": { "AccessKeyId", "SecretAccessKey", "SessionToken" } }`',
        },
      }
    );
  }
  const creds = parsed.Credentials!;
  return {
    accessKeyId: creds.AccessKeyId!,
    secretAccessKey: creds.SecretAccessKey!,
    sessionToken: creds.SessionToken,
    expiration: parseCredentialExpiration(creds.Expiration),
  };
}

/**
 * Calls `sts:GetCallerIdentity` against the global STS endpoint with the
 * supplied credentials. Returns true when the credentials are accepted,
 * false otherwise. Mirrors Claude Code's `g0q()` short-circuit.
 *
 * Uses a hand-rolled SigV4 + fetch instead of `@aws-sdk/client-sts` to
 * keep the runtime dependency footprint small.
 */
async function isCallerIdentityValid(
  credentials: AwsCredentialIdentity,
  fetchImpl: FetchLike,
  signal: AbortSignal
): Promise<boolean> {
  throwIfAborted(signal);
  const body = 'Action=GetCallerIdentity&Version=2011-06-15';
  const hostname = 'sts.amazonaws.com';
  const signer = new SignatureV4({
    service: 'sts',
    region: 'us-east-1',
    credentials,
    sha256: Hash.bind(null, 'sha256'),
  });
  try {
    const signed = await signer.sign({
      protocol: 'https:',
      method: 'POST',
      hostname,
      path: '/',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        host: hostname,
      },
      body,
    });
    const response = await fetchImpl(`https://${hostname}/`, {
      method: 'POST',
      headers: signed.headers,
      body,
      signal,
    });
    if (!response.ok) {
      logWarn(
        '[LLM] sts:GetCallerIdentity rejected the resolved AWS identity',
        {
          statusCode: response.status,
        }
      );
    }
    return response.ok;
  } catch (error) {
    logWarn('[LLM] sts:GetCallerIdentity probe failed', { cause: error });
    return false;
  }
}

// ---------------------------------------------------------------------------
// Credential resolution
// ---------------------------------------------------------------------------

interface ResolveCredentialsParams extends Omit<
  AwsCredentialContext,
  'region'
> {
  bedrock: CustomModelBedrockConfig;
  region?: string;
  signal: AbortSignal;
  fetchImpl: FetchLike;
}

async function resolveBedrockCredentialsUncached(
  {
    bedrock,
    environment,
    region,
    cwd,
    signal,
    fetchImpl,
    allowAmbientAwsCredentialProviders,
    resolveScopedAwsCredentials,
  }: ResolveCredentialsParams & { region: string },
  cacheKey: string
): Promise<ResolvedCredentials> {
  const hasRefreshHook = hasCredentialHook(bedrock);
  const chainOptions = { fallbackToDefaultChain: !hasRefreshHook };
  const resolved = (
    credentials: ResolvedCredentials,
    source: 'chain' | 'chain_after_refresh' | 'credential_export'
  ): ResolvedCredentials => {
    setCachedCredentials(cacheKey, credentials);
    logInfo('[LLM] Resolved AWS credentials', { source });
    return credentials;
  };

  let chainCredentials: AwsCredentialIdentity | null = null;
  let chainFailure: unknown;
  try {
    chainCredentials = await resolveChainCredentials({
      bedrock,
      ...chainOptions,
      environment,
      cwd,
      region,
      allowAmbientAwsCredentialProviders,
      resolveScopedAwsCredentials,
      signal,
    });
  } catch (error) {
    chainFailure = error;
    logWarn('[LLM] AWS credential chain failed', {
      errorName: extractErrorName(error),
      state: hasRefreshHook ? 'checking_refresh_hooks' : 'no_refresh_hooks',
    });
  }
  throwIfAborted(signal);

  if (chainCredentials && !hasRefreshHook) {
    return resolved(toResolvedCredentials(chainCredentials), 'chain');
  }

  if (chainCredentials && hasRefreshHook) {
    const valid = await isCallerIdentityValid(
      chainCredentials,
      fetchImpl,
      signal
    );
    if (valid) {
      return resolved(toResolvedCredentials(chainCredentials), 'chain');
    }
  }

  if (bedrock.awsCredentialExport) {
    const exported = await runAwsCredentialExport(
      bedrock.awsCredentialExport,
      bedrock,
      environment,
      signal,
      cwd
    );
    return resolved(exported, 'credential_export');
  }

  if (bedrock.awsAuthRefresh) {
    await runAwsAuthRefresh(
      bedrock.awsAuthRefresh,
      bedrock,
      environment,
      signal,
      cwd
    );
    throwIfAborted(signal);
    // A fresh chain read, not a reuse: a chain provider memoizes its first
    // resolution (@smithy/property-provider marks non-expiring creds as
    // constant and never re-reads), so only a new provider picks up the token
    // the hook just wrote.
    let refreshed: AwsCredentialIdentity;
    try {
      refreshed = await resolveChainCredentials({
        bedrock,
        ...chainOptions,
        environment,
        cwd,
        region,
        allowAmbientAwsCredentialProviders,
        resolveScopedAwsCredentials,
        signal,
      });
    } catch (error) {
      logWarn('[LLM] AWS credential chain still failed after awsAuthRefresh', {
        errorName: extractErrorName(error),
      });
      throw error;
    }
    return resolved(toResolvedCredentials(refreshed), 'chain_after_refresh');
  }

  if (chainCredentials) {
    return resolved(toResolvedCredentials(chainCredentials), 'chain');
  }
  throw chainFailure;
}

function startCredentialResolution(
  {
    bedrock,
    environment,
    region,
    cwd,
    fetchImpl,
    allowAmbientAwsCredentialProviders,
    resolveScopedAwsCredentials,
  }: Omit<ResolveCredentialsParams, 'signal'>,
  cacheKey: string
): AbortableInFlight<ResolvedCredentials> {
  const entry = startAbortableInFlight(async (signal) => {
    const resolvedRegion =
      region ?? (await resolveBedrockRegionOrThrow(bedrock, environment, cwd));
    throwIfAborted(signal);
    return await resolveBedrockCredentialsUncached(
      {
        bedrock,
        environment,
        region: resolvedRegion,
        allowAmbientAwsCredentialProviders,
        resolveScopedAwsCredentials,
        cwd,
        signal,
        fetchImpl,
      },
      cacheKey
    ).catch((error: unknown) => {
      // A departed-last-waiter abort is a cancellation, not a resolution
      // failure; only genuine failures enter the cooldown cache.
      if (signal.aborted) throw error;
      const wrapped = toCredentialResolutionError(bedrock, error);
      setBoundedCredentialEntry(credentialFailureCache, cacheKey, {
        failedAt: Date.now(),
        error: wrapped,
      });
      // Our own structured failures (hook exit status, malformed hook output)
      // have safe messages; a raw AWS SDK error is reduced to its name
      // because its message can echo shared-config contents.
      logWarn(
        '[LLM] AWS credential resolution failed; sends fail fast until the cooldown ends',
        {
          reason: 'aws_credentials_unavailable',
          errorName: extractErrorName(error),
          ...(error instanceof MetaError
            ? {
                errorMessage: error.message,
                failureReason: getAuthCommandFailureReason(error),
                statusCode: error.metadata?.statusCode,
              }
            : {}),
        }
      );
      throw wrapped;
    });
  });
  credentialResolutionInFlight.set(cacheKey, entry);
  const clearResolution = (): void => {
    if (credentialResolutionInFlight.get(cacheKey) === entry) {
      credentialResolutionInFlight.delete(cacheKey);
    }
  };
  entry.promise.then(clearResolution, clearResolution);
  return entry;
}

/**
 * Hook-free recovery probe used while a failure cooldown is active. Users
 * commonly fix expired credentials out-of-band (e.g. `aws sso login` in
 * another terminal) right after seeing the failure; the fresh token then
 * sits on disk where the default chain can read it in milliseconds. The
 * probe re-runs only the chain plus the STS validity check - never the
 * expensive `awsAuthRefresh` / `awsCredentialExport` hooks - so recovery is
 * immediate while a still-broken setup keeps failing fast.
 *
 * Resolves to credentials on recovery (also cached, clearing the cooldown)
 * or null when the chain is still broken, invalid, or over budget. Never
 * rejects. Concurrent callers share one probe per cache key.
 */
function probeChainCredentialsDuringCooldown({
  bedrock,
  environment,
  region,
  cwd,
  fetchImpl,
  allowAmbientAwsCredentialProviders,
  resolveScopedAwsCredentials,
  cacheKey,
}: Omit<ResolveCredentialsParams, 'signal'> & {
  cacheKey: string;
}): Promise<ResolvedCredentials | null> {
  const existing = credentialProbeInFlight.get(cacheKey);
  if (existing) return existing;

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    CREDENTIAL_PROBE_TIMEOUT_MS
  );
  const attempt = (async (): Promise<ResolvedCredentials | null> => {
    const chainCredentials = await resolveChainCredentials({
      bedrock,
      fallbackToDefaultChain: !hasCredentialHook(bedrock),
      environment,
      cwd,
      region:
        region ??
        (await resolveBedrockRegionOrThrow(bedrock, environment, cwd)),
      allowAmbientAwsCredentialProviders,
      resolveScopedAwsCredentials,
      signal: controller.signal,
    });
    throwIfAborted(controller.signal);
    const valid = await isCallerIdentityValid(
      chainCredentials,
      fetchImpl,
      controller.signal
    );
    if (!valid) return null;
    const resolved = toResolvedCredentials(chainCredentials);
    setCachedCredentials(cacheKey, resolved);
    logInfo('[LLM] AWS credential chain recovered during failure cooldown');
    return resolved;
  })();
  // A timed-out attempt keeps running detached; a late rejection must not
  // become an unhandled one, and a late success still populates the cache
  // for the next send via setCachedCredentials above.
  attempt.catch((error: unknown) => {
    if (controller.signal.aborted) return;
    logInfo('[LLM] AWS credential chain still failing during cooldown probe', {
      errorName: extractErrorName(error),
    });
  });

  const probe = Promise.race([
    attempt,
    new Promise<null>((resolve) => {
      controller.signal.addEventListener(
        'abort',
        () => {
          logWarn('[LLM] AWS credential recovery probe timed out', {
            durationMs: CREDENTIAL_PROBE_TIMEOUT_MS,
          });
          resolve(null);
        },
        { once: true }
      );
    }),
  ])
    .catch(() => null)
    .finally(() => {
      clearTimeout(timer);
    });
  credentialProbeInFlight.set(cacheKey, probe);
  const releaseProbe = () => {
    if (credentialProbeInFlight.get(cacheKey) === probe) {
      credentialProbeInFlight.delete(cacheKey);
    }
  };
  void attempt.then(releaseProbe, releaseProbe);
  return probe;
}

/** Mirrors `promise`, but rejects with an AbortError as soon as `signal` aborts. */
function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // Aborting this controller detaches the listener once the promise settles.
    const listenerScope = new AbortController();
    signal.addEventListener('abort', () => reject(createAbortError()), {
      once: true,
      signal: listenerScope.signal,
    });
    promise.then(
      (value) => {
        listenerScope.abort();
        resolve(value);
      },
      (error) => {
        listenerScope.abort();
        reject(error);
      }
    );
  });
}

async function resolveBedrockCredentials({
  bedrock,
  environment,
  region,
  cwd,
  signal,
  fetchImpl,
  allowAmbientAwsCredentialProviders,
  resolveScopedAwsCredentials,
}: ResolveCredentialsParams): Promise<ResolvedCredentials> {
  throwIfAborted(signal);
  // Validate the host contract before consulting caches, joining in-flight
  // work, or running auth hooks. Hosted agents must never use daemon identity.
  if (!allowAmbientAwsCredentialProviders && !resolveScopedAwsCredentials) {
    throw new AuthenticationError(
      'AWS Bedrock credentials require a hosted AWS credential resolver.',
      { reason: 'aws_credentials_unavailable' }
    );
  }
  const cacheKey = getBedrockCredentialCacheKey(
    bedrock,
    environment,
    cwd,
    allowAmbientAwsCredentialProviders
  );
  const cached = getCachedCredentials(cacheKey);
  if (cached) return cached;

  const cachedFailure = credentialFailureCache.get(cacheKey);
  if (cachedFailure) {
    if (Date.now() - cachedFailure.failedAt < CREDENTIAL_FAILURE_COOLDOWN_MS) {
      // Cancellation always wins over the cooldown fast-fail.
      throwIfAborted(signal);
      const probed = await raceWithAbortSignal(
        probeChainCredentialsDuringCooldown({
          bedrock,
          environment,
          region,
          allowAmbientAwsCredentialProviders,
          resolveScopedAwsCredentials,
          cwd,
          fetchImpl,
          cacheKey,
        }),
        signal
      );
      if (probed) return probed;
      throwIfAborted(signal);
      logWarn(
        '[LLM] AWS credential resolution is in failure cooldown; failing fast',
        {
          reason: 'aws_credentials_unavailable',
          durationMs: Date.now() - cachedFailure.failedAt,
        }
      );
      throw cachedFailure.error;
    }
    credentialFailureCache.delete(cacheKey);
  }
  throwIfAborted(signal);

  // An entry whose controller is already aborted is being torn down by a
  // departed last-waiter; its promise will reject. Joining it would surface a
  // spurious AbortError to this live caller, so start a fresh resolution
  // instead. startCredentialResolution overwrites the map slot, and the dead
  // entry's `.finally` cleanup is a no-op because it no longer owns the slot.
  const existing = credentialResolutionInFlight.get(cacheKey);
  const inFlight =
    existing && !existing.controller.signal.aborted
      ? existing
      : startCredentialResolution(
          {
            bedrock,
            environment,
            region,
            cwd,
            fetchImpl,
            allowAmbientAwsCredentialProviders,
            resolveScopedAwsCredentials,
          },
          cacheKey
        );
  return await waitForAbortableInFlight(inFlight, signal);
}

function getBedrockBearerToken(
  bedrock: CustomModelBedrockConfig,
  environment: Record<string, string | undefined>
): string | null {
  if (
    bedrock.authMethod === CustomModelBedrockAuthMethod.AwsCredentials ||
    bedrock.authMethod === CustomModelBedrockAuthMethod.CredentialsCommand
  )
    return null;
  return environment.AWS_BEARER_TOKEN_BEDROCK || null;
}

/**
 * Resolves and caches Bedrock credentials without constructing a model-scoped
 * SDK client. A bearer token needs no AWS identity, so it skips the chain the
 * same way the send path does; otherwise a stale profile would fail this
 * proactive step even though the send would have succeeded.
 *
 * Joins any in-flight resolution for the same auth config synchronously
 * (nothing is awaited before {@link resolveBedrockCredentials}), so a caller
 * that releases an earlier waiter immediately after calling this still keeps
 * the shared resolution alive.
 */
export async function initBedrockCredentials({
  bedrock,
  environment,
  cwd = process.cwd(),
  allowAmbientAwsCredentialProviders = false,
  resolveScopedAwsCredentials,
  signal,
  fetchImpl,
}: Omit<ResolveBedrockClientConfigParams, 'modelId'>): Promise<void> {
  assertNoUnresolvedEnvVarRefs(bedrock, environment);
  assertBedrockAuthenticationAvailable(bedrock, environment);
  if (getBedrockBearerToken(bedrock, environment)) {
    logInfo(
      '[LLM] Skipping AWS credential resolution: AWS_BEARER_TOKEN_BEDROCK is set'
    );
    return;
  }
  await resolveBedrockCredentials({
    bedrock: getActiveBedrockCredentialConfig(bedrock),
    environment: { ...environment },
    allowAmbientAwsCredentialProviders,
    resolveScopedAwsCredentials,
    cwd,
    signal,
    fetchImpl,
  });
}

/**
 * Builds a model/config-aware SDK client cache for any Bedrock wire dialect.
 * Credential expiry is still checked per turn; the five-second config handoff
 * only avoids repeating resolution between proactive initialization and send.
 */
export function createEnsureBedrockClient<TClient>({
  resolveConfig,
  getCachedClient,
  setCachedClient,
  constructClient,
  getEnvironment,
  getWorkingDirectory = process.cwd,
  allowAmbientAwsCredentialProviders = () => true,
  resolveScopedAwsCredentials,
  fetchImpl,
}: {
  resolveConfig(
    params: ResolveBedrockClientConfigParams
  ): Promise<BedrockClientConfig>;
  getCachedClient(): TClient | null;
  setCachedClient(client: TClient): void;
  constructClient(config: BedrockClientConfig): TClient;
  getEnvironment(): Record<string, string | undefined>;
  getWorkingDirectory?(): string;
  allowAmbientAwsCredentialProviders?(): boolean;
  resolveScopedAwsCredentials?: ScopedAwsCredentialResolver;
  fetchImpl: FetchLike;
}): (params: {
  modelId: string;
  bedrock: CustomModelBedrockConfig;
  modelSource?: BedrockClientConfig['modelSource'];
  signal: AbortSignal;
}) => Promise<{
  client: TClient;
  resolvedModelId: string;
  region: string;
}> {
  let lastFingerprint: string | null = null;
  let recentResolution:
    | {
        inputFingerprint: string;
        config: BedrockClientConfig;
        expiresAt: number;
      }
    | undefined;

  return async ({ modelId, bedrock, signal, modelSource }) => {
    let client = getCachedClient();
    const environment = { ...getEnvironment() };
    const cwd = getWorkingDirectory();
    const allowAmbientProviders = allowAmbientAwsCredentialProviders();
    const inputFingerprint = JSON.stringify({
      modelId,
      context: getBedrockCredentialCacheKey(
        bedrock,
        environment,
        cwd,
        allowAmbientProviders
      ),
    });
    let config: BedrockClientConfig;
    if (
      client &&
      recentResolution?.inputFingerprint === inputFingerprint &&
      recentResolution.expiresAt > Date.now()
    ) {
      config = recentResolution.config;
    } else {
      config = await resolveConfig({
        bedrock,
        modelId,
        environment,
        cwd,
        allowAmbientAwsCredentialProviders: allowAmbientProviders,
        resolveScopedAwsCredentials,
        signal,
        fetchImpl,
      });
      recentResolution = {
        inputFingerprint,
        config,
        expiresAt: Date.now() + 5_000,
      };
    }
    const fingerprint = JSON.stringify([config.cacheFingerprint, modelSource]);
    if (modelSource) config = { ...config, modelSource };
    if (!client || lastFingerprint !== fingerprint) {
      client = constructClient(config);
      setCachedClient(client);
      lastFingerprint = fingerprint;
    }
    return {
      client,
      resolvedModelId: config.resolvedModelId,
      region: config.region,
    };
  };
}

// ---------------------------------------------------------------------------
// Public client config factory (transport-agnostic)
// ---------------------------------------------------------------------------

async function resolveBedrockClientConfigForEndpoint({
  bedrock,
  environment,
  cwd,
  allowAmbientAwsCredentialProviders,
  resolveScopedAwsCredentials,
  signal,
  fetchImpl,
  region,
  resolvedModelId,
  baseURL,
}: Pick<
  ResolveBedrockClientConfigParams,
  | 'bedrock'
  | 'environment'
  | 'allowAmbientAwsCredentialProviders'
  | 'resolveScopedAwsCredentials'
  | 'signal'
  | 'fetchImpl'
> & {
  cwd: string;
  region: string;
  resolvedModelId: string;
  baseURL: string;
}): Promise<BedrockClientConfig> {
  assertBedrockAuthenticationAvailable(bedrock, environment);
  const bearerToken = getBedrockBearerToken(bedrock, environment);
  if (bearerToken) {
    return {
      region,
      resolvedModelId,
      baseURL,
      credentials: null,
      bearerToken,
      cacheFingerprint: JSON.stringify({
        region,
        baseURL,
        mode: 'bearer',
        // Fingerprint the token so token rotation rebuilds the client,
        // but keep the stored fingerprint opaque (not the token itself).
        tokenHash: createHash('sha256').update(bearerToken).digest('hex'),
      }),
    };
  }

  const credentials = await resolveBedrockCredentials({
    bedrock: getActiveBedrockCredentialConfig(bedrock),
    environment,
    region,
    allowAmbientAwsCredentialProviders:
      allowAmbientAwsCredentialProviders ?? false,
    resolveScopedAwsCredentials,
    cwd,
    signal,
    fetchImpl,
  });

  return {
    region,
    resolvedModelId,
    baseURL,
    credentials,
    bearerToken: null,
    cacheFingerprint: JSON.stringify({
      region,
      baseURL,
      mode: 'static',
      // Signing material can rotate without changing the access key ID.
      // Keep the complete identity opaque while detecting every rotation.
      credentialHash: createHash('sha256')
        .update(JSON.stringify(credentials))
        .digest('hex'),
    }),
  };
}

const BEDROCK_MANTLE_MESSAGES_PATH = /^(\/anthropic(\/v1\/messages)?)?\/?$/;

/** Identifies the AWS Mantle host, not customer proxies or Runtime endpoints. */
export function isBedrockMantleUrl(baseURL: string): boolean {
  return (
    URL.canParse(baseURL) &&
    /^bedrock-mantle\.[a-z0-9-]+\.api\.aws$/.test(new URL(baseURL).hostname)
  );
}

/**
 * Resolves everything needed to build a Bedrock SDK client without
 * actually allocating one, so callers can cache the SDK instance
 * per-turn keyed on {@link BedrockClientConfig.cacheFingerprint}.
 * Handles:
 *
 *  - `AWS_BEARER_TOKEN_BEDROCK` short-circuit
 *  - region resolution via the AWS default chain (config value, env vars,
 *    profile region), failing fast when no region is configured
 *  - cross-region inference profile rewriting on the model id
 *  - `awsCredentialExport` / `awsAuthRefresh` settings hooks
 *  - `sts:GetCallerIdentity` short-circuit before running refresh hooks
 *  - 1h credential memoization + failure cooldown (failed resolutions
 *    fail fast for {@link CREDENTIAL_FAILURE_COOLDOWN_MS} instead of
 *    re-running the refresh hook on every send; a cheap hook-free chain
 *    probe still detects out-of-band recovery, e.g. `aws sso login`,
 *    immediately)
 */
export async function resolveBedrockClientConfig({
  bedrock,
  modelId,
  environment: sourceEnvironment,
  cwd = process.cwd(),
  allowAmbientAwsCredentialProviders = false,
  resolveScopedAwsCredentials,
  signal,
  fetchImpl,
}: ResolveBedrockClientConfigParams): Promise<BedrockClientConfig> {
  const environment = { ...sourceEnvironment };
  throwIfAborted(signal);
  assertNoUnresolvedEnvVarRefs(bedrock, environment);
  assertBedrockRequestMetadataUsable(bedrock);
  const region = await resolveBedrockRegionOrThrow(bedrock, environment, cwd);
  const baseURL = buildBedrockCustomModelBaseUrl({
    bedrock,
    provider: ModelProvider.ANTHROPIC,
    environment,
    region,
  });
  const mantle = isBedrockMantleUrl(baseURL) ? new URL(baseURL) : undefined;
  // The SDK appends /v1/messages, so only these paths keep the sent URL within
  // an allowedBaseUrls entry that matched the configured one.
  if (mantle && !BEDROCK_MANTLE_MESSAGES_PATH.test(mantle.pathname)) {
    throw new LLMInvalidRequestError({
      message: `Bedrock Mantle serves Anthropic Messages at ${mantle.origin}/anthropic, not ${baseURL}. Correct bedrockBaseUrl in your settings file.`,
    });
  }
  return await resolveBedrockClientConfigForEndpoint({
    bedrock,
    environment,
    cwd,
    allowAmbientAwsCredentialProviders,
    resolveScopedAwsCredentials,
    signal,
    fetchImpl,
    region,
    resolvedModelId: mantle
      ? modelId
      : applyBedrockCrossRegionPrefix(modelId, region),
    baseURL: mantle ? `${mantle.origin}/anthropic` : baseURL,
  });
}

/**
 * Resolves Bedrock Runtime config for OpenAI Responses custom models.
 */
export async function resolveBedrockOpenAIClientConfig({
  bedrock,
  modelId,
  environment: sourceEnvironment,
  cwd = process.cwd(),
  allowAmbientAwsCredentialProviders = false,
  resolveScopedAwsCredentials,
  signal,
  fetchImpl,
}: ResolveBedrockClientConfigParams): Promise<BedrockClientConfig> {
  const environment = { ...sourceEnvironment };
  throwIfAborted(signal);
  // `requestMetadata` is deliberately NOT validated here: AWS does not
  // support it on the Responses endpoint, so it is never sent on this path and
  // config that has no effect must not fail the model.
  assertNoUnresolvedEnvVarRefs(bedrock, environment);
  const region = await resolveBedrockRegionOrThrow(bedrock, environment, cwd);
  return await resolveBedrockClientConfigForEndpoint({
    bedrock,
    environment,
    cwd,
    allowAmbientAwsCredentialProviders,
    resolveScopedAwsCredentials,
    signal,
    fetchImpl,
    region,
    // An explicit endpoint may be Mantle or a customer proxy with its own
    // model ID contract; only the default Runtime URL requires a profile.
    resolvedModelId: bedrock.bedrockBaseUrl
      ? modelId
      : applyBedrockCrossRegionPrefix(modelId, region),
    baseURL: buildBedrockCustomModelBaseUrl({
      bedrock,
      provider: ModelProvider.OPENAI,
      environment,
      region,
    }),
  });
}

/**
 * The fetch the Bedrock SDK clients (Anthropic, OpenAI-compatible, Converse)
 * use for a custom model.
 *
 * It first applies the cross-origin redirect guard (`redirectGuard.ts`): with
 * `BlockCustomModelCrossOriginRedirectCredentials` off it only records a
 * redirect that ended on another origin; with it on a cross-origin redirect is
 * never followed and comes back as a guard-produced 400 (see
 * `isRedirectGuardFailureResponse`) that must not be treated as a generic HTTP
 * 400 from the endpoint. It then converts a thrown `FetchError` into a
 * non-throwing `Response`, letting the Bedrock SDKs apply their own
 * status-based error handling instead of surfacing a raw network error.
 */
export function createBedrockSdkFetch(
  fetchImpl: FetchLike,
  modelSource?: BedrockClientConfig['modelSource']
): FetchLike {
  const guardedFetch = createRedirectGuardFetch(
    fetchImpl,
    ApiProvider.BEDROCK,
    modelSource
  );
  return async (input, init) => {
    try {
      return await guardedFetch(input, init);
    } catch (error) {
      if (isFetchError(error)) {
        const body =
          typeof error.metadata?.errorMessage === 'string'
            ? error.metadata.errorMessage
            : error.message;
        return new Response(body, {
          status: error.response.status,
          statusText: error.response.statusText,
          headers: error.response.headers,
        });
      }
      throw error;
    }
  };
}

/**
 * Reports a Bedrock client whose SDK took auth from process.env or its default
 * credential chain instead of the resolved config, i.e. one that
 * `bedrock_pin_configured_auth` would change once enabled.
 */
export function logAmbientBedrockAuth(reason: AmbientBedrockAuthReason): void {
  logWarn('[LLM] Bedrock request auth differs from the resolved config', {
    reason,
  });
}
