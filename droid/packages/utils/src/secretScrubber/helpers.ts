import { isKnownSafeValue } from './isKnownSafeValue';

import type { CredentialLiteral } from './types';

// Strict placeholder patterns that collapse _/- separator variants into single regexes.
// Only clearly non-secret values are matched to avoid false negatives.
const PLACEHOLDER_PATTERNS: RegExp[] = [
  /^change[-_]?me$/i,
  /^placeholder$/i,
  /^placeholder[-_]/i, // PLACEHOLDER_KEY, placeholder-token, etc.
  /^replace[-_]?me$/i,
  /^(?:test|mock|fake|dummy)[-_]/i, // test-api-key, mock_token, fake-secret, etc.
  /^(?:dev|sample)[-_](?:api[-_]?key|secret|token|password)$/i,
  /^(?:e2e[-_])?(?:api[-_]?key|secret|token|password)(?:[-_]value)?[-_](?:for[-_])?(?:tests?|examples?)(?:[-_]\d+)?$/i,
  /^x{8,}$/i,
  /^your[_-]api[_-]key[_-]here$/i,
  /^your[_-]password[_-]here$/i,
  /^your[_-]secret[_-]here$/i,
  /^your[_-]token[_-]here$/i,
  // Stopwords: the credential's own kind used as its value (user:password@, pass:secret@).
  /^(?:password|passwd|pass|pwd|secret|token|example|sample|dummy|fake|redacted)$/i,
  // Default credentials of common services (POSTGRES_PASSWORD=postgres,
  // MYSQL_ROOT_PASSWORD=root): public knowledge, not a leak.
  /^(?:postgres|mysql|mariadb|redis|mongo|root|admin|guest|docker)$/i,
  // AWS documentation credentials (AKIAIOSFODNN7EXAMPLE, ...EXAMPLEKEY).
  /EXAMPLE(?:KEY)?$/,
];

const LEET_SUBSTITUTIONS: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '@': 'a',
  $: 's',
};

export function isPlaceholderValue(str: string): boolean {
  const value = str.trim();
  const unleeted = value.replace(
    /[013457@$]/g,
    (char) => LEET_SUBSTITUTIONS[char] ?? char
  );
  return PLACEHOLDER_PATTERNS.some((re) => re.test(value) || re.test(unleeted));
}

// Template references that get substituted at deploy/run time:
// ${VAR}, $VAR, {{ var }}, ${{ secrets.VAR }}, <var>, %VAR%, {self.token},
// ${expression}, and shell parameter expansions with a default (${VAR:-postgres}).
const TEMPLATED_VALUE_PATTERN =
  /^(?:\$[A-Za-z_]\w*|\$?\{\{.*\}\}|<[^<>]+>|%[A-Za-z_]\w*%|\{[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*\}|\$\{[^}]*\})$/;
const SHELL_PARAMETER_EXPANSION = /^\$\{[A-Za-z_]\w*:?([-=?+])([\s\S]*)\}$/;

export function isTemplatedValue(str: string): boolean {
  const value = str.trim();
  return (
    TEMPLATED_VALUE_PATTERN.test(value) || SHELL_PARAMETER_EXPANSION.test(value)
  );
}

// Word-segmented identifiers like "evals-e2b-api-key", "MY_CONFIG_V2" or
// "org-1/uploads/bundle.json": single-case values split by separators with
// at most one digit are resource names or paths rather than credential
// material, even though a stray digit ("e2b", "v2") plus separators makes
// them look high-entropy to isLikelyRandom.
// At least one separator is required so long unsegmented values (e.g. a
// hex-like token that happens to contain a single digit) stay findings.
export function isWordLikeIdentifier(str: string): boolean {
  if (/[^A-Za-z0-9._/-]/.test(str)) return false;
  if (!/[._/-]/.test(str)) return false;
  const hasMixedCase = /[a-z]/.test(str) && /[A-Z]/.test(str);
  if (hasMixedCase) return false;
  const digitCount = str.match(/[0-9]/g)?.length ?? 0;
  // Slash-separated paths (route53/private-zone) tolerate a few digits:
  // single-case material with slashes is a path, not base64 (mixed case)
  // or hex (no slashes).
  return digitCount <= (str.includes('/') ? 4 : 1);
}

