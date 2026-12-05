import { SECRET_DETECTION_PATTERNS } from './constants';
import {
  basicAuthPassword,
  credentialLiteral,
  deadJwtAt,
  hasFillerRun,
  isCredentialIdentifier,
  isHighEntropy,
  isLikelyRandom,
  isPlaceholderMaterial,
  isWordComposed,
  isWordLikeIdentifier,
} from './helpers';

import type {
  CompiledSecretPattern,
  CredentialLiteral,
  SecretMatch,
  SecretRange,
} from './types';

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

type GroupName =
  | 'value'
  | 'name'
  | 'user'
  | 'pass'
  | 'host'
  | 'material'
  | 'lead';
type Groups = Partial<Record<GroupName, string>>;
type Indices = Partial<Record<GroupName, [number, number]>>;

const GROUP_NAMES: readonly GroupName[] = [
  'value',
  'name',
  'user',
  'pass',
  'host',
  'material',
  'lead',
];

// Each of these opens with a literal prefix no other one shares, so no two
// can match at one position, and one alternation finds what their separate
// passes would. The rules without such a prefix keep their own pass: in a
// shared one, every digit or hex letter of a log line becomes a candidate.
const SHARED_PASS_RULES = new Set([
  'factory-api-key',
  'factory-webhook-secret',
  'jwt',
  'github-token',
  'gitlab-token',
  'stripe-key',
  'square-oauth-id',
  'square-oauth-secret',
  'square-access-token',
  'azure-storage-key',
  'gcp-api-key',
  'npm-token',
  'slack-token',
  'slack-webhook',
  'sendgrid-key',
  'twilio-key',
  'intra42-key',
  'putty-key-file',
  'age-secret-key',
  'private-key-dsa',
  'private-key-ec',
  'private-key-openssh',
  'private-key-pgp',
  'private-key',
  'private-key-rsa',
  'private-key-ssh2',
  'openai-project-key',
  'openai-key',
  'openrouter-key',
  'anthropic-key',
  'notion-token',
  'huggingface-token',
  'perplexity-key',
  'neon-key',
  'supabase-key',
  'firecrawl-key',
  'vercel-token',
  'doppler-token',
  'railway-token',
]);

interface Pass {
  regex: RegExp;
  rules: readonly CompiledSecretPattern[];
  /** Per rule, the name of the group that wraps it in a shared pass. */
  ruleGroups?: readonly string[];
  /** Per rule, its named groups as they are spelled in this pass. */
  groupKeys: readonly (readonly (readonly [GroupName, string])[])[];
  requires?: readonly string[];
}

const keysFor = (suffix: string) =>
  GROUP_NAMES.map((name) => [name, `${name}${suffix}`] as const);

interface Detection {
  passes: readonly Pass[];
  /** Each rule's position in the pattern list, the order matches report in. */
  ruleOrder: ReadonlyMap<string, number>;
}

let detection: Detection | null = null;

/**
 * One pass that runs `rules` as an alternation, each rule's named groups
 * renamed so they stay apart.
 */
