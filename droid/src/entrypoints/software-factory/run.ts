import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import mime from 'mime';
import { z } from 'zod';

import { BackendRoute } from '@factory/common/api/backend';
import {
  ServiceAccountConfigSchema,
  ServiceAccountListResponseSchema,
} from '@factory/common/api/service-accounts';
import {
  SOFTWARE_FACTORY_ACTIVITY_RESULT_MAX_CHARS,
  SOFTWARE_FACTORY_CREATION_SPECIFICATION_MAX_CHARS,
  SoftwareFactoryWorkstreamActivateRequestSchema,
  SoftwareFactoryWorkstreamActivateResponseSchema,
  SoftwareFactoryCreationScopeSchema,
  SoftwareFactoryCreationStage,
  SOFTWARE_FACTORY_MEMORY_STAGES,
  SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_BYTES,
  SoftwareFactoryActivityKind,
  SoftwareFactoryActivityStatus,
  SoftwareFactoryChangeCloseReason,
  SoftwareFactoryChangeStatus,
  SoftwareFactoryEventSeverity,
  SoftwareFactoryGoalStatus,
  SoftwareFactoryMemoryReadKind,
  SoftwareFactoryReviewDecision,
  SoftwareFactoryScopeLevel,
  SoftwareFactorySignalEvidenceKind,
  SoftwareFactorySignalStatus,
  SoftwareFactoryStewardIntent,
  SoftwareFactoryStewardOutcome,
  SoftwareFactoryWorkstreamStage,
  SoftwareFactoryWorkstreamState,
} from '@factory/common/api/software-factory';
import { ComputerListResponseSchema } from '@factory/common/api/v0/computers';
import {
  SOFTWARE_FACTORY_SKILLS_TEMPLATE_VERSION,
  SOFTWARE_FACTORY_WORKSTREAMS_DIRECTORY,
} from '@factory/common/software-factory';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import {
  encodeLegacySandboxEnvironmentTarget,
  toPublicWorkstream,
} from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { FetchError, isFetchError, MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import {
  DASHBOARD_DIR,
  PortableWorkstreamStateTooLargeError,
  SkillsHistoryReason,
  SoftwareFactoryStore,
  SoftwareFactoryStoreError,
  SoftwareFactoryStoreErrorCode,
  WORKSTREAMS_CHANGED_FILE,
  appendMemory,
  buildDashboardSnapshot,
  collectWorkstreamContent,
  createStoreHandle,
  ensureWorkstreamDirOwnership,
  finishPendingContentInstall,
  getSoftwareFactoryHomeDir,
  installPublishedContent,
  listWorkstreamSkillsHistory,
  publishRemoteWorkstreamContent,
  readAllPages,
  readMemoryIndex,
  readMemoryItems,
  readWorkstreamContentMarker,
  restoreWorkstreamSkills,
  retainWorkstreamSkills,
  retireMemoryNote,
  writeDashboardSnapshotFile,
} from '@factory/software-factory-db';
import { isSandboxEnvironmentLaunchable } from '@factory/utils/computers';
import { getFactoryDirName } from '@factory/utils/environment';
import { truncateString } from '@factory/utils/text';

import { BackendClient } from '@/api/BackendClient';
import { fetchAuthenticatedBackend } from '@/api/fetchBackend';
import { listSandboxEnvironments } from '@/api/sandboxEnvironment';
import {
  deployDashboardSite,
  getDashboardSiteSlug,
  getTeamDashboardSiteSlug,
  isMissingConjureIdentity,
} from '@/entrypoints/software-factory/conjure';
import { getEnv } from '@/environment';
import { exitWithCode } from '@/utils/exitWithCode';

import type {
  SoftwareFactoryWorkstreamActivateRequest,
  SoftwareFactoryCreationProgress,
  SoftwareFactoryCreationReview,
} from '@factory/common/api/software-factory';
import type {
  CreateChangeInput,
  DashboardSnapshot,
  ListPage,
  SfStoreFetch,
  WorkstreamRow,
} from '@factory/software-factory-db';
import type { ZodType, ZodTypeDef } from 'zod';

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

interface CreationTargetItems<T> {
  items: T[];
  invalidItemCount?: number;
}

type CreationTargetFailure =
  | { available: false; reason: 'request_failed'; statusCode: number }
  | {
      available: false;
      reason: 'invalid_response' | 'request_unavailable';
      invalidItemCount?: number;
    };

type CreationTargetResult<T> =
  | ({ available: true } & CreationTargetItems<T>)
  | CreationTargetFailure;

function toCreationTargetFailure(error: unknown): CreationTargetFailure {
  if (isFetchError(error)) {
    return {
      available: false,
      reason: 'request_failed',
      statusCode: error.response.status,
    };
  }
  if (
    error instanceof SyntaxError ||
    error instanceof z.ZodError ||
    (error instanceof MetaError &&
      error.metadata?.reason === 'invalid_response')
  ) {
    return { available: false, reason: 'invalid_response' };
  }
  return { available: false, reason: 'request_unavailable' };
}

async function fetchCreationTargetItems<T>({
  read,
  schema,
}: {
  read: () => Promise<Response>;
  schema: ZodType<CreationTargetItems<T>, ZodTypeDef, unknown>;
}): Promise<CreationTargetItems<T>> {
  const response = await read();
  if (!response.ok) {
    throw new FetchError('Creation target inventory request failed', response);
  }
  return schema.parse(await response.json());
}

async function readCreationTargets<T>({
  label,
  load,
}: {
  label: string;
  load: () => Promise<CreationTargetItems<T>>;
}): Promise<CreationTargetResult<T>> {
  try {
    const result = await load();
    if (result.invalidItemCount && result.items.length === 0) {
      return {
        available: false,
        reason: 'invalid_response',
        invalidItemCount: result.invalidItemCount,
      };
    }
    return { available: true, ...result };
  } catch (error) {
    // Auth/transport errors may contain credentials or response bodies.
    logWarn('Creation target inventory unavailable', {
      path: label,
      errorName: error instanceof Error ? error.name : 'Unknown',
    });
    return toCreationTargetFailure(error);
  }
}

export async function runCreationTargets({
  serviceAccountId,
}: {
  serviceAccountId?: string;
}): Promise<void> {
  // Discovery consumes only these fields. Legacy config fields must neither
  // leak into the output nor invalidate otherwise usable target metadata.
  const serviceAccountTargetSchema = ServiceAccountConfigSchema.pick({
    id: true,
    name: true,
    status: true,
    teamIds: true,
  }).strip();
  const [computers, sandboxEnvironmentTargets, serviceAccounts] =
    await Promise.all([
      readCreationTargets({
        label: '/api/v0/computers',
        load: () =>
          fetchCreationTargetItems({
            read: () =>
              new BackendClient().request({
                route: serviceAccountId
                  ? BackendRoute.ListServiceAccountComputers
                  : BackendRoute.ListComputers,
                params: { serviceAccountId },
                init: { throwOnHttpError: false },
                requireCredentials: true,
              }),
            schema: ComputerListResponseSchema.transform(
              ({ computers: items }) => ({
                items: items.map(
                  ({
                    id,
                    name,
                    status,
                    providerType,
                    ownerPrincipalKind,
                    ownerId,
                  }) => ({
                    id,
                    name,
                    status,
                    providerType,
                    ownerPrincipalKind,
                    ownerId,
                  })
                ),
              })
            ),
          }),
      }),
      readCreationTargets({
        label: '/api/v0/environments',
        load: async () => {
          const environments = await listSandboxEnvironments({
            serviceAccountId,
            requireCredentials: true,
          });
          return {
            items: environments.map((environment) => ({
              id: environment.id,
              name: environment.name,
              status: environment.status,
              scope: environment.scope,
              launchable: isSandboxEnvironmentLaunchable(environment),
            })),
          };
        },
      }),
      readCreationTargets({
        label: '/api/service-accounts',
        load: () =>
          fetchCreationTargetItems({
            read: () =>
              fetchAuthenticatedBackend('/api/service-accounts', {
                method: 'GET',
              }),
            schema: ServiceAccountListResponseSchema.extend({
              serviceAccounts: z.array(z.unknown()),
            }).transform(({ serviceAccounts: items }) => {
              const parsedItems = items.map((item) =>
                serviceAccountTargetSchema.safeParse(item)
              );
              const invalidItemCount = parsedItems.filter(
                (item) => !item.success
              ).length;
              return {
                items: parsedItems.flatMap((item) =>
                  item.success ? [item.data] : []
                ),
                ...(invalidItemCount > 0 ? { invalidItemCount } : {}),
              };
            }),
          }),
      }),
    ]);
  printJson({
    ok: true,
    computers,
    environments: sandboxEnvironmentTargets,
    serviceAccounts,
  });
  await exitWithCode(0);
}

function printErrorJson(error: unknown): void {
  const payload: Record<string, unknown> = { ok: false };
  if (error instanceof SoftwareFactoryStoreError) {
    payload.code = error.code;
    payload.error = error.message;
    payload.metadata = error.metadata;
  } else if (error instanceof MetaError) {
    // Without the metadata the caller only sees the fixed message, which is
    // the same string for every cause: `Dashboard publish failed` cost two
    // worker sessions guessing at a missing credential when the real reason
    // (`conjure_cli_missing`) was already in the metadata.
    payload.error = error.message;
    if (error.metadata !== undefined) payload.metadata = error.metadata;
    if (error instanceof PortableWorkstreamStateTooLargeError) {
      payload.largestPaths = error.largestPaths;
    }
  } else if (error instanceof Error) {
    payload.error = error.message;
  } else {
    payload.error = String(error);
  }
  process.stderr.write(`${JSON.stringify(payload)}\n`);
}

function parseEnumOption<T extends string>(
  enumValues: T[],
  raw: string | undefined,
  field: string
): T | undefined {
  if (raw === undefined) return undefined;
  for (const candidate of enumValues) {
    if (candidate === raw) return candidate;
  }
  throw new MetaError('Invalid option value', {
    key: field,
    value: raw,
    reason: `allowed values: ${enumValues.join('|')}`,
  });
}

function parseJsonArrayOption(
  raw: string | undefined,
  field: string
): unknown[] | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new MetaError('Option is not valid JSON', {
      key: field,
      cause: error,
    });
  }
  if (!Array.isArray(parsed)) {
    throw new MetaError('Option must be a JSON array', { key: field });
  }
  return parsed;
}

/**
 * A blank id (an unset shell variable, as in `db-delete-team "$TEAM_ID"`)
 * fails here instead of reaching the backend: ids appended to a REST path
 * would otherwise address the collection endpoint (`DELETE .../teams/`), and
 * ids sent as record keys match nothing or the wrong record.
 */
function requireNonBlankId(value: string, key: string): void {
  if (value.trim() === '') {
    throw new MetaError('ID must not be empty', { key });
  }
}

/**
 * Userinfo in a repository identifier: the `user`, `token`, or `user:password`
 * between the scheme and the host. Matches with or without a scheme so the
 * scp-like `git@github.com:owner/repo` form is inspected too. `[^/@]*` cannot
 * cross a path separator, so an `@` inside a path (`.../a@b/repo`) never
 * matches.
 */
const REPO_USERINFO_PATTERN = /^(?:([a-z][a-z0-9+.-]*):\/\/)?([^/@]*)@/i;

