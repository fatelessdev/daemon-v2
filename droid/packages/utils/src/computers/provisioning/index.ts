export { isStepOptional } from '@factory/droid-sdk-core/computers';

/** Serializes managed environment assignments without shell expansion. */
export function buildEnvFileContent(envVars: Record<string, string>): string {
  return `${Object.entries(envVars)
    .map(
      ([key, value]) =>
        `${key}="${value
          .replace(/\\/g, '\\\\')
          .replace(/"/g, '\\"')
          .replace(/\$/g, '\\$')
          .replace(/`/g, '\\`')
          .replace(/\n/g, '\\n')}"`
    )
    .join('\n')}\n`;
}

/** Parses managed assignments as data. Never executes their contents. */
export function parseEnvFileContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of content.split('\n')) {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)="(.*)"$/);
    const key = match?.[1];
    const value = match?.[2];
    if (key !== undefined && value !== undefined) {
      Object.defineProperty(result, key, {
        value: value.replace(/\\([\\`$"n])/g, (_, escaped: string) =>
          escaped === 'n' ? '\n' : escaped
        ),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return result;
}

/** Removes shell metacharacters from managed credential configuration values. */
export function sanitize(str: string): string {
  return str.replace(/["'`$\\;\n\r]/g, '').trim();
}