function sharedPass(
  rules: readonly CompiledSecretPattern[],
  flags: string
): Pass & { ruleGroups: readonly string[] } {
  const alternation = rules
    .map(
      ({ regex }, i) =>
        `(?<r${i}>${regex.source.replace(/\(\?<(\w+)>/g, `(?<$1_${i}>`)})`
    )
    .join('|');
  return {
    regex: new RegExp(alternation, flags),
    rules,
    ruleGroups: rules.map((_, i) => `r${i}`),
    groupKeys: rules.map((_, i) => keysFor(`_${i}`)),
  };
}

function compileDetection(): Detection {
  if (detection) return detection;
  const patterns = SECRET_DETECTION_PATTERNS();
  const shared = patterns.filter(({ id }) => SHARED_PASS_RULES.has(id));
  const passes: Pass[] = [
    sharedPass(shared, 'gd'),
    ...patterns
      .filter(({ id }) => !SHARED_PASS_RULES.has(id))
      .map((rule) => ({
        regex: rule.regex,
        rules: [rule],
        groupKeys: [keysFor('')],
        requires: rule.requires,
      })),
  ];
  detection = {
    passes,
    ruleOrder: new Map(patterns.map(({ id }, i) => [id, i])),
  };
  return detection;
}

function groupsOf(
  match: RegExpExecArray,
  keys: readonly (readonly [GroupName, string])[]
): [groups: Groups, indices: Indices] {
  const groups: Groups = {};
  const indices: Indices = {};
  for (const [name, key] of keys) {
    const value = match.groups?.[key];
    if (value === undefined) continue;
    groups[name] = value;
    indices[name] = match.indices!.groups![key];
  }
  return [groups, indices];
}

function judge(
  text: string,
  { id, alwaysScrubCapture, entropyGated }: CompiledSecretPattern,
  index: number,
  length: number,
  groups: Groups,
  indices: Indices
): SecretMatch | undefined {
  if (id === 'jwt' && deadJwtAt(text, index)) return undefined;
  let literal: CredentialLiteral | undefined;
  if (
    groups.user !== undefined &&
    groups.pass !== undefined &&
    groups.host !== undefined
  ) {
    literal = urlCredential(groups.user, groups.pass, groups.host);
    if (!literal) return undefined;
  }
  if (
    indices.name !== undefined &&
    (isArnResourceType(text, indices.name[0]) ||
      !isCredentialIdentifier(fullIdentifier(text, indices.name)))
  ) {
    return undefined;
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
      return undefined;
    }
    if (
      !alwaysScrubCapture &&
      !isCredentialValue(
        literal.value,
        indices.name && fullIdentifier(text, indices.name)
      )
    ) {
      return undefined;
    }
  }
  const [start, end] = indices.value ?? [index, index + length];
  // PEM bodies legitimately contain long runs of zero bytes (AAAAAAAA).
  if (!id.startsWith('private-key') && hasFillerRun(text.slice(start, end))) {
    return undefined;
  }
  if (groups.material !== undefined && isPlaceholderMaterial(groups.material)) {
    return undefined;
  }
  return {
    ruleId: id,
    start,
    end,
    blocking:
      !entropyGated ||
      (literal !== undefined &&
        !literal.recovered &&
        isHighEntropy(literal.value)),
  };
}

/** Where a match begins (at its `lead`, when the rule has one) and ends. */
function matchBounds(match: RegExpExecArray, indices: Indices): SecretRange {
  return [indices.lead?.[0] ?? match.index, match.index + match[0].length];
}

