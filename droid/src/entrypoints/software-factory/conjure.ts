import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { MetaError } from '@factory/logging/errors';

import type {
  ConjureCommandResult,
  ConjureCommandRunner,
  ConjureDeployResult,
} from '@/entrypoints/software-factory/types';

/**
 * Publishing a workstream dashboard to Conjure (`<slug>.conjure.factory.ai`).
 *
 * Conjure's first deploy to a slug creates the site and makes the deploying
 * token's subject its owner; every later deploy to that slug is owner-only.
 * All dashboard deploys must therefore run under one token identity, and the
 * slug must never collide with another workstream's, so it is derived from the
 * workstream's globally unique, never-reused id rather than its slug (which is
 * only unique per org and is reusable after a soft delete).
 */

const CONJURE_BINARY = 'conjure';

/** Conjure slugs are DNS labels: lowercase alphanumerics and inner hyphens. */
const CONJURE_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

const CONJURE_SLUG_MAX_LENGTH = 63;

/** Distinguishes dashboard sites from other Conjure sites in the catalog. */
const DASHBOARD_SITE_SLUG_PREFIX = 'sf-';

/** Conjure's stable exit codes (see the conjure CLI reference). */
const CONJURE_EXIT_AUTH = 3;

/** A packed dashboard is tens of KB; this only guards a wedged upload. */
const DEPLOY_TIMEOUT_MS = 120_000;

const DEPLOY_MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * Site slug for a workstream's dashboard. Workstream ids are UUIDs, so the
 * result is 39 characters and always a valid DNS label; a non-UUID id would
 * not be, hence the explicit validation (Conjure burns an invalid slug's
 * namespace permanently on first use, so it is worth catching here).
 */
export function getDashboardSiteSlug(workstreamId: string): string {
  const slug = `${DASHBOARD_SITE_SLUG_PREFIX}${workstreamId.toLowerCase()}`;
  if (
    slug.length > CONJURE_SLUG_MAX_LENGTH ||
    !CONJURE_SLUG_PATTERN.test(slug)
  ) {
    throw new MetaError(
      'Workstream id does not produce a valid Conjure site slug',
      { key: workstreamId, value: slug }
    );
  }
  return slug;
}

/** Distinguishes team dashboard sites from workstream ones in the catalog. */
const TEAM_DASHBOARD_SITE_SLUG_PREFIX = 'sf-team-';

/**
 * Site slug for a team's dashboard. Team ids are Firestore document ids
 * (case-sensitive alphanumerics), so they are lowercased to form a valid DNS
 * label; two ids differing only by case could then collide, but Firestore's
 * 62-alphabet random ids make that astronomically unlikely. Anything that
 * still does not form a valid label is rejected rather than burning the
 * slug's namespace on Conjure.
 */
export function getTeamDashboardSiteSlug(teamId: string): string {
  const slug = `${TEAM_DASHBOARD_SITE_SLUG_PREFIX}${teamId.toLowerCase()}`;
  if (
    slug.length > CONJURE_SLUG_MAX_LENGTH ||
    !CONJURE_SLUG_PATTERN.test(slug)
  ) {
    throw new MetaError('Team id does not produce a valid Conjure site slug', {
      key: teamId,
      value: slug,
    });
  }
  return slug;
}

/**
 * Install directories searched in addition to `PATH`.
 *
 * Publishing usually runs from a session the daemon spawned, and the daemon's
 * own environment is whatever started it: on a Droid computer that is
 * `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin` with no login shell in
 * the chain. `execFile` resolves a bare command name against exactly that
 * `PATH` and never sources a profile, so a `conjure` installed into
 * `~/.local/bin` (the only writable choice on a host without root, and what
 * the workstream-creation preflight uses) is invisible to every worker even
 * though the interactive shell that installed it finds it fine.
 */
const CONJURE_FALLBACK_DIRS = ['.local/bin', 'bin'] as const;

/**
 * Absolute path to the `conjure` binary, or the bare name when no candidate
 * exists so `execFile` still reports `ENOENT` and the caller can tell the
 * operator to install it.
 */
export function resolveConjureBinary(
  env: NodeJS.ProcessEnv = process.env
): string {
  const home = env.HOME ?? os.homedir();
  const pathDirs = (env.PATH ?? '').split(path.delimiter);
  const fallbackDirs =
    home === '' ? [] : CONJURE_FALLBACK_DIRS.map((dir) => path.join(home, dir));

  for (const dir of [...pathDirs, ...fallbackDirs]) {
    if (dir === '') continue;
    const candidate = path.join(dir, CONJURE_BINARY);
    try {
      // X_OK alone passes for a directory (search permission), which execFile
      // would then fail to spawn with EISDIR instead of the ENOENT that
      // carries the install instructions; require a regular file.
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Unreadable, missing or non-executable: keep looking.
      continue;
    }
  }
  return CONJURE_BINARY;
}

