/**
 * How a request to a customer deployment is sent. The deployment's origin is
 * the trust boundary: a redirect off it fails instead of being followed with
 * the credentials and body, and no ambient credentials ride along.
 */
export const CUSTOMER_DEPLOYMENT_REQUEST_POLICY = {
  redirect: 'error',
  credentials: 'omit',
} as const satisfies Pick<RequestInit, 'redirect' | 'credentials'>;
