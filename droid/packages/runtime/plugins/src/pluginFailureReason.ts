import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';

import { PluginFailureReason } from './enums';

/**
 * Denial wording + failure reason for a strict plugin policy, keyed by the
 * policy's level. The message is a complete sentence; callers must not append
 * their own punctuation. Lives beside `REASON_PATTERNS` because the policy
 * patterns below must recognize this wording when it comes back as a
 * flattened error string; `pluginFailureReason.test.ts` pins that round trip.
 *
 * Every non-org level words the denial as the project's: a user-level policy
 * never reaches here because nothing installable sits below the user level,
 * so `isScopeBelowPluginPolicy` never flags a deniable scope for it.
 */
export function strictPolicyDenial(
  strictPolicyLevel: SettingsLevel,
  subject: string
): { message: string; reason: PluginFailureReason } {
  const orgPolicy = strictPolicyLevel === SettingsLevel.Org;
  return {
    message: `${subject} is not allowed by ${
      orgPolicy ? "your organization's" : "this project's"
    } plugin policy.`,
    reason: orgPolicy
      ? PluginFailureReason.OrgPolicyDenied
      : PluginFailureReason.ProjectPolicyDenied,
  };
}

/**
 * Outranks a recognized errno: a spawned `git` off PATH raises the same `ENOENT`
 * as a missing file. Anchored on the shell's "missing binary" shapes because
 * `<repo>.git' not found` also puts `git` beside `not found`.
 */
const GIT_MISSING_PATTERN =
  /spawn git enoent|\bgit['"]?\s*:\s*(?:command )?not found|['"]?\bgit['"]?\s+is not recognized|\bgit\b[^\n]{0,20}?is not installed/i;

/**
 * Prose scans, most specific first, reached only when no errno was recognized.
 * Add no errno spellings here; `getErrnoReason` matches them all, earlier. Auth
 * precedes `RepoNotFound` and `Network` because GitHub answers an unauthorized
 * fetch of a repo that does exist with 403.
 */
