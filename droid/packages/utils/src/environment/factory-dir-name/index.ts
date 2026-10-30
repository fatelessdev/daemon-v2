import { getBaseEnv } from '@factory/environment/base-env';

/**
 * Directory name for Factory config/data under $HOME.
 *
 * Returns `.factory` for production-tier apps and `.factory-dev` otherwise,
 * based on the base env each app registers via createEnvironment() at
 * startup. Thin accessor over getBaseEnv().factoryDirName -- callers that
 * need other base fields should import getBaseEnv from @factory/environment
 * directly.
 */
export function getFactoryDirName(): string {
  return getBaseEnv().factoryDirName;
}
