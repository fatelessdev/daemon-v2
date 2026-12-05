import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';

import * as yaml from 'js-yaml';

import {
  ComputerScmAuthentication,
  SCM_CREDENTIAL_ENV_HOME_PATH,
  SCM_CREDENTIAL_STATUS_HOME_PATH,
} from '@factory/common/api/v0/computers';
import { IntegrationType } from '@factory/common/integrations';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { buildEnvFileContent } from '@factory/utils/computers';
import { isErrnoException } from '@factory/utils/errors';
import {
  getGitAliasIdentityPatterns,
  getSshIdentityPatterns,
} from '@factory/utils/git';
import { isRecord } from '@factory/utils/json';

import { readOptionalFile } from '../../utils/read-optional-file';
import { ScmConfigConflictReason, ScmConfigTarget } from './enums';
import { LegacyOwnedStateSchema, OwnedStateSchema } from './schemas';

import type { OwnedState } from './schemas';
import type {
  GitConfigRunner,
  InstallScmCredentialsParams,
  InstallScmCredentialsResult,
  InstallableScmCredential,
  ScmConfigConflict,
  ScmCredentialStatusFile,
  ScmGitIdentity,
} from './types';

const GITHUB_INTEGRATIONS: ReadonlySet<IntegrationType> = new Set([
  IntegrationType.GITHUB,
  IntegrationType.GITHUB_ES,
]);
const GITLAB_INTEGRATIONS: ReadonlySet<IntegrationType> = new Set([
  IntegrationType.GITLAB,
  IntegrationType.GITLAB_SH,
]);

/**
 * Hosts are interpolated into credential URLs, YAML keys, and git config
 * section names, so anything beyond a hostname and optional port is refused.
 */
const SAFE_HOST_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/;

function isSafeScmHost(host: string): boolean {
  return SAFE_HOST_PATTERN.test(host);
}

const OWNED_ENTRIES_KEYS = [
  'gitCredentialStoreEntries',
  'ghEntries',
  'ghHostEnvironmentEntries',
  'glabEntries',
] as const;
type OwnedEntriesKey = (typeof OWNED_ENTRIES_KEYS)[number];

const EMPTY_STATE: OwnedState = {
  version: 3,
  gitCredentialStoreEntries: [],
  ghEntries: [],
  ghHostEnvironmentEntries: [],
  glabEntries: [],
};

interface Ownership {
  entries: ReadonlySet<string>;
  legacyHosts: ReadonlySet<string>;
}

interface LoadedState {
  state: OwnedState;
  legacyHosts: Record<OwnedEntriesKey, ReadonlySet<string>>;
}

interface NativeHostRenderParams {
  existing: string | null;
  owned: Ownership;
  credentials: readonly InstallableScmCredential[];
  retainedHosts: ReadonlySet<string>;
  retainAll?: boolean;
  expiredHosts?: ReadonlySet<string>;
}

interface RenderedNativeHosts {
  content: string | null;
  ownedHosts: string[];
  ownedEntries: string[];
  conflicts: ScmConfigConflict[];
}

function fingerprint(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\0')).digest('hex');
}

function isOwned(owned: Ownership, host: string, entry: string): boolean {
  return owned.entries.has(entry) || owned.legacyHosts.has(host);
}

export function getScmConfigPaths(
  homeDir: string,
  environment: Readonly<Record<string, string | undefined>> = {}
) {
  const factoryScmDir = join(homeDir, '.config', 'factory', 'scm');
  const configDir = environment.XDG_CONFIG_HOME || join(homeDir, '.config');
  const ghConfigDir = environment.GH_CONFIG_DIR || join(configDir, 'gh');
  const legacyGlabConfigDir = join(homeDir, '.config', 'glab-cli');
  const glabConfigDir =
    environment.GLAB_CONFIG_DIR ||
    (existsSync(join(legacyGlabConfigDir, 'config.yml'))
      ? legacyGlabConfigDir
      : join(configDir, 'glab-cli'));
  return {
    gitConfig: environment.GIT_CONFIG_GLOBAL || join(homeDir, '.gitconfig'),
    gitCredentialStore: join(homeDir, '.git-credentials'),
    gitXdgCredentialStore: join(configDir, 'git', 'credentials'),
    gitHttpHeaders: join(factoryScmDir, 'http-headers.gitconfig'),
    gitHostConfig: join(factoryScmDir, 'git-hosts.gitconfig'),
    gitIdentities: join(factoryScmDir, 'git-identities'),
    ghConfig: join(ghConfigDir, 'config.yml'),
    ghHosts: join(ghConfigDir, 'hosts.yml'),
    environment: join(homeDir, SCM_CREDENTIAL_ENV_HOME_PATH),
    glabConfig: join(glabConfigDir, 'config.yml'),
    state: join(factoryScmDir, 'state.json'),
    status: join(homeDir, SCM_CREDENTIAL_STATUS_HOME_PATH),
  };
}

function createDefaultGitConfigRunner(
  environment: Readonly<Record<string, string | undefined>> | undefined
): GitConfigRunner {
  return (args) =>
    new Promise((resolve, reject) => {
      execFile(
        'git',
        args,
        { timeout: 15_000, env: environment },
        (error, stdout) => {
          // `git config --get*` exits 1 when the key is unset.
          if (error && error.code !== 1) {
            reject(error);
            return;
          }
          resolve(stdout);
        }
      );
    });
}

async function resolveFileTarget(file: string): Promise<string> {
  const metadata = await lstat(file).catch((error) => {
    if (isErrnoException(error) && error.code === 'ENOENT') return undefined;
    throw error;
  });
  // A dangling link fails closed rather than becoming an unrelated regular file.
  return metadata ? realpath(file) : file;
}

/** Acquires Git's target lock, following dotfile symlinks without replacing them. */
async function lockGitFile(
  file: string
): Promise<{ target: string; lock: string }> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const target = await resolveFileTarget(file);
  const lock = `${target}.lock`;
  // Never remove a lock we did not acquire.
  await writeFile(lock, '', { flag: 'wx', mode: 0o600 });
  return { target, lock };
}

/**
 * Replaces `path` atomically with owner-only permissions, skipping the write
 * when the content is unchanged so CLIs never observe needless churn.
 */
async function writePrivateFileIfChanged(
  path: string,
  content: string,
  existing: string | null,
  options?: { verifyUnchanged: boolean }
): Promise<boolean> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const target = await resolveFileTarget(path);
  if (existing === content) {
    await chmod(target, 0o600);
    return true;
  }
  const tmpPath = `${target}.factory-${randomBytes(6).toString('hex')}`;
  try {
    await writeFile(tmpPath, content, { mode: 0o600 });
    // Manual CLI logins do not share our journal lock. Reconcile again if
    // they changed the file while we were preparing the replacement.
    if (
      options?.verifyUnchanged &&
      ((await resolveFileTarget(path)) !== target ||
        (await readOptionalFile(target)) !== existing)
    ) {
      return false;
    }
    await rename(tmpPath, target);
    return true;
  } finally {
    await rm(tmpPath, { force: true });
  }
}

async function readOwnedState(path: string): Promise<LoadedState> {
  const noLegacyHosts = {
    gitCredentialStoreEntries: new Set<string>(),
    ghEntries: new Set<string>(),
    ghHostEnvironmentEntries: new Set<string>(),
    glabEntries: new Set<string>(),
  };
  const raw = await readOptionalFile(path);
  if (raw === null) return { state: EMPTY_STATE, legacyHosts: noLegacyHosts };
  const json: unknown = JSON.parse(raw);
  if (
    typeof json === 'object' &&
    json !== null &&
    'version' in json &&
    typeof json.version === 'number' &&
    json.version > 4
  ) {
    // An older daemon cannot know how a newer version represents ownership.
    // Stop before touching any managed config or rewriting the state file.
    throw new MetaError('SCM credential state requires a newer daemon version');
  }
  const parsed = OwnedStateSchema.safeParse(json);
  if (parsed.success) {
    const carried = parsed.data.legacyHosts;
    return {
      // v3 prevents an older v2 writer from discarding environment ownership.
      state: { ...parsed.data, version: parsed.data.version === 4 ? 4 : 3 },
      legacyHosts: carried
        ? {
            gitCredentialStoreEntries: new Set(
              carried.gitCredentialStoreEntries
            ),
            ghEntries: new Set(carried.ghEntries),
            ghHostEnvironmentEntries: new Set<string>(),
            glabEntries: new Set(carried.glabEntries),
          }
        : noLegacyHosts,
    };
  }
  const legacy = LegacyOwnedStateSchema.safeParse(json);
  if (!legacy.success) {
    throw new MetaError('SCM credential ownership state is invalid');
  }
  return {
    state: {
      ...EMPTY_STATE,
      ...(legacy.data.gitIdentity
        ? { gitIdentity: legacy.data.gitIdentity }
        : {}),
      legacyHosts: {
        gitCredentialStoreEntries: legacy.data.gitCredentialStoreHosts,
        ghEntries: legacy.data.ghHosts,
        glabEntries: legacy.data.glabHosts,
      },
    },
    legacyHosts: {
      gitCredentialStoreEntries: new Set(legacy.data.gitCredentialStoreHosts),
      ghEntries: new Set(legacy.data.ghHosts),
      ghHostEnvironmentEntries: new Set<string>(),
      glabEntries: new Set(legacy.data.glabHosts),
    },
  };
}

