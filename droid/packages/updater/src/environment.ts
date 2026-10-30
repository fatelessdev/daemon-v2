const FACTORY_DROID_BINARY_ENV_KEY = 'FACTORY_DROID_BINARY' as const;

export function isBaselineBuild(): boolean {
  return process.env.IS_BASELINE === 'true';
}

export function getRestartChildEnvironment(): NodeJS.ProcessEnv {
  const childEnv = { ...process.env };
  delete childEnv[FACTORY_DROID_BINARY_ENV_KEY];
  return childEnv;
}

export function getFactoryDroidBinaryOverride(): string | undefined {
  return process.env[FACTORY_DROID_BINARY_ENV_KEY];
}

export function setFactoryDroidBinaryOverride(binaryPath: string): void {
  process.env[FACTORY_DROID_BINARY_ENV_KEY] = binaryPath;
}