const VALUE_SEGMENT = /[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+/g;
const SEQUENTIAL_DIGITS = '01234567890123456789';
const SHORT_WORDS = new Set([
  'as',
  'at',
  'by',
  'db',
  'do',
  'go',
  'id',
  'if',
  'in',
  'io',
  'is',
  'js',
  'me',
  'my',
  'no',
  'of',
  'ok',
  'on',
  'or',
  'os',
  'to',
  'ts',
  'ui',
  'up',
  'we',
]);

function isWordSegment(segment: string): boolean {
  return (
    segment.length >= 3 &&
    /[aeiou]/i.test(segment) &&
    !/[^aeiouy]{5}/i.test(segment)
  );
}

/**
 * Whether a value is spelled from words, like the identifiers, enum values
 * and routes that code assigns to *Key/*Token names (__sketchV2Route,
 * OAuth2Client, R50K_TOKEN_SPLIT_REGEX). Short letter-digit glue (V2, e2e,
 * S3) and up to two digit runs of at most four digits are allowed; generated
 * credential material almost never splits into mostly pronounceable words.
 */
export function isWordComposed(value: string): boolean {
  if (/^[0-9a-f]{32,}$/i.test(value)) return false;
  const segments = value.match(VALUE_SEGMENT) ?? [];
  const isDigits = (segment: string | undefined) => /^\d/.test(segment ?? '');
  let letters = 0;
  let wordLetters = 0;
  let digitRuns = 0;
  let strays = 0;
  segments.forEach((segment, index) => {
    if (isDigits(segment)) {
      digitRuns += 1;
      if (segment.length > 4 && !SEQUENTIAL_DIGITS.includes(segment)) {
        strays += 2;
      }
      return;
    }
    letters += segment.length;
    if (isWordSegment(segment)) {
      wordLetters += segment.length;
    } else if (
      !SHORT_WORDS.has(segment.toLowerCase()) &&
      !(
        segment.length <= 2 &&
        (isDigits(segments[index - 1]) || isDigits(segments[index + 1]))
      )
    ) {
      strays += 1;
    }
  });
  return wordLetters >= letters * 0.6 && digitRuns <= 2 && strays <= 1;
}

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

// Scratch counts for ASCII text, left all zero between calls.
const asciiCounts = new Uint32Array(128);

function distinctCodeUnits(str: string): number {
  if (!isAscii(str)) return new Set(str.split('')).size;
  let distinct = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (asciiCounts[code] === 0) distinct++;
    asciiCounts[code] = 1;
  }
  for (let i = 0; i < str.length; i++) asciiCounts[str.charCodeAt(i)] = 0;
  return distinct;
}

export function isLikelyRandom(str: string): boolean {
  if (str.length < 10) return false;

  if (isKnownSafeValue(str)) return false;

  // Too few distinct characters to be generated material (nil UUID, 0000-0000).
  const uniqueChars = distinctCodeUnits(str);
  if (uniqueChars <= 3) return false;

  // UUID format (8-4-4-4-12 hex digits with hyphens) is inherently random
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str)
  ) {
    return true;
  }

  const uniqueRatio = uniqueChars / str.length;
  const hasNumbers = /[0-9]/.test(str);
  const hasMixedCase = /[a-z]/.test(str) && /[A-Z]/.test(str);
  const hasSpecialChars = /[+./=~_-]/.test(str);

  if (uniqueRatio > 0.45 && hasNumbers && (hasMixedCase || hasSpecialChars)) {
    return true;
  }

  // Base64-like pattern: must be 32+ chars AND contain numbers to avoid false positives on long function names
  if (/^[A-Za-z0-9+/]{32,}={0,2}$/.test(str) && hasNumbers) {
    return true;
  }

  // Long url-safe tokens (fk-<hex>-<alnum>, ghp_...): the unique-character
  // ratio above shrinks with length over a fixed alphabet, so judge these on
  // character-class mix instead.
  if (/^[A-Za-z0-9_-]{32,}$/.test(str) && hasNumbers && hasMixedCase) {
    return true;
  }

  if (/^[0-9a-f]{32,}$/i.test(str)) {
    return true;
  }

  return false;
}

// An identifier segment that names a credential. Compound single segments
// (apikey, accesstoken, clientsecret, dbpassword, oauthtoken) count; words
// that merely end in a keyword (monkey, turkey, oauth, pubkey) do not.
const CREDENTIAL_KEYWORD =
  /^(?!(?:mon|tur|don|hoc|joc|whis|lac|pub)key$|oauth$)\w*?(?:key|token|secret|passw(?:or)?d|auth(?:ori[sz]ation|entication)?|credentials?)s?$/;