function isRetained(
  host: string,
  params: Pick<
    InstallScmCredentialsParams,
    'retainedHosts' | 'retainAll' | 'expiredHosts'
  >
): boolean {
  return (
    !params.expiredHosts?.has(host) &&
    (params.retainAll === true || params.retainedHosts.has(host))
  );
}

function usesHttpHeader(credential: InstallableScmCredential): boolean {
  return (
    credential.authentication === ComputerScmAuthentication.Bearer ||
    credential.authenticationScope !== undefined
  );
}

/** Native targets containing a credential, excluding helper-only wiring. */
export function getScmCredentialTargets(
  credential: InstallableScmCredential
): ScmConfigTarget[] {
  const targets = [
    usesHttpHeader(credential)
      ? ScmConfigTarget.GitHttpHeaders
      : ScmConfigTarget.GitCredentialStore,
  ];
  if (GITHUB_INTEGRATIONS.has(credential.integration))
    targets.push(ScmConfigTarget.Gh);
  if (GITLAB_INTEGRATIONS.has(credential.integration))
    targets.push(ScmConfigTarget.Glab);
  return targets;
}

// ---------------------------------------------------------------------------
// ~/.git-credentials
// ---------------------------------------------------------------------------

function credentialLineHost(line: string): string | null {
  return URL.canParse(line) ? new URL(line).host : null;
}

function canonicalCredentialHost(host: string): string {
  const url = `https://${host}`;
  return URL.canParse(url) ? new URL(url).host : host;
}

function buildCredentialStoreLine(
  credential: InstallableScmCredential
): string {
  const username = encodeURIComponent(credential.username ?? 'x-access-token');
  const password = encodeURIComponent(credential.token);
  return `https://${username}:${password}@${credential.host}`;
}

function renderGitCredentialStore(params: {
  existing: string;
  secondary: string;
  owned: Ownership;
  credentials: readonly InstallableScmCredential[];
  retainedHosts: ReadonlySet<string>;
  retainAll?: boolean;
  expiredHosts?: ReadonlySet<string>;
}): {
  content: string;
  ownedHosts: string[];
  ownedEntries: string[];
  ownedUsernames: ReadonlyMap<string, string>;
  /** Host -> whether all its manual entries omit a repository path. */
  unmanagedHosts: ReadonlyMap<string, boolean>;
  conflicts: ScmConfigConflict[];
} {
  const desiredHosts = new Set(
    params.credentials.map((credential) =>
      canonicalCredentialHost(credential.host)
    )
  );
  const retainedHosts = new Map(
    [...params.retainedHosts].map((host) => [
      canonicalCredentialHost(host),
      host,
    ])
  );
  const expiredHosts = new Set(
    [...(params.expiredHosts ?? [])].map(canonicalCredentialHost)
  );
  const keptLines: string[] = [];
  const ownedUsernames = new Map<string, string>();
  const unmanagedHosts = new Map<string, boolean>();
  const nextEntries = new Set<string>();

  const existingEntries = params.existing
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const host = credentialLineHost(line);
      const entry = fingerprint(line);
      const owned =
        host !== null &&
        (isOwned(params.owned, host, entry) ||
          [...params.owned.legacyHosts].some(
            (ownedHost) => canonicalCredentialHost(ownedHost) === host
          ));
      return { line, host, entry, owned };
    });
  for (const line of [
    ...params.secondary.split('\n'),
    ...existingEntries.filter(({ owned }) => !owned).map((entry) => entry.line),
  ]) {
    const host = credentialLineHost(line);
    if (host === null) continue;
    const { pathname } = new URL(line);
    unmanagedHosts.set(
      host,
      unmanagedHosts.get(host) !== false &&
        (pathname === '' || pathname === '/')
    );
  }
  for (const { line, host, entry, owned } of existingEntries) {
    if (host === null || !owned) {
      keptLines.push(line);
      continue;
    }
    const retainedHost = retainedHosts.get(host);
    if (
      !desiredHosts.has(host) &&
      !unmanagedHosts.has(host) &&
      !expiredHosts.has(host) &&
      (params.retainAll === true || retainedHost !== undefined)
    ) {
      keptLines.push(line);
      nextEntries.add(entry);
      ownedUsernames.set(
        retainedHost ?? host,
        decodeURIComponent(new URL(line).username)
      );
    }
  }

  const conflicts: ScmConfigConflict[] = [];
  const factoryLines: string[] = [];
  for (const credential of params.credentials) {
    if (unmanagedHosts.has(canonicalCredentialHost(credential.host))) {
      conflicts.push({
        target: ScmConfigTarget.GitCredentialStore,
        reason: ScmConfigConflictReason.UnmanagedEntry,
        host: credential.host,
      });
      continue;
    }
    const line = buildCredentialStoreLine(credential);
    factoryLines.push(line);
    nextEntries.add(fingerprint(line));
    ownedUsernames.set(
      credential.host,
      credential.username ?? 'x-access-token'
    );
  }

  const lines = [...keptLines, ...factoryLines];
  return {
    content: lines.length > 0 ? `${lines.join('\n')}\n` : '',
    ownedHosts: [...ownedUsernames.keys()].sort(),
    ownedEntries: [...nextEntries].sort(),
    ownedUsernames,
    unmanagedHosts,
    conflicts,
  };
}

// ---------------------------------------------------------------------------
// Git http.<scope>.extraHeader include file
// ---------------------------------------------------------------------------

function quoteGitConfigValue(value: string): string {
  return `"${value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n')
    .replaceAll('\t', '\\t')
    .replaceAll('\b', '\\b')}"`;
}

function headerScope(credential: InstallableScmCredential): string {
  return credential.authenticationScope ?? `https://${credential.host}/`;
}

function authorizationHeader(credential: InstallableScmCredential): string {
  if (credential.authentication === ComputerScmAuthentication.Bearer) {
    return `AUTHORIZATION: bearer ${credential.token}`;
  }
  const basic = Buffer.from(
    `${credential.username ?? ''}:${credential.token}`
  ).toString('base64');
  return `AUTHORIZATION: Basic ${basic}`;
}

const HEADER_SECTION_PATTERN =
  /^\[http "((?:[^"\\]|\\.)*)"\]\n\textraHeader = .*\n/gm;

/**
 * Renders the Factory-owned include file. The file is entirely Factory's, so
 * only retained hosts' and retained scopes' previous sections are carried over.
 */
function renderGitHttpHeaders(params: {
  existing: string;
  credentials: readonly InstallableScmCredential[];
  retainedHosts: ReadonlySet<string>;
  retainedScopes?: ReadonlySet<string>;
  retainAll?: boolean;
  expiredHosts?: ReadonlySet<string>;
  expiredScopes?: ReadonlySet<string>;
  blockedScopes?: ReadonlySet<string>;
}): { content: string; hosts: string[] } {
  const desiredHosts = new Set(params.credentials.map((c) => c.host));
  const desiredScopes = new Set(params.credentials.map(headerScope));
  const sections: string[] = [];
  const hosts = new Set<string>();

  for (const match of params.existing.matchAll(HEADER_SECTION_PATTERN)) {
    const scope = match[1]?.replace(/\\(.)/g, '$1') ?? '';
    const host = credentialLineHost(scope);
    if (
      host === null ||
      desiredScopes.has(scope) ||
      params.blockedScopes?.has(scope) ||
      params.expiredHosts?.has(host) ||
      params.expiredScopes?.has(scope)
    )
      continue;
    // Under retainAll a scope that is not being replaced is kept even when
    // another scope on its host is refreshed.
    const retained =
      params.retainAll === true ||
      (!desiredHosts.has(host) && params.retainedHosts.has(host)) ||
      params.retainedScopes?.has(scope) === true;
    if (retained) {
      sections.push(match[0]);
      hosts.add(host);
    }
  }
  for (const credential of params.credentials) {
    sections.push(
      `[http ${quoteGitConfigValue(headerScope(credential))}]\n\textraHeader = ${quoteGitConfigValue(authorizationHeader(credential))}\n`
    );
    hosts.add(credential.host);
  }
  return { content: sections.join(''), hosts: [...hosts] };
}

/**
 * Per-host helper sections for hosts with a Factory credential-store entry.
 * The empty helper clears helpers configured earlier for that host (such as
 * `cache`), which would otherwise answer with an old token before `store`
 * is asked. Manual store logins get only a fallback, without resetting the
 * user's helpers or imposing Factory's username.
 */
function renderCredentialHelperSections(
  usernames: ReadonlyMap<string, string>,
  unmanagedHosts: ReadonlyMap<string, boolean>
): string {
  const managed = [...usernames]
    .map(
      ([host, username]) =>
        `[credential ${quoteGitConfigValue(`https://${host}`)}]\n\thelper = ""\n\thelper = store\n\tuseHttpPath = false\n\tusername = ${quoteGitConfigValue(username)}\n`
    )
    .join('');
  const unmanaged = [...unmanagedHosts]
    .filter(([host]) => isSafeScmHost(host))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(
      ([host, hostOnly]) =>
        `[credential ${quoteGitConfigValue(`https://${host}`)}]\n\thelper = store\n${hostOnly ? '\tuseHttpPath = false\n' : ''}`
    )
    .join('');
  return managed + unmanaged;
}

// ---------------------------------------------------------------------------
// gh and glab YAML config
// ---------------------------------------------------------------------------

type YamlMap = Record<string, unknown>;