const REASON_PATTERNS: ReadonlyArray<readonly [PluginFailureReason, RegExp]> = [
  // Must precede `OrgPolicyDenied`: both are policy denials and the org
  // pattern's generic `blocked by policy` arm would claim project wording.
  // Must also keep matching `strictPolicyDenial` above.
  [
    PluginFailureReason.ProjectPolicyDenied,
    /project(?:'s)? plugin policy|not allowed by (?:your |this )?project/i,
  ],
  [
    PluginFailureReason.OrgPolicyDenied,
    /organization policy|not allowed by (?:your )?organization|managed by your organization|blocked by policy|marketplace is not allowed/i,
  ],
  [
    PluginFailureReason.AuthDenied,
    /authentication failed|permission denied|access denied|could not read from remote repository|invalid username or password|terminal prompts disabled|support for password authentication was removed|\b(?:401|403)\b/i,
  ],
  [
    PluginFailureReason.RepoNotFound,
    /repository\b[^\n]{0,120}?\bnot found|remote:? not found|does not appear to be a git repository|\b404\b/i,
  ],
  // Must precede `AlreadyRegistered`, which also matches a different-source
  // collision.
  [
    PluginFailureReason.SourceMismatch,
    /does not match its configured source|source mismatch|provenance|already registered from a different source/i,
  ],
  [
    PluginFailureReason.AlreadyRegistered,
    /already (?:exists|registered|installed|added)/i,
  ],
  [
    PluginFailureReason.MarketplaceNotFound,
    /marketplace [^\n]{0,80}?not found|no marketplace named|unknown marketplace/i,
  ],
  [
    PluginFailureReason.PluginNotFound,
    /plugin [^\n]{0,80}?not found|no plugin named|not present in marketplace/i,
  ],
  [
    PluginFailureReason.ManifestInvalid,
    /marketplace\.json|plugin\.json|invalid manifest|malformed|unexpected token|failed to parse/i,
  ],
  [PluginFailureReason.Timeout, /timed? ?out|deadline exceeded/i],
  [
    PluginFailureReason.Network,
    /could not resolve host|connection (?:refused|reset)|network is unreachable|unable to access/i,
  ],
];

const ERROR_CODE_REASONS: ReadonlyMap<string, PluginFailureReason> = new Map([
  ['EACCES', PluginFailureReason.Filesystem],
  ['EEXIST', PluginFailureReason.AlreadyRegistered],
  ['EISDIR', PluginFailureReason.Filesystem],
  ['EMFILE', PluginFailureReason.Filesystem],
  ['ENOENT', PluginFailureReason.Filesystem],
  ['ENOSPC', PluginFailureReason.Filesystem],
  ['ENOTDIR', PluginFailureReason.Filesystem],
  ['EPERM', PluginFailureReason.Filesystem],
  ['EROFS', PluginFailureReason.Filesystem],
  ['EAI_AGAIN', PluginFailureReason.Network],
  ['ECONNREFUSED', PluginFailureReason.Network],
  ['ECONNRESET', PluginFailureReason.Network],
  ['EHOSTUNREACH', PluginFailureReason.Network],
  ['ENETUNREACH', PluginFailureReason.Network],
  ['ENOTFOUND', PluginFailureReason.Network],
  ['ESOCKETTIMEDOUT', PluginFailureReason.Timeout],
  ['ETIMEDOUT', PluginFailureReason.Timeout],
]);

/**
 * Every key of `ERROR_CODE_REASONS` as a whole word. Derived from the map so a
 * new code cannot be recognized on `error.code` but missed in text, and
 * boundary-anchored so `ETIMEDOUT` does not claim an `ESOCKETTIMEDOUT`.
 */
const ERRNO_IN_MESSAGE_PATTERN = new RegExp(
  `\\b(?:${[...ERROR_CODE_REASONS.keys()].join('|')})\\b`,
  'i'
);

function getErrorCode(error: unknown): string | undefined {
  return error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

/**
 * The errno a failure carries, from `error.code` or else from the text. The text
 * path carries the volume, since callers pass `MarketplaceOperationResult.error`,
 * a string that has lost the original `code`.
 */
function getErrnoReason(
  input: unknown,
  message: string
): PluginFailureReason | undefined {
  const code = getErrorCode(input);
  const fromCode = code ? ERROR_CODE_REASONS.get(code) : undefined;
  if (fromCode) return fromCode;

  const inMessage = ERRNO_IN_MESSAGE_PATTERN.exec(message)?.[0];
  return inMessage
    ? ERROR_CODE_REASONS.get(inMessage.toUpperCase())
    : undefined;
}

function toMessage(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input instanceof Error) return input.message;
  return '';
}

/**
 * Failure reasons an automatic retry cannot heal on its own: the credentials,
 * the repository, the marketplace registration or a policy is wrong, so the
 * next pass would fail identically. The transient complement (network,
 * timeout, filesystem, unresolvable settings, anything unclassified) is
 * expected to heal between passes and must keep retrying.
 */
const DURABLE_PLUGIN_FAILURE_REASONS: ReadonlySet<PluginFailureReason> =
  new Set([
    PluginFailureReason.AuthDenied,
    PluginFailureReason.RepoNotFound,
    PluginFailureReason.MarketplaceNotFound,
    PluginFailureReason.GitMissing,
    PluginFailureReason.OrgPolicyDenied,
    PluginFailureReason.ProjectPolicyDenied,
    PluginFailureReason.SourceMismatch,
    PluginFailureReason.ScopeUnsupported,
  ]);

export function isDurablePluginFailure(reason: PluginFailureReason): boolean {
  return DURABLE_PLUGIN_FAILURE_REASONS.has(reason);
}

/**
 * Map a plugin or marketplace failure onto a bounded `reason` label.
 *
 * Only for failures whose cause is not already known; a caller that rejected the
 * operation should pass its own `PluginFailureReason`. A recognized errno
 * outranks the prose patterns, which read `EACCES: permission denied` as an auth
 * denial.
 */
export function classifyPluginFailure(input: unknown): PluginFailureReason {
  const message = toMessage(input);
  if (GIT_MISSING_PATTERN.test(message)) return PluginFailureReason.GitMissing;

  const errnoReason = getErrnoReason(input, message);
  if (errnoReason) return errnoReason;

  for (const [reason, pattern] of REASON_PATTERNS) {
    if (pattern.test(message)) return reason;
  }

  return PluginFailureReason.Unknown;
}
