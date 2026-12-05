export const DEV_FACTORY_APP_BASE_URL = 'https://dev.app.factory.ai';
export const PROD_FACTORY_APP_BASE_URL = 'https://app.factory.ai';

// API Configuration
export const DEV_FACTORY_API_BASE_URL = 'https://dev.api.factory.ai';
export const PROD_FACTORY_API_BASE_URL = 'https://api.factory.ai';

// Prem Configuration
export const DEV_FACTORY_PREM_BASE_URL = 'https://dev.prem.factory.ai';
export const DEV_FACTORY_PREM_EU_BASE_URL = 'https://dev.prem.eu.factory.ai';
export const STAGING_FACTORY_PREM_BASE_URL = 'https://staging.prem.factory.ai';
export const STAGING_FACTORY_PREM_EU_BASE_URL =
  'https://staging.prem.eu.factory.ai';
export const PREPROD_FACTORY_PREM_BASE_URL = 'https://preprod.prem.factory.ai';
export const PREPROD_FACTORY_PREM_EU_BASE_URL =
  'https://preprod.prem.eu.factory.ai';
export const PROD_FACTORY_PREM_BASE_URL = 'https://prem.factory.ai';
export const PROD_FACTORY_PREM_EU_BASE_URL = 'https://prem.eu.factory.ai';

/** Every Factory-hosted Prem origin: one per environment and region. */
export const FACTORY_PREM_BASE_URLS = [
  DEV_FACTORY_PREM_BASE_URL,
  DEV_FACTORY_PREM_EU_BASE_URL,
  STAGING_FACTORY_PREM_BASE_URL,
  STAGING_FACTORY_PREM_EU_BASE_URL,
  PREPROD_FACTORY_PREM_BASE_URL,
  PREPROD_FACTORY_PREM_EU_BASE_URL,
  PROD_FACTORY_PREM_BASE_URL,
  PROD_FACTORY_PREM_EU_BASE_URL,
] as const;

// Relay Configuration
export const DEV_FACTORY_RELAY_BASE_URL = 'wss://relay-dev.factory.ai';
export const PROD_FACTORY_RELAY_BASE_URL = 'wss://relay.factory.ai';

/** Desktop IPC channel that carries an `AppErrorPayload` from main to the renderer. */
export const APP_ERROR_CHANNEL = 'app:error';

/** Desktop IPC channel on which main asks a window's preload for a memory sample. */
export const PROCESS_MEMORY_SAMPLE_REQUEST_CHANNEL =
  'processMemory:sampleRequest';

/** Desktop IPC channel on which the preload answers main's memory sample request. */
export const PROCESS_MEMORY_SAMPLE_REPLY_CHANNEL = 'processMemory:sample';

/** Desktop IPC channel on which a window's preload asks main for the current telemetry consent. */
export const TELEMETRY_CONSENT_REQUEST_CHANNEL = 'telemetry:getConsent';

/** Desktop IPC channel on which main sends every window a telemetry consent change. */
export const TELEMETRY_CONSENT_CHANGED_CHANNEL = 'telemetry:consentChanged';

/** A UUID in its canonical lowercase form. */
export const LOWERCASE_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
