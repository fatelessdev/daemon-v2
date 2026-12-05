import { MetaError } from '@factory/logging/errors';

import { FactoryApiUrlError } from './errors';
import { FactoryApiConfig } from './types';

let globalConfig: FactoryApiConfig | null = null;

export function isFactoryApiUrlError(
  error: unknown
): error is FactoryApiUrlError {
  return error instanceof FactoryApiUrlError;
}

function validateConfig(config: FactoryApiConfig): void {
  if (config.baseUrl !== undefined) {
    if (typeof config.baseUrl !== 'string') {
      throw new MetaError(
        'FactoryApiConfig.baseUrl must be a string or undefined',
        {
          url: config.baseUrl,
          type: typeof config.baseUrl,
        }
      );
    }

    if (config.baseUrl === '') {
      throw new FactoryApiUrlError(
        'FactoryApiConfig.baseUrl cannot be empty string. Use undefined for relative URLs.'
      );
    }

    if (config.baseUrl.endsWith('/')) {
      throw new FactoryApiUrlError(
        'FactoryApiConfig.baseUrl must not have trailing slash',
        { url: config.baseUrl }
      );
    }

    if (
      !config.baseUrl.startsWith('http://') &&
      !config.baseUrl.startsWith('https://')
    ) {
      throw new FactoryApiUrlError(
        'FactoryApiConfig.baseUrl must start with http:// or https://',
        { url: config.baseUrl }
      );
    }
  }
}

export function configureFactoryApi(config: FactoryApiConfig): void {
  validateConfig(config);
  globalConfig = Object.freeze({
    ...config,
    ...(config.requestPolicy
      ? { requestPolicy: Object.freeze({ ...config.requestPolicy }) }
      : {}),
  });
}

export function getFactoryApiConfig(): FactoryApiConfig | null {
  return globalConfig;
}