/** Bare YAML keys (`token:`, `api_host:`) parse as `null`; treat them as unset. */
function isEmptyYamlValue(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/** Identifies a CLI host entry by the token Factory wrote into it. */
function hostEntryFingerprint(
  host: string,
  entry: unknown,
  tokenKey: string
): string | null {
  if (!isRecord(entry)) return null;
  const token = entry[tokenKey];
  return typeof token === 'string' ? fingerprint(host, token) : null;
}

function mergeHostMap(params: {
  hosts: YamlMap;
  owned: Ownership;
  tokenKey: string;
  entries: ReadonlyMap<string, (previous: YamlMap) => YamlMap>;
  retainedHosts: ReadonlySet<string>;
  retainAll?: boolean;
  expiredHosts?: ReadonlySet<string>;
  target: ScmConfigTarget;
  /** Recover the credential identity, or refuse retention of an unsafe key. */
  retentionHost?: (host: string, entry: string) => string | null;
  /**
   * What remains of a Factory entry being removed, for CLIs that keep other
   * accounts inside the same host entry; undefined deletes the host.
   */
  removeEntry?: (previous: YamlMap, host: string) => YamlMap | undefined;
}): {
  hosts: YamlMap;
  ownedHosts: string[];
  ownedEntries: string[];
  conflicts: ScmConfigConflict[];
} {
  const hosts: YamlMap = { ...params.hosts };
  const nextOwned = new Set<string>();
  const nextEntries = new Set<string>();
  const conflicts: ScmConfigConflict[] = [];
  const entryOf = (host: string) =>
    hostEntryFingerprint(
      host,
      Object.hasOwn(params.hosts, host) ? params.hosts[host] : undefined,
      params.tokenKey
    );
  const isFactoryEntry = (host: string) => {
    const entry = entryOf(host);
    return entry !== null && isOwned(params.owned, host, entry);
  };

  for (const host of Object.keys(params.hosts)) {
    if (params.entries.has(host) || !isFactoryEntry(host)) continue;
    const entry = entryOf(host);
    const retentionHost =
      entry !== null && params.retentionHost
        ? params.retentionHost(host, entry)
        : host;
    if (
      entry !== null &&
      retentionHost !== null &&
      isRetained(retentionHost, params)
    ) {
      nextOwned.add(host);
      nextEntries.add(entry);
    } else {
      const previous = params.hosts[host];
      const remaining = isRecord(previous)
        ? params.removeEntry?.(previous, host)
        : undefined;
      if (remaining) hosts[host] = remaining;
      else delete hosts[host];
    }
  }
  for (const [host, build] of params.entries) {
    const previous = Object.hasOwn(params.hosts, host)
      ? params.hosts[host]
      : undefined;
    const settingsOnly =
      params.target === ScmConfigTarget.Glab &&
      (previous === null ||
        (isRecord(previous) &&
          ['token', 'oauth2_refresh_token', 'job_token'].every((key) =>
            isEmptyYamlValue(previous[key])
          )));
    const incompatibleGlabSettings =
      params.target === ScmConfigTarget.Glab &&
      isRecord(previous) &&
      ((!isEmptyYamlValue(previous.use_keyring) &&
        previous.use_keyring !== false &&
        previous.use_keyring !== 'false') ||
        (!isEmptyYamlValue(previous.api_host) && previous.api_host !== host) ||
        (!isEmptyYamlValue(previous.api_protocol) &&
          previous.api_protocol !== 'https'));
    if (
      incompatibleGlabSettings ||
      (previous !== undefined && !isFactoryEntry(host) && !settingsOnly)
    ) {
      // Keep ownership for later cleanup without claiming this credential
      // is installed: glab will use the keyring or the user's API route.
      const entry = entryOf(host);
      if (incompatibleGlabSettings && entry !== null && isFactoryEntry(host)) {
        nextEntries.add(entry);
      }
      conflicts.push({
        target: params.target,
        reason: ScmConfigConflictReason.UnmanagedEntry,
        host,
      });
      continue;
    }
    const next = build(isRecord(previous) ? previous : {});
    hosts[host] = next;
    nextOwned.add(host);
    const entry = hostEntryFingerprint(host, next, params.tokenKey);
    if (entry !== null) nextEntries.add(entry);
  }
  return {
    hosts,
    ownedHosts: [...nextOwned].sort(),
    ownedEntries: [...nextEntries].sort(),
    conflicts,
  };
}

function parseYamlMap(raw: string | null): YamlMap | null {
  if (raw === null || raw.trim() === '') return {};
  try {
    const parsed: unknown = yaml.load(raw);
    if (parsed === null || parsed === undefined) return {};
    return isRecord(parsed) ? parsed : null;
  } catch (error) {
    // js-yaml messages quote nearby source lines, which can include tokens,
    // so only the error's name is logged.
    logWarn('[Daemon] Failed to parse SCM CLI config', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return null;
  }
}

/**
 * Serializes YAML maps with empty scalars for `null` so Go CLIs (`glab`, `gh`)
 * reading raw YAML nodes see empty settings instead of the literal `"null"`.
 */
function dumpYaml(value: YamlMap): string {
  return Object.keys(value).length === 0
    ? ''
    : yaml.dump(value, { lineWidth: -1, styles: { '!!null': 'empty' } });
}

/**
 * Returns the new file content, or null when nothing changed so a user's file
 * is never reformatted just because Factory read it.
 */
function dumpYamlIfChanged(next: YamlMap, previous: YamlMap): string | null {
  const content = dumpYaml(next);
  return content === dumpYaml(previous) ? null : content;
}

function containsNullValue(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === null) return true;
  if (typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => containsNullValue(item, seen));
  }
  if (isRecord(value)) {
    return Object.values(value).some((item) => containsNullValue(item, seen));
  }
  return false;
}

function hasExplicitNullNode(
  parsed: unknown,
  failsafe: unknown,
  seen = new Set<unknown>()
): boolean {
  if (parsed === null) {
    return typeof failsafe === 'string' && failsafe.length > 0;
  }
  if (typeof parsed !== 'object' || seen.has(parsed)) return false;
  seen.add(parsed);
  if (Array.isArray(parsed) && Array.isArray(failsafe)) {
    return parsed.some((item, index) =>
      hasExplicitNullNode(item, failsafe[index], seen)
    );
  }
  if (isRecord(parsed) && isRecord(failsafe)) {
    return Object.entries(parsed).some(
      ([key, value]) =>
        Object.hasOwn(failsafe, key) &&
        hasExplicitNullNode(value, failsafe[key], seen)
    );
  }
  return false;
}

/**
 * Detects YAML null values serialized with explicit tokens (`null`, `~`) so
 * managed glab configs written with literal nulls are repaired in place.
 */
function hasExplicitNullScalar(raw: string | null, parsed: YamlMap): boolean {
  if (raw === null || !containsNullValue(parsed)) return false;
  try {
    const failsafe: unknown = yaml.load(raw, {
      schema: yaml.FAILSAFE_SCHEMA,
    });
    return hasExplicitNullNode(parsed, failsafe);
  } catch (error) {
    // js-yaml messages quote nearby source lines, which can include tokens,
    // so only the error's name is logged.
    logWarn('[Daemon] Failed to inspect SCM CLI config null scalars', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return false;
  }
}

/**
 * Removes Factory's account from a gh host entry while keeping other logins
 * the user added under `users`; the first remaining login becomes active.
 */
function removeFactoryGhAccount(
  entry: YamlMap,
  host: string,
  owned: Ownership,
  retainedEntries: ReadonlySet<string>
): YamlMap | undefined {
  const users = entry.users;
  if (!isRecord(users)) return undefined;
  const remaining = Object.fromEntries(
    Object.entries(users).filter(([login, user]) => {
      // gh's null account marker refers to the owned top-level token.
      if (user === null && login === entry.user) return false;
      const hash = hostEntryFingerprint(host, user, 'oauth_token');
      return (
        hash === null ||
        retainedEntries.has(hash) ||
        !(
          owned.entries.has(hash) ||
          (owned.legacyHosts.has(host) &&
            isRecord(user) &&
            user.oauth_token === entry.oauth_token)
        )
      );
    })
  );
  const [active] = Object.keys(remaining);
  if (active === undefined) return undefined;
  const {
    oauth_token: _factoryToken,
    user: _factoryUser,
    users: _users,
    ...rest
  } = entry;
  const activeEntry = remaining[active];
  const activeToken = isRecord(activeEntry)
    ? activeEntry.oauth_token
    : undefined;
  return {
    ...rest,
    user: active,
    ...(typeof activeToken === 'string' ? { oauth_token: activeToken } : {}),
    users: remaining,
  };
}

function parseOwnedGhHostEnvironment(content: string): string | undefined {
  const match = /^GH_HOST="([^"\n]+)"\n?$/.exec(content);
  return match?.[1];
}

type GhSelection = { kind: 'default' } | { kind: 'pinned'; host: string };

/** Recover full credential identities from legacy portless gh keys. */
function originalGhHost(
  host: string,
  candidates: (string | undefined)[]
): string {
  return (
    candidates.find(
      (candidate) =>
        candidate !== undefined &&
        isSafeScmHost(candidate) &&
        candidate.split(':')[0]?.toLowerCase() === host.toLowerCase()
    ) ?? host
  );
}