// A segment following the keyword that marks the identifier as metadata
// about a credential (its id, name, location, shape, lifetime) rather than
// the credential itself. Mirrors the gitleaks generic-api-key allowlist.
const METADATA_SUFFIXES = new Set([
  'alias',
  'arn',
  'audience',
  'board',
  'chars',
  'code',
  'count',
  'dir',
  'endpoint',
  'error',
  'expiration',
  'expires',
  'expiry',
  'file',
  'filename',
  'format',
  'frame',
  'hash',
  'hint',
  'id',
  'ids',
  'issuer',
  'kind',
  'label',
  'length',
  'limit',
  'mesh',
  'meshing',
  'method',
  'name',
  'names',
  'pair',
  'path',
  'pattern',
  'placeholder',
  'policy',
  'prefix',
  'press',
  'provider',
  'ref',
  'refs',
  'ring',
  'scheme',
  'scope',
  'scopes',
  'selector',
  'signature',
  'signatures',
  'size',
  'source',
  'spec',
  'status',
  'store',
  'str',
  'string',
  'suffix',
  'ttl',
  'type',
  'uri',
  'uris',
  'url',
  'urls',
  'usage',
  'vault',
  'version',
]);
// A segment preceding "key" that makes it a lookup/structural key, not a
// credential: public_key, primary_key, bucket_key, idempotency_key, ...
const STRUCTURAL_KEY_PREFIXES = new Set([
  'bucket',
  'cache',
  'column',
  'composite',
  'foreign',
  'hot',
  'idempotency',
  'idx',
  'index',
  'natural',
  'object',
  'partition',
  'primary',
  'pub',
  'public',
  'row',
  's3',
  'schema',
  'sequence',
  'shortcut',
  'sort',
  'storage',
  'unique',
]);
// A segment preceding any keyword that marks a reference to a credential
// held elsewhere (Kubernetes existingSecret) or a non-secret token kind.
const REFERENCE_PREFIXES = new Set(['existing', 'csrf', 'xsrf', 'public']);

// Public provider contract fields whose names otherwise look credential-like.
// Keep this list exact so credential identifiers with similar terms still match.
const PUBLIC_CONTRACT_IDENTIFIERS = new Set([
  'anthropic_user_profile_policy_attestation_key',
  'task_key',
]);

function splitIdentifier(identifier: string): string[] {
  return identifier
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s_.$/-]+/)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
}

/**
 * Whether an identifier (variable, property, env var, YAML key) denotes a
 * credential value, as opposed to containing a credential keyword as part of
 * an ordinary word (keyboard, author, tokenizer), a count (promptTokens), or
 * metadata about a credential (api_key_id, secretName, token_expires_at,
 * public_key).
 */
export function isCredentialIdentifier(identifier: string): boolean {
  const segments = splitIdentifier(identifier);
  if (PUBLIC_CONTRACT_IDENTIFIERS.has(segments.join('_'))) return false;
  const keywordIndex = segments.findIndex((s) => CREDENTIAL_KEYWORD.test(s));
  if (keywordIndex < 0) return false;
  const keyword = segments[keywordIndex];
  if (keyword === 'tokens') return false;
  if (segments.slice(keywordIndex + 1).some((s) => METADATA_SUFFIXES.has(s))) {
    return false;
  }
  const previous = segments[keywordIndex - 1];
  if (previous === undefined) return true;
  if (REFERENCE_PREFIXES.has(previous)) return false;
  return !(keyword === 'key' && STRUCTURAL_KEY_PREFIXES.has(previous));
}

// A quoted literal long enough to be material, embedded in a template as a
// hard-coded default (${env.PW ?? '...'}); short ones are separators ('', ', ').
const EMBEDDED_LITERAL = /(["'`])([^"'`]{8,})\1/;
// Base64 padding whose body reads as a shell `NAME=` prefix (dGhl...Q==).
const BASE64_PADDING = /^(?:[A-Za-z_][A-Za-z0-9_]*=)+=/;

// Judge literal material, including shell fallback/alternate values and
// literals embedded in templates, rather than the surrounding assignment or
// template reference.
export function credentialLiteral(
  captured: string
): CredentialLiteral | undefined {
  const value = captured.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=)+(?=[^=])/, '');
  const expansion = SHELL_PARAMETER_EXPANSION.exec(value);
  if (expansion?.[2] !== undefined) {
    return expansion[1] === '?' ? undefined : credentialLiteral(expansion[2]);
  }
  if (isTemplatedValue(value)) {
    const embedded = EMBEDDED_LITERAL.exec(value);
    const literal =
      embedded?.[2] !== undefined && credentialLiteral(embedded[2]);
    return literal ? { ...literal, recovered: true } : undefined;
  }
  if (value === '' || isPlaceholderValue(value) || /^["']?\$\(/.test(value)) {
    return undefined;
  }
  return { value, recovered: BASE64_PADDING.test(value) };
}

// Gitleaks' generic-api-key threshold, in bits per character. Reaching it
// takes at least 12 distinct characters, so chosen passwords and short or
// repetitive values stay below it.
const BLOCKING_ENTROPY = 3.5;

export function isHighEntropy(value: string): boolean {
  let bits = 0;
  if (!isAscii(value)) {
    const chars = [...value];
    const counts = new Map<string, number>();
    for (const char of chars) counts.set(char, (counts.get(char) ?? 0) + 1);
    for (const count of counts.values()) {
      const p = count / chars.length;
      bits -= p * Math.log2(p);
    }
    return bits >= BLOCKING_ENTROPY;
  }
  for (let i = 0; i < value.length; i++) asciiCounts[value.charCodeAt(i)]!++;
  // Each character's term is added at its first occurrence, the order the
  // Map above iterates in, so the sum is identical to the last bit.
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const count = asciiCounts[code]!;
    if (count === 0) continue;
    const p = count / value.length;
    bits -= p * Math.log2(p);
    asciiCounts[code] = 0;
  }
  return bits >= BLOCKING_ENTROPY;
}

