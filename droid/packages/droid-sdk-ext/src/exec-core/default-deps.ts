import type { ExecCoreDeps } from './types.js';

function getRuntimeEnvironment(): Record<string, string | undefined> {
  return (
    (
      globalThis as {
        process?: { env?: Record<string, string | undefined> };
      }
    ).process?.env ?? {}
  );
}

export const defaultExecCoreDeps: ExecCoreDeps = {
  logger: {
    info() {},
    warn() {},
    exception() {},
  },
  metrics: {
    addToCounter() {},
    recordDuration() {},
  },
  tracing: {
    getCurrentContext() {
      return undefined;
    },
    injectContext() {},
  },
  commandResolver: {
    resolveDroidCommand(isDevelopment) {
      return {
        execPath: isDevelopment ? 'droid-dev' : 'droid',
        prefixArgs: [],
      };
    },
  },
  factoryPathResolver: {
    getFactoryHome() {
      const env = getRuntimeEnvironment();
      return env.FACTORY_HOME_OVERRIDE ?? env.HOME ?? env.USERPROFILE ?? '';
    },
    getFactoryDirName() {
      return '.factory';
    },
  },
  environmentResolver: {
    resolveTransportLogEnvValue() {
      return getRuntimeEnvironment().FACTORY_DROID_SDK_TRANSPORT_LOG;
    },
    sanitizeSpawnEnv(env) {
      return env;
    },
    buildRuntimeSettingsAuthorityEnv() {
      return {};
    },
  },
};
