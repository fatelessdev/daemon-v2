/**
 * Content Security Policy constants.
 *
 * Shared URL constants and base CSP configuration for web and desktop apps.
 *
 * NOTE: This file must NOT import from other TypeScript modules. It is loaded
 * at Vite config time (Node ESM) where cross-file TS imports fail to resolve.
 *
 * NOTE: This file must stay in sync with `apps/desktop/vite-csp-helpers.js`.
 * Parity is enforced by `apps/desktop/src/main/csp-sync.test.ts`; a shared JSON
 * registry is not an option because Vite loads this module as Node ESM at
 * config time, where a JSON import needs an import attribute the browser
 * bundle and the CJS helper cannot both honour.
 */

/**
 * Localhost development URLs for CSP.
 */
const LOCALHOST_URLS = [
  'http://localhost:3000',
  'http://localhost:3002',
  'http://localhost:3100',
  'http://localhost:3301',
  'http://localhost:5173', // Desktop app dev server port
];

/**
 * Sentry error tracking URLs.
 */
const SENTRY_URLS = [
  'https://*.ingest.us.sentry.io',
  'https://*.ingest.sentry.io',
];

/**
 * WorkOS authentication URLs.
 */
const WORKOS_URLS = ['https://api.workos.com'];

const STRIPE_SCRIPT_URLS = ['https://js.stripe.com'];

const STRIPE_CONNECT_URLS = ['https://api.stripe.com'];

const STRIPE_FRAME_URLS = ['https://js.stripe.com', 'https://hooks.stripe.com'];

const STRIPE_IMAGE_URLS = ['https://*.stripe.com'];

/**
 * Google Analytics URLs.
 */
const GOOGLE_ANALYTICS_URLS = [
  'https://www.googletagmanager.com',
  'https://www.google-analytics.com',
  'https://*.google-analytics.com',
  'https://analytics.google.com',
];

/**
 * LinkedIn Insight Tag URLs.
 */
const LINKEDIN_URLS = ['https://snap.licdn.com', 'https://px.ads.linkedin.com'];

/**
 * X (Twitter) Ads pixel script URLs. Only the host serving the pixel
 * JavaScript (uwt.js) belongs in script-src; beacon hosts are kept out to
 * minimize third-party script surface.
 */
const X_ADS_SCRIPT_URLS = ['https://static.ads-twitter.com'];

/**
 * X (Twitter) Ads pixel beacon URLs (image/fetch conversion tracking only,
 * never script origins).
 */
const X_ADS_BEACON_URLS = ['https://analytics.twitter.com', 'https://t.co'];

/**
 * Google Ads conversion tracking and remarketing URLs.
 */
const GOOGLE_ADS_URLS = [
  'https://googleads.g.doubleclick.net',
  'https://ad.doubleclick.net',
  'https://www.googleadservices.com',
  'https://pagead2.googlesyndication.com',
  'https://www.google.com',
];

/**
 * Firebase URLs.
 */
const FIREBASE_URLS = [
  'https://identitytoolkit.googleapis.com',
  'https://securetoken.googleapis.com',
  'https://firestore.googleapis.com',
  'https://cdn.firebase.com',
  'https://*.firebaseio.com',
  'https://*.firebaseapp.com',
];

/**
 * Google service URLs.
 */
const GOOGLE_URLS = [
  'https://accounts.google.com',
  'https://apis.google.com',
  'https://www.google.com',
  'https://www.gstatic.com',
  'https://*.googleusercontent.com',
];

/**
 * Hosts Google's favicon service (`https://www.google.com/s2/favicons`)
 * redirects to (`t0.gstatic.com` through `t3.gstatic.com`). CSP checks every
 * redirect target, so a web link's site icon needs them as image sources.
 */
const GOOGLE_FAVICON_URLS = ['https://*.gstatic.com'];

/**
 * WorkOS CDN URLs.
 */
const WORKOS_CDN_URLS = ['https://workoscdn.com'];

/**
 * Git provider avatar hosts (GitHub user avatars, GitLab user avatars, and
 * Gravatar fallbacks GitLab serves for users without an uploaded avatar).
 * Author avatars from pull-request comments and reviews load directly from
 * these hosts. Exported so avatar consumers can skip URLs the CSP would
 * block (self-hosted providers) and fall back to initials deterministically.
 */
export const SCM_AVATAR_URLS = [
  'https://avatars.githubusercontent.com',
  'https://gitlab.com',
  'https://secure.gravatar.com',
];

/**
 * Hosts serving pull-request attachments through short-lived, self-authorizing
 * URLs (GitHub's signed `private-user-images` links). Media too large for the
 * backend image proxy loads from them directly, so the backend hands out
 * direct URLs only on these origins. App-specific img-src and media-src
 * addition for web and desktop CSPs; should NOT be in BASE_CSP_SOURCES.
 */
