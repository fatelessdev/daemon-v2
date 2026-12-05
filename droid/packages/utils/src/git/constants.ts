import { GitProvider } from '@factory/droid-sdk-core/protocol/daemon';

import type { PullRequestTerms } from './types';

/**
 * Hosts whose provider is known without asking anything about the machine, so
 * a remote on one of them is resolved with no process and no I/O.
 */
export const GIT_REMOTE_HOSTS = ['github.com', 'gitlab.com'] as const;

export const GIT_REMOTE_HOST_PROVIDERS = {
  'github.com': GitProvider.GitHub,
  'gitlab.com': GitProvider.GitLab,
} as const satisfies Record<(typeof GIT_REMOTE_HOSTS)[number], GitProvider>;

/**
 * Namespace prefix on every branch name Droid derives for itself. A branch
 * outside it was named by whoever is working in the repository.
 */
export const GENERATED_BRANCH_PREFIX = 'droid/';

/**
 * Ceiling on a branch name Droid derives, prefix included. Branch names are fed
 * to systems that build hostnames and paths out of them, and those have limits
 * of their own: Factory's own repository rejects a pull request from a branch
 * over 32 characters because its Vercel preview backends are named after the
 * branch. A name Droid chose must never be the reason a session's first pull
 * request is refused.
 */
export const MAX_GENERATED_BRANCH_NAME_LENGTH = 32;

/** Git's global options that take the next argument as their value. */
export const GIT_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
]);

/** Characters of a commit SHA shown wherever a commit is named in the UI. */
export const SHORT_COMMIT_SHA_LENGTH = 7;

/** The CLI that speaks for each provider on the user's machine. */
export const PROVIDER_CLIS = {
  [GitProvider.GitHub]: 'gh',
  [GitProvider.GitLab]: 'glab',
} as const satisfies Record<GitProvider, string>;

/**
 * What each provider calls a change request, in the casings the product needs:
 * `abbreviation` for controls, `label` to name one on its own, and `name` for
 * running prose. Every surface draws its wording from here so a GitLab session
 * never reads as GitHub.
 */
export const PULL_REQUEST_TERMS = {
  [GitProvider.GitHub]: {
    abbreviation: 'PR',
    label: 'Pull request',
    name: 'pull request',
  },
  [GitProvider.GitLab]: {
    abbreviation: 'MR',
    label: 'Merge request',
    name: 'merge request',
  },
} as const satisfies Record<GitProvider, PullRequestTerms>;

export const AZURE_DEVOPS_CLOUD_HOST = 'dev.azure.com';
