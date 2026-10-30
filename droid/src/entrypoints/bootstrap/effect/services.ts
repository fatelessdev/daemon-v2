import * as Context from 'effect/Context';

import type {
  AuthService,
  BootstrapHostService,
  EnvService,
  FactoryApiService,
  FeatureFlagsService,
  HostIdentityService,
  I18nService,
  LoggingService,
} from '@/entrypoints/bootstrap/effect/types';
import type { BootstrapLightweightOptions } from '@/entrypoints/bootstrap/types';

// Each service key carries a distinct identifier type so two services with the
// same shape (the void barriers) cannot satisfy each other's requirement. The
// string key is the runtime identity, so it must stay unique as well.

/**
 * Every process-wide side effect the bootstrap graph performs. The graph
 * layers only order and combine these operations, so a test can provide a
 * fake host instead of patching modules.
 */
export const BootstrapHost = Context.Service<
  'Bootstrap/Host',
  BootstrapHostService
>('Bootstrap/Host');

export const BootstrapOptions = Context.Service<
  'Bootstrap/Options',
  BootstrapLightweightOptions
>('Bootstrap/Options');

export const Env = Context.Service<'Bootstrap/Env', EnvService>(
  'Bootstrap/Env'
);

export const Logging = Context.Service<'Bootstrap/Logging', LoggingService>(
  'Bootstrap/Logging'
);

export const FactoryApi = Context.Service<
  'Bootstrap/FactoryApi',
  FactoryApiService
>('Bootstrap/FactoryApi');

/**
 * Barrier: configures the credentials storage singleton, which the auth
 * package keeps internal. Its contents are read through Auth. Stays in the
 * graph under skipAuth because those commands run their own auth checks.
 */
export const Credentials = Context.Service<'Bootstrap/Credentials', void>(
  'Bootstrap/Credentials'
);

export const I18n = Context.Service<'Bootstrap/I18n', I18nService>(
  'Bootstrap/I18n'
);

/**
 * Barrier: system certificates patch TLS process-wide, so there is nothing to
 * provide. Anything that makes an HTTPS call must depend on it.
 */
export const Certs = Context.Service<'Bootstrap/Certs', void>(
  'Bootstrap/Certs'
);

export const Auth = Context.Service<'Bootstrap/Auth', AuthService>(
  'Bootstrap/Auth'
);

export const HostIdentity = Context.Service<
  'Bootstrap/HostIdentity',
  HostIdentityService
>('Bootstrap/HostIdentity');

/**
 * Barrier: the principal and org-settings identity providers are registered.
 * Registration installs callbacks and makes no network call, so it stays in
 * the graph under skipAuth. Flags and the managed-settings cache are keyed
 * by the principal, so anything that fetches them must depend on it.
 */
export const OrgIdentity = Context.Service<'Bootstrap/OrgIdentity', void>(
  'Bootstrap/OrgIdentity'
);

export const FeatureFlags = Context.Service<
  'Bootstrap/FeatureFlags',
  FeatureFlagsService
>('Bootstrap/FeatureFlags');