// RFC 7617 credentials are base64("user:password"); other text after "Basic"
// is prose ("Basic internationalization support") or an opaque label.
export function basicAuthPassword(
  encoded: string
): CredentialLiteral | undefined {
  let decoded: string;
  try {
    decoded = atob(encoded);
  } catch (error) {
    if (
      error instanceof DOMException &&
      error.name === 'InvalidCharacterError'
    ) {
      return undefined;
    }
    throw error;
  }
  const password = /^\P{Cc}*?:(\P{Cc}+)$/u.exec(decoded)?.[1];
  return password === undefined ? undefined : credentialLiteral(password);
}

// Eight identical characters in a row never occur in generated material but
// fill placeholders in docs (ghp_xxxxxxxx..., xoxb-000000000000-...).
export function hasFillerRun(material: string): boolean {
  return /(\S)\1{7}/.test(material);
}

const FIXTURE_WORDS =
  'synthetic|placeholder|example|sample|dummy|fake|mock|test';
const LEADING_FIXTURE_WORD = new RegExp(
  `^(?:${FIXTURE_WORDS}|${FIXTURE_WORDS.toUpperCase()})`
);
const ALPHANUMERIC = /[\dA-Za-z]/;
const MIN_ASCENDING_RUN = 6;

// Generated base62 material leads with a fixture word a few times in 1e7
// tokens and holds a 6-character ascending run (123456, abcdef) about once
// in 5e7; test fixtures and docs do both routinely. Consecutive code points
// stay within one class because 0-9, A-Z and a-z are each followed by
// punctuation.
export function isPlaceholderMaterial(material: string): boolean {
  if (LEADING_FIXTURE_WORD.test(material)) return true;
  let run = 1;
  for (let i = 1; i < material.length; i++) {
    const ascending =
      ALPHANUMERIC.test(material[i]!) &&
      material.charCodeAt(i) === material.charCodeAt(i - 1) + 1;
    run = ascending ? run + 1 : 1;
    if (run >= MIN_ASCENDING_RUN) return true;
  }
  return false;
}

// Header.payload.signature; the header is base64url JSON so it starts "eyJ".
const JWT_AT_START = /^eyJ[\w=-]+(?:\.[\w=-]*){1,4}/;
// HS256 signatures are 43 base64url characters and every other JWS
// algorithm is longer; anything shorter is a placeholder or a truncation.
const MIN_JWT_SIGNATURE_LENGTH = 32;

// atob rather than Buffer: output scrubbing also runs in the browser.
function decodeJwtSegment(
  segment: string
): Record<string, unknown> | undefined {
  try {
    const json = atob(segment.replace(/-/g, '+').replace(/_/g, '/'));
    const parsed: unknown = JSON.parse(json);
    return parsed !== null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (error instanceof DOMException && error.name === 'InvalidCharacterError')
    ) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Whether the JWT-shaped run starting at `start` cannot be a live
 * credential: it has no real signature (docs write `eyJ...eyJ...signature`,
 * fixtures truncate tokens) or its payload has already expired. Unsigned
 * and expired tokens are rejected by every verifier, so committing them
 * leaks nothing. Anything that is not provably dead is treated as live.
 */
export function deadJwtAt(text: string, start: number): boolean {
  const token = JWT_AT_START.exec(text.slice(start, start + 4096))?.[0];
  if (!token) return false;
  // A bounded inspection is not evidence of a truncated signature.
  if (token.length === 4096 && /[\w=.-]/.test(text[start + 4096] ?? '')) {
    return false;
  }
  const parts = token.split('.');
  while (parts.length > 3 && parts.at(-1) === '') parts.pop();
  if (parts.length === 2) return true;
  if (parts.length !== 3) return false;
  const [, payload, signature] = parts as [string, string, string];
  if (signature.length < MIN_JWT_SIGNATURE_LENGTH) return true;
  const exp = decodeJwtSegment(payload)?.exp;
  return typeof exp === 'number' && exp * 1000 < Date.now();
}
