export const DEPLOYMENT_ENVIRONMENT_ATTRIBUTE = 'deployment.environment.name';

/**
 * Resource attribute `@vercel/otel` sets on backend spans (`production` |
 * `preview`); non-Vercel services set it too so env filters match them.
 */
export const VERCEL_ENV_RESOURCE_ATTRIBUTE = 'env';

/**
 * Factory data region (`global` | `eu`) of a regional deployment such as
 * hosted Prem. Not `cloud.region`: the value is Factory's region, not the
 * cloud provider's.
 */
export const FACTORY_REGION_RESOURCE_ATTRIBUTE = 'factory.region';

/** Path on the telemetryIngest cloud function for logs + metrics events. */
export const TELEMETRY_INGEST_PATH = '/api/ingest';

/** Path on the telemetryIngest cloud function for OTLP trace forwarding. */
export const OTLP_TRACES_INGEST_PATH = '/api/otlp/traces/ingest';

/**
 * Returned by StartupTraceRecorder.beginOperation when the pre-drain buffer
 * is full (the matching endOperation then no-ops).
 */
export const DROPPED_OPERATION_ID = -1;