function selectGhHost(params: {
  credentials: readonly InstallableScmCredential[];
  hosts: YamlMap;
  owned: Ownership;
  entryHosts: Readonly<Record<string, string>>;
  previousHost: string | undefined;
  retainedHosts: ReadonlySet<string>;
  retainAll?: boolean;
  expiredHosts?: ReadonlySet<string>;
}): GhSelection {
  const usable = new Set(
    params.credentials.map((credential) => credential.host.toLowerCase())
  );
  for (const [host, value] of Object.entries(params.hosts)) {
    // Fresh credentials replace this config entry, including its old port.
    if (
      params.credentials.some(
        (credential) =>
          credential.host.split(':')[0]?.toLowerCase() ===
          host.split(':')[0]?.toLowerCase()
      )
    )
      continue;
    const entry = hostEntryFingerprint(host, value, 'oauth_token');
    const ownedEntries = new Set<string>();
    if (entry !== null && isOwned(params.owned, host, entry))
      ownedEntries.add(entry);
    if (isRecord(value) && isRecord(value.users)) {
      for (const account of Object.values(value.users)) {
        const hash = hostEntryFingerprint(host, account, 'oauth_token');
        if (hash !== null && params.owned.entries.has(hash))
          ownedEntries.add(hash);
      }
    }
    for (const ownedEntry of ownedEntries) {
      const originalHost = originalGhHost(host, [
        params.entryHosts[ownedEntry],
        ...params.retainedHosts,
        params.previousHost,
      ]);
      if (isRetained(originalHost, params)) {
        usable.add(originalHost.toLowerCase());
      }
    }
  }
  const [host] = usable;
  return usable.size === 1 && host?.includes(':')
    ? { kind: 'pinned', host }
    : { kind: 'default' };
}

function renderGhHostEnvironment(params: {
  existing: string | null;
  ownedEntries: ReadonlySet<string>;
  selection: GhSelection;
  requireDefault: boolean;
}): {
  content: string | null;
  ownedEntries: string[];
  host: string | undefined;
  conflict?: ScmConfigConflict;
} {
  const existing = params.existing ?? '';
  const existingEntry = existing === '' ? undefined : fingerprint(existing);
  const ownsExisting =
    existingEntry !== undefined && params.ownedEntries.has(existingEntry);
  const unmanagedHost =
    existing !== '' && !ownsExisting
      ? parseOwnedGhHostEnvironment(existing)
      : undefined;
  const host =
    params.selection.kind === 'pinned' ? params.selection.host : undefined;

  if (existing !== '' && !ownsExisting) {
    if (
      (host !== undefined &&
        unmanagedHost?.toLowerCase() === host.toLowerCase()) ||
      (host === undefined && !params.requireDefault)
    ) {
      return {
        content: null,
        ownedEntries: [],
        host: unmanagedHost,
      };
    }
    return {
      content: null,
      ownedEntries: [],
      host: undefined,
      conflict: {
        target: ScmConfigTarget.Environment,
        reason: ScmConfigConflictReason.UnmanagedEntry,
        ...(host ? { host } : {}),
      },
    };
  }

  const content =
    host === undefined ? '' : buildEnvFileContent({ GH_HOST: host });
  return {
    content: content === existing ? null : content,
    ownedEntries: content === '' ? [] : [fingerprint(content)],
    host,
  };
}

/** Marks a hand-written hosts file as the current gh multi-account format. */
async function ensureGhConfigVersion(path: string): Promise<boolean> {
  const existing = await readOptionalFile(path);
  if (existing === null || existing.trim() === '') {
    return writePrivateFileIfChanged(path, 'version: 1\n', existing, {
      verifyUnchanged: true,
    });
  }
  const config = parseYamlMap(existing);
  if (config === null) return false;
  if (!isEmptyYamlValue(config.version)) return true;
  return writePrivateFileIfChanged(
    path,
    dumpYaml({ ...config, version: 1 }),
    existing,
    { verifyUnchanged: true }
  );
}

function renderGhHosts(
  params: NativeHostRenderParams & {
    entryHosts: Readonly<Record<string, string>>;
    originalHosts: (string | undefined)[];
  }
): RenderedNativeHosts & { entryHosts: Record<string, string> } {
  const hosts = parseYamlMap(params.existing);
  if (hosts === null) {
    return {
      content: null,
      ownedHosts: [],
      ownedEntries: [...params.owned.entries],
      entryHosts: { ...params.entryHosts },
      conflicts: [
        {
          target: ScmConfigTarget.Gh,
          reason: ScmConfigConflictReason.UnreadableConfig,
        },
      ],
    };
  }

  const conflicts: ScmConfigConflict[] = [];
  const entries = new Map<string, (previous: YamlMap) => YamlMap>();
  const desiredEntryHosts: Record<string, string> = {};
  for (const credential of params.credentials) {
    const hasPort = credential.host.includes(':');
    if (hasPort) {
      conflicts.push({
        target: ScmConfigTarget.Gh,
        reason: ScmConfigConflictReason.UnsupportedHost,
        host: credential.host,
      });
      continue;
    }
    const user = credential.username ?? 'x-access-token';
    // A bare alias would also send this token to the default HTTPS port.
    const configHost = credential.host;
    desiredEntryHosts[fingerprint(configHost, credential.token)] =
      credential.host;
    entries.set(configHost, (previous) => {
      const next: YamlMap = {
        ...previous,
        oauth_token: credential.token,
        user,
        git_protocol: 'https',
      };
      // gh requires an account entry. Existing accounts are reconciled by
      // fingerprint below, never claimed just because their login matches.
      const users = isRecord(previous.users) ? previous.users : {};
      if (!Object.hasOwn(users, user)) {
        next.users = { ...users, [user]: null };
      }
      return next;
    });
  }

  const originalHostForEntry = (host: string, entry: string) =>
    originalGhHost(host, [
      desiredEntryHosts[entry],
      params.entryHosts[entry],
      ...params.originalHosts,
    ]);
  for (const [host, value] of Object.entries(hosts)) {
    const entry = hostEntryFingerprint(host, value, 'oauth_token');
    if (entry === null || !isOwned(params.owned, host, entry)) continue;
    const original = originalHostForEntry(host, entry);
    if (
      original.includes(':') &&
      isRetained(original, params) &&
      !conflicts.some((conflict) => conflict.host === original)
    ) {
      conflicts.push({
        target: ScmConfigTarget.Gh,
        reason: ScmConfigConflictReason.UnsupportedHost,
        host: original,
      });
    }
  }

  // Reconcile every fingerprint-owned account, including inactive logins,
  // independently of the active account's name or ownership.
  const accountHosts = { ...hosts };
  const accountOwnedHosts = new Set<string>();
  const accountOwnedEntries = new Set<string>();
  for (const [host, entry] of Object.entries(hosts)) {
    if (!isRecord(entry) || !isRecord(entry.users)) continue;
    const users = { ...entry.users };
    const desiredToken = entries.get(host)?.({}).oauth_token;
    for (const [login, account] of Object.entries(entry.users)) {
      const hash = hostEntryFingerprint(host, account, 'oauth_token');
      if (
        hash === null ||
        !(
          params.owned.entries.has(hash) ||
          (params.owned.legacyHosts.has(host) &&
            isRecord(account) &&
            account.oauth_token === entry.oauth_token)
        )
      )
        continue;
      if (typeof desiredToken === 'string' && isRecord(account)) {
        users[login] = { ...account, oauth_token: desiredToken };
        accountOwnedHosts.add(host);
        accountOwnedEntries.add(fingerprint(host, desiredToken));
      } else if (
        !originalHostForEntry(host, hash).includes(':') &&
        isRetained(originalHostForEntry(host, hash), params)
      ) {
        accountOwnedHosts.add(host);
        accountOwnedEntries.add(hash);
      } else {
        delete users[login];
      }
    }
    accountHosts[host] = { ...entry, users };
  }

  const merged = mergeHostMap({
    hosts: accountHosts,
    owned: params.owned,
    tokenKey: 'oauth_token',
    entries,
    retainedHosts: params.retainedHosts,
    retainAll: params.retainAll,
    target: ScmConfigTarget.Gh,
    retentionHost: (host, entry) => {
      const original = originalHostForEntry(host, entry);
      return original.includes(':') ? null : original;
    },
    expiredHosts: params.expiredHosts,
    removeEntry: (entry, host) =>
      removeFactoryGhAccount(entry, host, params.owned, accountOwnedEntries),
  });
  const ownedEntries = new Set([
    ...merged.ownedEntries,
    ...accountOwnedEntries,
  ]);
  const entryHosts: Record<string, string> = {};
  for (const [host, value] of Object.entries(merged.hosts)) {
    const accounts = [
      value,
      ...(isRecord(value) && isRecord(value.users)
        ? Object.values(value.users)
        : []),
    ];
    for (const account of accounts) {
      const entry = hostEntryFingerprint(host, account, 'oauth_token');
      if (entry === null || !ownedEntries.has(entry)) continue;
      entryHosts[entry] = originalHostForEntry(host, entry);
    }
  }
  return {
    content: dumpYamlIfChanged(merged.hosts, hosts),
    ownedHosts: [
      ...new Set([...merged.ownedHosts, ...accountOwnedHosts]),
    ].sort(),
    ownedEntries: [...ownedEntries].sort(),
    entryHosts,
    conflicts: [...conflicts, ...merged.conflicts],
  };
}