const defaultCommandRunner: ConjureCommandRunner = async (args) =>
  await new Promise<ConjureCommandResult>((resolve) => {
    execFile(
      resolveConjureBinary(),
      args,
      { timeout: DEPLOY_TIMEOUT_MS, maxBuffer: DEPLOY_MAX_OUTPUT_BYTES },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout, stderr });
          return;
        }
        const failure = error as NodeJS.ErrnoException & { code?: unknown };
        // execFile reports a non-zero exit as a numeric `code` and a failure
        // to even start the process as a string errno.
        const exitCode = typeof failure.code === 'number' ? failure.code : 1;
        resolve({
          exitCode,
          stdout,
          stderr,
          ...(typeof failure.code === 'string'
            ? { spawnErrorCode: failure.code }
            : {}),
        });
      }
    );
  });

/** Message from Conjure's `--json` error envelope, when it emitted one. */
function parseConjureErrorMessage(stderr: string): string | undefined {
  for (const line of stderr.split('\n').reverse()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed === null || typeof parsed !== 'object') continue;
      const envelope = (parsed as { error?: unknown }).error;
      if (envelope === null || typeof envelope !== 'object') continue;
      const message = (envelope as { message?: unknown }).message;
      if (typeof message === 'string' && message !== '') return message;
    } catch {
      // Prose diagnostics share stderr with the JSON envelope; a line that
      // does not parse is prose, not a failure to report.
      continue;
    }
  }
  return undefined;
}

/**
 * Deploy failures that mean this host has no Conjure identity at all, rather
 * than a publish that could have worked: the CLI is absent, or Conjure
 * refused a deploy that carried no credential. Both are properties of the
 * machine, so a retry on the same host fails the same way forever.
 *
 * A rejected credential is deliberately not in this set. That one is a real
 * misconfiguration - the wrong token identity for an existing site - and has
 * to stay loud.
 */
const MISSING_CONJURE_IDENTITY_REASONS: ReadonlySet<string> = new Set([
  'conjure_cli_missing',
  'conjure_auth_missing',
]);

/** Whether a failed deploy proves this host can never publish, as above. */
export function isMissingConjureIdentity(error: unknown): boolean {
  if (!(error instanceof MetaError)) return false;
  const reason = error.metadata?.reason;
  return (
    typeof reason === 'string' && MISSING_CONJURE_IDENTITY_REASONS.has(reason)
  );
}

/**
 * Deploys `directory` to the Conjure site `slug` and returns its live URL.
 * Deploy and activate are a single Conjure operation, so a successful return
 * means the new version is already serving.
 */
export async function deployDashboardSite(options: {
  directory: string;
  slug: string;
  runner?: ConjureCommandRunner;
  env?: NodeJS.ProcessEnv;
}): Promise<ConjureDeployResult> {
  const { directory, slug } = options;
  const runner = options.runner ?? defaultCommandRunner;
  const env = options.env ?? process.env;

  const result = await runner(['deploy', directory, '--site', slug, '--json']);

  if (result.spawnErrorCode === 'ENOENT') {
    throw new MetaError(
      'The `conjure` CLI is not installed on this machine (not on PATH, not in ~/.local/bin or ~/bin); install it from https://downloads.factory.ai/conjure (the version in LATEST, under releases/<version>/<os>/<arch>/conjure) so dashboard publishing can upload the workstream dashboard',
      { key: slug, reason: 'conjure_cli_missing' }
    );
  }

  if (result.exitCode !== 0) {
    const detail = parseConjureErrorMessage(result.stderr);
    if (result.exitCode === CONJURE_EXIT_AUTH) {
      const hasToken =
        env.CONJURE_TOKEN !== undefined && env.CONJURE_TOKEN !== '';
      throw new MetaError(
        hasToken
          ? 'Conjure rejected the deploy: the configured CONJURE_TOKEN does not own this dashboard site. Every workstream dashboard must be deployed by the same token identity that created it'
          : 'Conjure rejected the deploy because no token is configured; set CONJURE_TOKEN (and CONJURE_SERVER) in the publishing environment',
        {
          key: slug,
          // A token that does not own the site is a misconfiguration a human
          // can correct; no token at all is a property of the host. Callers
          // that can degrade to an unpublished dashboard need to tell those
          // apart, so they do not swallow the former.
          reason: hasToken ? 'conjure_auth_failed' : 'conjure_auth_missing',
          ...(detail !== undefined ? { errorMessage: detail } : {}),
        }
      );
    }
    throw new MetaError('Conjure dashboard deploy failed', {
      key: slug,
      count: result.exitCode,
      ...(detail !== undefined
        ? { errorMessage: detail }
        : { errorMessage: result.stderr.trim().slice(0, 500) }),
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    throw new MetaError('Conjure deploy output was not valid JSON', {
      key: slug,
      cause: error,
    });
  }
  const url =
    parsed !== null && typeof parsed === 'object'
      ? (parsed as { url?: unknown }).url
      : undefined;
  if (typeof url !== 'string' || url === '') {
    throw new MetaError('Conjure deploy output did not include a site URL', {
      key: slug,
    });
  }
  const seq =
    parsed !== null && typeof parsed === 'object'
      ? (parsed as { seq?: unknown }).seq
      : undefined;

  return { url, version: typeof seq === 'number' ? seq : undefined };
}