const JS_BINDING_PREFIX = /\b(?:const|let|var)[ \t]+$/;
const TS_TYPE_BODY_PREFIX =
  /\b(?:type[ \t]+[\w$]+[ \t]*=|interface[ \t]+[\w$]+)[ \t]*\{[ \t]*$/;
const ENCODED_ENV_REFERENCE = /^%24%7b[A-Za-z_]\w*%7d$/i;
const PYTHON_ENV_REFERENCE = /^\{os\.environ\[(["'])[A-Za-z_]\w*\1\]\}$/;
const NPM_AUTH_PLACEHOLDER =
  /=(?:redacted|(?:test|fake)-token|your_token_here)$/i;
const NPM_AUTH_PLACEHOLDER_TAIL_LENGTH = '=your_token_here'.length;

// These are conventions of checked-in source, not a guarantee about what a
// service accepts. Keep redacting the same material when it appears in output.
function isGitSourcePlaceholder(
  text: string,
  match: SecretMatch,
  groups: Groups,
  indices: Indices
): boolean {
  switch (match.ruleId) {
    case 'generic-assignment': {
      const [nameStart, nameEnd] = indices.name!;
      const [start, end] = indices.value!;
      const value = groups.value!;
      if (start - nameEnd > 24 || !/^[A-Za-z_$][\w$]*$/.test(value)) {
        return false;
      }
      const operator = text.slice(nameEnd, start).trim();
      const prefix = text.slice(Math.max(0, nameStart - 128), nameStart);
      // Recognize a bare identifier left of ?? only in a JS declaration.
      if (operator === '=' && JS_BINDING_PREFIX.test(prefix)) {
        return (
          /^[ \t]*\?\?/.test(text.slice(end, end + 24)) && isWordComposed(value)
        );
      }
      // Recognize inline type members such as password: TypeV2<string>.
      return (
        operator === ':' &&
        text[end] === '<' &&
        TS_TYPE_BODY_PREFIX.test(prefix) &&
        /^[A-Z]/.test(value) &&
        /^<[ \t]*(?:string|number|boolean|unknown|never)[ \t]*>[ \t]*[;,}]/.test(
          text.slice(end, end + 32)
        ) &&
        isWordComposed(value)
      );
    }
    case 'url-credentials': {
      const pass = groups.pass!;
      return (
        ENCODED_ENV_REFERENCE.test(pass) ||
        (PYTHON_ENV_REFERENCE.test(pass) &&
          /[fF]["']$/.test(
            text.slice(Math.max(0, match.start - 2), match.start)
          ))
      );
    }
    case 'npm-auth-token': {
      // The regex may stop partway through a credential at punctuation.
      // Only exempt an exact placeholder at the end of the npmrc line.
      const { end } = match;
      return (
        (end === text.length || text[end] === '\r' || text[end] === '\n') &&
        NPM_AUTH_PLACEHOLDER.test(
          text.slice(
            Math.max(match.start, end - NPM_AUTH_PLACEHOLDER_TAIL_LENGTH),
            end
          )
        )
      );
    }
    default:
      return false;
  }
}

/**
 * Every match of the detection patterns that survives the identifier, URL
 * and value gates, grouped by rule in pattern order. Git scans additionally
 * exempt specific source placeholders; redaction stays conservative.
 */
export function findSecrets(
  input: string,
  { purpose = 'redaction' }: { purpose?: 'git' | 'redaction' } = {}
): SecretMatch[] {
  // Blanking copies the text, and almost no text holds a data URI.
  const text = input.includes(';base64,')
    ? input.replace(DATA_URI_PATTERN, (uri) => ' '.repeat(uri.length))
    : input;
  const { passes, ruleOrder } = compileDetection();
  const matches: SecretMatch[] = [];
  for (const { regex, rules, ruleGroups, groupKeys, requires } of passes) {
    if (requires && !requires.some((literal) => text.includes(literal))) {
      continue;
    }
    // Where each rule's own pass would resume: it never reports a match
    // that starts inside its previous one.
    const resumeAt = rules.map(() => 0);
    regex.lastIndex = 0;
    for (;;) {
      const match = regex.exec(text);
      if (match === null) break;
      const i = ruleGroups
        ? ruleGroups.findIndex((key) => match.groups?.[key] !== undefined)
        : 0;
      const [groups, indices] = groupsOf(match, groupKeys[i]!);
      const [start, end] = matchBounds(match, indices);
      if (start >= resumeAt[i]!) {
        resumeAt[i] = end;
        const found = judge(
          text,
          rules[i]!,
          start,
          end - start,
          groups,
          indices
        );
        if (
          found &&
          (purpose !== 'git' ||
            !isGitSourcePlaceholder(text, found, groups, indices))
        ) {
          matches.push(found);
        }
      }
      // One position on, not past the match, so a token of another rule
      // that starts inside this one is still found.
      if (ruleGroups) regex.lastIndex = match.index + 1;
    }
  }
  if (matches.length > 1) {
    matches.sort((a, b) => ruleOrder.get(a.ruleId)! - ruleOrder.get(b.ruleId)!);
  }
  return matches;
}

interface FormatPass extends ReturnType<typeof sharedPass> {
  /** Per rule, the length of the fixed text its matches start with. */
  fixedLengths: readonly number[];
}

let formatPasses: readonly FormatPass[] | null = null;

/**
 * The length of the literal text every match of `source` starts with,
 * after any leading `\b` or lookbehind: 11 for `AccountKey=[…]{88}`, 3 for
 * `\beyJ[…]+…`.
 */
function fixedPrefixLength(source: string): number {
  const body = source.replace(/^(?:\\b|\(\?<[=!](?:[^()\\]|\\.)*\))*/, '');
  const head = /^(?:[^\\[\](){}.*+?|^$]|\\[^\dA-Za-z])*/.exec(body)?.[0] ?? '';
  const length = head.replace(/\\(.)/g, '$1').length;
  // A quantifier makes the last literal character optional or repeated.
  return /^[*+?{]/.test(body.slice(head.length)) ? length - 1 : length;
}

/**
 * The credential formats (every rule that is not `entropyGated`), as sticky
 * passes, one per flag set.
 */
function compileFormatPasses(): readonly FormatPass[] {
  if (formatPasses) return formatPasses;
  const byFlags = new Map<string, CompiledSecretPattern[]>();
  for (const rule of SECRET_DETECTION_PATTERNS()) {
    if (rule.entropyGated) continue;
    const flags = rule.regex.ignoreCase ? 'iyd' : 'yd';
    const rules = byFlags.get(flags) ?? [];
    rules.push(rule);
    byFlags.set(flags, rules);
  }
  formatPasses = [...byFlags].map(([flags, rules]) => ({
    ...sharedPass(rules, flags),
    fixedLengths: rules.map(({ regex }) => fixedPrefixLength(regex.source)),
  }));
  return formatPasses;
}

/**
 * Base64 padding: past `end`, the only material a match whose fixed text
 * ends before `end` may carry, and only where the caller allows it.
 */
const PADDING = /^=+$/;

/**
 * One attempt per pass; `'crossed'` when a match ran past `end` and was
 * set aside.
 */
function formatAt(
  text: string,
  position: number,
  end: number,
  padding: boolean
): SecretRange | 'crossed' | undefined {
  let crossed = false;
  for (const {
    regex,
    ruleGroups,
    groupKeys,
    fixedLengths,
  } of compileFormatPasses()) {
    regex.lastIndex = position;
    const match = regex.exec(text);
    if (match === null) continue;
    const i = ruleGroups.findIndex((key) => match.groups?.[key] !== undefined);
    const matchEnd = match.index + match[0].length;
    if (
      matchEnd > end &&
      match.index + fixedLengths[i]! <= end &&
      !(padding && PADDING.test(text.slice(end, matchEnd)))
    ) {
      crossed = true;
      continue;
    }
    const [, indices] = groupsOf(match, groupKeys[i]!);
    return indices.value ?? matchBounds(match, indices);
  }
  return crossed ? 'crossed' : undefined;
}

/**
 * The range of the credential format that matches at `position` of `text`,
 * if any: its `value` group when the rule has one, otherwise the whole
 * match, starting at its `lead`. Nothing is judged: values that look
 * non-random, placeholder material and dead JWTs are included, because
 * telemetry redaction must not keep anything a server could still accept.
 * Each call is one attempt at `position`, so the caller bounds the work by
 * where it tries.
 *
 * A match runs past `end` only where the rule's fixed text spans `end`,
 * such as the `=` of `AccountKey=`, or, with `padding`, where all it adds
 * past `end` is `=` padding; otherwise it is sought before `end`. So a
 * caller that ends `text` past a separator lets a format that spells the
 * separator cross it, but a JWT cannot join two URL components to find its
 * dot. A caller passes `padding: false` where an `=` at `end` is a
 * separator, such as after a query parameter name. Pass `text.length` to
 * let a match run anywhere in `text`.
 */
export function matchCredentialFormatAt(
  text: string,
  position: number,
  end: number,
  { padding }: { padding: boolean }
): SecretRange | undefined {
  const range = formatAt(text, position, end, padding);
  if (range !== 'crossed') return range;
  const before = formatAt(text.slice(0, end), position, end, padding);
  return before === 'crossed' ? undefined : before;
}
