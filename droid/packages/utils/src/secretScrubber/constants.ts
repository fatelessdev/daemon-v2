/**
 * Shared secret detection patterns.
 *
 * Patterns are stored as strings and converted to RegExp at runtime.
 * Some recognizable prefixes are split so they don't trigger false positives
 * when scanning this file.
 *
 * Named groups are contracts with the matcher (see matchSecrets.ts):
 * `value` is the credential material and is gated on its shape, `name` is
 * the identifier it is assigned to and is gated on whether it denotes a
 * credential, and `user`/`pass`/`host` are URL credential parts.
 *
 * Provider formats, private keys and JWTs always block git operations; context
 * rules (assignments, URLs, headers, env files) are `entropyGated`.
 */

import { GITHUB_TOKEN_PATTERN } from '@factory/common/integrations';

import type { CompiledSecretPattern, SecretPatternDef } from './types';

// Short generic prefixes (hf_, fc-, npm_) also start ordinary identifiers and
// words (self.hf_model, rfc-...); a token starts at a value boundary.
const TOKEN_START = '(?<![\\w.$-])';

// eslint-disable-next-line factory/constants-file-organization -- PLT-76: migrated from file-level disable
function privateKeyPattern(id: string, label: string): SecretPatternDef {
  const prefix = label ? `${label} ` : '';
  return {
    id,
    pattern: `-{5}BEGIN ${prefix}PRIVATE KEY-{5}(?:$|[^-]{63,}-{5}END)`,
  };
}

// Keyword-bearing word of an identifier that credential-shaped values get
// assigned to. The matcher extends it leftward to the full identifier
// (config.apiKey, --set-secrets) before judging it. The word is taken whole
// from its start once the (atomic) lookahead finds a keyword in it, so each
// word is scanned once; starting at every keyword instead rescans a long run
// of them (secretkeysecretkey...) to its end per keyword.
const SECRET_IDENTIFIER = [
  '(?<name>(?<!\\w)(?=\\w*?(?:key|token|secret|pass',
  'w(?:or)?d|apikey|api_',
  'key|auth|credentials))\\w*)',
];

// Capture complete template references, including whitespace in error text,
// Helm and GitHub Actions expressions, before falling back to a literal value.
// The bound keeps a run of unclosed openers from each scanning to the line end.
const TEMPLATE_VALUE =
  '\\$?\\{\\{[^\\r\\n]{0,256}?\\}\\}|\\$\\{[^\\r\\n}]{0,256}\\}';

