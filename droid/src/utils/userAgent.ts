/**
 * User Agent utility for factory-cli
 * Provides a consistent user-agent string for all outgoing LLM requests
 */

// Import version from package.json
// We use a relative path with ../.. to go up from src/utils to the package root
import packageJson from '../../package.json';

/**
 * Returns the user-agent string for factory-cli
 * Format: factory-cli/<version>
 * Example: factory-cli/0.19.1
 */
export function getUserAgent(): string {
  return `factory-cli/${packageJson.version}`;
}
