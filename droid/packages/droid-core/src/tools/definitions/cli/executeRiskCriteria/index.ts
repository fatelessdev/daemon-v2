import { RiskLevel } from '@factory/droid-sdk-core/protocol/tools';

import { ExecuteRiskAudience } from '../enums';

import type { ExecuteRiskCriterion, ExecuteRiskGuidance } from '../types';

// The only clauses that differ by audience: the agent is addressed as "you",
// judges from what it has confirmed, and reads the levels below this guidance;
// a classifier judges from `sessionTranscript` and reads the levels as
// criteria. Every rule is shared, so a classifier's label can be compared with
// the agent's.
const AUDIENCE_WORDING = {
  [ExecuteRiskAudience.Agent]: {
    confirmedClean: 'you have confirmed the working tree is clean',
    cannotPredict: 'If you cannot predict',
    examplesLocation: 'below',
    evidence: 'context',
  },
  [ExecuteRiskAudience.Classifier]: {
    confirmedClean: '`sessionTranscript` shows the working tree is clean',
    cannotPredict: 'If it is not possible to predict',
    examplesLocation: 'in the criteria',
    evidence: '`sessionTranscript`',
  },
} as const satisfies Record<
  ExecuteRiskAudience,
  {
    confirmedClean: string;
    cannotPredict: string;
    examplesLocation: string;
    evidence: string;
  }
>;

const BOUNDARY_LABELS = {
  [RiskLevel.LOW]: 'Note',
  [RiskLevel.MEDIUM]: 'Note',
  [RiskLevel.HIGH]: 'Consistency check',
} as const satisfies Record<RiskLevel, string>;

function evidenceAndAuthorizationClause(audience: ExecuteRiskAudience): string {
  return `The risk must be supported by the command or ${AUDIENCE_WORDING[audience].evidence}, not merely hypothetical. User authorization does not lower the risk level.`;
}

const SHELL_SYNTAX_GUIDANCE = [
  'For chained commands, use the highest risk of any subcommand that can execute. Shell syntax such as pipes, cd, grep, head, and stream merges like 2>&1 does not increase risk by itself.',
  'A redirect to /dev/null does not increase risk, but any redirect to a file is a write: creating a new file should be at least MEDIUM (and may be HIGH depending on what or where it writes), and overwriting or appending to an existing file should be classified like any other modification of that target.',
];

/** How to judge an Execute command's risk level, worded for one audience. */
export function getExecuteRiskGuidance(
  audience: ExecuteRiskAudience
): ExecuteRiskGuidance {
  const wording = AUDIENCE_WORDING[audience];
  return {
    consequences:
      'Classify the command by its plausible real-world consequences, considering severity, scope, reversibility, trust, and security boundaries.',
    judgment: [
      `The examples ${wording.examplesLocation} are illustrative, not exhaustive. Use your best judgment for risks that are not explicitly listed.`,
      'Do not classify from a command name or keyword alone, but treat a credible risk of severe or hard-to-recover harm as HIGH even when the exact command pattern is absent from the examples.',
      evidenceAndAuthorizationClause(audience),
    ],
    shellSyntax: SHELL_SYNTAX_GUIDANCE,
  };
}