/**
 * `repos` is readable by every member of the org through
 * `db-list-workstreams`, so a clone URL carrying a credential
 * (`https://x-access-token:ghp_...@github.com/owner/repo`) publishes that
 * credential org-wide the moment it is persisted, and no later read can tell
 * it apart from a plain identifier. Reject it at the write instead: git takes
 * the credential from the host's credential store or SSH agent, so the stored
 * identifier only ever needs the host and path.
 *
 * An HTTP(S) URL is rejected on any userinfo at all, because a forge PAT is
 * commonly passed as the username alone (`https://ghp_...@github.com/o/r`).
 * SSH keeps its conventional `git@` — a username with no secret in it — and is
 * rejected only when userinfo carries a password.
 */
function parseReposOption(raw: string | undefined): string[] | undefined {
  const parsed = parseJsonArrayOption(raw, 'repos');
  if (parsed === undefined) return undefined;
  return parsed.map((entry) => {
    const repo = String(entry);
    const match = REPO_USERINFO_PATTERN.exec(repo);
    const scheme = match?.[1]?.toLowerCase();
    const userinfo = match?.[2];
    if (
      userinfo !== undefined &&
      (userinfo.includes(':') || scheme === 'http' || scheme === 'https')
    ) {
      throw new MetaError('Repository identifier embeds a credential', {
        key: 'repos',
        reason:
          'pass owner/repo or a credential-free clone URL; `repos` is readable org-wide',
      });
    }
    return repo;
  });
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf-8');
}

async function readInputRecords(filePath?: string): Promise<unknown[]> {
  const raw = filePath
    ? await fs.promises.readFile(filePath, 'utf-8')
    : await readStdin();
  const trimmed = raw.trim();
  if (trimmed === '') return [];

  if (trimmed.startsWith('[')) {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      throw new MetaError('Input must be a JSON array or JSONL');
    }
    return parsed;
  }

  return trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as unknown);
}

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new MetaError('Input record must be a JSON object', { key: context });
  }
  return Object.fromEntries(Object.entries(value));
}

function requireString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== 'string' || value === '') {
    throw new MetaError('Input record is missing a required string field', {
      key: field,
    });
  }
  return value;
}

function optionalString(
  record: Record<string, unknown>,
  field: string
): string | undefined {
  const value = record[field];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Transport for the org-scoped backend workstream store: built-in CLI auth
 * (Bearer token + active org header) against the standard Factory API host.
 */
const storeFetch: SfStoreFetch = fetchAuthenticatedBackend;

async function withStore<T>(
  action: (store: SoftwareFactoryStore) => Promise<T>
): Promise<void> {
  try {
    const store = new SoftwareFactoryStore(storeFetch);
    await action(store);
    await exitWithCode(0);
  } catch (error) {
    printErrorJson(error);
    await exitWithCode(1);
  }
}

interface ListPageOptions {
  cursor?: string;
  all?: boolean;
}

/**
 * The page at `--cursor` (the first page without one), or with `--all` that
 * page and every page after it. `nextCursor` is null once no rows follow.
 */
async function readListPages<T>(
  options: ListPageOptions,
  loadPage: (cursor: string | undefined) => Promise<ListPage<T>>
): Promise<{ rows: T[]; nextCursor: string | null }> {
  if (options.all) {
    return {
      rows: await readAllPages(loadPage, options.cursor),
      nextCursor: null,
    };
  }
  const page = await loadPage(options.cursor);
  return { rows: page.rows, nextCursor: page.nextCursor ?? null };
}

function getWorkstreamsRootDir(): string {
  return path.join(
    getFactoryHome(),
    getFactoryDirName(),
    SOFTWARE_FACTORY_WORKSTREAMS_DIRECTORY
  );
}

interface CreationStageOptions {
  workstream: string;
  failed?: string;
  change?: string;
  creationSessionId?: string;
  specFile?: string;
}

/**
 * The review only renders chat cards, so a failed lookup drops the cards
 * instead of failing a stage report that already landed.
 */
async function readCreationReviewForDisplay(
  store: SoftwareFactoryStore,
  progress: SoftwareFactoryCreationProgress
): Promise<SoftwareFactoryCreationReview | undefined> {
  try {
    return await store.getCreationReview(progress);
  } catch (error) {
    logWarn('Creation review unavailable', {
      workstreamId: progress.workstreamId,
      errorName: error instanceof Error ? error.name : 'Unknown',
    });
    return undefined;
  }
}

function getWorkstreamDir(workstream: WorkstreamRow): string {
  return path.join(getWorkstreamsRootDir(), workstream.slug);
}

const TEST_RUN_SPECIFICATION_FILE = path.join('test-run', 'spec.md');

/**
 * Reads the test-run specification the creation skill writes, so the review
 * gate can show it above the changes. A missing file means triage filed
 * nothing to investigate.
 */
async function readTestRunSpecification(
  store: SoftwareFactoryStore,
  idOrSlug: string
): Promise<string | undefined> {
  const workstream = await store.getWorkstream(idOrSlug);
  if (!workstream) return undefined;
  let content: string;
  try {
    content = await fs.promises.readFile(
      path.join(getWorkstreamDir(workstream), TEST_RUN_SPECIFICATION_FILE),
      'utf-8'
    );
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return undefined;
    throw error;
  }
  const trimmed = content.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= SOFTWARE_FACTORY_CREATION_SPECIFICATION_MAX_CHARS)
    return trimmed;
  const notice = `\n\n…Truncated. The full specification is in ${TEST_RUN_SPECIFICATION_FILE}.`;
  return (
    trimmed
      .slice(
        0,
        SOFTWARE_FACTORY_CREATION_SPECIFICATION_MAX_CHARS - notice.length
      )
      .trimEnd() + notice
  );
}

/** Canonical structured output consumed by the creation page and chat cards. */
export async function runCreationStage(
  stage: string,
  options: CreationStageOptions
): Promise<void> {
  await withStore(async (store) => {
    const parsedStage = z.nativeEnum(SoftwareFactoryCreationStage).parse(stage);
    const saveInputs = [
      options.change,
      options.creationSessionId,
      options.specFile,
    ];
    const saveRequested = saveInputs.some((value) => value !== undefined);
    let specificationActivityId: string | undefined;
    let specification: string | undefined;
    if (saveRequested) {
      if (
        parsedStage !== SoftwareFactoryCreationStage.Review ||
        options.failed !== undefined
      ) {
        throw new MetaError(
          'Creation specification inputs are only valid for a successful review stage'
        );
      }
      if (saveInputs.some((value) => value === undefined)) {
        throw new MetaError(
          '--change, --creation-session-id, and --spec-file are required together'
        );
      }
      const changeId = z.string().uuid().parse(options.change);
      const creationSessionId = z
        .string()
        .trim()
        .min(1)
        .max(128)
        .parse(options.creationSessionId);
      const specFile = z.string().trim().min(1).parse(options.specFile);
      const result = await fs.promises.readFile(specFile, 'utf-8');
      if (!result.trim()) {
        throw new MetaError('The creation specification must not be blank', {
          key: 'spec-file',
        });
      }
      if (result.length > SOFTWARE_FACTORY_ACTIVITY_RESULT_MAX_CHARS) {
        throw new MetaError('The creation specification is too long', {
          key: 'spec-file',
          length: result.length,
          limit: SOFTWARE_FACTORY_ACTIVITY_RESULT_MAX_CHARS,
        });
      }
      const saved = await store.saveCreationSpecification({
        workstreamIdOrSlug: options.workstream,
        changeId,
        creationSessionId,
        result,
      });
      const readback = await store.getActivity(saved.id);
      if (
        !readback ||
        readback.result !== result ||
        readback.workstreamId !== saved.workstreamId ||
        readback.changeId !== changeId ||
        readback.sessionId !== creationSessionId ||
        readback.kind !== SoftwareFactoryActivityKind.Investigation ||
        readback.status !== SoftwareFactoryActivityStatus.Completed ||
        readback.reviewStatus !== undefined
      ) {
        throw new MetaError(
          'The saved creation specification could not be verified; review was not reported'
        );
      }
      specificationActivityId = readback.id;
      const notice =
        '\n\n…Preview truncated. Open the investigation result or the Tasks specification for the full saved plan.';
      specification =
        readback.result.length <=
        SOFTWARE_FACTORY_CREATION_SPECIFICATION_MAX_CHARS
          ? readback.result
          : truncateString(
              readback.result,
              SOFTWARE_FACTORY_CREATION_SPECIFICATION_MAX_CHARS - notice.length
            ).trimEnd() + notice;
    } else {
      specification =
        parsedStage === SoftwareFactoryCreationStage.Review &&
        options.failed === undefined
          ? await readTestRunSpecification(store, options.workstream)
          : undefined;
    }
    const progress = await store.reportCreationStage(
      options.workstream,
      parsedStage,
      {
        ...(options.failed !== undefined
          ? { failed: z.string().trim().min(1).max(160).parse(options.failed) }
          : {}),
        ...(specification ? { specification } : {}),
        ...(specificationActivityId ? { specificationActivityId } : {}),
      }
    );
    const review = progress
      ? await readCreationReviewForDisplay(store, progress)
      : undefined;
    printJson({
      ok: true,
      stage,
      progress: progress ?? null,
      ...(review ? { review } : {}),
    });
  });
}

/**
 * Directories are keyed by slug and slugs are reusable after soft delete:
 * refuse to touch a directory stamped for a different workstream id, so
 * memory and dashboard writes never land in an unrelated workstream's
 * directory. Missing directories pass (nothing to conflict with); unmarked
 * ones are adopted by stamping.
 */
function assertWorkstreamDirOwnership(
  workstream: WorkstreamRow,
  workstreamDir: string
): void {
  if (!fs.existsSync(workstreamDir)) {
    return;
  }
  const ownership = ensureWorkstreamDirOwnership(workstreamDir, {
    workstreamId: workstream.id,
    slug: workstream.slug,
  });
  if (ownership === 'mismatch') {
    throw new MetaError(
      'Workstream directory is owned by a different workstream (slug reuse); remove or rename it and re-scaffold',
      { key: workstream.slug, value: workstream.id }
    );
  }
  if (ownership === 'adopted') {
    logWarn('Adopted unmarked workstream directory (possible slug reuse)', {
      workstreamId: workstream.id,
    });
  }
}

// ── Workstreams ───────────────────────────────────────────────────────────

interface CreateWorkstreamOptions {
  creationRequestId?: string;
  title: string;
  goal: string;
  slug?: string;
  userId?: string;
  owningTeamId?: string;
  missionId?: string;
  sessionId?: string;
  machineId?: string;
  environmentId?: string;
  executionTemplateId?: string;
  connectors?: string;
  repos?: string;
  workerConcurrency?: number;
  stewardConcurrency?: number;
  taskLimit?: number;
  specLimit?: number;
  prLimit?: number;
  autonomyLevel?: string;
  requireChangeApproval?: boolean;
  requireApproval?: boolean;
  autoMerge?: boolean;
  reviewers?: string;
}

type WorkstreamAutonomyLevel = '1' | '2' | '3' | '4';

const WORKSTREAM_AUTONOMY_LEVELS: WorkstreamAutonomyLevel[] = [
  '1',
  '2',
  '3',
  '4',
];

