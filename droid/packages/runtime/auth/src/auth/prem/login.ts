import { setTimeout as wait } from 'node:timers/promises';

import {
  ResponseError,
  ResponseError400BadRequest,
  ResponseError409Conflict,
} from '@factory/logging/errors';

import { parseJsonResponse } from '../common/parse-response';
import {
  authRequest,
  exchangePremIdentityToken,
  fetchPremAuthConfig,
} from './client';
import {
  assertPremNetworkEnabled,
  canonicalizePremOrigin,
  validatePremIdpUrl,
} from './config';
import {
  PremDeviceResponseSchema,
  PremDeviceTokenResponseSchema,
} from './schemas';

import type { PremCredentialStore } from './storage';
import type {
  PremAuthTargetConfig,
  PremDeviceAuthorization,
  PremLoginCandidate,
} from './types';
import type { z } from 'zod';

async function requestIdp(
  config: PremAuthTargetConfig,
  input: { endpoint: string; body: URLSearchParams; signal?: AbortSignal }
): Promise<Response> {
  const endpoint = validatePremIdpUrl(input.endpoint, config);
  return await authRequest(config, endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: input.body,
    signal: input.signal,
  });
}

/**
 * Run RFC 8628 without writing live credentials or deployment selection.
 * The host decides whether to publish the candidate; abandoned sessions expire.
 */
export async function startPremDeviceAuthorization(
  store: PremCredentialStore,
  input: { config: PremAuthTargetConfig; signal?: AbortSignal }
): Promise<PremDeviceAuthorization> {
  const config = Object.freeze({
    ...input.config,
    origin: canonicalizePremOrigin(input.config.origin),
  });
  assertPremNetworkEnabled(config);
  if (config.origin !== store.origin)
    throw new ResponseError400BadRequest(
      'The Prem login store belongs to another deployment.'
    );
  const cancellation = input.signal;
  const { revision: expectedRevision } = await store.load();
  const discovery = await fetchPremAuthConfig(config, cancellation);
  const response = await requestIdp(config, {
    endpoint: discovery.deviceAuthorizationEndpoint,
    body: new URLSearchParams({
      client_id: discovery.clientId,
      scope: discovery.scopes.join(' '),
    }),
    signal: cancellation,
  });
  const text = await response.text();
  // The identity provider's answer stays out of every error here, as in
  // `premRequest`: a log merges an error's metadata.
  if (!response.ok)
    throw new ResponseError(
      'The identity provider rejected device authorization.',
      response.status,
      { statusCode: response.status }
    );
  const authorization = parseJsonResponse(
    text,
    PremDeviceResponseSchema,
    'device authorization response',
    502
  );
  validatePremIdpUrl(authorization.verification_uri, config);
  if (authorization.verification_uri_complete)
    validatePremIdpUrl(authorization.verification_uri_complete, config);
  const expiry = AbortSignal.timeout(authorization.expires_in * 1000);
  const signal = cancellation
    ? AbortSignal.any([cancellation, expiry])
    : expiry;
  let started = false;

  return {
    userCode: authorization.user_code,
    verificationUri: authorization.verification_uri,
    verificationUriComplete: authorization.verification_uri_complete,
    complete: async () => {
      if (started)
        throw new ResponseError409Conflict(
          'This Prem login attempt has already completed or started.'
        );
      started = true;
      let intervalSeconds = authorization.interval ?? 5;
      for (;;) {
        await wait(intervalSeconds * 1000, undefined, { signal });
        const tokenResponse = await requestIdp(config, {
          endpoint: discovery.tokenEndpoint,
          body: new URLSearchParams({
            client_id: discovery.clientId,
            device_code: authorization.device_code,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          }),
          signal,
        });
        const tokenText = await tokenResponse.text();
        // RFC 8628 polling states use 400; other HTTP failures need not be JSON.
        if (!tokenResponse.ok && tokenResponse.status !== 400) {
          throw new ResponseError(
            'The identity provider token request failed.',
            tokenResponse.status,
            { statusCode: tokenResponse.status }
          );
        }
        let tokens: z.infer<typeof PremDeviceTokenResponseSchema>;
        try {
          tokens = parseJsonResponse(
            tokenText,
            PremDeviceTokenResponseSchema,
            'device token response',
            tokenResponse.ok ? 502 : tokenResponse.status
          );
        } catch (error) {
          if (tokenResponse.ok || !(error instanceof ResponseError))
            throw error;
          throw new ResponseError(
            'The identity provider token request failed.',
            tokenResponse.status,
            { cause: error }
          );
        }
        if (tokens.error === 'authorization_pending') continue;
        if (tokens.error === 'slow_down') {
          intervalSeconds += 5;
          continue;
        }
        if (!tokenResponse.ok || tokens.error || !tokens.id_token) {
          throw new ResponseError(
            'Device authorization failed or expired.',
            tokenResponse.ok ? 502 : tokenResponse.status,
            { statusCode: tokenResponse.status }
          );
        }
        signal.throwIfAborted();
        const candidate: PremLoginCandidate = {
          credentials: await exchangePremIdentityToken(config, {
            idToken: tokens.id_token,
            signal,
          }),
          expectedRevision,
        };
        signal.throwIfAborted();
        return candidate;
      }
    },
  };
}