function renderGlabConfig(params: NativeHostRenderParams): RenderedNativeHosts {
  const config = parseYamlMap(params.existing);
  const existingHosts = config?.hosts ?? {};
  if (config === null || !isRecord(existingHosts)) {
    return {
      content: null,
      ownedHosts: [],
      ownedEntries: [...params.owned.entries],
      conflicts: [
        {
          target: ScmConfigTarget.Glab,
          reason: ScmConfigConflictReason.UnreadableConfig,
        },
      ],
    };
  }

  const entries = new Map<string, (previous: YamlMap) => YamlMap>();
  for (const credential of params.credentials) {
    entries.set(credential.host, (previous) => {
      const {
        is_oauth2: _isOauth2,
        oauth2_refresh_token: _refreshToken,
        oauth2_expiry_date: _expiryDate,
        ...rest
      } = previous;
      return {
        ...rest,
        token: credential.token,
        // glab sends OAuth tokens as Bearer and PATs as PRIVATE-TOKEN.
        ...(credential.gitlabAuthMode === 'oauth2'
          ? { is_oauth2: 'true' }
          : {}),
        api_host: credential.host,
        api_protocol: 'https',
        git_protocol: 'https',
      };
    });
  }

  const merged = mergeHostMap({
    hosts: existingHosts,
    owned: params.owned,
    tokenKey: 'token',
    entries,
    retainedHosts: params.retainedHosts,
    retainAll: params.retainAll,
    expiredHosts: params.expiredHosts,
    target: ScmConfigTarget.Glab,
    removeEntry: ({ token: _token, is_oauth2: _isOauth2, ...settings }) =>
      Object.keys(settings).length > 0 ? settings : undefined,
  });
  const next: YamlMap = { ...config, hosts: merged.hosts };
  if (Object.keys(merged.hosts).length === 0) {
    if (config.hosts === undefined) delete next.hosts;
    else if (config.hosts === null) next.hosts = null;
  }
  const ownedHosts = new Set(merged.ownedHosts);
  const repairTarget: YamlMap = {
    ...config,
    hosts: Object.fromEntries(
      Object.entries(existingHosts).filter(([host]) => ownedHosts.has(host))
    ),
  };
  const content =
    dumpYamlIfChanged(next, config) ??
    (ownedHosts.size > 0 && hasExplicitNullScalar(params.existing, repairTarget)
      ? dumpYaml(next)
      : null);
  return {
    content,
    ownedHosts: merged.ownedHosts,
    ownedEntries: merged.ownedEntries,
    conflicts: merged.conflicts,
  };
}

/** Publish a complete config update under Git's target lock, or leave it intact. */
async function updateGitConfig<T>(
  file: string,
  update: (lock: string) => Promise<T>
): Promise<T> {
  const { target: configFile, lock } = await lockGitFile(file);
  let published = false;
  try {
    const existing = await readOptionalFile(configFile);
    await writeFile(lock, existing ?? '');
    if (existing !== null) await chmod(lock, (await stat(configFile)).mode);
    const result = await update(lock);
    if ((await readFile(lock, 'utf8')) === (existing ?? '')) return result;
    await rename(lock, configFile);
    published = true;
    return result;
  } finally {
    if (!published) await rm(lock, { force: true });
  }
}

/**
 * Included values apply at the include's position. Append fresh sections so
 * a later user/helper write cannot override Factory's host-scoped settings.
 * The caller holds the live config's lock and passes its unpublished copy.
 */
async function moveGitConfigIncludesLast(
  runGitConfig: GitConfigRunner,
  file: string,
  includes: string[]
): Promise<void> {
  const entries = (
    await runGitConfig(['config', '--file', file, '--null', '--list'])
  )
    .split('\0')
    .filter((entry) => entry !== '');
  if (
    includes.every(
      (path, index) =>
        entries.at(index - includes.length) === `include.path\n${path}`
    )
  )
    return;
  for (const path of includes) {
    if (entries.includes(`include.path\n${path}`)) {
      await runGitConfig([
        'config',
        '--file',
        file,
        '--fixed-value',
        '--unset-all',
        'include.path',
        path,
      ]);
    }
  }
  const content = await readFile(file, 'utf8');
  const separator = content === '' || content.endsWith('\n') ? '' : '\n';
  await appendFile(
    file,
    separator +
      includes
        .map((path) => `[include]\n\tpath = ${quoteGitConfigValue(path)}\n`)
        .join('')
  );
}

async function ensureGitConfigIncludesLast(
  runGitConfig: GitConfigRunner,
  file: string,
  includes: string[]
): Promise<void> {
  await updateGitConfig(file, (lock) =>
    moveGitConfigIncludesLast(runGitConfig, lock, includes)
  );
}

// ---------------------------------------------------------------------------
// Host identities and credential-free alias rewrites
// ---------------------------------------------------------------------------

type GitHostConfig = NonNullable<OwnedState['gitHostConfigs']>[number];
type GitHostIdentity = GitHostConfig['identities'][number];
type InstanceAliasRewrite = GitHostConfig['aliases'][number];

function isSafeIdentityValue(value: string): boolean {
  return (
    value.trim() !== '' &&
    Array.from(value).every((char) => {
      const code = char.charCodeAt(0);
      return code > 0x1f && code !== 0x7f;
    })
  );
}

function isSafeHostIdentity(identity: GitHostIdentity): boolean {
  return (
    isSafeScmHost(identity.host) &&
    isSafeIdentityValue(identity.username) &&
    isSafeIdentityValue(identity.email)
  );
}

/** URL prefixes are literal Git rewrite values and also glob prefixes. */
function isSafeHttpPrefix(value: string): boolean {
  if (
    !/^https?:\/\/[A-Za-z0-9.:-]+\/[A-Za-z0-9/._~!$&'()+,;=:@%-]*$/.test(
      value
    ) ||
    !value.endsWith('/') ||
    !URL.canParse(value)
  )
    return false;
  const url = new URL(value);
  return (
    isSafeScmHost(url.host) &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === ''
  );
}

function isSafeAliasRewrite(rewrite: InstanceAliasRewrite): boolean {
  return (
    rewrite.target.startsWith('https://') &&
    isSafeHttpPrefix(rewrite.target) &&
    (isSafeHttpPrefix(rewrite.alias) ||
      /^git@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?:$/.test(rewrite.alias) ||
      /^ssh:\/\/git@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\/$/.test(
        rewrite.alias
      ))
  );
}

/**
 * Content-addressed identity files let the include switch atomically: a failed
 * replacement cannot change the identity selected by the still-active include.
 * Retired, credential-free files remain until computer/template cleanup, since
 * another Git reader may have consumed the old include but not opened them yet.
 */
function renderGitHostConfig(
  config: GitHostConfig,
  identityDir: string
): {
  content: string;
  identityFiles: Map<string, string>;
} {
  const sections: string[] = [];
  const identityFiles = new Map<string, string>();
  if (
    !config.identities.every(isSafeHostIdentity) ||
    !config.aliases.every(isSafeAliasRewrite)
  ) {
    throw new MetaError('SCM host config ownership state is invalid');
  }
  for (const { target, alias } of config.aliases) {
    sections.push(
      `[url ${quoteGitConfigValue(target)}]\n\tinsteadOf = ${quoteGitConfigValue(alias)}\n`
    );
  }
  for (const identity of config.identities) {
    const path = join(
      identityDir,
      `${fingerprint(identity.host, identity.username, identity.email)}.gitconfig`
    );
    identityFiles.set(
      path,
      `[user]\n\tname = ${quoteGitConfigValue(identity.username)}\n\temail = ${quoteGitConfigValue(identity.email)}\n`
    );
    const patterns = new Set([
      `https://${identity.host}/**`,
      `https://*@${identity.host}/**`,
      ...getSshIdentityPatterns(identity.host),
      ...config.aliases
        .filter(({ target }) => new URL(target).host === identity.host)
        .flatMap(({ alias }) => getGitAliasIdentityPatterns(alias)),
    ]);
    for (const pattern of patterns) {
      sections.push(
        `[includeIf ${quoteGitConfigValue(`hasconfig:remote.*.url:${pattern}`)}]\n\tpath = ${quoteGitConfigValue(path)}\n`
      );
    }
  }
  return { content: sections.join(''), identityFiles };
}