// Store patterns as split strings to avoid self-matching when scanning this file
const SECRET_PATTERNS: SecretPatternDef[] = [
  // Factory API keys - split to prevent self-matching
  { id: 'factory-api-key', pattern: ['fk-', '(?<value>[A-Za-z0-9_-]{20,})'] },

  // URL with embedded credentials. Excludes query param chars (?=#) to avoid
  // false positives on URLs like fonts.googleapis.com/css2?family=Inter:ital@0
  // Password bound is generous (up to 200) so long tokens (e.g. the git proxy
  // HMAC "<exp>.<sig>" credential) are still redacted. The scheme starts at a
  // letter run's first letter, the leftmost start a match could take anyway;
  // without that anchor every letter of a long run restarts a scan to its end.
  {
    id: 'url-credentials',
    entropyGated: true,
    pattern:
      '(?<![A-Za-z])[A-Za-z]+:\\/\\/(?<user>[^\\s:/@?#]{3,50}):(?<pass>\\$\\{[^\\r\\n}]*\\}|[^\\s:/@?#]{3,200})@(?<host>[^\\s/?#"\'`]+)',
  },

  // JWT/JWE tokens - split to prevent self-matching
  {
    id: 'jwt',
    pattern: ['\\b', 'eyJ', '[\\dA-Za-z=_-]+(?:\\.[\\dA-Za-z=_-]{3,}){1,4}'],
  },

  {
    id: 'github-token',
    pattern: GITHUB_TOKEN_PATTERN,
  },

  // GitLab tokens
  { id: 'gitlab-token', pattern: ['glpat-', '[\\dA-Za-z_=-]{20,22}'] },

  // Stripe API keys
  { id: 'stripe-key', pattern: ['[rs]k_', 'live_[\\dA-Za-z]{24,247}'] },

  // Square OAuth credentials. The access-token prefix needs a left boundary:
  // "EAAA" occurs constantly inside base64 payloads (e.g. PNG data URIs).
  { id: 'square-oauth-id', pattern: ['sq0i[a-z]{2}-', '[\\dA-Za-z_-]{22,43}'] },
  {
    id: 'square-oauth-secret',
    pattern: ['sq0c[a-z]{2}-', '[\\dA-Za-z_-]{40,50}'],
  },
  {
    id: 'square-access-token',
    pattern: ['(?<![A-Za-z0-9+/=])EAAA', '[\\dA-Za-z+=-]{60}'],
  },

  // Azure Storage account keys
  { id: 'azure-storage-key', pattern: ['Account', 'Key=[\\d+/=A-Za-z]{88}'] },

  // Google Cloud API keys - split to avoid self-matching
  { id: 'gcp-api-key', pattern: ['AIza', 'Sy[\\dA-Za-z_-]{33}'] },

  // npm tokens
  { id: 'npm-token', pattern: [TOKEN_START, 'npm_', '[\\dA-Za-z]{36}'] },
  {
    id: 'npm-auth-token',
    // Bounded, and started once per slash run, so the slashes of a long line
    // do not each scan to its end.
    pattern: ['(?<!\\/)\\/\\/.{1,256}\\/:_auth', 'Token=[\\dA-Za-z_-]+'],
  },

  // Slack tokens and webhooks
  { id: 'slack-token', pattern: ['xox[aboprs]-', '(?:\\d+-)+[\\da-z]+'] },
  {
    id: 'slack-webhook',
    pattern: [
      'https:\\/\\/hooks\\.slack\\.com\\/services\\/',
      'T[\\dA-Za-z_]+\\/B[\\dA-Za-z_]+\\/[\\dA-Za-z_]+',
    ],
  },

  // SendGrid API keys
  {
    id: 'sendgrid-key',
    pattern: ['SG\\.', '[\\dA-Za-z_-]{22}\\.[\\dA-Za-z_-]{43}'],
  },

  // Twilio API keys; AC-prefixed account SIDs are public identifiers.
  { id: 'twilio-key', pattern: ['\\bSK', '[\\da-z]{32}\\b'] },

  // Mailchimp API keys
  { id: 'mailchimp-key', pattern: ['[\\da-f]{32}-', 'us\\d{1,2}'] },

  // Intra42 API keys
  { id: 'intra42-key', pattern: ['s-s4t2', '(?:af|ud)-[\\da-f]{64}'] },

  // PuTTY user key file
  { id: 'putty-key-file', pattern: ['PuTTY-User-', 'Key-File-2'] },

  // Age secret key
  { id: 'age-secret-key', pattern: ['AGE-SECRET-', 'KEY-1[\\dA-Z]{58}'] },

  // Private key files - split BEGIN/END markers
  privateKeyPattern('private-key-dsa', 'DSA'),
  privateKeyPattern('private-key-ec', 'EC'),
  privateKeyPattern('private-key-openssh', 'OPENSSH'),
  {
    id: 'private-key-pgp',
    pattern: ['-{5}BEGIN ', 'PGP PRIVATE KEY BLOCK-{5}(?:$|[^-]{63,}-{5}END)'],
  },
  privateKeyPattern('private-key', ''),
  privateKeyPattern('private-key-rsa', 'RSA'),
  privateKeyPattern('private-key-ssh2', 'SSH2 ENCRYPTED'),

  // Random strings assigned to variables with names indicating secrets.
  // Requires an actual assignment operator so imports don't match. The
  // matcher judges both the identifier (`name`) and the value shape.
  {
    id: 'generic-assignment',
    entropyGated: true,
    pattern: [
      ...SECRET_IDENTIFIER,
      `["'\`]?]?\\s*(?:[:=]|:=|=>|<-)\\s*["'\`]?(?<value>${TEMPLATE_VALUE}|[\\w+./=~-]{10,80})["'\`]?`,
    ],
    caseInsensitive: true,
  },

  // Docker ENV instructions with secret-like names. Anchored to the start of
  // a line, where Dockerfile instructions live; "env key" mid-prose is not one.
  {
    id: 'docker-env',
    entropyGated: true,
    pattern: [
      '(?<![^\\n])[ \\t]*ENV\\s+[\\w$-]*?',
      ...SECRET_IDENTIFIER,
      `\\s+(?<value>${TEMPLATE_VALUE}|[\\S]+)`,
    ],
    caseInsensitive: true,
    alwaysScrubCapture: true,
  },

  // AWS configure commands with access keys
  {
    id: 'aws-configure-access-key',
    entropyGated: true,
    pattern: [
      'aws\\s+configure\\s+set\\s+aws_access_',
      'key_id\\s+(?<value>[A-Za-z0-9]{16,24})',
    ],
    caseInsensitive: true,
    alwaysScrubCapture: true,
  },

  // AWS configure commands with secret keys
  {
    id: 'aws-configure-secret-key',
    entropyGated: true,
    pattern: [
      'aws\\s+configure\\s+set\\s+aws_secret_access_',
      'key\\s+(?<value>[\\w+/=]{32,64})',
    ],
    caseInsensitive: true,
    alwaysScrubCapture: true,
  },

  // OpenAI project keys (sk-proj-...)
  { id: 'openai-project-key', pattern: ['sk-proj-', '[\\dA-Za-z_-]{20,200}'] },

  // OpenAI org/session keys (sk-...). Left boundary keeps "task-", "desk-",
  // "risk-" followed by an identifier from matching.
  { id: 'openai-key', pattern: ['(?<![A-Za-z0-9])sk-[A-Za-z0-9]', '{32,100}'] },

  // OpenRouter API keys (sk-or-v1-...)
  { id: 'openrouter-key', pattern: ['sk-or-v1-', '[\\da-f]{32,128}'] },

  // Anthropic keys (sk-ant-...)
  { id: 'anthropic-key', pattern: ['sk-ant-', '[\\dA-Za-z_-]{20,200}'] },

  // Notion integration tokens (ntn_...)
  { id: 'notion-token', pattern: [TOKEN_START, 'ntn_', '[\\dA-Za-z]{32,100}'] },

  // HuggingFace tokens (hf_...)
  {
    id: 'huggingface-token',
    pattern: [TOKEN_START, 'hf_', '[\\dA-Za-z]{20,100}'],
  },

  // Perplexity API keys (pplx-...)
  {
    id: 'perplexity-key',
    pattern: [TOKEN_START, 'pplx-', '[\\dA-Za-z]{32,100}'],
  },

  // Base64-encoded Basic Auth headers
  {
    id: 'basic-auth-header',
    entropyGated: true,
    pattern:
      '(?:Basic|BASIC)\\s+(?<value>(?:[A-Za-z0-9+/]{4}){3,}(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==))',
    alwaysScrubCapture: true,
  },

  // Short database passwords in env-file syntax (NAME=value; the generic
  // pattern needs 10+ chars). Code (`DB_PASSWORD = os.getenv(...)`) is left
  // to the generic rule, which recognizes expressions.
  {
    id: 'db-password-env',
    entropyGated: true,
    pattern: [
      '(?<![\\w.$])(?:DB_PASS',
      'WORD|MYSQL_PASS',
      'WORD|POSTGRES_PASS',
      'WORD|MYSQL_ROOT_PASS',
      'WORD|DATABASE_PASS',
      'WORD|REDIS_PASS',
      `WORD|DB_PASS)=(?!=)["']?(?<value>${TEMPLATE_VALUE}|[^\\s"']{1,80})["']?`,
    ],
    alwaysScrubCapture: true,
  },

  // Telegram Bot tokens (format: digits:base62 string)
  {
    id: 'telegram-bot-token',
    pattern: ['\\b\\d{8,10}:', '[A-Za-z0-9_-]{35}\\b'],
  },

  // Neon API keys (napi_...)
  { id: 'neon-key', pattern: [TOKEN_START, 'napi_', '[A-Za-z0-9]{20,100}'] },

  // Supabase project keys (sbp_...)
  { id: 'supabase-key', pattern: [TOKEN_START, 'sbp_', '[A-Za-z0-9]{20,100}'] },

  // Firecrawl API keys (fc-...)
  { id: 'firecrawl-key', pattern: [TOKEN_START, 'fc-', '[A-Za-z0-9]{20,100}'] },

  // Discord Bot tokens (base64-encoded user ID.timestamp.hmac)
  {
    id: 'discord-bot-token',
    pattern: [
      TOKEN_START,
      // The first segment encodes a numeric user id, so it contains a digit.
      '[MN](?=[A-Za-z]*\\d)[A-Za-z0-9]{23,28}',
      '\\.[A-Za-z0-9_-]{6}\\.[A-Za-z0-9_-]{27,40}',
    ],
  },

  // Vercel tokens
  {
    id: 'vercel-token',
    pattern: [TOKEN_START, 'vercel_', '(?=[A-Za-z]*\\d)[A-Za-z0-9]{24,}'],
  },

  // Doppler service tokens (dp.st.xxx.xxx)
  {
    id: 'doppler-token',
    pattern: ['dp\\.st\\.', '[a-z0-9_-]+\\.[A-Za-z0-9]{40,44}'],
  },

  // Railway API tokens
  {
    id: 'railway-token',
    pattern: [TOKEN_START, 'railway_', '(?=[A-Za-z]*\\d)[A-Za-z0-9]{32,}'],
  },

  // Curl/HTTP request bodies with secret-like field names
  // Catches --form 'client_secret="..."' and -d '{"password":"..."}'
  // Captures everything up to whitespace/quotes to handle punctuation in passwords
  // NOTE: deliberately case-sensitive to preserve long-standing behavior; the
  // field names are conventionally lowercase in curl bodies.
  {
    id: 'curl-body-credential',
    entropyGated: true,
    pattern: [
      '(?:--form|--data|-d)\\s+[\'"]?',
      '(?:client_secret|password|secret|api_key|apikey|access_token)',
      `["'\`]?\\s*[=:]\\s*["'\`]?(?<value>${TEMPLATE_VALUE}|[^\\s"'\`]{8,200})["'\`]?`,
    ],
    alwaysScrubCapture: true,
  },
];

/**
 * Lazily compile regex patterns from strings.
 * This prevents the patterns from matching themselves when this file is scanned.
 */
// eslint-disable-next-line factory/constants-file-organization -- PLT-76: migrated from file-level disable
let compiledPatterns: CompiledSecretPattern[] | null = null;

/**
 * Get the compiled secret detection patterns with their scrub metadata.
 * Uses lazy initialization to avoid compiling regexes until needed.
 */
// eslint-disable-next-line factory/constants-file-organization -- PLT-76: migrated from file-level disable
export function SECRET_DETECTION_PATTERNS(): CompiledSecretPattern[] {
  compiledPatterns ??= SECRET_PATTERNS.map(
    ({ id, pattern, caseInsensitive, alwaysScrubCapture, entropyGated }) => ({
      id,
      regex: new RegExp(
        Array.isArray(pattern) ? pattern.join('') : pattern,
        caseInsensitive ? 'gid' : 'gd'
      ),
      alwaysScrubCapture: alwaysScrubCapture ?? false,
      entropyGated: entropyGated ?? false,
    })
  );
  return compiledPatterns;
}