interface WorkstreamAutonomySettings {
  requireChangeApproval: boolean;
  requireApproval: boolean;
  autoMerge: boolean;
}

const WORKSTREAM_AUTONOMY_SETTINGS: Record<
  WorkstreamAutonomyLevel,
  WorkstreamAutonomySettings
> = {
  '1': {
    requireChangeApproval: true,
    requireApproval: true,
    autoMerge: false,
  },
  '2': {
    requireChangeApproval: false,
    requireApproval: true,
    autoMerge: false,
  },
  '3': {
    requireChangeApproval: false,
    requireApproval: false,
    autoMerge: false,
  },
  '4': {
    requireChangeApproval: false,
    requireApproval: false,
    autoMerge: true,
  },
};

function resolveWorkstreamAutonomySettings(
  options: Pick<
    CreateWorkstreamOptions,
    'autonomyLevel' | 'requireChangeApproval' | 'requireApproval' | 'autoMerge'
  >
): Partial<WorkstreamAutonomySettings> {
  if (options.autonomyLevel === undefined) {
    return {
      ...(options.requireChangeApproval !== undefined
        ? { requireChangeApproval: options.requireChangeApproval }
        : {}),
      ...(options.requireApproval !== undefined
        ? { requireApproval: options.requireApproval }
        : {}),
      ...(options.autoMerge !== undefined
        ? { autoMerge: options.autoMerge }
        : {}),
    };
  }
  if (
    options.requireChangeApproval !== undefined ||
    options.requireApproval !== undefined ||
    options.autoMerge !== undefined
  ) {
    throw new MetaError(
      'Autonomy level cannot be combined with individual approval settings',
      { key: 'autonomyLevel' }
    );
  }
  const autonomyLevel = parseEnumOption(
    WORKSTREAM_AUTONOMY_LEVELS,
    options.autonomyLevel,
    'autonomyLevel'
  );
  return autonomyLevel === undefined
    ? {}
    : WORKSTREAM_AUTONOMY_SETTINGS[autonomyLevel];
}

/**
 * Host machine identity for workstream rows created by this CLI process,
 * mirroring the daemon's own identity resolution (`droid daemon` uses
 * `remoteMachineId ?? LOCAL_MACHINE_ID`), so skill-driven fallback creation
 * stamps the same host the daemon would.
 */
function resolveHostMachineId(): string {
  return getEnv().extras.remoteMachineId ?? LOCAL_MACHINE_ID;
}

interface StatePublishOptions {
  workstream: string;
  templateRegeneration?: boolean;
}

export async function runStatePublish(
  options: StatePublishOptions
): Promise<void> {
  await withStore(async (store) => {
    const workstream = await store.getWorkstream(options.workstream);
    if (!workstream) {
      throw new MetaError('Workstream not found', {
        key: options.workstream,
      });
    }
    if (!workstream.executionTemplateId) {
      throw new MetaError('Workstream does not use portable state', {
        key: workstream.id,
      });
    }
    const workstreamDir = getWorkstreamDir(workstream);
    assertWorkstreamDirOwnership(workstream, workstreamDir);
    await finishPendingContentInstall(workstreamDir);
    const [marker, files] = await Promise.all([
      readWorkstreamContentMarker(workstreamDir),
      collectWorkstreamContent(workstreamDir),
    ]);
    const result = await publishRemoteWorkstreamContent(storeFetch, {
      workstreamId: workstream.id,
      expectedGeneration: marker.generation,
      computerId: resolveHostMachineId(),
      files,
      baseFiles: marker.baseFiles,
      baseSnapshotToken: marker.snapshotToken,
      ...(options.templateRegeneration ? { templateRegeneration: true } : {}),
    });
    await installPublishedContent({
      workstreamDir,
      collected: files,
      published: result,
    });
    printJson(result);
  });
}

export async function runDbCreateWorkstream(
  options: CreateWorkstreamOptions
): Promise<void> {
  await withStore(async (store) => {
    // LEGACY_TEMPLATE_WIRE(SBX-1533): retain the released store field until the supported peer floors advance.
    const target = encodeLegacySandboxEnvironmentTarget(options);
    const scope = options.creationRequestId
      ? SoftwareFactoryCreationScopeSchema.parse({
          workstreamId: options.creationRequestId,
          requestId: options.creationRequestId,
          sessionId: options.sessionId,
        })
      : undefined;
    if (scope) {
      const existing = await store.getWorkstream(scope.workstreamId);
      if (existing) {
        if (existing.creationSessionId !== scope.sessionId) {
          throw new SoftwareFactoryStoreError(
            SoftwareFactoryStoreErrorCode.CreationScopeMismatch,
            'This creation request belongs to another session'
          );
        }
        printJson({ ok: true, workstream: toPublicWorkstream(existing) });
        return;
      }
    }
    const repos = parseReposOption(options.repos);
    const reviewers = parseJsonArrayOption(options.reviewers, 'reviewers');
    const autonomySettings = resolveWorkstreamAutonomySettings(options);
    const workstream = await store.createWorkstream({
      ...(scope ? { id: scope.workstreamId } : {}),
      title: options.title,
      goal: options.goal,
      machineId: options.machineId ?? resolveHostMachineId(),
      ...(target.executionTemplateId !== undefined
        ? { executionTemplateId: target.executionTemplateId }
        : {}),
      ...(options.slug !== undefined ? { slug: options.slug } : {}),
      ...(options.userId !== undefined ? { userId: options.userId } : {}),
      ...(options.owningTeamId !== undefined
        ? { owningTeamId: options.owningTeamId }
        : {}),
      ...(options.missionId !== undefined
        ? { missionId: options.missionId }
        : {}),
      ...(options.sessionId !== undefined
        ? { creationSessionId: options.sessionId }
        : {}),
      ...(options.connectors !== undefined
        ? { connectors: parseJsonArrayOption(options.connectors, 'connectors') }
        : {}),
      ...(repos !== undefined ? { repos } : {}),
      ...(options.workerConcurrency !== undefined
        ? { workerConcurrency: options.workerConcurrency }
        : {}),
      ...(options.stewardConcurrency !== undefined
        ? { stewardConcurrency: options.stewardConcurrency }
        : {}),
      ...(options.taskLimit !== undefined
        ? { taskLimit: options.taskLimit }
        : {}),
      ...(options.specLimit !== undefined
        ? { specLimit: options.specLimit }
        : {}),
      ...(options.prLimit !== undefined ? { prLimit: options.prLimit } : {}),
      ...autonomySettings,
      ...(reviewers !== undefined ? { reviewers: reviewers.map(String) } : {}),
    });
    printJson({ ok: true, workstream: toPublicWorkstream(workstream) });
  });
}

export async function runDbGetWorkstream(idOrSlug: string): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(idOrSlug, 'idOrSlug');
    const workstream = await store.getWorkstream(idOrSlug);
    if (!workstream) {
      throw new SoftwareFactoryStoreError(
        SoftwareFactoryStoreErrorCode.WorkstreamNotFound,
        'Workstream not found',
        { idOrSlug }
      );
    }
    const draftContext = await store.getDraftContext(workstream.id);
    printJson({
      ok: true,
      workstream: toPublicWorkstream(workstream),
      ...(draftContext ? { draftContext } : {}),
    });
  });
}

interface ListWorkstreamsOptions {
  state?: string;
}

export async function runDbListWorkstreams(
  options: ListWorkstreamsOptions
): Promise<void> {
  await withStore(async (store) => {
    const state = parseEnumOption(
      Object.values(SoftwareFactoryWorkstreamState),
      options.state,
      'state'
    );
    const workstreams = await store.listWorkstreams(
      state ? { state } : undefined
    );
    printJson({
      ok: true,
      // Listing is for discovery. Fetch one workstream when its rendered
      // dashboard is needed rather than filling every overlap read with HTML.
      workstreams: workstreams.map(
        ({ dashboardHtml: _dashboardHtml, ...workstream }) =>
          toPublicWorkstream(workstream)
      ),
    });
  });
}

interface UpdateWorkstreamOptions {
  state?: string;
  title?: string;
  owningTeamId?: string;
  clearOwningTeam?: boolean;
  missionId?: string;
  clearMission?: boolean;
  slug?: string;
  goal?: string;
  sessionId?: string;
  machineId?: string;
  connectors?: string;
  repos?: string;
  workerConcurrency?: number;
  stewardConcurrency?: number;
  dashboardPort?: number;
  /** `null` removes the cap. */
  taskLimit?: number | null;
  specLimit?: number | null;
  prLimit?: number | null;
  autonomyLevel?: string;
  requireChangeApproval?: boolean;
  requireApproval?: boolean;
  autoMerge?: boolean;
  reviewers?: string;
  skillsTemplateVersion?: number;
  stampSkillsTemplateVersion?: boolean;
  pinSkillsRegeneration?: boolean;
}

/** Wakes the local daemon so a locally hosted workstream starts promptly. */
async function wakeLocalDaemonAfterActivation(
  workstream: WorkstreamRow
): Promise<void> {
  if (
    workstream.state !== SoftwareFactoryWorkstreamState.Active ||
    workstream.executionTemplateId ||
    resolveHostMachineId() !== LOCAL_MACHINE_ID ||
    (workstream.machineId && workstream.machineId !== LOCAL_MACHINE_ID)
  ) {
    return;
  }
  try {
    const softwareFactoryDir = getSoftwareFactoryHomeDir(
      path.join(getFactoryHome(), getFactoryDirName())
    );
    await fs.promises.mkdir(softwareFactoryDir, { recursive: true });
    // A wake-up only: the hosting daemon re-reads authoritative state and
    // preserves pauses that were not imposed by the workstream.
    await fs.promises.writeFile(
      path.join(softwareFactoryDir, WORKSTREAMS_CHANGED_FILE),
      ''
    );
  } catch (cause) {
    // Activation already succeeded. The daemon's regular poll is the fallback.
    logWarn('[sf] Failed to notify local daemon after activation', {
      workstreamId: workstream.id,
      cause,
    });
  }
}

export async function runActivate(options: {
  workstream: string;
  sessionId?: string;
}): Promise<void> {
  await withStore(async (store) => {
    const existing = await store.getWorkstream(options.workstream);
    if (!existing) {
      throw new MetaError('Workstream not found', {
        reason: 'workstream_not_found',
      });
    }
    if (!existing.executionTemplateId) {
      const workstream = await store.updateWorkstream(existing.id, {
        state: SoftwareFactoryWorkstreamState.Active,
      });
      await wakeLocalDaemonAfterActivation(workstream);
      printJson({ ok: true, workstream: toPublicWorkstream(workstream) });
      return;
    }
    const body: SoftwareFactoryWorkstreamActivateRequest =
      SoftwareFactoryWorkstreamActivateRequestSchema.parse({
        sessionId: options.sessionId,
      });
    // Template activation must publish the portable scaffold before going
    // active, so it goes through the same backend flow as the app.
    const response = await fetchAuthenticatedBackend(
      `/api/v1/software-factory/workstreams/${encodeURIComponent(existing.id)}/activate`,
      { method: 'POST', body: JSON.stringify(body) }
    );
    if (!response.ok) {
      throw new MetaError(
        'Activation did not complete. Read the workstream state and retry the same command; do not report success.',
        { statusCode: response.status }
      );
    }
    const result = SoftwareFactoryWorkstreamActivateResponseSchema.parse(
      await response.json()
    );
    if (
      result.workstream.id !== existing.id ||
      result.workstream.state !== SoftwareFactoryWorkstreamState.Active
    ) {
      throw new MetaError('Activation returned an unexpected workstream state');
    }
    printJson({
      ok: true,
      ...result,
      workstream: toPublicWorkstream(result.workstream),
      ...(result.creationDetachmentPending
        ? {
            message:
              'Activation succeeded. The creation Computer is retained. Send the final response now; detaching it from the workstream waits for that response to be saved.',
          }
        : {}),
    });
  });
}