async function applyGitHostConfig(params: {
  install: InstallScmCredentialsParams;
  paths: ReturnType<typeof getScmConfigPaths>;
  runGitConfig: GitConfigRunner;
  owned: readonly GitHostConfig[];
  claim: (configs: GitHostConfig[]) => Promise<void>;
  reconciled: (config: GitHostConfig) => void;
}): Promise<ScmConfigConflict[]> {
  const { install, paths, runGitConfig } = params;
  const conflict = (reason: ScmConfigConflictReason): ScmConfigConflict => ({
    target: ScmConfigTarget.GitHostConfig,
    reason,
  });
  const existing = await readOptionalFile(paths.gitHostConfig);
  const owned = params.owned.map((config) => ({
    config,
    ...renderGitHostConfig(config, paths.gitIdentities),
  }));
  const current = owned.find((config) => config.content === existing);
  if (existing !== null && current === undefined) {
    return [conflict(ScmConfigConflictReason.UnmanagedEntry)];
  }
  const previous: GitHostConfig = current?.config ?? {
    identities: [],
    aliases: [],
  };
  const currentFiles = current?.identityFiles ?? new Map<string, string>();
  // A user edit inside an owned identity file also relinquishes ownership.
  for (const [path, content] of currentFiles) {
    const actual = await readOptionalFile(path);
    if (actual !== null && actual !== content) {
      return [conflict(ScmConfigConflictReason.UnmanagedEntry)];
    }
  }
  const identities = new Map(
    (install.gitHostIdentities ?? [])
      .filter(isSafeHostIdentity)
      .map((identity) => [identity.host, identity])
  );
  const aliases = new Map(
    (install.instanceAliasRewrites ?? [])
      .filter(isSafeAliasRewrite)
      .map((alias) => [alias.alias, alias])
  );
  const invalidIdentities = (install.gitHostIdentities ?? []).some(
    (identity) => !isSafeHostIdentity(identity)
  );
  const invalidAliases = (install.instanceAliasRewrites ?? []).some(
    (alias) => !isSafeAliasRewrite(alias)
  );
  const retainedHosts = new Set([
    ...install.retainedHosts,
    ...(install.retainedGitIdentityHosts ?? []),
  ]);
  const retained = (host: string) =>
    install.retainAll === true ||
    install.retainAllGitHostConfig === true ||
    retainedHosts.has(host);
  for (const identity of previous.identities) {
    if (
      !identities.has(identity.host) &&
      (install.gitHostIdentities === undefined ||
        invalidIdentities ||
        install.retainGitHostIdentities === true ||
        retained(identity.host))
    ) {
      identities.set(identity.host, identity);
    }
  }
  for (const alias of previous.aliases) {
    if (
      !aliases.has(alias.alias) &&
      (install.instanceAliasRewrites === undefined ||
        invalidAliases ||
        install.retainInstanceAliasRewrites === true ||
        retained(new URL(alias.target).host))
    ) {
      aliases.set(alias.alias, alias);
    }
  }
  const next: GitHostConfig = {
    identities: [...identities.values()].sort((a, b) =>
      a.host.localeCompare(b.host)
    ),
    aliases: [...aliases.values()].sort((a, b) =>
      a.alias.localeCompare(b.alias)
    ),
  };
  const rendered = renderGitHostConfig(next, paths.gitIdentities);
  for (const [path, content] of rendered.identityFiles) {
    const actual = await readOptionalFile(path);
    if (actual !== null && actual !== content) {
      return [conflict(ScmConfigConflictReason.UnmanagedEntry)];
    }
  }
  // Claim both sides before creating any file. The next sync recognizes
  // either side of a stopped rename. Inactive identity files remain reader-safe.
  await params.claim(
    current && current.content !== rendered.content ? [previous, next] : [next]
  );
  for (const [path, content] of rendered.identityFiles) {
    await writePrivateFileIfChanged(
      path,
      content,
      await readOptionalFile(path)
    );
  }
  if (
    !(await writePrivateFileIfChanged(
      paths.gitHostConfig,
      rendered.content,
      existing,
      { verifyUnchanged: true }
    ))
  ) {
    return [conflict(ScmConfigConflictReason.UnmanagedEntry)];
  }
  if (rendered.content !== '') {
    await ensureGitConfigIncludesLast(runGitConfig, paths.gitConfig, [
      paths.gitHostConfig,
      ...((await readOptionalFile(paths.gitHttpHeaders)) !== null
        ? [paths.gitHttpHeaders]
        : []),
    ]);
  } else {
    const includes = await runGitConfig([
      'config',
      '--file',
      paths.gitConfig,
      '--get-all',
      'include.path',
    ]);
    if (includes.split('\n').includes(paths.gitHostConfig)) {
      await runGitConfig([
        'config',
        '--file',
        paths.gitConfig,
        '--fixed-value',
        '--unset-all',
        'include.path',
        paths.gitHostConfig,
      ]);
    }
  }
  // Host identity comes after global user writes; helper wiring remains last.
  if ((await readOptionalFile(paths.gitHttpHeaders)) !== null) {
    await ensureGitConfigIncludesLast(runGitConfig, paths.gitConfig, [
      paths.gitHttpHeaders,
    ]);
  }
  params.reconciled(next);
  return invalidIdentities || invalidAliases
    ? [conflict(ScmConfigConflictReason.UnsupportedHost)]
    : [];
}

// ---------------------------------------------------------------------------
// ~/.gitconfig wiring
// ---------------------------------------------------------------------------

function isSameIdentityField(
  value: string,
  field: keyof ScmGitIdentity,
  ...identities: (ScmGitIdentity | undefined)[]
): boolean {
  return identities.some((identity) => identity?.[field] === value);
}

/**
 * Applies the identity only when the user has not set their own: either no
 * identity is configured, or the configured one is what Factory wrote. A
 * pending identity was claimed before a write that may have stopped after
 * the first field, so each field may match the pending or the earlier one.
 */
async function applyGitIdentity(params: {
  runGitConfig: GitConfigRunner;
  file: string;
  identity: ScmGitIdentity;
  ownedIdentity: ScmGitIdentity | undefined;
  pendingIdentities: readonly ScmGitIdentity[];
  onlyIfUnset?: boolean;
  beforeWrite: (
    previousPending: ScmGitIdentity[],
    identity: ScmGitIdentity
  ) => Promise<void>;
}): Promise<{ owned: ScmGitIdentity | undefined; conflict: boolean }> {
  const { runGitConfig, file, ownedIdentity, pendingIdentities } = params;
  const read = async (key: string) =>
    runGitConfig([
      'config',
      '--global',
      ...(params.onlyIfUnset ? ['--includes'] : []),
      '--get',
      key,
    ]);
  const rawName = await read('user.name');
  const rawEmail = await read('user.email');
  const name = rawName.trim();
  const email = rawEmail.trim();
  const identity = params.onlyIfUnset
    ? {
        name:
          rawName === '' ? params.identity.name : rawName.replace(/\n$/, ''),
        email:
          rawEmail === '' ? params.identity.email : rawEmail.replace(/\n$/, ''),
      }
    : params.identity;
  const unset = name === '' && email === '';
  const allowEmpty = pendingIdentities.length > 0;
  const factoryOwned =
    (ownedIdentity !== undefined || pendingIdentities.length > 0) &&
    ((allowEmpty && name === '') ||
      isSameIdentityField(name, 'name', ownedIdentity, ...pendingIdentities)) &&
    ((allowEmpty && email === '') ||
      isSameIdentityField(email, 'email', ownedIdentity, ...pendingIdentities));
  if (params.onlyIfUnset && rawName !== '' && rawEmail !== '') {
    // Recover a completed write whose final journal save failed, without
    // replacing either field with the newly suggested fallback.
    return { owned: factoryOwned ? identity : undefined, conflict: false };
  }
  if (!params.onlyIfUnset && !unset && !factoryOwned) {
    return {
      owned: undefined,
      conflict: name !== identity.name || email !== identity.email,
    };
  }
  if (name === identity.name && email === identity.email) {
    return { owned: identity, conflict: false };
  }
  // At most one prior pending identity per field is needed to recognize what
  // is actually on disk. Repeated failed replacements cannot grow the journal.
  const previousPending = [
    ...new Set([
      pendingIdentities.find((pending) => pending.name === name),
      pendingIdentities.find((pending) => pending.email === email),
    ]),
  ].filter((pending) => pending !== undefined);
  // Never claim a user's other field just because we filled the missing one.
  const canOwn = params.onlyIfUnset
    ? (rawName === '' && rawEmail === '') || factoryOwned
    : true;
  if (canOwn) await params.beforeWrite(previousPending, identity);
  if (params.onlyIfUnset ? rawName === '' : name !== identity.name) {
    await runGitConfig(['config', '--file', file, 'user.name', identity.name]);
  }
  if (params.onlyIfUnset ? rawEmail === '' : email !== identity.email) {
    await runGitConfig([
      'config',
      '--file',
      file,
      'user.email',
      identity.email,
    ]);
  }
  return { owned: canOwn ? identity : undefined, conflict: false };
}

function isUnreadable(conflicts: readonly ScmConfigConflict[]): boolean {
  return conflicts.some(
    (conflict) => conflict.reason === ScmConfigConflictReason.UnreadableConfig
  );
}

/**
 * Installs SCM credentials into the native git, gh, and glab configuration,
 * touching only entries Factory wrote before (tracked in a state file) so a
 * user's own logins survive. Each target fails independently and is reported
 * in `failedTargets`; an entry the user owns for the same host is reported as
 * a conflict and left alone.
 */
