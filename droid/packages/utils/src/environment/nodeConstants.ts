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