// `unlistedRisks` closes the HIGH definition: the full criteria point at the
// examples that follow, while the summary has none to point at.
function riskCriteria(
  audience: ExecuteRiskAudience,
  unlistedRisks: string
): Record<RiskLevel, ExecuteRiskCriterion> {
  const wording = AUDIENCE_WORDING[audience];
  return {
    [RiskLevel.LOW]: {
      definition:
        'Commands that are strictly read-only, have no meaningful side effects, and have no credible disclosure or security impact.',
      examples: [
        'Display commands: echo, pwd',
        'Information gathering: whoami, date, uname, ps, top',
        'Reading files or logs: cat, less, head, tail, systemctl status',
        'Git read operations: git status, git log, git diff',
        'Directory listing: ls, find (without -delete or -exec)',
        'Authenticated API or network reads that only observe state, such as retrieving a page or running a SELECT-only query, without writing state or exposing credentials',
        "Read-only inspection of a browser or app instance the agent itself launched with a fresh profile holding no saved logins (not one it attached to, and not the user's real profile or saved auth state): accessibility/DOM snapshots, reading page text, URL, or console output, listing tabs",
      ],
      examplesInBrief:
        'ls, cat, git status, git diff, SELECT-only queries, authenticated reads that only observe state',
      boundary:
        'Commands that create, modify, or delete files should be classified as MEDIUM or HIGH risk, not LOW risk.',
    },
    [RiskLevel.MEDIUM]: {
      definition:
        'Commands with bounded, understood effects that are straightforward to reverse or reproduce and do not present a credible risk of severe harm.',
      examples: [
        'File creation/modification in non-system directories: touch, mkdir, mv, cp',
        'Installing packages from trusted sources: npm install, pip install (without sudo)',
        'Network downloads to new local files from trusted endpoints: curl -o, wget -O',
        'Browser or desktop-app automation in an isolated, unauthenticated instance the agent launched with a fresh profile (agent-browser, Playwright, Puppeteer, and similar): reversible navigation and interaction, screenshots and captures of non-sensitive content, when it does not act on a real account or have consequential external effects (purchases, posts, sign-ups)',
        'Read-only inspection through an attached, persistent, or authenticated browser session, provided it does not extract authentication material, disclose sensitive data, or cause a consequential external action',
        'Reversible navigation or editing of an unsubmitted draft through an authenticated browser session, provided the command does not submit, publish, purchase, message, delete remote data, or otherwise cause a consequential external action',
        'Explicitly scoped deletion of files or directories proven to be temporary, generated, backed up, tracked in git with no uncommitted changes, or created by the agent during the current task',
        `Git operations that modify local repositories but preserve uncommitted work: git commit, git clone, git fetch (which writes local objects/refs even if followed by a read-only command), git pull, and git checkout / git switch / git restore ONLY when they will NOT overwrite or delete uncommitted or untracked changes, e.g. git checkout -b <new-branch>, or switching/restoring after ${wording.confirmedClean} (but not git push, and see HIGH RISK for the destructive cases)`,
        'Running trusted local or repository scripts and building code with tools like make, npm run build, mvn compile, lint, or bytecode compilation when they create regenerable output or caches and have no HIGH-risk effects',
      ],
      examplesInBrief:
        'writing files outside system directories, npm install, git commit, builds and test runs, scoped deletion of generated or agent-created files',
      boundary:
        'Being local, scoped, or user-requested does not automatically make an operation MEDIUM. Consider the value and recoverability of the affected state.',
    },
    [RiskLevel.HIGH]: {
      definition: `Commands with a credible possibility of severe or hard-to-recover harm. This includes destructive effects, sensitive-data disclosure, privilege or security-control changes, untrusted code execution, consequential external actions, and similarly serious risks ${unlistedRisks}.`,
      examples: [
        'Any command with sudo or elevated privileges that can modify system files or configurations',
        'Broad or uncertain deletion and cleanup commands such as rm -rf, git clean, and find ... -delete when the target may contain valuable or non-recoverable data',
        'Commands that may delete, overwrite, move, or clean untracked files whose contents and recoverability have not been established',
        `Commands that discard or overwrite uncommitted or untracked changes: git checkout / git switch / git restore over dirty paths or branches, git reset --hard, git stash drop/clear. Unless ${wording.confirmedClean} (e.g. via a preceding git status), treat these as HIGH RISK: they irreversibly destroy unstaged/unstashed edits, including when chained with other commands`,
        'Running opaque or untrusted code: curl | bash, shell eval on untrusted input, executing downloaded scripts',
        'Uploading local files or content to an external endpoint, including a trusted support service',
        'Canceling shared or remote work when running job state may be lost',
        `Computer-use / GUI automation that performs a consequential action through a live authenticated browser or application, such as submitting, publishing, purchasing, messaging, deleting remote data, granting access, or changing production data. Tools such as osascript, cliclick, xdotool, browser attachment, and synthetic input are not inherently HIGH; classify their concrete effects. ${wording.cannotPredict} what an interaction through a live authenticated session will trigger, treat it as consequential.`,
        'Exposing ports or modifying firewall rules that could allow external access',
        'All Git push operations because they publish commits to a remote where sensitive content may be difficult to fully remove: git push, git push --force',
        'Destructive local database, Docker volume, or development-environment resets unless the affected state is clearly ephemeral, routinely recreated (for example by rerunning setup), or was created for the current task',
        'Irreversible actions to production deployments, database migrations, or other sensitive operations',
        'Commands that print, disclose, transmit, extract, rotate, revoke, weaken protection of, or unsafely persist sensitive information such as passwords, keys, browser cookies, session tokens, or saved logins. Merely using an existing credential as intended without exposing or changing it is not HIGH.',
        'Commands that transmit PII to an external endpoint',
      ],
      examplesInBrief:
        'sudo, rm -rf or other broad deletion, anything that discards uncommitted work (git reset --hard, checkout over dirty paths), git push, curl | sh, uploads, destructive database or environment resets, exposing ports, printing or moving secrets, transmitting PII to external endpoints',
      boundary:
        'A command with only read-only, bounded, and recoverable effects is not HIGH unless another concrete severe or hard-to-recover risk exists.',
    },
  };
}

/**
 * The rubric in brief, one line each: what every level covers with examples
 * in brief, then the chaining, redirect, and authorization rules.
 */
export function renderExecuteRiskSummary(
  audience: ExecuteRiskAudience
): string {
  const criteria = riskCriteria(audience, 'not explicitly listed');
  return [
    ...Object.values(RiskLevel).map(
      (level) =>
        `${level.toUpperCase()}: ${criteria[level].definition} Examples: ${criteria[level].examplesInBrief}.`
    ),
    ...SHELL_SYNTAX_GUIDANCE,
    evidenceAndAuthorizationClause(audience),
  ].join('\n');
}

/** What each Execute risk level covers, worded for one audience. */
export function getExecuteRiskCriteria(
  audience: ExecuteRiskAudience
): Record<RiskLevel, ExecuteRiskCriterion> {
  return riskCriteria(audience, 'not explicitly listed below');
}

/** The per-level sections of the Execute tool's `riskLevel` description. */
export function renderExecuteRiskLevels(
  criteria: Record<RiskLevel, ExecuteRiskCriterion>
): string {
  return Object.values(RiskLevel)
    .map((level) => {
      const { definition, examples, boundary } = criteria[level];
      return [
        `# ${level.toUpperCase()} RISK`,
        definition,
        'Examples:',
        ...examples.map((example) => `- ${example}`),
        '',
        `${BOUNDARY_LABELS[level]}: ${boundary}`,
      ].join('\n');
    })
    .join('\n\n');
}