export const SCM_ATTACHMENT_MEDIA_URLS = [
  'https://private-user-images.githubusercontent.com',
];

/**
 * E2B sandbox environment URLs.
 */
const E2B_URLS = [
  'https://api.e2b.dev/sandboxes',
  'https://api.e2b.dev/sandboxes/*',
  'wss://*.e2b.app',
];

/**
 * The dedicated wiki asset buckets, one per data-residency region and tier.
 * Names must match what `infra/env/prod/data/s3.tf` provisions; the EU
 * buckets carry Terraform's `bucket_namespace = true` suffix
 * (`<name>-<account>-<region>-an`). Keys are `FactoryRegion` values spelled
 * out because this file cannot import the enum.
 *
 * Single owner for these names: the backend resolves the bucket it writes to
 * from this table and `S3_WIKI_ASSET_URLS` is derived from it, so the CSP
 * allowlist cannot drift from where presigned URLs actually point.
 */
export const S3_WIKI_BUCKETS = {
  global: {
    awsRegion: 'us-west-1',
    dev: 'droid-wiki-dev',
    prod: 'droid-wiki-prod',
  },
  eu: {
    awsRegion: 'eu-central-1',
    dev: 'droid-wiki-eu-dev-686782615134-eu-central-1-an',
    prod: 'droid-wiki-eu-prod-686782615134-eu-central-1-an',
  },
} as const satisfies Record<
  'global' | 'eu',
  { awsRegion: string; dev: string; prod: string }
>;

/**
 * S3 bucket URLs for wiki image and video assets, derived from
 * `S3_WIKI_BUCKETS`. Assets are uploaded under {orgId}/{wikiRunId}/ and served
 * via presigned URLs. The dedicated buckets mean no path-prefix scoping is needed.
 *
 * Exported so that apps rendering or serving wiki content (web, desktop, backend)
 * include these in their CSP — they should NOT be in BASE_CSP_SOURCES.
 */
export const S3_WIKI_ASSET_URLS = Object.values(S3_WIKI_BUCKETS).flatMap(
  ({ awsRegion, dev, prod }) =>
    [dev, prod].map((name) => `https://${name}.s3.${awsRegion}.amazonaws.com/`)
);

/**
 * Factory web app origins used as image asset hosts (e.g. Statsig-driven
 * announcement banner images). App-specific img-src addition for web and
 * desktop CSPs — should NOT be in BASE_CSP_SOURCES.
 */
export const FACTORY_WEB_ASSET_URLS = [
  'https://dev.app.factory.ai',
  'https://app.factory.ai',
];

/**
 * Vercel Blob public stores serving Factory product media (images, GIFs, videos).
 * Public read-only buckets; consumed as img/media sources only.
 */
export const VERCEL_BLOB_ASSET_URLS = [
  'https://d96yqvi6xbyovt0p.public.blob.vercel-storage.com',
  'https://8mlmzngt4mknngxp.public.blob.vercel-storage.com',
];

/**
 * S3 bucket URLs used for browser workspace file uploads via presigned PUT URLs.
 */
export const S3_FILE_TRANSFER_URLS = [
  'https://assembly-file-uploads-dev.s3.us-west-1.amazonaws.com/',
  'https://assembly-file-uploads-prod.s3.us-west-1.amazonaws.com/',
];

/**
 * Factory-hosted backend API origins for every environment and region.
 */
export const FACTORY_API_ORIGINS = [
  'https://dev.api.factory.ai',
  'https://staging.api.factory.ai',
  'https://preprod.api.factory.ai',
  'https://api.factory.ai',
  'https://dev.api.eu.factory.ai',
  'https://staging.api.eu.factory.ai',
  'https://preprod.api.eu.factory.ai',
  'https://api.eu.factory.ai',
];

/**
 * Factory API URLs for all environments, telemetry included.
 */
const FACTORY_API_URLS = [
  ...FACTORY_API_ORIGINS,
  'https://dev.telemetry.factory.ai',
  'https://telemetry.factory.ai',
];

/**
 * IP geolocation API for cookie consent (EU detection).
 */
const IPAPI_URLS = ['https://ipapi.co'];

/**
 * Conjure static-site hosting for published Software Factory workstream
 * dashboards, embedded as an iframe on the workstream page.
 */
const CONJURE_URLS = ['https://*.conjure.factory.ai'];

/**
 * Relay HTTP(S) and WebSocket URLs for computer relay connections.
 */
