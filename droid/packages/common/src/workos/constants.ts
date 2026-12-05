// WorkOS Client IDs for Factory platform. These are public identifiers (not
// secrets) and are hardcoded so that non-backend entrypoints (CLI, desktop,
// signal, relay, scripts) can seed a valid config without depending on a
// WorkOS-specific env var. Staging/preprod use the production WorkOS client,
// matching dev behavior (FACTORY_ENV=production).
export const DEV_WORKOS_CLIENT_ID = 'client_01HNM7927XNSKCJ4982Z5J3FFZ';
export const PROD_WORKOS_CLIENT_ID = 'client_01HNM792M5G5G1A2THWPXKFMXB';

/**
 * The web relay WorkOS redirects a desktop sign-in to; it opens the desktop
 * app with the callback. Registered as a redirect_uri in WorkOS for each env.
 */
export const DESKTOP_AUTH_CALLBACK_PATH = '/welcome/desktop-callback';