export async function runDbUpdateWorkstream(
  idOrSlug: string,
  options: UpdateWorkstreamOptions
): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(idOrSlug, 'idOrSlug');
    if (options.clearOwningTeam && options.owningTeamId !== undefined) {
      throw new MetaError('Conflicting options', {
        reason: 'pass either --owning-team-id or --clear-owning-team, not both',
      });
    }
    if (options.clearMission && options.missionId !== undefined) {
      throw new MetaError('Conflicting options', {
        reason: 'pass either --mission-id or --clear-mission, not both',
      });
    }
    const state = parseEnumOption(
      Object.values(SoftwareFactoryWorkstreamState),
      options.state,
      'state'
    );
    if (
      options.stampSkillsTemplateVersion === true &&
      options.skillsTemplateVersion !== undefined
    ) {
      throw new MetaError('Conflicting options', {
        key: 'stampSkillsTemplateVersion',
        reason:
          'pass either --stamp-skills-template-version or --skills-template-version, not both',
      });
    }
    // A skill that just generated the skills has no way to know which template
    // version it ran, so it says "the one built into this CLI" and the CLI
    // fills the number in. Spelling the number into the skill instead would
    // leave the two to drift apart silently, and a stale number is exactly the
    // staleness this column exists to detect.
    const skillsTemplateVersion =
      options.stampSkillsTemplateVersion === true
        ? SOFTWARE_FACTORY_SKILLS_TEMPLATE_VERSION
        : options.skillsTemplateVersion;
    const repos = parseReposOption(options.repos);
    const autonomySettings = resolveWorkstreamAutonomySettings(options);
    const workstream = await store.updateWorkstream(idOrSlug, {
      ...(state !== undefined ? { state } : {}),
      ...(options.title !== undefined ? { title: options.title } : {}),
      ...(options.clearOwningTeam
        ? { owningTeamId: null }
        : options.owningTeamId !== undefined
          ? { owningTeamId: options.owningTeamId }
          : {}),
      ...(options.clearMission
        ? { missionId: null }
        : options.missionId !== undefined
          ? { missionId: options.missionId }
          : {}),
      ...(options.slug !== undefined ? { slug: options.slug } : {}),
      ...(options.goal !== undefined ? { goal: options.goal } : {}),
      ...(options.sessionId !== undefined
        ? { creationSessionId: options.sessionId }
        : {}),
      ...(options.machineId !== undefined
        ? { machineId: options.machineId }
        : {}),
      ...(options.connectors !== undefined
        ? { connectors: parseJsonArrayOption(options.connectors, 'connectors') }
        : {}),
      ...(repos !== undefined ? { repos } : {}),
      ...(options.workerConcurrency !== undefined
        ? { workerConcurrency: options.workerConcurrency }
        : {}),
      ...(options.stewardConcurrency !== undefined
        ? { stewardConcurrency: options.stewardConcurrency }
        : {}),
      ...(options.dashboardPort !== undefined
        ? { dashboardPort: options.dashboardPort }
        : {}),
      ...(options.taskLimit !== undefined
        ? { taskLimit: options.taskLimit }
        : {}),
      ...(options.specLimit !== undefined
        ? { specLimit: options.specLimit }
        : {}),
      ...(options.prLimit !== undefined ? { prLimit: options.prLimit } : {}),
      ...autonomySettings,
      ...(options.reviewers !== undefined
        ? {
            reviewers: (
              parseJsonArrayOption(options.reviewers, 'reviewers') ?? []
            ).map(String),
          }
        : {}),
      ...(skillsTemplateVersion !== undefined ? { skillsTemplateVersion } : {}),
      ...(options.pinSkillsRegeneration !== undefined
        ? { skillsRegenerationPinned: options.pinSkillsRegeneration }
        : {}),
    });
    if (state === SoftwareFactoryWorkstreamState.Active) {
      await wakeLocalDaemonAfterActivation(workstream);
    }
    printJson({ ok: true, workstream: toPublicWorkstream(workstream) });
  });
}

export async function runDbDeleteWorkstream(idOrSlug: string): Promise<void> {
  try {
    requireNonBlankId(idOrSlug, 'idOrSlug');
    const { handleSfDeleteWorkstream } =
      await import('@factory/daemon-core/software-factory');
    const result = await handleSfDeleteWorkstream(
      { idOrSlug },
      {
        storeHandleFactory: () => createStoreHandle(storeFetch),
        remoteAutomationsFetch: storeFetch,
      }
    );
    printJson({
      ok: true,
      ...result,
      workstream: toPublicWorkstream(result.workstream),
    });
    await exitWithCode(0);
  } catch (error) {
    printErrorJson(error);
    await exitWithCode(1);
  }
}

// ── Signals ───────────────────────────────────────────────────────────────

interface WorkstreamScopedOptions {
  workstream: string;
  file?: string;
  status?: string;
  limit?: number;
}

interface ListSignalsOptions extends WorkstreamScopedOptions, ListPageOptions {
  change?: string;
}

interface AttachSignalsOptions {
  workstream: string;
  change: string;
  evidence?: string;
}

// A change can cluster more signals than a normal page; when listing a
// change's evidence without an explicit --limit, match the frontend's limit
// (queries.ts) so the oldest linked signal is not silently dropped.
const CHANGE_SIGNALS_DEFAULT_LIMIT = 500;

export async function runDbAddSignalsBatch(
  options: WorkstreamScopedOptions
): Promise<void> {
  await withStore(async (store) => {
    const records = await readInputRecords(options.file);
    const signals = records.map((record, index) => {
      const row = asRecord(record, `signal[${index}]`);
      return {
        source: requireString(row, 'source'),
        fingerprint: requireString(row, 'fingerprint'),
        title: requireString(row, 'title'),
        summary: optionalString(row, 'summary') ?? '',
        ...(optionalString(row, 'externalId') !== undefined
          ? { externalId: optionalString(row, 'externalId') }
          : {}),
        ...(row.payload !== undefined ? { payload: row.payload } : {}),
      };
    });
    const result = await store.addSignalsBatch(options.workstream, signals);
    printJson({
      ok: true,
      inserted: result.inserted.length,
      skippedDuplicates: result.skippedDuplicates,
      duplicateFingerprints: result.duplicateFingerprints,
      signals: result.inserted,
    });
  });
}

export async function runDbListSignals(
  options: ListSignalsOptions
): Promise<void> {
  await withStore(async (store) => {
    const status = parseEnumOption(
      Object.values(SoftwareFactorySignalStatus),
      options.status,
      'status'
    );
    const limit =
      options.limit ??
      (options.change !== undefined ? CHANGE_SIGNALS_DEFAULT_LIMIT : undefined);
    const { rows: signals, nextCursor } = await readListPages(
      options,
      (cursor) =>
        store.listSignalsPage(options.workstream, {
          ...(status !== undefined ? { status } : {}),
          ...(options.change !== undefined ? { changeId: options.change } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        })
    );
    printJson({ ok: true, signals, nextCursor });
  });
}

export async function runDbUpdateSignalsBatch(
  options: WorkstreamScopedOptions
): Promise<void> {
  await withStore(async (store) => {
    const records = await readInputRecords(options.file);
    const updates = records.map((record, index) => {
      const row = asRecord(record, `signalUpdate[${index}]`);
      const status = parseEnumOption(
        Object.values(SoftwareFactorySignalStatus),
        requireString(row, 'status'),
        'status'
      );
      if (status === undefined) {
        throw new MetaError('Signal update is missing status');
      }
      return {
        id: requireString(row, 'id'),
        status,
        ...(optionalString(row, 'changeId') !== undefined
          ? { changeId: optionalString(row, 'changeId') }
          : {}),
      };
    });
    const result = await store.updateSignalsBatch(options.workstream, updates);
    printJson({ ok: true, ...result });
  });
}

export async function runDbAttachSignals(
  signalIds: string[],
  options: AttachSignalsOptions
): Promise<void> {
  await withStore(async (store) => {
    for (const signalId of signalIds) requireNonBlankId(signalId, 'signalIds');
    requireNonBlankId(options.change, 'change');
    const evidenceKind = parseEnumOption(
      Object.values(SoftwareFactorySignalEvidenceKind),
      options.evidence,
      'evidence'
    );
    const result = await store.attachSignalsToChange(options.workstream, {
      changeId: options.change,
      signalIds,
      ...(evidenceKind !== undefined ? { evidenceKind } : {}),
    });
    printJson({ ok: true, ...result, requested: signalIds.length });
  });
}

export async function runDbGetSignal(signalId: string): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(signalId, 'signalId');
    const signal = await store.getSignal(signalId);
    if (!signal) {
      throw new SoftwareFactoryStoreError(
        SoftwareFactoryStoreErrorCode.SignalNotFound,
        'Signal not found',
        { signalId }
      );
    }
    printJson({ ok: true, signal });
  });
}

export async function runDbDeleteSignal(signalId: string): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(signalId, 'signalId');
    const signal = await store.deleteSignal(signalId);
    printJson({ ok: true, signal });
  });
}

// ── Signal attachments ───────────────────────────────────────────────────

interface UploadSignalAttachmentOptions {
  file: string;
  name?: string;
  contentType?: string;
}

export async function runDbUploadSignalAttachment(
  signalId: string,
  options: UploadSignalAttachmentOptions
): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(signalId, 'signalId');
    const filePath = path.resolve(options.file);
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) {
      throw new MetaError('Signal attachment path must be a file', {
        path: filePath,
      });
    }
    if (stat.size > SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_BYTES) {
      throw new MetaError('Signal attachment is too large', {
        path: filePath,
        size: stat.size,
        limit: SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_BYTES,
      });
    }
    const file = await fs.promises.open(filePath, 'r');
    let content: Buffer;
    try {
      const buffer = Buffer.alloc(
        SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_BYTES + 1
      );
      let bytesRead = 0;
      while (bytesRead < buffer.byteLength) {
        const result = await file.read(
          buffer,
          bytesRead,
          buffer.byteLength - bytesRead,
          bytesRead
        );
        if (result.bytesRead === 0) break;
        bytesRead += result.bytesRead;
      }
      if (bytesRead > SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_BYTES) {
        throw new MetaError('Signal attachment is too large', {
          path: filePath,
          size: bytesRead,
          limit: SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_BYTES,
        });
      }
      content = buffer.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
    const attachment = await store.addSignalAttachment(signalId, {
      fileName: options.name ?? path.basename(filePath),
      contentType:
        options.contentType ??
        mime.getType(options.name ?? filePath) ??
        'application/octet-stream',
      contentBase64: content.toString('base64'),
    });
    printJson({ ok: true, attachment });
  });
}

