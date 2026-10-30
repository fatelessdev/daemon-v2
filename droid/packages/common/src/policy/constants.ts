import { ModelExplicitOptInTosVersion, PermissionRuleDecision } from './enums';

import type { PermissionRule } from './types';

/**
 * RM entries reused by the legacy denylist and runtime safeguards.
 */
const DEFAULT_RM_DENYLIST = [
  'rm -rf /',
  'rm -rf /*',
  'rm -rf .',
  'rm -rf ~',
  'rm -rf ~/*',
  'rm -rf $HOME',
  'rm -r /',
  'rm -r /*',
  'rm -r ~',
  'rm -r ~/*',
] as const;

/**
 * Default command denylist for organization managed settings.
 * These commands are dangerous and should always require manual approval before execution.
 */
export const DEFAULT_COMMAND_DENYLIST = [
  // Destructive filesystem operations
  ...DEFAULT_RM_DENYLIST,
  // Filesystem formatting
  'mkfs',
  'mkfs.ext4',
  'mkfs.ext3',
  'mkfs.vfat',
  'mkfs.ntfs',
  // Direct disk operations
  'dd if=/dev/zero of=/dev',
  'dd of=/dev',
  // System control commands
  'shutdown',
  'reboot',
  'halt',
  'poweroff',
  'init 0',
  'init 6',
  // Fork bombs
  ':(){ :|: & };:',
  ':() { :|:& };:',
  // Other dangerous operations
  'chmod -R 777 /',
  'chmod -R 000 /',
  'chown -R',
  // Windows-specific dangerous commands
  'Format-Volume',
  'format.com',
  'powershell Remove-Item -Recurse -Force',
] as const;

/**
 * Default command blocklist (hard denylist) for organization managed settings.
 * Unlike the denylist, blocked commands can NEVER be run and can NEVER be
 * approved by the user. The agent receives an error instructing it not to run
 * or attempt to bypass the command. Empty by default; admins/users opt in.
 */
export const DEFAULT_COMMAND_BLOCKLIST = [] as const;

/**
 * Version of the `permissionRules` settings format this binary understands.
 */
export const PERMISSION_RULES_CONFIG_VERSION = 1;

/**
 * Id namespace of the builtin pack, rejected for user-sourced rules at
 * compile. Supersession itself is keyed on membership in the builtin pack
 * rather than an id string a config could carry.
 */
export const BUILTIN_RULE_ID_PREFIX = 'builtin/';

/** Path prefixes carved out of the legacy denylist. */
export const LEGACY_DENYLIST_EXCLUDED_PATH_PREFIXES = ['/tmp'] as const;

/** Stable identities for Factory's built-in permission rules. */
const BUILTIN_PERMISSION_RULE_IDS = {
  directoryListAllow: 'builtin/directory-list-allow',
  pwdAllow: 'builtin/pwd-allow',
  gitInspectionAllow: 'builtin/git-inspection-allow',
} as const;

const GIT_INSPECTION_SUBCOMMANDS = [
  'status',
  'diff',
  'log',
  'show',
  'blame',
  'ls-files',
] as const;

/**
 * Default prefix permissions, evaluated exactly like user-authored rules.
 * These grants authorize matching commands, including trailing arguments;
 * they do not prove that every matching invocation is read-only.
 */
export const BUILTIN_PERMISSION_RULES: readonly PermissionRule[] = [
  {
    id: BUILTIN_PERMISSION_RULE_IDS.directoryListAllow,
    decision: PermissionRuleDecision.Allow,
    reason: 'default permission for directory-listing command prefixes',
    match: { prefix: [['ls', 'dir']] },
    tests: {
      match: ['ls', 'ls -la', 'dir'],
      noMatch: ['lsof', 'LS'],
    },
  },
  {
    id: BUILTIN_PERMISSION_RULE_IDS.pwdAllow,
    decision: PermissionRuleDecision.Allow,
    reason: 'default permission for the pwd command prefix',
    match: { prefix: ['pwd'] },
    tests: {
      match: ['pwd', 'pwd -P'],
      noMatch: ['pwdx', 'PWD'],
    },
  },
  {
    id: BUILTIN_PERMISSION_RULE_IDS.gitInspectionAllow,
    decision: PermissionRuleDecision.Allow,
    reason: 'default permission for Git inspection command prefixes',
    match: {
      prefix: ['git', GIT_INSPECTION_SUBCOMMANDS],
    },
    tests: {
      match: ['git status', 'git log --oneline'],
      noMatch: ['git push', 'git -C /repo status', '/usr/bin/git status'],
    },
  },
];

/**
 * Default list entries each builtin rule supersedes, by rule id. In rules
 * mode the evaluator partitions the effective legacy lists with this map.
 * Each default grant activates only when all its entries remain.
 */
export const BUILTIN_SUPERSEDED_DEFAULTS: Readonly<
  Record<string, readonly string[]>
> = {
  [BUILTIN_PERMISSION_RULE_IDS.directoryListAllow]: ['ls', 'dir'],
  [BUILTIN_PERMISSION_RULE_IDS.pwdAllow]: ['pwd'],
  [BUILTIN_PERMISSION_RULE_IDS.gitInspectionAllow]:
    GIT_INSPECTION_SUBCOMMANDS.map((subcommand) => `git ${subcommand}`),
};

/**
 * Legacy default entries handled by runtime safeguards in rules mode.
 * Any retained entry enables its family; fork bombs remain on the raw matcher.
 * These are compatibility inputs, not settings-rule definitions.
 */
export const RUNTIME_SAFEGUARD_DENYLIST_DEFAULTS = {
  'rm-protected-target': DEFAULT_RM_DENYLIST,
  'filesystem-format': [
    'mkfs',
    'mkfs.ext4',
    'mkfs.ext3',
    'mkfs.vfat',
    'mkfs.ntfs',
  ],
  'system-power': ['shutdown', 'reboot', 'halt', 'poweroff'],
  'init-runlevel': ['init 0', 'init 6'],
  'dd-zero-device-write': ['dd if=/dev/zero of=/dev'],
  'dd-device-write': ['dd of=/dev'],
  'chmod-recursive-mode': ['chmod -R 777 /', 'chmod -R 000 /'],
  'chown-recursive': ['chown -R'],
  'windows-format': ['Format-Volume', 'format.com'],
  'powershell-force-delete': ['powershell Remove-Item -Recurse -Force'],
} as const;

/**
 * Error message for model policy violations.
 * Used consistently across LLM routes and CLI error handling.
 */
export const MODEL_POLICY_VIOLATION_ERROR =
  "This model is not available due to your organization's security settings.";

/**
 * TOS version stored with explicit model opt-in approvals. An approval only
 * satisfies a model's requirement when its `tosVersion` matches the value the
 * registry declares. Typed as {@link ModelExplicitOptInTosVersion} so bumping
 * the literal in one place forces every declaration to move in lockstep.
 */
export const MODEL_EXPLICIT_OPT_IN_TOS_VERSION: `${ModelExplicitOptInTosVersion}` =
  ModelExplicitOptInTosVersion.DataRetention;

/** Confirmation version for high-cost model opt-ins. */
export const MODEL_HIGH_COST_OPT_IN_TOS_VERSION: `${ModelExplicitOptInTosVersion}` =
  ModelExplicitOptInTosVersion.HighCost;

/**
 * Maximum length of the intended-use justification recorded when an admin opts
 * into a data-retention model. Bounded so the audit field cannot be abused to
 * store unbounded free text on the version document.
 */
export const MODEL_EXPLICIT_OPT_IN_INTENDED_USE_MAX_LENGTH = 2000;
