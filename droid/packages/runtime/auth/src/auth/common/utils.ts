/**
 * Shared utilities for authentication.
 */

import { createHash } from 'node:crypto';

import { logWarn } from '@factory/logging';

/**
 * Non-secret identity of a credential (sha256 hex). Prefix comparison is not
 * an option: JWTs share their base64 header, so the first N characters are
 * identical for every token from one issuer.
 */
export function hashCredential(credential: string): string {
  return createHash('sha256').update(credential).digest('hex');
}

/**
 * Decode the expiry timestamp from a JWT access token.
 * Returns null if the token is invalid/unparseable or carries no exp claim.
 *
 * @param accessToken JWT access token
 */
export function getTokenExpiration(accessToken: string): Date | null {
  try {
    const parts = accessToken.split('.');
    const [, encodedPayload] = parts;
    if (parts.length !== 3 || encodedPayload === undefined) {
      return null;
    }

    const payload: unknown = JSON.parse(
      Buffer.from(encodedPayload, 'base64').toString()
    );
    if (
      typeof payload !== 'object' ||
      payload === null ||
      !('exp' in payload) ||
      typeof payload.exp !== 'number'
    ) {
      return null;
    }

    // exp is in seconds, Date is in milliseconds
    return new Date(payload.exp * 1000);
  } catch (error) {
    logWarn('Failed to parse token expiry, treating as expired', { error });
    return null;
  }
}

/**
 * Check if a JWT access token is expired.
 * Returns true if expired or if the token is invalid/unparseable.
 *
 * @param accessToken JWT access token
 * @param bufferSeconds Seconds before expiry to consider expired (default: 60)
 */
export function isTokenExpired(
  accessToken: string,
  bufferSeconds: number = 60
): boolean {
  const expiresAt = getTokenExpiration(accessToken);
  if (!expiresAt) {
    return true;
  }
  return Date.now() >= expiresAt.getTime() - bufferSeconds * 1000;
}