export async function runDbListSignalAttachments(
  signalId: string
): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(signalId, 'signalId');
    const attachments = await store.listSignalAttachments(signalId);
    printJson({ ok: true, attachments });
  });
}

interface DownloadSignalAttachmentOptions {
  output: string;
  force?: boolean;
}

export async function runDbDownloadSignalAttachment(
  attachmentId: string,
  options: DownloadSignalAttachmentOptions
): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(attachmentId, 'attachmentId');
    const content = await store.downloadSignalAttachment(attachmentId);
    const output = path.resolve(options.output);
    await fs.promises.writeFile(output, content, {
      flag: options.force ? 'w' : 'wx',
    });
    printJson({
      ok: true,
      attachmentId,
      output,
      sizeBytes: content.byteLength,
    });
  });
}

export async function runDbDeleteSignalAttachment(
  attachmentId: string
): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(attachmentId, 'attachmentId');
    const attachment = await store.deleteSignalAttachment(attachmentId);
    printJson({ ok: true, attachment });
  });
}

// ── Changes ───────────────────────────────────────────────────────────────

/**
 * One `{title, description?, signalIds?}` record from `--file`
 * or stdin. Shared by the create and split verbs, which take the same input
 * shape because a split's parts are changes.
 */
function parseChangeRecord(
  record: unknown,
  context: string
): CreateChangeInput {
  const row = asRecord(record, context);
  const signalIds = Array.isArray(row.signalIds)
    ? row.signalIds.map(String)
    : undefined;
  return {
    title: requireString(row, 'title'),
    description: optionalString(row, 'description') ?? '',
    ...(signalIds !== undefined ? { signalIds } : {}),
  };
}

export async function runDbCreateChangesBatch(
  options: WorkstreamScopedOptions
): Promise<void> {
  await withStore(async (store) => {
    const records = await readInputRecords(options.file);
    const changes = records.map((record, index) =>
      parseChangeRecord(record, `change[${index}]`)
    );
    const created = await store.createChangesBatch(options.workstream, changes);
    printJson({ ok: true, created: created.length, changes: created });
  });
}

interface ReviseChangeOptions {
  workstream: string;
  reason: string;
  title?: string;
  description?: string;
  descriptionFile?: string;
  signal?: string[];
}

export async function runDbReviseChange(
  changeId: string,
  options: ReviseChangeOptions
): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(changeId, 'changeId');
    let description = options.description;
    if (description === undefined && options.descriptionFile !== undefined) {
      description = await fs.promises.readFile(
        options.descriptionFile,
        'utf-8'
      );
    }
    if (options.title === undefined && description === undefined) {
      throw new MetaError(
        'Pass --title, --description, --description-file, or a combination',
        { key: changeId }
      );
    }
    const result = await store.reviseChangeSpecification(options.workstream, {
      changeId,
      reason: options.reason,
      ...(options.title !== undefined ? { title: options.title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(options.signal !== undefined ? { signalIds: options.signal } : {}),
    });
    printJson({ ok: true, ...result });
  });
}

interface RetireChangeOptions {
  workstream: string;
  reason: string;
  duplicate?: boolean;
}

export async function runDbRetireChange(
  changeId: string,
  options: RetireChangeOptions
): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(changeId, 'changeId');
    const result = await store.retireChange(options.workstream, {
      changeId,
      reason: options.reason,
      ...(options.duplicate
        ? { closeReason: SoftwareFactoryChangeCloseReason.Duplicate }
        : {}),
    });
    printJson({ ok: true, ...result });
  });
}

interface SplitChangeOptions {
  workstream: string;
  reason: string;
  file?: string;
}

export async function runDbSplitChange(
  changeId: string,
  options: SplitChangeOptions
): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(changeId, 'changeId');
    const records = await readInputRecords(options.file);
    const parts = records.map((record, index) =>
      parseChangeRecord(record, `part[${index}]`)
    );
    const result = await store.splitChange(options.workstream, {
      changeId,
      reason: options.reason,
      parts,
    });
    printJson({
      ok: true,
      retired: result.retired,
      created: result.created.length,
      changes: result.created,
      reopenedSignals: result.reopenedSignals,
    });
  });
}

export async function runDbListChanges(
  options: WorkstreamScopedOptions
): Promise<void> {
  await withStore(async (store) => {
    const status = parseEnumOption(
      Object.values(SoftwareFactoryChangeStatus),
      options.status,
      'status'
    );
    const changes = await store.listChanges(options.workstream, {
      ...(status !== undefined ? { status } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
    printJson({ ok: true, changes });
  });
}

interface UpdateChangeOptions {
  status?: string;
  expectedStatus?: string;
  result?: string;
  error?: string;
  sessionId?: string;
  retryCount?: number;
  closeReason?: string;
}

/**
 * Only the pull-request lifecycle closes a change through a plain update; the
 * other close reasons belong to the verbs that record them (retire, split,
 * review decline, a worker canceling its run).
 */
const UPDATE_CHANGE_CLOSE_REASONS = [
  SoftwareFactoryChangeCloseReason.Merged,
  SoftwareFactoryChangeCloseReason.PrClosed,
];

export async function runDbUpdateChange(
  changeId: string,
  options: UpdateChangeOptions
): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(changeId, 'changeId');
    const status = parseEnumOption(
      Object.values(SoftwareFactoryChangeStatus),
      options.status,
      'status'
    );
    const expectedStatus = parseEnumOption(
      Object.values(SoftwareFactoryChangeStatus),
      options.expectedStatus,
      'expected-status'
    );
    const closeReason = parseEnumOption(
      UPDATE_CHANGE_CLOSE_REASONS,
      options.closeReason,
      'close-reason'
    );
    const change = await store.updateChange(changeId, {
      ...(status !== undefined ? { status } : {}),
      ...(expectedStatus !== undefined ? { expectedStatus } : {}),
      ...(options.result !== undefined ? { result: options.result } : {}),
      ...(options.error !== undefined ? { error: options.error } : {}),
      ...(options.sessionId !== undefined
        ? { sessionId: options.sessionId }
        : {}),
      ...(options.retryCount !== undefined
        ? { retryCount: options.retryCount }
        : {}),
      ...(closeReason !== undefined ? { closeReason } : {}),
    });
    printJson({ ok: true, change });
  });
}

interface ClaimChangeOptions {
  workstream: string;
  workerId: string;
}

export async function runDbClaimChange(
  options: ClaimChangeOptions
): Promise<void> {
  await withStore(async (store) => {
    const change = await store.claimChange(
      options.workstream,
      options.workerId
    );
    printJson({ ok: true, claimed: change !== undefined, change });
  });
}

export async function runDbGetChange(changeId: string): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(changeId, 'changeId');
    const change = await store.getChange(changeId);
    if (!change) {
      throw new SoftwareFactoryStoreError(
        SoftwareFactoryStoreErrorCode.ChangeNotFound,
        'Change not found',
        { changeId }
      );
    }
    printJson({ ok: true, change });
  });
}

export async function runDbDeleteChange(changeId: string): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(changeId, 'changeId');
    const change = await store.deleteChange(changeId);
    printJson({ ok: true, change });
  });
}

// ── Activities ────────────────────────────────────────────────────────────

interface ClaimActivityOptions extends ClaimChangeOptions {
  /** Comma-separated activity kinds to restrict the claim to. */
  kind?: string;
}

export async function runDbClaimActivity(
  options: ClaimActivityOptions
): Promise<void> {
  await withStore(async (store) => {
    const kinds =
      options.kind !== undefined
        ? options.kind.split(',').map((raw) => {
            const kind = parseEnumOption(
              Object.values(SoftwareFactoryActivityKind),
              raw.trim(),
              'kind'
            );
            if (kind === undefined) {
              throw new MetaError('Activity kind is required', { value: raw });
            }
            return kind;
          })
        : undefined;
    const activity = await store.claimActivity(
      options.workstream,
      options.workerId,
      kinds !== undefined ? { kinds } : undefined
    );
    printJson({ ok: true, claimed: activity !== undefined, activity });
  });
}

interface CreateActivityOptions {
  change: string;
  kind: string;
  parent?: string;
  fingerprint?: string;
  intent?: string;
}

export async function runDbCreateActivity(
  options: CreateActivityOptions
): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(options.change, 'change');
    const kind = parseEnumOption(
      Object.values(SoftwareFactoryActivityKind),
      options.kind,
      'kind'
    );
    if (kind === undefined) {
      throw new MetaError('Activity kind is required');
    }
    if (
      options.fingerprint !== undefined &&
      kind !== SoftwareFactoryActivityKind.Steward
    ) {
      throw new MetaError('--fingerprint applies to steward activities only');
    }
    const intent = parseEnumOption(
      Object.values(SoftwareFactoryStewardIntent),
      options.intent,
      'intent'
    );
    if (intent !== undefined && kind !== SoftwareFactoryActivityKind.Steward) {
      throw new MetaError('--intent applies to steward activities only');
    }
    const activity = await store.createActivity({
      changeId: options.change,
      kind,
      ...(options.parent !== undefined
        ? { parentActivityId: options.parent }
        : {}),
      ...(options.fingerprint !== undefined
        ? { fingerprint: options.fingerprint }
        : {}),
      ...(intent !== undefined ? { intent } : {}),
    });
    printJson({ ok: true, activity });
  });
}

interface ListActivitiesOptions extends ListPageOptions {
  workstream?: string;
  change?: string;
  status?: string;
  kind?: string;
  awaitingReview?: boolean;
  limit?: number;
}

export async function runDbListActivities(
  options: ListActivitiesOptions
): Promise<void> {
  await withStore(async (store) => {
    const status = parseEnumOption(
      Object.values(SoftwareFactoryActivityStatus),
      options.status,
      'status'
    );
    const kind = parseEnumOption(
      Object.values(SoftwareFactoryActivityKind),
      options.kind,
      'kind'
    );
    const { rows: activities, nextCursor } = await readListPages(
      options,
      (cursor) =>
        store.listActivitiesPage({
          ...(options.workstream !== undefined
            ? { workstreamIdOrSlug: options.workstream }
            : {}),
          ...(options.change !== undefined ? { changeId: options.change } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(kind !== undefined ? { kind } : {}),
          ...(options.awaitingReview ? { awaitingReviewOnly: true } : {}),
          ...(options.limit !== undefined ? { limit: options.limit } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        })
    );
    printJson({ ok: true, activities, nextCursor });
  });
}

/**
 * The failed-task card shows the reason whole. Anything longer is an
 * investigation trail, which belongs in the result or memory.
 */
const FAILURE_REASON_MAX_LENGTH = 300;

interface UpdateActivityOptions {
  status?: string;
  expectedStatus?: string;
  result?: string;
  resultFile?: string;
  error?: string;
  sessionId?: string;
  retryCount?: number;
  outcome?: string;
  requestReview?: boolean;
  requestSteward?: boolean;
}

export async function runDbUpdateActivity(
  activityId: string,
  options: UpdateActivityOptions
): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(activityId, 'activityId');
    const status = parseEnumOption(
      Object.values(SoftwareFactoryActivityStatus),
      options.status,
      'status'
    );
    const expectedStatus = parseEnumOption(
      Object.values(SoftwareFactoryActivityStatus),
      options.expectedStatus,
      'expected-status'
    );
    const outcome = parseEnumOption(
      Object.values(SoftwareFactoryStewardOutcome),
      options.outcome,
      'outcome'
    );
    if (
      options.error !== undefined &&
      options.error.length > FAILURE_REASON_MAX_LENGTH
    ) {
      throw new MetaError(
        'Failure reason is over 300 characters: give one or two plain sentences saying what stopped the run and what a person must do to unblock it'
      );
    }
    let result = options.result;
    if (result === undefined && options.resultFile !== undefined) {
      result = await fs.promises.readFile(options.resultFile, 'utf-8');
    }
    const activity = await store.updateActivity(activityId, {
      ...(status !== undefined ? { status } : {}),
      ...(expectedStatus !== undefined ? { expectedStatus } : {}),
      ...(result !== undefined ? { result } : {}),
      ...(options.error !== undefined ? { error: options.error } : {}),
      ...(options.sessionId !== undefined
        ? { sessionId: options.sessionId }
        : {}),
      ...(options.retryCount !== undefined
        ? { retryCount: options.retryCount }
        : {}),
      ...(outcome !== undefined ? { outcome } : {}),
      ...(options.requestReview ? { requestReview: true } : {}),
      ...(options.requestSteward ? { requestSteward: true } : {}),
    });
    printJson({ ok: true, activity });
  });
}

