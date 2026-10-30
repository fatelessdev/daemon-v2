/**
 * Writes a message to stdout with a trailing newline.
 */
export function writeStdout(message: string): void {
  process.stdout.write(`${message}\n`);
}

/**
 * Writes a message to stderr with a trailing newline.
 */
export function writeStderr(message: string): void {
  process.stderr.write(`${message}\n`);
}

/**
 * Extracts a descriptive error message from a 403 response body.
 * Tries to parse JSON with an `error`, `message`, or `detail` (backend
 * `PublicErrorResponse`) field first, then falls back to raw text.
 */
export async function extract403Message(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  if (!text) {
    return 'Access forbidden (403)';
  }
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    if (typeof json.error === 'string') return json.error;
    if (typeof json.message === 'string') return json.message;
    if (typeof json.detail === 'string') return json.detail;
  } catch {
    // Not JSON – use raw text
  }
  return text;
}

/**
 * Returns true when the error message looks like a network-level failure
 * (connection refused / timeout / fetch failure / generic network).
 */
export function isNetworkErrorMessage(message: string): boolean {
  return (
    message.includes('ECONNREFUSED') ||
    message.includes('ETIMEDOUT') ||
    message.includes('fetch failed') ||
    message.includes('network')
  );
}
