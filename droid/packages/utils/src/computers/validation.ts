import {
  EnvironmentVariableKeySchema,
  RESERVED_COMPUTER_ENVIRONMENT_KEYS,
} from '@factory/common/api/v0/computers';
import { COMPUTER_DESKTOP_MAX_CLIPBOARD_TEXT_LENGTH } from '@factory/common/computerDesktop';

// Lowercase alphanumeric + hyphens, starts with letter, max 63 chars
const COMPUTER_NAME_REGEX = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

const DEFAULT_COMPUTER_NAME = 'my-computer';

export function isValidEnvKey(key: string): boolean {
  return (
    EnvironmentVariableKeySchema.safeParse(key).success &&
    !RESERVED_COMPUTER_ENVIRONMENT_KEYS.includes(key)
  );
}

/** True when `port` is an integer in the valid TCP range (1-65535). */
export function isValidLocalhostPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/* A port alone, after an optional colon, or a loopback address with its
   port, as copied from a terminal or the address bar. A path, query or
   fragment may follow the port, each from its own first character. */
const TYPED_LOCALHOST_PORT_PATTERN =
  /^(?::?(\d{1,5})|(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{1,5})(?:[/?#]\S*)?)$/i;

/**
 * The port someone typed or pasted to name a localhost port: `3000`,
 * `:3000`, or a loopback address such as `localhost:3000`,
 * `http://127.0.0.1:3000/`, `http://localhost:3000?tab=1` or `[::1]:3000`.
 * Undefined for anything else, and for a port outside 1-65535.
 */
export function parseTypedLocalhostPort(text: string): number | undefined {
  const match = TYPED_LOCALHOST_PORT_PATTERN.exec(text.trim());
  if (!match) return undefined;
  const port = Number(match[1] ?? match[2]);
  return isValidLocalhostPort(port) ? port : undefined;
}

// The default ports of services no browser can talk to: remote shells, mail,
// directories, databases, caches and message brokers, and 5901, where a
// computer's own VNC server listens. Its noVNC page, on another port, is a
// web page.
const NON_WEB_PORTS: ReadonlySet<number> = new Set([
  21, 22, 23, 25, 53, 110, 111, 143, 389, 465, 587, 636, 993, 995, 1433, 1521,
  1883, 2049, 2181, 3306, 4222, 5432, 5672, 5901, 6379, 6432, 9042, 9092, 11211,
  27017, 33060,
]);
const NON_WEB_PROCESS_NAMES: ReadonlySet<string> = new Set([
  'mariadbd',
  'memcached',
  'mongod',
  'mysqld',
  'postgres',
  'redis-server',
  'rpcbind',
  'sshd',
  'xtigervnc',
  'xvnc',
]);

/**
 * Whether a localhost port is worth opening in a browser. False for a port
 * that is the default of a database, cache, broker, mail server, remote
 * shell or VNC server, and for one whose listening program, when known, is
 * such a server.
 * Any other port may serve a page: only connecting to it could say.
 */
export function isLikelyWebPort(port: number, processName?: string): boolean {
  const name = processName?.trim().toLowerCase();
  return (
    !NON_WEB_PORTS.has(port) &&
    (name === undefined || !NON_WEB_PROCESS_NAMES.has(name))
  );
}

/**
 * Whether `text` is clipboard text to sync between this device and a
 * computer's desktop, in either direction: a non-empty string within the
 * length cap. An empty clipboard is nothing to sync, not an instruction to
 * clear the other side's clipboard.
 */
export function isComputerDesktopClipboardText(text: unknown): text is string {
  return (
    typeof text === 'string' &&
    text.length > 0 &&
    text.length <= COMPUTER_DESKTOP_MAX_CLIPBOARD_TEXT_LENGTH
  );
}

export function validateComputerName(name: string): string | null {
  if (!name) return 'Name is required';
  if (name.length > 63) return 'Name must be 63 characters or less';
  if (!COMPUTER_NAME_REGEX.test(name)) {
    return 'Name must start with a lowercase letter and contain only lowercase letters, numbers, and hyphens';
  }
  return null;
}

/**
 * Normalizes a raw string (e.g. OS hostname) into a valid computer name.
 * Strips common suffixes like `.local`, lowercases, replaces invalid
 * characters with hyphens, and truncates to 63 characters.
 */
/**
 * Given a desired base name and the list of names already in use by the
 * current user, returns the smallest-suffixed variant that is free.
 *
 *   pickAvailableComputerName("laptop", ["laptop"])                  -> "laptop-2"
 *   pickAvailableComputerName("laptop", ["laptop", "laptop-2"])      -> "laptop-3"
 *   pickAvailableComputerName("laptop", ["laptop-3"])                -> "laptop"
 *   pickAvailableComputerName("laptop", [])                          -> "laptop"
 *
 * `base` must already be a valid / normalized computer name; `taken`
 * comparisons are case-insensitive since the name regex is lowercase.
 * The returned string is still capped at 63 chars — if appending a
 * suffix would overflow, the base is trimmed to make room.
 */
export function pickAvailableComputerName(
  base: string,
  taken: Iterable<string>
): string {
  const takenSet = new Set<string>();
  for (const name of taken) takenSet.add(name.toLowerCase());

  if (!takenSet.has(base.toLowerCase())) return base;

  // Escape regex metacharacters in base before building the pattern.
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${escaped}-(\\d+)$`, 'i');
  const usedSuffixes = new Set<number>();
  for (const name of takenSet) {
    const match = pattern.exec(name);
    if (match) usedSuffixes.add(Number(match[1]));
  }

  let n = 2;
  while (usedSuffixes.has(n)) n++;
  const suffix = `-${n}`;
  if (base.length + suffix.length <= 63) return `${base}${suffix}`;
  return `${base.slice(0, 63 - suffix.length)}${suffix}`;
}

/**
 * Input-time sanitizer for computer-name text fields. Keeps only valid
 * character classes, lowercases input, strips invalid leading characters,
 * and caps the result to the backend's max length.
 *
 * Intentionally leaves trailing hyphens alone while typing so users can
 * enter names like `my-computer`; `validateComputerName` blocks submit
 * until the final character is alphanumeric.
 */
export function sanitizeComputerNameInput(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .replace(/^[^a-z]+/, '')
    .slice(0, 63);
}

/** Like `normalizeComputerName`, but null when `raw` (e.g. an IP) yields no valid name. */
export function tryNormalizeComputerName(raw: string): string | null {
  const normalized = raw
    .toLowerCase()
    .replace(/\.local$/, '')
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+/g, '-')
    .slice(0, 63)
    .replace(/-+$/, '');

  return validateComputerName(normalized) === null ? normalized : null;
}

export function normalizeComputerName(raw: string): string {
  return tryNormalizeComputerName(raw) ?? DEFAULT_COMPUTER_NAME;
}

/**
 * Computer name for a Template launch: a DNS-safe slug of the template name
 * plus a short random suffix, so the name says which template it came from.
 * Mint it once per launch: recovering a create whose response was lost looks
 * the computer up by this name.
 */
export function buildTemplateComputerName(templateName: string): string {
  const normalized = templateName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-');
  const base = /^[a-z]/.test(normalized)
    ? normalized
    : `template-${normalized}`;
  const suffix = crypto.randomUUID().slice(0, 8);
  const maxBaseLength = 63 - suffix.length - 1;
  const trimmedBase = (base || 'template')
    .slice(0, maxBaseLength)
    .replace(/-+$/g, '');
  return `${trimmedBase || 'template'}-${suffix}`;
}