interface ResolveReviewOptions {
  decision: string;
  comment?: string;
  creationSessionId?: string;
}

export async function runDbResolveReview(
  activityId: string,
  options: ResolveReviewOptions
): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(activityId, 'activityId');
    const decision = parseEnumOption(
      Object.values(SoftwareFactoryReviewDecision),
      options.decision,
      'decision'
    );
    if (decision === undefined) {
      throw new MetaError('Review decision is required');
    }
    const result = await store.resolveActivityReview(activityId, {
      decision,
      ...(options.comment !== undefined ? { comment: options.comment } : {}),
      ...(options.creationSessionId !== undefined
        ? { creationSessionId: options.creationSessionId }
        : {}),
    });
    printJson({
      ok: true,
      activity: result.activity,
      followUpActivity: result.followUpActivity,
    });
  });
}

export async function runDbGetActivity(activityId: string): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(activityId, 'activityId');
    const activity = await store.getActivity(activityId);
    if (!activity) {
      throw new SoftwareFactoryStoreError(
        SoftwareFactoryStoreErrorCode.ActivityNotFound,
        'Activity not found',
        { activityId }
      );
    }
    printJson({ ok: true, activity });
  });
}

export async function runDbDeleteActivity(activityId: string): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(activityId, 'activityId');
    const activity = await store.deleteActivity(activityId);
    printJson({ ok: true, activity });
  });
}

// ── Events ────────────────────────────────────────────────────────────────

interface AddEventOptions {
  workstream: string;
  stage: string;
  title: string;
  severity: string;
  detail?: string;
}

export async function runDbAddEvent(options: AddEventOptions): Promise<void> {
  await withStore(async (store) => {
    const stage = parseEnumOption(
      Object.values(SoftwareFactoryWorkstreamStage),
      options.stage,
      'stage'
    );
    const severity = parseEnumOption(
      Object.values(SoftwareFactoryEventSeverity),
      options.severity,
      'severity'
    );
    if (stage === undefined || severity === undefined) {
      throw new MetaError('Event stage and severity are required');
    }
    const event = await store.addEvent(options.workstream, {
      severity,
      stage,
      title: options.title,
      ...(options.detail !== undefined ? { detail: options.detail } : {}),
    });
    printJson({ ok: true, event });
  });
}

interface ListEventsOptions extends ListPageOptions {
  workstream: string;
  unread?: boolean;
  limit?: number;
}

export async function runDbListEvents(
  options: ListEventsOptions
): Promise<void> {
  await withStore(async (store) => {
    const { rows: events, nextCursor } = await readListPages(
      options,
      (cursor) =>
        store.listEventsPage(options.workstream, {
          ...(options.unread ? { unreadOnly: true } : {}),
          ...(options.limit !== undefined ? { limit: options.limit } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        })
    );
    printJson({ ok: true, events, nextCursor });
  });
}

interface MarkEventsReadOptions {
  workstream: string;
  id: string[];
}

export async function runDbMarkEventsRead(
  options: MarkEventsReadOptions
): Promise<void> {
  await withStore(async (store) => {
    const marked = await store.markEventsRead(
      options.workstream,
      options.id.length > 0 ? options.id : undefined
    );
    printJson({ ok: true, marked });
  });
}

export async function runDbGetEvent(eventId: string): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(eventId, 'eventId');
    const event = await store.getEvent(eventId);
    if (!event) {
      throw new SoftwareFactoryStoreError(
        SoftwareFactoryStoreErrorCode.EventNotFound,
        'Event not found',
        { eventId }
      );
    }
    printJson({ ok: true, event });
  });
}

export async function runDbDeleteEvent(eventId: string): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(eventId, 'eventId');
    const event = await store.deleteEvent(eventId);
    printJson({ ok: true, event });
  });
}

// ── Teams ───────────────────────────────────────────────────────────────

interface CreateTeamOptions {
  name: string;
  parent?: string;
  lead?: string;
  emoji?: string;
  color?: string;
}

export async function runDbCreateTeam(
  options: CreateTeamOptions
): Promise<void> {
  await withStore(async (store) => {
    const team = await store.createTeam({
      name: options.name,
      ...(options.parent !== undefined ? { parentTeamId: options.parent } : {}),
      ...(options.lead !== undefined ? { leadId: options.lead } : {}),
      ...(options.emoji !== undefined ? { emoji: options.emoji } : {}),
      ...(options.color !== undefined ? { color: options.color } : {}),
    });
    printJson({ ok: true, team });
  });
}

export async function runDbGetTeam(id: string): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(id, 'id');
    const team = await store.getTeam(id);
    if (!team) {
      throw new SoftwareFactoryStoreError(
        SoftwareFactoryStoreErrorCode.TeamNotFound,
        'Team not found',
        { id }
      );
    }
    printJson({ ok: true, team });
  });
}

interface ListTeamsOptions {
  parent?: string;
}

export async function runDbListTeams(options: ListTeamsOptions): Promise<void> {
  await withStore(async (store) => {
    const teams = await store.listTeams(
      options.parent !== undefined
        ? { parentTeamId: options.parent }
        : undefined
    );
    printJson({ ok: true, teams });
  });
}

interface UpdateTeamOptions {
  name?: string;
  parent?: string;
  lead?: string;
  emoji?: string;
  color?: string;
}

export async function runDbUpdateTeam(
  id: string,
  options: UpdateTeamOptions
): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(id, 'id');
    const team = await store.updateTeam(id, {
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.parent !== undefined ? { parentTeamId: options.parent } : {}),
      ...(options.lead !== undefined ? { leadId: options.lead } : {}),
      ...(options.emoji !== undefined ? { emoji: options.emoji } : {}),
      ...(options.color !== undefined ? { color: options.color } : {}),
    });
    printJson({ ok: true, team });
  });
}

export async function runDbDeleteTeam(id: string): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(id, 'id');
    const team = await store.deleteTeam(id);
    printJson({ ok: true, team });
  });
}

interface ListTeamMembersOptions {
  team?: string;
}

export async function runDbListTeamMembers(
  options: ListTeamMembersOptions
): Promise<void> {
  await withStore(async (store) => {
    const teamMembers = await store.listTeamMembers(
      options.team !== undefined ? { teamId: options.team } : undefined
    );
    printJson({ ok: true, teamMembers });
  });
}

interface UpdateTeamMembersOptions {
  add: string[];
  remove: string[];
}

export async function runDbUpdateTeamMembers(
  teamId: string,
  options: UpdateTeamMembersOptions
): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(teamId, 'teamId');
    const teamMembers = await store.updateTeamMembers(teamId, {
      add: options.add.map((userId) => ({ userId })),
      remove: options.remove,
    });
    printJson({ ok: true, teamMembers });
  });
}

interface ListOrgUsersOptions {
  search?: string;
}

export async function runDbListOrgUsers(
  options: ListOrgUsersOptions
): Promise<void> {
  await withStore(async (store) => {
    const orgUsers = await store.listOrgUsers(
      options.search !== undefined ? { search: options.search } : undefined
    );
    const users = orgUsers.map((user) => {
      const name = [user.firstName, user.lastName]
        .filter((part): part is string => part !== null && part.trim() !== '')
        .join(' ');
      return {
        id: user.id,
        name: name !== '' ? name : user.email,
        email: user.email,
        role: user.role,
        kind: user.kind,
      };
    });
    printJson({ ok: true, users });
  });
}

// ── Goals ─────────────────────────────────────────────────────────────────

interface CreateGoalOptions {
  name: string;
  scopeLevel: string;
  scopeId: string;
  description?: string;
  status?: string;
  customHtml?: string;
}

export async function runDbCreateGoal(
  options: CreateGoalOptions
): Promise<void> {
  await withStore(async (store) => {
    const scopeLevel = parseEnumOption(
      Object.values(SoftwareFactoryScopeLevel),
      options.scopeLevel,
      'scopeLevel'
    );
    const status = parseEnumOption(
      Object.values(SoftwareFactoryGoalStatus),
      options.status,
      'status'
    );
    if (scopeLevel === undefined) {
      throw new MetaError('Goal scopeLevel is required');
    }
    const goal = await store.createGoal({
      name: options.name,
      scopeLevel,
      scopeId: options.scopeId,
      ...(options.description !== undefined
        ? { description: options.description }
        : {}),
      ...(status !== undefined ? { status } : {}),
      ...(options.customHtml !== undefined
        ? { customHtml: options.customHtml }
        : {}),
    });
    printJson({ ok: true, goal });
  });
}

export async function runDbGetGoal(id: string): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(id, 'id');
    const goal = await store.getGoal(id);
    if (!goal) {
      throw new SoftwareFactoryStoreError(
        SoftwareFactoryStoreErrorCode.GoalNotFound,
        'Goal not found',
        { id }
      );
    }
    printJson({ ok: true, goal });
  });
}

interface ListGoalsOptions {
  scopeLevel?: string;
  scopeId?: string;
  status?: string;
}

export async function runDbListGoals(options: ListGoalsOptions): Promise<void> {
  await withStore(async (store) => {
    const scopeLevel = parseEnumOption(
      Object.values(SoftwareFactoryScopeLevel),
      options.scopeLevel,
      'scopeLevel'
    );
    const status = parseEnumOption(
      Object.values(SoftwareFactoryGoalStatus),
      options.status,
      'status'
    );
    const goals = await store.listGoals({
      ...(scopeLevel !== undefined ? { scopeLevel } : {}),
      ...(options.scopeId !== undefined ? { scopeId: options.scopeId } : {}),
      ...(status !== undefined ? { status } : {}),
    });
    printJson({ ok: true, goals });
  });
}

interface UpdateGoalOptions {
  name?: string;
  scopeLevel?: string;
  scopeId?: string;
  description?: string;
  status?: string;
  customHtml?: string;
}