export async function installScmCredentials(
  params: InstallScmCredentialsParams
): Promise<InstallScmCredentialsResult> {
  const runGitConfig =
    params.runGitConfig ?? createDefaultGitConfigRunner(params.environment);
  const paths = getScmConfigPaths(params.homeDir, params.environment);
  const { state, legacyHosts } = await readOwnedState(paths.state);
  const ownership = (key: OwnedEntriesKey): Ownership => ({
    entries: new Set(state[key]),
    legacyHosts: legacyHosts[key],
  });
  // Ownership is claimed before each write so a failure partway through never
  // leaves Factory's own entries looking like the user's on the next sync.
  let savedState = await readOptionalFile(paths.state);
  let claimed: OwnedState = state;
  const saveState = async (next: OwnedState) => {
    const content = `${JSON.stringify(next, null, 2)}\n`;
    await writePrivateFileIfChanged(paths.state, content, savedState);
    savedState = content;
  };
  const claim = async (key: OwnedEntriesKey, entries: string[]) => {
    claimed = {
      ...claimed,
      [key]: [...new Set([...claimed[key], ...entries])].sort(),
    };
    await saveState(claimed);
  };
  const conflicts: ScmConfigConflict[] = [];
  const installedHosts = new Set<string>();
  const failedTargets: ScmConfigTarget[] = [];
  // Entries owned after a target is reconciled; failed targets keep their
  // claimed entries and any v1 host-level ownership for the next sync.
  const reconciled = new Map<OwnedEntriesKey, string[]>();
  const runTarget = async (
    target: ScmConfigTarget,
    install: () => Promise<void>
  ) => {
    try {
      await install();
    } catch (error) {
      failedTargets.push(target);
      // Config parsers and git can echo file content, which may hold tokens.
      logWarn(
        '[Daemon] Failed to install SCM credentials into a config target',
        {
          stage: target,
          errorName: error instanceof Error ? error.name : typeof error,
        }
      );
    }
  };
  const retention = {
    retainedHosts: params.retainedHosts,
    retainAll: params.retainAll,
    expiredHosts: params.expiredHosts,
  };

  const credentials = params.credentials.filter((credential) =>
    isSafeScmHost(credential.host)
  );
  const headerCredentials = credentials.filter(usesHttpHeader);
  const storeCredentials = credentials.filter((c) => !usesHttpHeader(c));

  let storeHelperUsernames: ReadonlyMap<string, string> = new Map();
  let unmanagedStoreHosts: ReadonlyMap<string, boolean> = new Map();
  await runTarget(ScmConfigTarget.GitCredentialStore, async () => {
    const { target: storeFile, lock } = await lockGitFile(
      paths.gitCredentialStore
    );
    let published = false;
    try {
      const existingStore = await readOptionalFile(storeFile);
      const secondaryStore = await readOptionalFile(
        paths.gitXdgCredentialStore
      );
      const store = renderGitCredentialStore({
        existing: existingStore ?? '',
        secondary: secondaryStore ?? '',
        owned: ownership('gitCredentialStoreEntries'),
        credentials: storeCredentials,
        ...retention,
      });
      storeHelperUsernames = store.ownedUsernames;
      unmanagedStoreHosts = store.unmanagedHosts;
      if (existingStore !== null || store.content !== '') {
        await claim('gitCredentialStoreEntries', store.ownedEntries);
        if (existingStore === store.content) {
          await chmod(storeFile, 0o600);
        } else {
          await writeFile(lock, store.content);
          await rename(lock, storeFile);
          published = true;
        }
      }
      conflicts.push(...store.conflicts);
      store.ownedHosts.forEach((host) => installedHosts.add(host));
      reconciled.set('gitCredentialStoreEntries', store.ownedEntries);
    } finally {
      if (!published) await rm(lock, { force: true });
    }
  });

  await runTarget(ScmConfigTarget.GitHttpHeaders, async () => {
    // This include also holds helper wiring derived from the credential store.
    if (failedTargets.includes(ScmConfigTarget.GitCredentialStore)) {
      failedTargets.push(ScmConfigTarget.GitHttpHeaders);
      return;
    }
    const existingHeaders = await readOptionalFile(paths.gitHttpHeaders);
    const blockedScopes = new Set<string>();
    const renderHeaders = () =>
      renderGitHttpHeaders({
        existing: existingHeaders ?? '',
        credentials: headerCredentials.filter(
          (credential) => !blockedScopes.has(headerScope(credential))
        ),
        ...retention,
        retainedScopes: params.retainedScopes,
        expiredScopes: params.expiredScopes,
        blockedScopes,
      });
    let headers = renderHeaders();
    const scopes = new Set(
      [...headers.content.matchAll(HEADER_SECTION_PATTERN)].map(
        (match) => match[1]?.replace(/\\(.)/g, '$1') ?? ''
      )
    );
    for (const scope of scopes) {
      const fields = (
        await runGitConfig([
          'config',
          '--global',
          '--includes',
          '--null',
          '--show-origin',
          '--get-all',
          `http.${scope}.extraHeader`,
        ])
      ).split('\0');
      let hasUnmanagedAuthorization = false;
      for (let i = 0; i + 1 < fields.length; i += 2) {
        if (fields[i + 1] === '') {
          // An empty extraHeader resets every earlier header for this scope.
          hasUnmanagedAuthorization = false;
        } else if (
          fields[i] !== `file:${paths.gitHttpHeaders}` &&
          /^authorization\s*:/i.test(fields[i + 1] ?? '')
        ) {
          hasUnmanagedAuthorization = true;
        }
      }
      if (hasUnmanagedAuthorization) {
        blockedScopes.add(scope);
        conflicts.push({
          target: ScmConfigTarget.GitHttpHeaders,
          reason: ScmConfigConflictReason.UnmanagedEntry,
          host: credentialLineHost(scope) ?? undefined,
        });
      }
    }
    if (blockedScopes.size > 0) headers = renderHeaders();
    await writePrivateFileIfChanged(
      paths.gitHttpHeaders,
      headers.content +
        renderCredentialHelperSections(
          storeHelperUsernames,
          unmanagedStoreHosts
        ),
      existingHeaders
    );
    await ensureGitConfigIncludesLast(runGitConfig, paths.gitConfig, [
      paths.gitHttpHeaders,
    ]);
    headers.hosts.forEach((host) => installedHosts.add(host));
  });

  let gitIdentity = state.gitIdentity;
  let pendingGitIdentity = state.pendingGitIdentity;
  let pendingGitIdentities = state.pendingGitIdentities ?? [];
  const desiredIdentity = params.gitIdentity ?? params.gitIdentityIfUnset;
  if (desiredIdentity) {
    await runTarget(ScmConfigTarget.GitIdentity, async () => {
      if (
        !isSafeIdentityValue(desiredIdentity.name) ||
        !isSafeIdentityValue(desiredIdentity.email)
      ) {
        conflicts.push({
          target: ScmConfigTarget.GitIdentity,
          reason: ScmConfigConflictReason.UnsupportedHost,
        });
        return;
      }
      const identity = await updateGitConfig(paths.gitConfig, async (file) => {
        const result = await applyGitIdentity({
          runGitConfig,
          file,
          identity: desiredIdentity,
          onlyIfUnset: params.gitIdentity === undefined,
          ownedIdentity: state.gitIdentity,
          pendingIdentities: [
            state.pendingGitIdentity,
            ...pendingGitIdentities,
          ].filter((pending) => pending !== undefined),
          beforeWrite: async (previousPending, nextIdentity) => {
            pendingGitIdentity = nextIdentity;
            pendingGitIdentities = previousPending;
            claimed = { ...claimed, pendingGitIdentity, pendingGitIdentities };
            await saveState(claimed);
          },
        });
        const includes = (
          await runGitConfig([
            'config',
            '--file',
            file,
            '--get-all',
            'include.path',
          ])
        ).split('\n');
        // Do not activate absent or rejected host configs. Keep already-active
        // host identities and helper wiring after the new global [user] section.
        await moveGitConfigIncludesLast(
          runGitConfig,
          file,
          [paths.gitHostConfig, paths.gitHttpHeaders].filter((path) =>
            includes.includes(path)
          )
        );
        return result;
      });
      gitIdentity = identity.owned;
      pendingGitIdentity = undefined;
      pendingGitIdentities = [];
      if (identity.conflict) {
        conflicts.push({
          target: ScmConfigTarget.GitIdentity,
          reason: ScmConfigConflictReason.UnmanagedEntry,
        });
      }
    });
  }

  if (
    state.gitHostConfigs !== undefined ||
    params.gitHostIdentities !== undefined ||
    params.instanceAliasRewrites !== undefined
  ) {
    await runTarget(ScmConfigTarget.GitHostConfig, async () => {
      conflicts.push(
        ...(await applyGitHostConfig({
          install: params,
          paths,
          runGitConfig,
          owned: state.gitHostConfigs ?? [],
          claim: async (configs) => {
            // Older writers must stop before changing global/include ordering.
            claimed = { ...claimed, version: 4, gitHostConfigs: configs };
            await saveState(claimed);
          },
          reconciled: (config) => {
            claimed = { ...claimed, gitHostConfigs: [config] };
          },
        }))
      );
    });
  }

  const githubCredentials = credentials.filter((credential) =>
    GITHUB_INTEGRATIONS.has(credential.integration)
  );
  let existingGhEnvironment: string | null = null;
  let environmentReadable = false;
  let childEnvironment: Record<string, string> | undefined;
  let selection: GhSelection = { kind: 'default' };
  const environmentOwnership = ownership('ghHostEnvironmentEntries');
  await runTarget(ScmConfigTarget.Environment, async () => {
    existingGhEnvironment = await readOptionalFile(paths.environment);
    environmentReadable = true;
  });
  const ownsEnvironment =
    existingGhEnvironment !== null &&
    environmentOwnership.entries.has(fingerprint(existingGhEnvironment));
  const configuredGhHost = parseOwnedGhHostEnvironment(
    existingGhEnvironment ?? ''
  );
  const priorGhHost = configuredGhHost ?? state.pendingGhHost;
  const previousGhHost = ownsEnvironment ? configuredGhHost : undefined;
  let previousSelection: GhSelection =
    previousGhHost !== undefined && !params.expiredHosts?.has(previousGhHost)
      ? { kind: 'pinned', host: previousGhHost }
      : { kind: 'default' };

  let ghAccepted = false;
  await runTarget(ScmConfigTarget.Gh, async () => {
    const ghRetainedHosts = new Set(params.retainedHosts);
    // A selector read failure cannot authorize a ported replacement, but it
    // must not remove an existing login. Known expiries still override retention.
    if (!environmentReadable) {
      for (const credential of githubCredentials) {
        if (credential.host.includes(':')) {
          ghRetainedHosts.add(credential.host);
          for (const host of Object.values(state.ghEntryHosts ?? {})) {
            if (
              host.split(':')[0]?.toLowerCase() ===
              credential.host.split(':')[0]?.toLowerCase()
            ) {
              ghRetainedHosts.add(host);
            }
          }
        }
      }
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existingGh = await readOptionalFile(paths.ghHosts);
      if (
        !ownsEnvironment &&
        priorGhHost !== undefined &&
        isSafeScmHost(priorGhHost)
      ) {
        // Preserve a user selector's pairing without adopting its file.
        const host = priorGhHost.toLowerCase();
        previousSelection = selectGhHost({
          credentials: [],
          hosts: parseYamlMap(existingGh) ?? {},
          owned: ownership('ghEntries'),
          entryHosts: state.ghEntryHosts ?? {},
          previousHost: host,
          retainedHosts: new Set([host]),
          expiredHosts: params.expiredHosts,
        });
      }
      selection = selectGhHost({
        credentials: githubCredentials,
        hosts: parseYamlMap(existingGh) ?? {},
        owned: ownership('ghEntries'),
        entryHosts: state.ghEntryHosts ?? {},
        previousHost:
          priorGhHost !== undefined && isSafeScmHost(priorGhHost)
            ? priorGhHost
            : undefined,
        ...retention,
      });
      const candidateEnvironment = renderGhHostEnvironment({
        existing: existingGhEnvironment,
        ownedEntries: environmentOwnership.entries,
        selection,
        requireDefault: githubCredentials.length > 0,
      });
      const gh = renderGhHosts({
        existing: existingGh,
        owned: ownership('ghEntries'),
        entryHosts: state.ghEntryHosts ?? {},
        originalHosts: [
          selection.kind === 'pinned' ? selection.host : undefined,
          ...params.retainedHosts,
          priorGhHost,
          ...githubCredentials.map((credential) => credential.host),
        ],
        credentials: githubCredentials,
        retainedHosts: ghRetainedHosts,
        retainAll: params.retainAll,
        expiredHosts: params.expiredHosts,
      });
      if (gh.ownedEntries.length > 0) {
        if (!(await ensureGhConfigVersion(paths.ghConfig))) {
          conflicts.push({
            target: ScmConfigTarget.Gh,
            reason: ScmConfigConflictReason.UnreadableConfig,
          });
          return;
        }
      }
      const selectedHost =
        selection.kind === 'pinned' ? selection.host : undefined;
      const acceptsSelectedHost =
        selectedHost !== undefined && gh.ownedHosts.includes(selectedHost);
      if (
        acceptsSelectedHost &&
        selectedHost !== undefined &&
        !candidateEnvironment.conflict &&
        candidateEnvironment.content !== null
      ) {
        // Keep the port before either native write, including interrupted installs.
        claimed = { ...claimed, pendingGhHost: selectedHost };
      }
      // Claim full token identities before publishing, independently of GH_HOST.
      claimed = {
        ...claimed,
        ghEntryHosts: { ...claimed.ghEntryHosts, ...gh.entryHosts },
      };
      if (gh.content !== null) {
        await claim('ghEntries', gh.ownedEntries);
        if (
          !(await writePrivateFileIfChanged(
            paths.ghHosts,
            gh.content,
            existingGh,
            {
              verifyUnchanged: true,
            }
          ))
        )
          continue;
      }
      if (candidateEnvironment.conflict)
        conflicts.push(candidateEnvironment.conflict);
      conflicts.push(...gh.conflicts);
      if (!isUnreadable(gh.conflicts)) {
        Object.values(gh.entryHosts).forEach((host) =>
          installedHosts.add(host)
        );
        reconciled.set('ghEntries', gh.ownedEntries);
        ghAccepted = selection.kind === 'default' || acceptsSelectedHost;
      }
      return;
    }
    throw new MetaError(
      'GitHub CLI config kept changing during reconciliation'
    );
  });

  // An unreadable selector can hide a retained login's port, including when a
  // hostless outage supplies no fresh credential. Preserve its known lifetime.
  if (
    !environmentReadable &&
    (params.retainAll ||
      githubCredentials.some((credential) => credential.host.includes(':'))) &&
    !failedTargets.includes(ScmConfigTarget.Gh)
  ) {
    failedTargets.push(ScmConfigTarget.Gh);
  }

  if (environmentReadable) {
    await runTarget(ScmConfigTarget.Environment, async () => {
      const ghUnreconciled =
        failedTargets.includes(ScmConfigTarget.Gh) ||
        conflicts.some(
          (conflict) =>
            conflict.target === ScmConfigTarget.Gh &&
            conflict.reason === ScmConfigConflictReason.UnreadableConfig
        );
      const acceptedSelection: GhSelection = ghAccepted
        ? selection
        : ghUnreconciled
          ? previousSelection
          : { kind: 'default' };
      const ghEnvironment = renderGhHostEnvironment({
        existing: existingGhEnvironment,
        ownedEntries: environmentOwnership.entries,
        selection: acceptedSelection,
        requireDefault: githubCredentials.length > 0,
      });
      if (ghEnvironment.conflict) {
        if (
          !conflicts.some(
            (conflict) => conflict.target === ScmConfigTarget.Environment
          )
        ) {
          conflicts.push(ghEnvironment.conflict);
        }
        return;
      }
      if (ghEnvironment.content !== null) {
        await claim('ghHostEnvironmentEntries', [
          ...environmentOwnership.entries,
          ...ghEnvironment.ownedEntries,
        ]);
        await writePrivateFileIfChanged(
          paths.environment,
          ghEnvironment.content,
          existingGhEnvironment
        );
      }
      reconciled.set('ghHostEnvironmentEntries', ghEnvironment.ownedEntries);
      const inheritedScmHost = params.environment?.FACTORY_SCM_GH_HOST;
      if (
        ghEnvironment.ownedEntries.length > 0 ||
        previousGhHost !== undefined ||
        ((existingGhEnvironment === '' || existingGhEnvironment === null) &&
          (environmentOwnership.entries.size > 0 ||
            (inheritedScmHost !== undefined &&
              inheritedScmHost !== '' &&
              params.environment?.GH_HOST === inheritedScmHost)))
      ) {
        childEnvironment = {
          GH_HOST: ghEnvironment.host ?? '',
          FACTORY_SCM_GH_HOST: ghEnvironment.host ?? '',
        };
      } else {
        // Forward an accepted user selector without claiming the user's file.
        // An empty overlay withdraws a previously forwarded selector.
        childEnvironment =
          acceptedSelection.kind === 'pinned' &&
          ghEnvironment.host !== undefined
            ? { GH_HOST: ghEnvironment.host }
            : {};
      }
    });
  }

  await runTarget(ScmConfigTarget.Glab, async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existingGlab = await readOptionalFile(paths.glabConfig);
      const glab = renderGlabConfig({
        existing: existingGlab,
        owned: ownership('glabEntries'),
        credentials: credentials.filter((c) =>
          GITLAB_INTEGRATIONS.has(c.integration)
        ),
        ...retention,
      });
      if (glab.content !== null) {
        await claim('glabEntries', glab.ownedEntries);
        if (
          !(await writePrivateFileIfChanged(
            paths.glabConfig,
            glab.content,
            existingGlab,
            { verifyUnchanged: true }
          ))
        )
          continue;
      }
      conflicts.push(...glab.conflicts);
      if (!isUnreadable(glab.conflicts)) {
        glab.ownedHosts.forEach((host) => installedHosts.add(host));
        reconciled.set('glabEntries', glab.ownedEntries);
      }
      return;
    }
    throw new MetaError(
      'GitLab CLI config kept changing during reconciliation'
    );
  });

  const ownedEntries = (key: OwnedEntriesKey) =>
    reconciled.get(key) ?? claimed[key];
  const remainingLegacyHosts = (key: OwnedEntriesKey) =>
    reconciled.has(key) ? [] : [...legacyHosts[key]].sort();
  const hasLegacyHosts = OWNED_ENTRIES_KEYS.some(
    (key) => remainingLegacyHosts(key).length > 0
  );
  const nextState: OwnedState = {
    ...claimed,
    version: claimed.version,
    gitCredentialStoreEntries: ownedEntries('gitCredentialStoreEntries'),
    ghEntries: ownedEntries('ghEntries'),
    ghEntryHosts: Object.fromEntries(
      Object.entries(claimed.ghEntryHosts ?? {}).filter(([entry]) =>
        ownedEntries('ghEntries').includes(entry)
      )
    ),
    ghHostEnvironmentEntries: ownedEntries('ghHostEnvironmentEntries'),
    pendingGhHost:
      reconciled.has('ghEntries') && reconciled.has('ghHostEnvironmentEntries')
        ? undefined
        : claimed.pendingGhHost,
    glabEntries: ownedEntries('glabEntries'),
    gitIdentity,
    pendingGitIdentity,
    pendingGitIdentities:
      pendingGitIdentities.length > 0 ? pendingGitIdentities : undefined,
    legacyHosts: undefined,
    ...(hasLegacyHosts
      ? {
          legacyHosts: {
            gitCredentialStoreEntries: remainingLegacyHosts(
              'gitCredentialStoreEntries'
            ),
            ghEntries: remainingLegacyHosts('ghEntries'),
            glabEntries: remainingLegacyHosts('glabEntries'),
          },
        }
      : {}),
  };
  await saveState(nextState);

  for (const credential of params.credentials) {
    if (!isSafeScmHost(credential.host)) {
      conflicts.push({
        target: ScmConfigTarget.GitCredentialStore,
        reason: ScmConfigConflictReason.UnsupportedHost,
      });
    }
  }

  return {
    conflicts,
    ...(childEnvironment ? { childEnvironment } : {}),
    installedHosts: [...installedHosts].sort(),
    ...(failedTargets.length > 0 ? { failedTargets } : {}),
  };
}

export async function writeScmCredentialStatus(
  homeDir: string,
  status: ScmCredentialStatusFile
): Promise<void> {
  await writePrivateFileIfChanged(
    getScmConfigPaths(homeDir).status,
    `${JSON.stringify(status)}\n`,
    null
  );
}
