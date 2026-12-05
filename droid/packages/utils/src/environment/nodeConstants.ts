import { getBaseEnv } from '@factory/environment';

/**
 * Base URL for the Factory web app (e.g., https://app.factory.ai).
 *
 * Thin accessor over `getBaseEnv().appBaseUrl`. Prefer reading getBaseEnv()
 * directly when you need more than one field.
 */
export function getFactoryAppBaseUrl(): string {
  return getBaseEnv().appBaseUrl;
}

/**
 * Base URL for Factory API calls (e.g., https://api.factory.ai).
 *
 * Thin accessor over `getBaseEnv().apiBaseUrl`.
 */
export function getFactoryApiBaseUrl(): string {
  return getBaseEnv().apiBaseUrl;
}

/**
 * Base URL for the OTLP / telemetry ingest endpoint.
 *
 * Thin accessor over `getBaseEnv().telemetryIngestBaseUrl`. The URL is
 * derived by `createEnvironment()` from the app's `deploymentEnv` and the
 * optional `FACTORY_TELEMETRY_INGEST_BASE_URL` env var override.
 */
export function getFactoryTelemetryIngestBaseUrl(): string {
  return getBaseEnv().telemetryIngestBaseUrl;
}

/**
 * Base URL for public Factory downloads (CLI installers, updater binaries).
 *
 * Thin accessor over `getBaseEnv().publicDownloadsBaseUrl`. The URL is
 * derived by `createEnvironment()` from the optional
 * `FACTORY_PUBLIC_DOWNLOADS_BASE_URL` env var override.
 */
export function getFactoryPublicDownloadsBaseUrl(): string {
  return getBaseEnv().publicDownloadsBaseUrl;
}

const FACTORY_OTLP_COLLECTOR_PRODUCTION =
  'https://otel-collector-123358924663.us-central1.run.app';
const FACTORY_OTLP_COLLECTOR_DEVELOPMENT =
  'https://otel-collector-dev-i2uucsj4hq-uc.a.run.app';

interface FactoryOtlpEndpointInputs {
  /**
   * Whether the process targets production. Each surface decides this with
   * its own loader, because the CLI and Desktop builds define it differently.
   */
  isProduction: boolean;
  /** `OTEL_PRODUCT_ENDPOINT`; only the product metric leg passes it. */
  productEndpoint?: string;
  /**
   * `OTEL_CUSTOMER_ENDPOINT`. Despite the name it steers Factory's own leg;
   * deployments and harnesses already set it, so it keeps that name.
   */
  factoryEndpoint?: string;
}

/**
 * Base URL of Factory's OTLP collector for the Node clients' Factory metric
 * legs. The first non-empty override wins over the built-in default; an empty
 * string counts as unset. Callers read the overrides from their own
 * environment and pass the value on unchanged, path and trailing slash
 * included.
 */
export function resolveFactoryOtlpEndpoint({
  isProduction,
  productEndpoint,
  factoryEndpoint,
}: FactoryOtlpEndpointInputs): string {
  return (
    productEndpoint ||
    factoryEndpoint ||
    (isProduction
      ? FACTORY_OTLP_COLLECTOR_PRODUCTION
      : FACTORY_OTLP_COLLECTOR_DEVELOPMENT)
  );
}