export async function runDbUpdateGoal(
  id: string,
  options: UpdateGoalOptions
): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(id, 'id');
    const scopeLevel = parseEnumOption(
      Object.values(SoftwareFactoryScopeLevel),
      options.scopeLevel,
      'scopeLevel'
    );
    const status = parseEnumOption(
      Object.values(SoftwareFactoryGoalStatus),
      options.status,
      'status'
    );
    const goal = await store.updateGoal(id, {
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(scopeLevel !== undefined ? { scopeLevel } : {}),
      ...(options.scopeId !== undefined ? { scopeId: options.scopeId } : {}),
      ...(options.description !== undefined
        ? { description: options.description }
        : {}),
      ...(status !== undefined ? { status } : {}),
      ...(options.customHtml !== undefined
        ? { customHtml: options.customHtml }
        : {}),
    });
    printJson({ ok: true, goal });
  });
}

export async function runDbDeleteGoal(id: string): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(id, 'id');
    const goal = await store.deleteGoal(id);
    printJson({ ok: true, goal });
  });
}

// ── Memory ────────────────────────────────────────────────────────────────

interface MemoryAppendOptions {
  workstream: string;
  stage: string;
  entry?: string;
  file?: string;
  notes?: string;
  note?: string;
  noteId?: string;
}

function parseMemoryStage(raw: string): SoftwareFactoryWorkstreamStage {
  const stage = parseEnumOption(
    [...SOFTWARE_FACTORY_MEMORY_STAGES],
    raw,
    'stage'
  );
  if (stage === undefined) {
    throw new MetaError('Memory stage is required');
  }
  return stage;
}

interface MemoryReadOptions {
  workstream: string;
  stage: string;
  pull: string[];
  size?: boolean;
}

/**
 * The agent is waiting on this command's exit with the memory already
 * printed, and a healthy record commits in well under a second.
 */
const MEMORY_READ_RECORD_TIMEOUT_MS = 5_000;

export async function runMemoryRead(options: MemoryReadOptions): Promise<void> {
  await withStore(async (store) => {
    const pulling = options.pull.length > 0;
    if (pulling && options.size === true) {
      throw new MetaError('--size measures the index, so it excludes --pull');
    }
    const workstream = await store.getWorkstream(options.workstream);
    if (!workstream) {
      throw new MetaError('Workstream not found', { key: options.workstream });
    }
    const workstreamDir = getWorkstreamDir(workstream);
    assertWorkstreamDirOwnership(workstream, workstreamDir);
    const location = { workstreamDir, stage: parseMemoryStage(options.stage) };
    if (options.size === true) {
      const { output, noteLineBytes } = await readMemoryIndex(
        location,
        workstream.id
      );
      printJson({ bytes: Buffer.byteLength(output), noteLineBytes });
      return;
    }
    const kind = pulling
      ? SoftwareFactoryMemoryReadKind.Pull
      : SoftwareFactoryMemoryReadKind.Index;
    const { output, noteIds } = pulling
      ? await readMemoryItems(location, options.pull)
      : await readMemoryIndex(location, workstream.id);
    process.stdout.write(output);
    // The record is a usage signal for health. The workstream lookup above
    // already needed the backend, so what can still fail here is the batch
    // itself: a backend older than the entity refuses it, the request fails
    // after the lookup succeeded, or it stalls past the deadline. None may
    // change the output or exit code.
    try {
      await store.recordMemoryReads(
        workstream.id,
        { stage: location.stage, kind, noteIds },
        AbortSignal.timeout(MEMORY_READ_RECORD_TIMEOUT_MS)
      );
    } catch (cause) {
      logWarn('Memory read not recorded', {
        workstreamId: workstream.id,
        stage: location.stage,
        operation: kind,
        count: noteIds.length,
        cause,
      });
    }
  });
}

interface ListMemoryReadsOptions extends ListPageOptions {
  workstream: string;
  stage?: string;
  limit?: number;
}

