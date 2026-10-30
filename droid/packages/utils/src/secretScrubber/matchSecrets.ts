import { SECRET_DETECTION_PATTERNS } from './constants';
import {
  basicAuthPassword,
  credentialLiteral,
  deadJwtAt,
  hasFillerRun,
  isCredentialIdentifier,
  isHighEntropy,
  isLikelyRandom,
  isWordComposed,
  isWordLikeIdentifier,
} from './helpers';

import type { CredentialLiteral, SecretMatch } from './types';

// Development and documentation hosts exempted by policy. A single-label
// service host can still resolve on a private network; it is not proof of safety.
const NON_ROUTABLE_HOST_PATTERN =
  /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal|[a-z0-9-]+|(?:[a-z0-9.-]+\.)?example\.(?:com|org|net)|[a-z0-9.-]+\.(?:test|local|localhost|invalid))(?::\d+)?$/i;

const QUOTE = /["'`]/;
const MEMBER_EXPRESSION = /^[A-Za-z_$][\w$]{0,39}(?:\.[A-Za-z_$][\w$]{0,39})+$/;
const WORD_IDENTIFIER = /^[A-Za-z][a-z]+(?:[A-Z][a-z]+)*[vV]?\d{1,3}$/;

// Only generic source assignments can contain expressions. Closing YAML
// punctuation, env literals and provider formats do not establish code context.
function isCodeExpression(
  text: string,
  [start, end]: [number, number],
  nameStart: number
): boolean {
  if (QUOTE.test(text[start - 1] ?? '')) return false;
  const value = text.slice(start, end);
  if (MEMBER_EXPRESSION.test(value)) return true;
  if (
    /^[A-Za-z_$][\w$.]*$/.test(value) &&
    (text[end] === '(' || text[end] === '[')
  ) {
    return true;
  }
  return (
    (/^\.[A-Za-z_$][\w$]*$/.test(value) || WORD_IDENTIFIER.test(value)) &&
    /[A-Za-z_$][\w$.]*\(\s*$/.test(
      text.slice(Math.max(0, nameStart - 128), nameStart)
    )
  );
}

// Inline base64 payloads (data:image/png;base64,...) are dense enough to hit
// any prefix rule by chance. Replaced with same-length filler so match
// offsets still index the original text.
const DATA_URI_PATTERN = /data:[\w/+.-]+;base64,[A-Za-z0-9+/=]+/g;

const IDENTIFIER_CHAR = /[\w.$-]/;

// Inside an ARN (arn:aws:secretsmanager:us-west-1:123456789012:secret:<name>)
// the credential keyword is the resource type, and what follows it names the
// resource rather than holding its material. The resource type always follows
// a colon, so most matches skip the (bounded) window slice entirely.
const ARN_RESOURCE_TYPE_PREFIX = /arn:(?:[^:\s"'`]*:){4}$/;
const ARN_PREFIX_WINDOW = 96;

function isArnResourceType(text: string, start: number): boolean {
  if (text[start - 1] !== ':') return false;
  return ARN_RESOURCE_TYPE_PREFIX.test(
    text.slice(Math.max(0, start - ARN_PREFIX_WINDOW), start)
  );
}

function urlCredential(
  user: string,
  pass: string,
  host: string
): CredentialLiteral | undefined {
  if (NON_ROUTABLE_HOST_PATTERN.test(host) || user === pass) return undefined;
  const literal = credentialLiteral(pass);
  return literal && !isWordLikeIdentifier(literal.value) ? literal : undefined;
}

// A value assigned to a key, token or secret name must be generated
// material, which is not spelled from words. Provider formats (no name)
// already carry that evidence, and passwords are chosen by people.
function isCredentialValue(value: string, identifier?: string): boolean {
  return (
    isLikelyRandom(value) &&
    !isWordLikeIdentifier(value) &&
    (identifier === undefined ||
      /passw(?:or)?d/i.test(identifier) ||
      !isWordComposed(value))
  );
}

// The regex anchors on the keyword; the identifier it belongs to may extend
// further left (kms_key_id, config.apiKey, --set-secrets).
function fullIdentifier(text: string, [start, end]: [number, number]): string {
  let identifierStart = start;
  while (
    identifierStart > 0 &&
    IDENTIFIER_CHAR.test(text.charAt(identifierStart - 1))
  ) {
    identifierStart--;
  }
  return text.slice(identifierStart, end);
}

/**
 * Every match of the detection patterns that survives the identifier, URL
 * and value gates. The diff scanner and output scrubbing both route through
 * here so they cannot disagree on what is a secret.
 */
export function findSecrets(input: string): SecretMatch[] {
  const text = input.replace(DATA_URI_PATTERN, (uri) => ' '.repeat(uri.length));
  const matches: SecretMatch[] = [];
  for (const {
    id,
    regex,
    alwaysScrubCapture,
    entropyGated,
  } of SECRET_DETECTION_PATTERNS()) {
    for (const match of text.matchAll(regex)) {
      const groups = match.groups ?? {};
      const indices = match.indices!.groups ?? {};
      if (id === 'jwt' && deadJwtAt(text, match.index)) continue;
      let literal: CredentialLiteral | undefined;
      if (
        groups.user !== undefined &&
        groups.pass !== undefined &&
        groups.host !== undefined
      ) {
        literal = urlCredential(groups.user, groups.pass, groups.host);
        if (!literal) continue;
      }
      if (
        indices.name !== undefined &&
        (isArnResourceType(text, indices.name[0]) ||
          !isCredentialIdentifier(fullIdentifier(text, indices.name)))
      ) {
        continue;
      }
      if (groups.value !== undefined) {
        literal =
          id === 'basic-auth-header'
            ? basicAuthPassword(groups.value)
            : credentialLiteral(groups.value);
        if (
          literal === undefined ||
          (id === 'generic-assignment' &&
            isCodeExpression(text, indices.value!, indices.name![0])) ||
          deadJwtAt(text, indices.value![0])
        ) {
          continue;
        }
        if (
          !alwaysScrubCapture &&
          !isCredentialValue(
            literal.value,
            indices.name && fullIdentifier(text, indices.name)
          )
        ) {
          continue;
        }
      }
      const [start, end] = indices.value ?? [
        match.index,
        match.index + match[0].length,
      ];
      // PEM bodies legitimately contain long runs of zero bytes (AAAAAAAA).
      if (
        !id.startsWith('private-key') &&
        hasFillerRun(text.slice(start, end))
      ) {
        continue;
      }
      matches.push({
        ruleId: id,
        start,
        end,
        blocking:
          !entropyGated ||
          (literal !== undefined &&
            !literal.recovered &&
            isHighEntropy(literal.value)),
      });
    }
  }
  return matches;
}