const RELAY_URLS = [
  'https://relay.factory.ai',
  'https://relay-dev.factory.ai',
  'wss://relay.factory.ai',
  'wss://relay-dev.factory.ai',
  'https://relay.eu.factory.ai',
  'https://relay-dev.eu.factory.ai',
  'wss://relay.eu.factory.ai',
  'wss://relay-dev.eu.factory.ai',
  'http://localhost:8080', // Local relay dev health endpoint (legacy default)
  'ws://localhost:8080', // Local relay dev server (legacy default)
  'http://localhost:18080', // Local relay dev health endpoint (current default)
  'ws://localhost:18080', // Local relay dev server (current default)
];

/**
 * Cloudflared tunnel URLs for local relay development.
 * Only included in development mode.
 */
export const CLOUDFLARED_URLS = [
  'wss://*.trycloudflare.com',
  'https://*.trycloudflare.com',
];

/**
 * OpenTelemetry collector endpoint for local development.
 * Only included in development mode.
 */
export const OTEL_URLS = ['http://localhost:4318'];

/**
 * Factory-controlled Prem API origins. Kept in the shared connect-src base so
 * web, packaged desktop, and desktop's build-time CSP cannot drift.
 */
const FACTORY_PREM_API_URLS = [
  'https://dev.prem.factory.ai',
  'https://dev.prem.eu.factory.ai',
  'https://staging.prem.factory.ai',
  'https://staging.prem.eu.factory.ai',
  'https://preprod.prem.factory.ai',
  'https://preprod.prem.eu.factory.ai',
  'https://prem.factory.ai',
  'https://prem.eu.factory.ai',
];

/**
 * Base CSP sources that are common to all applications.
 * Does NOT include dev-only URLs -- those are added by buildCSPSources(isDev).
 */
export const BASE_CSP_SOURCES = {
  defaultSrc: ["'self'"],
  scriptSrc: [
    "'self'",
    "'unsafe-inline'",
    "'unsafe-eval'", // Required for React DevTools and dynamic code evaluation
    'blob:',
    ...FIREBASE_URLS,
    ...GOOGLE_URLS,
    ...GOOGLE_ANALYTICS_URLS,
    ...GOOGLE_ADS_URLS,
    ...LINKEDIN_URLS,
    ...X_ADS_SCRIPT_URLS,
    ...STRIPE_SCRIPT_URLS,
  ],
  styleSrc: ["'self'", "'unsafe-inline'"],
  imgSrc: [
    "'self'",
    'blob:',
    'data:',
    ...GOOGLE_URLS,
    ...GOOGLE_FAVICON_URLS,
    ...GOOGLE_ANALYTICS_URLS,
    ...GOOGLE_ADS_URLS,
    ...LINKEDIN_URLS,
    ...X_ADS_SCRIPT_URLS,
    ...X_ADS_BEACON_URLS,
    ...WORKOS_CDN_URLS,
    ...STRIPE_IMAGE_URLS,
    ...SCM_AVATAR_URLS,
    // CMEK wiki images are served from the Factory API (the
    // /api/wiki/images route decrypts and streams them) instead of from S3,
    // so the API origins must be allowed as image sources. These are already
    // trusted in connectSrc, so img-src (a strict subset of fetch capability)
    // adds no new reachability.
    ...FACTORY_API_URLS,
  ],
  fontSrc: ["'self'"],
  connectSrc: [
    "'self'",
    'ws://localhost:37643', // Production daemon port
    'ws://localhost:41723', // Dev daemon port
    ...LOCALHOST_URLS,
    ...SENTRY_URLS,
    ...WORKOS_URLS,
    ...FIREBASE_URLS,
    ...E2B_URLS,
    ...FACTORY_API_URLS,
    ...FACTORY_PREM_API_URLS,
    ...GOOGLE_ANALYTICS_URLS,
    ...GOOGLE_ADS_URLS,
    ...LINKEDIN_URLS,
    ...X_ADS_SCRIPT_URLS,
    ...X_ADS_BEACON_URLS,
    ...RELAY_URLS,
    ...IPAPI_URLS,
    ...STRIPE_CONNECT_URLS,
  ],
  frameSrc: [
    "'self'",
    'http://localhost:37643', // Production daemon port (local preview proxy)
    'http://localhost:41723', // Dev daemon port (local preview proxy)
    // Published Software Factory dashboards are embedded through the backend
    // proxy (`/api/v1/software-factory/dashboard/...`), which serves them with
    // its own sandbox CSP, so the API origins must be framable. The localhost
    // entries cover the same proxy on a local backend, which is the API host
    // the app resolves in development.
    ...FACTORY_API_URLS,
    ...LOCALHOST_URLS,
    ...CONJURE_URLS,
    ...GOOGLE_URLS,
    ...FIREBASE_URLS,
    ...STRIPE_FRAME_URLS,
  ],
  mediaSrc: ["'self'", 'blob:', 'data:'],
  objectSrc: ["'none'"],
  baseUri: ["'self'"],
  formAction: ["'self'"],
  frameAncestors: ["'self'"], // Prevent clickjacking
} as const;