export async function runDbListMemoryReads(
  options: ListMemoryReadsOptions
): Promise<void> {
  await withStore(async (store) => {
    const stage =
      options.stage === undefined ? undefined : parseMemoryStage(options.stage);
    const { rows: memoryReads, nextCursor } = await readListPages(
      options,
      (cursor) =>
        store.listMemoryReads(options.workstream, {
          ...(stage !== undefined ? { stage } : {}),
          ...(options.limit !== undefined ? { limit: options.limit } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        })
    );
    printJson({ ok: true, memoryReads, nextCursor });
  });
}

export async function runMemoryAppend(
  options: MemoryAppendOptions
): Promise<void> {
  await withStore(async (store) => {
    const workstream = await store.getWorkstream(options.workstream);
    if (!workstream) {
      throw new MetaError('Workstream not found', { key: options.workstream });
    }
    if (
      (options.note === undefined && options.noteId !== undefined) ||
      (options.note !== undefined && options.noteId === undefined)
    ) {
      throw new MetaError('--note and --note-id must be provided together');
    }
    let entry = options.entry;
    if (entry === undefined && options.file !== undefined) {
      entry = await fs.promises.readFile(options.file, 'utf-8');
    }
    if (
      entry === undefined &&
      options.notes === undefined &&
      options.note === undefined &&
      !process.stdin.isTTY
    ) {
      entry = await readStdin();
    }
    if (
      (entry === undefined || entry.trim() === '') &&
      options.notes === undefined &&
      options.note === undefined
    ) {
      throw new MetaError(
        'Nothing to append: provide --entry, --file, --notes, --note, or stdin'
      );
    }
    const workstreamDir = getWorkstreamDir(workstream);
    assertWorkstreamDirOwnership(workstream, workstreamDir);
    const result = await appendMemory({
      workstreamDir,
      stage: parseMemoryStage(options.stage),
      ...(entry !== undefined ? { entry } : {}),
      ...(options.notes !== undefined ? { notes: options.notes } : {}),
      ...(options.note !== undefined ? { note: options.note } : {}),
      ...(options.noteId !== undefined ? { noteId: options.noteId } : {}),
    });
    printJson({ ok: true, ...result });
  });
}

export async function runMemoryRetireNote(options: {
  workstream: string;
  stage: string;
  noteId: string;
  reason: string;
}): Promise<void> {
  await withStore(async (store) => {
    const workstream = await store.getWorkstream(options.workstream);
    if (!workstream) {
      throw new MetaError('Workstream not found', { key: options.workstream });
    }
    const workstreamDir = getWorkstreamDir(workstream);
    assertWorkstreamDirOwnership(workstream, workstreamDir);
    const result = await retireMemoryNote({
      workstreamDir,
      stage: parseMemoryStage(options.stage),
      noteId: options.noteId,
      reason: options.reason,
    });
    printJson({ ok: true, ...result });
  });
}

// ── Skills history ────────────────────────────────────────────────────────

/**
 * Resolves the local workstream directory whose `skills/` this machine is the
 * only copy of. An execution-template workstream is refused: its skills live in
 * published portable state, whose superseded versions the backend retains, and
 * a directory on this machine would be a hydrated copy that nothing reads
 * back.
 */
async function getLocalSkillsWorkstreamDir(
  store: SoftwareFactoryStore,
  idOrSlug: string
): Promise<{ workstream: WorkstreamRow; workstreamDir: string }> {
  const workstream = await store.getWorkstream(idOrSlug);
  if (!workstream) {
    throw new MetaError('Workstream not found', { key: idOrSlug });
  }
  if (workstream.executionTemplateId) {
    throw new MetaError(
      'Workstream keeps its skills in published portable state; the backend retains its superseded versions',
      { key: workstream.id }
    );
  }
  const workstreamDir = getWorkstreamDir(workstream);
  assertWorkstreamDirOwnership(workstream, workstreamDir);
  return { workstream, workstreamDir };
}

export async function runSkillsHistory(options: {
  workstream: string;
}): Promise<void> {
  await withStore(async (store) => {
    const { workstreamDir } = await getLocalSkillsWorkstreamDir(
      store,
      options.workstream
    );
    const versions = await listWorkstreamSkillsHistory(workstreamDir);
    printJson({ ok: true, workstreamDir, versions });
  });
}

export async function runSkillsRetain(options: {
  workstream: string;
}): Promise<void> {
  await withStore(async (store) => {
    const { workstream, workstreamDir } = await getLocalSkillsWorkstreamDir(
      store,
      options.workstream
    );
    const result = await retainWorkstreamSkills({
      workstreamDir,
      reason: SkillsHistoryReason.Manual,
      ...(workstream.skillsTemplateVersion !== undefined
        ? { skillsTemplateVersion: workstream.skillsTemplateVersion }
        : {}),
    });
    if (result.skipped === 'empty') {
      throw new MetaError('Workstream has no skills/ or scripts/ to retain', {
        key: workstream.id,
      });
    }
    printJson({ ok: true, ...result });
  });
}

export async function runSkillsRestore(options: {
  workstream: string;
  version: string;
}): Promise<void> {
  await withStore(async (store) => {
    const { workstream, workstreamDir } = await getLocalSkillsWorkstreamDir(
      store,
      options.workstream
    );
    const result = await restoreWorkstreamSkills({
      workstreamDir,
      version: options.version,
      ...(workstream.skillsTemplateVersion !== undefined
        ? { skillsTemplateVersion: workstream.skillsTemplateVersion }
        : {}),
    });
    // The stamp on the row is what the worker pool compares against, and a
    // restore leaves it alone on purpose: re-stamping the older version would
    // have the pool regenerate again on its next poll and undo the restore.
    const restoredTemplateVersion = result.restored.skillsTemplateVersion;
    const note =
      restoredTemplateVersion !== undefined &&
      restoredTemplateVersion !== workstream.skillsTemplateVersion
        ? `The restored files were authored under creation-template version ${restoredTemplateVersion}, but the workstream stays stamped at ${workstream.skillsTemplateVersion ?? 'no version'}, so the worker pool will not regenerate them until the template moves on. Pin regeneration with \`droid sf db-update-workstream ${workstream.id} --pin-skills-regeneration\` to keep them past that.`
        : undefined;
    printJson({ ok: true, ...result, ...(note !== undefined ? { note } : {}) });
  });
}

// ── Stats & dashboard publishing ──────────────────────────────────────────

export async function runStats(options: { workstream: string }): Promise<void> {
  await withStore(async (store) => {
    const stats = await store.getStats(options.workstream);
    printJson({ ok: true, stats });
  });
}

/**
 * Carries a publish failure's cause into the wrapper's metadata. The wrapper
 * message is a fixed string, so without this the operator sees the same
 * `Dashboard publish failed` line whether the CLI is missing, the token does
 * not own the site, or the upload broke: `reason` keeps the machine-readable
 * code and `errorMessage` the prose that says how to fix it.
 */
function publishFailureMetadata(error: unknown): {
  errorMessage: string;
  reason?: string;
} {
  const metadata = error instanceof MetaError ? error.metadata : undefined;
  const reason =
    typeof metadata?.reason === 'string' ? metadata.reason : undefined;
  // A generic Conjure deploy failure keeps its fixed message and stashes the
  // stderr/JSON-envelope detail in its own metadata.errorMessage; folding that
  // in is the difference between `Conjure dashboard deploy failed` and the
  // line that says what actually broke.
  const detail =
    typeof metadata?.errorMessage === 'string'
      ? metadata.errorMessage.trim()
      : '';
  const baseMessage = error instanceof Error ? error.message : String(error);
  return {
    errorMessage:
      detail !== '' && detail !== baseMessage
        ? `${baseMessage}: ${detail}`
        : baseMessage,
    ...(reason !== undefined ? { reason } : {}),
  };
}

/** Contract test a dashboard ships alongside its page (see runDashboardRenderCheck). */
const DASHBOARD_CHECK_FILE = 'check.mjs';

/** A render check replays the page against local JSON; this guards a hang. */
const DASHBOARD_CHECK_TIMEOUT_MS = 60_000;

/** Enough of the check's output to name the broken renderer in the envelope. */
const DASHBOARD_CHECK_MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * Runs the dashboard's own renderability contract test before anything is
 * uploaded. A published payload whose shape drifts from what the page's
 * renderers read produces a dashboard that is fresh, `ok: true`, and blank -
 * the page deliberately swallows fetch/render errors so a half-published site
 * still shows the half it has, which turned one such drift into weeks of an
 * empty page. When `dashboard/check.mjs` exists (the workstream-creation
 * skill scaffolds it next to `index.js`), a non-zero exit aborts the publish
 * so the last renderable version stays live; dashboards without a check keep
 * the old behavior. The check runs under `node` (or `bun`) from PATH; a host
 * with neither only warns, because refusing to publish everywhere the runtime
 * is missing would be a worse failure than an unvalidated upload.
 */
async function runDashboardRenderCheck(dashboardDir: string): Promise<void> {
  const checkPath = path.join(dashboardDir, DASHBOARD_CHECK_FILE);
  if (!fs.existsSync(checkPath)) return;

  const attempt = (runtime: string) =>
    new Promise<{ ok: boolean; spawnFailed: boolean; output: string }>(
      (resolve) => {
        execFile(
          runtime,
          [checkPath],
          {
            cwd: dashboardDir,
            timeout: DASHBOARD_CHECK_TIMEOUT_MS,
            maxBuffer: DASHBOARD_CHECK_MAX_OUTPUT_BYTES,
          },
          (error, stdout, stderr) => {
            const failure = error as NodeJS.ErrnoException | null;
            resolve({
              ok: error === null,
              // Only a missing binary may fall through to the next runtime /
              // the skip-with-warning path. execFile reports other failures
              // with string codes too (ERR_CHILD_PROCESS_STDIO_MAXBUFFER when
              // the check exceeds maxBuffer), and treating those as "no
              // runtime" let a noisy failing check publish anyway.
              spawnFailed: failure?.code === 'ENOENT',
              output: `${stderr}\n${stdout}`.trim(),
            });
          }
        );
      }
    );

  let result = await attempt('node');
  if (result.spawnFailed) {
    result = await attempt('bun');
  }
  if (result.spawnFailed) {
    logWarn('Dashboard render check skipped: no node or bun runtime on PATH', {
      value: checkPath,
    });
    return;
  }
  if (!result.ok) {
    throw new MetaError('Dashboard render check failed; nothing was uploaded', {
      reason: 'dashboard_check_failed',
      errorMessage: result.output.slice(-2000),
    });
  }
}

const INDEX_JS_SCRIPT_TAG =
  /<script[^>]*\bsrc=["'](?:\.\/)?index\.js["'][^>]*>\s*<\/script>/i;

/**
 * The stored copy renders from `about:srcdoc`, which has no origin, so
 * relative `./index.js` and `./dashboard-data.json` cannot resolve; anything
 * not inlined here never loads.
 */
function buildSelfContainedDashboard(params: {
  html: string;
  indexJs: string | undefined;
  snapshot: DashboardSnapshot;
}): string {
  const { html, indexJs, snapshot } = params;
  // A `</script>` inside a JSON string would end the tag early; \u003c keeps
  // the payload inert without changing the parsed value.
  const dataJson = JSON.stringify(snapshot).replaceAll('<', '\\u003c');
  const inlined = [
    `<script>window.__SF_DASHBOARD_DATA__ = ${dataJson};</script>`,
    ...(indexJs === undefined ? [] : [`<script>\n${indexJs}\n</script>`]),
  ].join('\n');
  // Function replacements, because `$`-sequences in generated JS would
  // otherwise be interpreted as replacement patterns.
  if (INDEX_JS_SCRIPT_TAG.test(html)) {
    return html.replace(INDEX_JS_SCRIPT_TAG, () => inlined);
  }
  return html.includes('</body>')
    ? html.replace('</body>', () => `${inlined}\n</body>`)
    : `${html}\n${inlined}`;
}

const DASHBOARD_PAGE_MISSING = 'dashboard_page_missing';

/**
 * Records the self-contained dashboard on the workstream row. Returns false
 * when the workstream has no `index.html` because its dashboard was never
 * scaffolded, so there is no page to record. Any other failure throws rather
 * than reporting an `ok` that stored nothing; the publish-failure caller
 * swallows that deliberately.
 */
async function storeLocalDashboardHtml(params: {
  dashboardDir: string;
  snapshot: DashboardSnapshot;
  store: Pick<SoftwareFactoryStore, 'updateWorkstream'>;
  workstream: Pick<WorkstreamRow, 'id' | 'dashboardHtml'>;
}): Promise<boolean> {
  const { dashboardDir, snapshot, store, workstream } = params;
  let html: string;
  try {
    html = await fs.promises.readFile(
      path.join(dashboardDir, 'index.html'),
      'utf8'
    );
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
  // Absent on dashboards scaffolded all-inline; the page then carries its own
  // rendering code and only the snapshot needs refreshing.
  const indexJs = await fs.promises
    .readFile(path.join(dashboardDir, 'index.js'), 'utf8')
    .catch(() => undefined);
  const selfContained = buildSelfContainedDashboard({
    html,
    indexJs,
    snapshot,
  });
  // Rewriting an unchanged page on every run would churn the row for nothing.
  if (selfContained === workstream.dashboardHtml) return true;
  await store.updateWorkstream(workstream.id, {
    dashboardHtml: selfContained,
  });
  return true;
}

/**
 * Rebuilds the workstream dashboard snapshot and publishes the whole
 * `dashboard/` directory to Conjure, then records the live URL on the
 * workstream so the web and desktop apps can embed it.
 *
 * Publishing failures are reported but not fatal: cron stages call this at the
 * end of a run and losing the stage's real work to a transient upload error
 * would be a far worse outcome than a stale dashboard. The snapshot file is
 * always written first, so the next successful publish carries the data
 * forward.
 *
 * `local` skips Conjure and records the page on the workstream instead. A
 * workstream that has never published degrades to the same behaviour on its
 * own when the host has no Conjure identity, so callers need not know which
 * kind of host they are on to pick the right flag.
 */
export async function runDashboardPublish(options: {
  workstream: string;
  local?: boolean;
}): Promise<void> {
  await withStore(async (store) => {
    const workstream = await store.getWorkstream(options.workstream);
    if (!workstream) {
      throw new MetaError('Workstream not found', { key: options.workstream });
    }
    const workstreamDir = getWorkstreamDir(workstream);
    assertWorkstreamDirOwnership(workstream, workstreamDir);

    const snapshot = await buildDashboardSnapshot({
      store,
      workstream,
      workstreamDir,
    });

    // The snapshot lands inside `dashboard/` because that directory is what
    // gets uploaded: the published page fetches `./dashboard-data.json`
    // relative to its own origin.
    const dashboardDir = path.join(workstreamDir, DASHBOARD_DIR);
    const snapshotPath = await writeDashboardSnapshotFile(
      dashboardDir,
      snapshot
    );

    if (options.local === true) {
      const hasPage = await storeLocalDashboardHtml({
        dashboardDir,
        snapshot,
        store,
        workstream,
      });
      printJson({
        ok: true,
        target: 'local',
        workstream: workstream.id,
        path: snapshotPath,
        ...(hasPage ? {} : { skipped: DASHBOARD_PAGE_MISSING }),
      });
      return;
    }

    const slug = getDashboardSiteSlug(workstream.id);
    let deployed: { url: string; version: number | undefined };
    try {
      await runDashboardRenderCheck(dashboardDir);
      deployed = await deployDashboardSite({
        directory: dashboardDir,
        slug,
      });
    } catch (error) {
      // Retain a local fallback, but preserve the publish failure.
      let recorded = true;
      let hasPage = true;
      try {
        hasPage = await storeLocalDashboardHtml({
          dashboardDir,
          snapshot,
          store,
          workstream,
        });
      } catch (storeError) {
        recorded = false;
        logWarn('Failed to record the local dashboard on the workstream', {
          cause: storeError,
        });
      }

      // A missing identity cannot be supplied on the next cron run either, so
      // failing here would fail every unattended run forever; a rejected
      // credential is a misconfiguration and stays fatal. Once a site exists,
      // any failure means a live dashboard is going stale behind a green
      // stage, so it stays fatal too.
      const hasPublishedSite =
        workstream.dashboardUrl !== undefined && workstream.dashboardUrl !== '';
      if (recorded && !hasPublishedSite && isMissingConjureIdentity(error)) {
        printJson({
          ok: true,
          target: 'local',
          workstream: workstream.id,
          path: snapshotPath,
          ...publishFailureMetadata(error),
          ...(hasPage ? {} : { skipped: DASHBOARD_PAGE_MISSING }),
        });
        return;
      }

      // Reporting ok here would let callers announce a dashboard that was
      // never posted. A record failure is not surfaced separately; it would
      // bury the publish error underneath it.
      throw new MetaError('Dashboard publish failed', {
        key: slug,
        value: snapshotPath,
        ...publishFailureMetadata(error),
      });
    }

    if (workstream.dashboardUrl !== deployed.url) {
      await store.updateWorkstream(workstream.id, {
        dashboardUrl: deployed.url,
      });
    }

    printJson({
      ok: true,
      target: 'conjure',
      site: slug,
      url: deployed.url,
      path: snapshotPath,
      ...(deployed.version !== undefined ? { version: deployed.version } : {}),
    });
  });
}

/**
 * Publishes a pre-built dashboard directory to the team's Conjure site and
 * records the live URL on the team so the web and desktop apps can embed it.
 * Unlike workstream dashboards there is no store-derived snapshot to rebuild:
 * teams have no local directory, so the caller supplies the built site.
 */
export async function runTeamDashboardPublish(options: {
  team: string;
  directory: string;
}): Promise<void> {
  await withStore(async (store) => {
    requireNonBlankId(options.team, 'team');
    const team = await store.getTeam(options.team);
    if (!team) {
      throw new MetaError('Team not found', { key: options.team });
    }

    const dashboardDir = path.resolve(options.directory);
    const dirStat = await fs.promises.stat(dashboardDir).catch(() => null);
    if (!dirStat?.isDirectory()) {
      throw new MetaError('Dashboard directory does not exist', {
        key: team.id,
        value: dashboardDir,
      });
    }

    const slug = getTeamDashboardSiteSlug(team.id);
    let deployed: { url: string; version: number | undefined };
    try {
      await runDashboardRenderCheck(dashboardDir);
      deployed = await deployDashboardSite({
        directory: dashboardDir,
        slug,
      });
    } catch (error) {
      throw new MetaError('Team dashboard publish failed', {
        key: slug,
        value: dashboardDir,
        ...publishFailureMetadata(error),
      });
    }

    if (team.dashboardUrl !== deployed.url) {
      await store.updateTeam(team.id, { dashboardUrl: deployed.url });
    }

    printJson({
      ok: true,
      target: 'conjure',
      site: slug,
      url: deployed.url,
      ...(deployed.version !== undefined ? { version: deployed.version } : {}),
    });
  });
}
