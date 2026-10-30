import { MetaError } from '@factory/logging/errors';

import { applyAgentEnvironmentOverrides } from '@/runtime/agent/AgentRuntimeScope';

const MCP_ENV_REFERENCE_PATTERN =
  /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/**
 * Resolves `${NAME}` and `${NAME:-default}` references in one MCP credential
 * value at connection time.
 *
 * Use for credential-bearing MCP configuration fields that should remain
 * placeholder-based in persisted settings.
 */
export function resolveMcpSecretReference({
  serverName,
  value,
  environment = applyAgentEnvironmentOverrides(process.env),
}: {
  serverName: string;
  value: string;
  environment?: Readonly<Record<string, string | undefined>>;
}): string {
  return value.replace(
    MCP_ENV_REFERENCE_PATTERN,
    (_reference, variableName: string, defaultValue: string | undefined) => {
      const rawValue = environment[variableName];
      // POSIX `:-` falls back when the variable is unset or empty; a plain
      // `${NAME}` reference keeps a set-but-empty value as is.
      const resolvedValue =
        rawValue === undefined ||
        (rawValue === '' && defaultValue !== undefined)
          ? defaultValue
          : rawValue;
      if (resolvedValue === undefined) {
        throw new MetaError(
          `MCP server credential references an unset environment variable "${variableName}"`,
          { name: serverName, envVar: variableName }
        );
      }
      return resolvedValue;
    }
  );
}

/**
 * Resolves `${NAME}` references in an MCP credential record at connection time.
 *
 * Use for configured headers or stdio environment overrides immediately before
 * initializing their transport.
 */
export function resolveMcpSecretReferences({
  serverName,
  values,
  environment = applyAgentEnvironmentOverrides(process.env),
}: {
  serverName: string;
  values: Record<string, string> | undefined;
  environment?: Readonly<Record<string, string | undefined>>;
}): Record<string, string> | undefined {
  if (!values) {
    return undefined;
  }

  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      resolveMcpSecretReference({ serverName, value, environment }),
    ])
  );
}
