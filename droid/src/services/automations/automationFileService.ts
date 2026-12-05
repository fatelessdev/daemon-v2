import { basename } from 'path';

import { Automation } from '@factory/common/api/v0/automations';
import {
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_MEMORY_FILE_VIEW_BYTES,
  AUTOMATION_SKILLS_DIR,
} from '@factory/common/automations';
import {
  AutomationFilePathError,
  AutomationRunRecordError,
  AutomationRunRecordErrorCode,
  applyAutomationFileOperation,
  clearRunOutcomeOverride,
  describeAutomationSkill,
  getEffectiveRunOutcome,
  isAutomationHostedOnExecutionTemplate,
  listAutomationMemoryFiles,
  listAutomationSkills as listAutomationSkillsOnDisk,
  readAutomationFile as readAutomationFileOnDisk,
  reconcileAutomationMemoryFile,
  scanAutomationSectionLimitWarnings,
  setRunOutcomeOverride,
} from '@factory/daemon-core/automations';
import { loadAutomation } from '@factory/droid-core/automations';
import { AutomationFilesEditToolInputSchema } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import { isFetchError, MetaError } from '@factory/logging/errors';
import { getValidAuthedUser } from '@factory/runtime/auth';
import { directoryExists } from '@factory/runtime/frontmatter';
import {
  classifyAutomationFilePath,
  classifyAutomationMemoryPath,
  describeAutomationMemoryLimitWarning,
  describeMemorylessAutomationTrigger,
  getAutomationRunTargetLabel,
  isAutomationFileEditConflictReason,
  isAutomationMemoryEditConflictReason,
  isExecutionTemplateBacked,
  isKnownAutomationMemoryEditResponse,
  isMemorylessAutomation,
  resolveAutomationRunTarget,
  textSha256,
} from '@factory/utils/automations';
import { assertNever } from '@factory/utils/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { retry } from '@factory/utils/function';

import {
  editAutomationMemory as editCloudMemory,
  editAutomationSkill as editCloudSkill,
  getAutomation as getCloudAutomation,
  getSharedAutomation as getSharedCloudAutomation,
  getAutomationMemoryFile as getCloudMemoryFile,
  getAutomationSkillFile as getCloudSkillFile,
  listAutomationMemory as listCloudMemory,
  listAutomationSkills as listCloudSkills,
  updateAutomationRunOutcome as updateCloudRunOutcome,
} from '@/api/automation';
import type { RunOutcomeChangeAnswer } from '@/api/types';
import { getRuntimeAuthConfig, isAirgapEnabled } from '@/environment';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import {
  findHostedTwin,
  listHostedAutomations,
} from '@/services/automations/automationService';
import {
  AUTOMATION_PARTIAL_CHANGE_REASON,
  AUTOMATION_RUN_ENV_AUTOMATION_ID,
  AUTOMATION_RUN_ENV_AUTOMATION_PATH,
  AUTOMATION_RUN_ENV_AUTOMATION_UUID,
  AUTOMATION_RUN_ENV_RUN_SESSION_ID,
  UNKNOWN_CHANGE_OUTCOME_NOTE,
} from '@/services/automations/constants';
import {
  AutomationMemoryCloudHosting,
  AutomationMemoryTargetRefusal,
} from '@/services/automations/enums';
import {
  AutomationMemoryBackendRefusalError,
  AutomationMemoryTargetError,
  AutomationRunOutcomeBackendError,
} from '@/services/automations/errors';
import type {
  AutomationEditVocabulary,
  AutomationFileEditInput,
  AutomationFileEditOutcome,
  AutomationMemoryEditInput,
  AutomationMemoryEditOutcome,
  AutomationMemoryListing,
  AutomationMemoryTarget,
  AutomationMemoryTargetBase,
  AutomationSkillListing,
  RunAutomationMemoryTargetResolution,
  RunOutcomeChangeInput,
  RunOutcomeChangeResult,
} from '@/services/automations/types';
import {
  candidateAutomationsDirs,
  listAutomationDirs,
  readAutomationStateIdentity,
  recordsRunSession,
  resolveAutomationRunDirs,
  soleAutomationRunDir,
} from '@/utils/automationFileProtection';

import type {
  AutomationMemoryEditResponse,
  AutomationSkillEditResponse,
  AutomationSkillSummary,
  UpdateAutomationRunOutcomeRequest,
} from '@factory/common/api/v0/automations';
import type {
  AutomationContentSection,
  AutomationDescriptor,
  AutomationFileEditConflictReason,
} from '@factory/common/automations';
import type { AutomationRunContextTagMetadata } from '@factory/common/session';
import type {
  AutomationFileRead,
  AutomationMemoryFileRead,
  AutomationMemoryFileVersion,
  AutomationRunOutcomeRecord,
} from '@factory/daemon-core/automations';
import type { AutomationEntry } from '@factory/droid-sdk-core/protocol/daemon';
import type {
  AutomationFileOperation,
  AutomationFilePath,
  AutomationFileStamp,
} from '@factory/utils/automations';
import type { z } from 'zod';

// The memory tools' half of the automation service: which automation's
// `memory/` directory a call names and where it lives, and the run-record
// change that the backend accepts first and the local record follows. A
// `local` target's files are the daemon-core store on this machine, the one
// write path every local writer takes. A `cloud` target goes through the
// backend: for an automation hosted on a Factory Environment its runs start
// on a Computer that is discarded afterwards, so the backend applies the
// same engine to the cloud copy that survives, `memory/` and `skills/`
// alike, and the run's own Computer refreshes its local files from what the
// backend answers; for an automation hosted on a persistent computer the
// backend relays each call, `memory/` and `skills/` alike, to that
// computer's daemon, which applies it to the disk the automation runs from,
// and nothing here is refreshed. A copy the daemon's state file marks as
// written onto a Factory Environment Computer
// (`isAutomationHostedOnExecutionTemplate`) is not authoritative: the cloud
// copy is.

const TEMPLATE_RUN_HOST_LABEL = 'a Factory Environment';

/**
 * The target for a scaffold on this machine, by where its files live: the
 * cloud copy when the state file marks the copy as written onto a Factory
 * Environment Computer for one run (and the copy knows its cloud id, which
 * that copy is reached by), `local` otherwise. The mark the dispatch
 * writes is the one answer to which copy is authoritative; nothing a caller
 * passes decides it. A setup scaffold on such a Computer carries no mark:
 * while its session lives, the whole-folder upload mirrors it, so its files
 * are the ones to edit.
 */
function buildMemoryTarget(
  base: AutomationMemoryTargetBase & { automationPath: string }
): AutomationMemoryTarget {
  const { cloudAutomationId, automationPath } = base;
  if (
    cloudAutomationId !== undefined &&
    isAutomationHostedOnExecutionTemplate(automationPath)
  ) {
    return {
      ...base,
      kind: 'cloud',
      hosting: AutomationMemoryCloudHosting.Template,
      cloudAutomationId,
      hostLabel: TEMPLATE_RUN_HOST_LABEL,
    };
  }
  return { ...base, kind: 'local' };
}

function toMemoryTarget(entry: AutomationEntry): AutomationMemoryTarget {
  // The daemon's list carries the cloud id only for an entry whose
  // HEARTBEAT.md parses; the scaffold's `memory/state.json` keeps it while
  // the prompt is broken, and an edit's check under the lock must expect
  // the id the scaffold has rather than none (as
  // `descriptorToMemoryTarget` reads it).
  const cloudAutomationId =
    entry.uuid ?? readAutomationStateIdentity(entry.path)?.id;
  return buildMemoryTarget({
    automationId: cloudAutomationId ?? entry.id,
    name: entry.name,
    cloudAutomationId,
    targetSessionId: entry.targetSessionId,
    automationPath: entry.path,
  });
}

/** How every tool answer and command names the automation: its name and the id it is addressed by. */
export function describeTarget(target: AutomationMemoryTarget): string {
  return `${target.name} (${target.automationId})`;
}

/**
 * Where a cloud record's memory is reached from this process, when its
 * files are not here: the cloud copy for an automation that runs on a
 * Factory Environment, the hosting computer's daemon for one that runs on a
 * persistent computer (a Droid computer, a self-hosted computer, or a
 * desktop registered as one, which stamps its `computerId` on the
 * automations it hosts). `undefined` for a desktop with no registration,
 * which nothing off that desktop can reach. The same rule the backend
 * applies (`resolveAutomationMemoryHost`, through `isExecutionTemplateBacked`):
 * an automation that delivers its runs into an existing session runs where
 * that session lives, so its execution template, if it names one, does not
 * host it.
 */
function resolveCloudHosting(
  cloud: Automation
): AutomationMemoryCloudHosting | undefined {
  if (isExecutionTemplateBacked(cloud)) {
    return AutomationMemoryCloudHosting.Template;
  }
  if (cloud.computerId) return AutomationMemoryCloudHosting.Computer;
  return undefined;
}

/** The host as the run-target label names it: the computer for computer hosting, whatever template the record also carries. */
function describeRemoteTarget(
  cloud: Automation,
  hosting: AutomationMemoryCloudHosting
): string {
  const target = resolveAutomationRunTarget(
    hosting === AutomationMemoryCloudHosting.Computer
      ? {
          ...cloud,
          executionTemplateId: undefined,
          executionTemplateName: undefined,
        }
      : cloud
  );
  return target.kind === 'unknown-execution-template'
    ? `Factory Environment ${target.executionTemplateId}`
    : getAutomationRunTargetLabel(target).text;
}

/**
 * The automation a file or run outcome tool call names by its id (the uuid
 * every automation carries, which ListAutomations prints), resolved to
 * where its files live. An automation hosted on this machine is found in
 * the daemon's list by that uuid and served from here, or from the cloud
 * copy when the disk copy is marked as not authoritative
 * (`buildMemoryTarget`); no network call is made for it. Any other id is a
 * cloud record, served through the backend when its files live in the cloud
 * copy (a Factory Environment) or on a computer the backend can reach, and
 * refused otherwise, naming why: no `purpose` directory (`memory/` or
 * `skills/`) for a trigger type whose runs start fresh on the backend, or a
 * desktop that is not registered as a computer. A directory name is not an
 * address: two automations can share one, and a directory can be named like
 * another automation's uuid.
 *
 * A run outcome change (`purpose: 'run_outcome'`) needs no content host: an
 * automation whose runs keep no memory (a memoryless trigger type, or runs
 * delivered into an existing session) has run records on the backend
 * alone, which the backend changes without reaching any machine, so such an
 * automation resolves to a `memoryless` cloud target where a memory read or
 * edit is refused.
 */
export async function resolveAutomationMemoryTarget(
  automationId: string,
  /**
   * What the caller wants the target for: the section (`memory/` or
   * `skills/`) it reads or edits, or (for the run-outcome tool) the change
   * of a run's outcome. The refusal for an automation whose runs start
   * fresh on the backend names what is unavailable: that directory, or
   * the change, which such an automation's run history alone could take.
   */
  purpose: AutomationContentSection | 'run_outcome' = AUTOMATION_MEMORY_DIR
): Promise<AutomationMemoryTarget> {
  const hosted = await listHostedAutomations();
  // A daemon that predates listing the uuid of an entry whose HEARTBEAT.md
  // does not parse lists it without one; its state.json still records the
  // id, and the entry has to stay addressable to be repaired. An entry that
  // carries the uuid is taken first, so a copy with a broken prompt never
  // stands in for it.
  const entry =
    hosted.find((candidate) => candidate.uuid === automationId) ??
    hosted.find(
      (candidate) =>
        candidate.uuid === undefined &&
        readAutomationStateIdentity(candidate.path)?.id === automationId
    );
  if (entry) return toMemoryTarget(entry);
  // The detail read is write-scoped; an organization-shared automation a
  // member may read but not change is reached through the shared list, as
  // the memory routes admit that member too (the write routes still decide
  // for themselves).
  const cloud =
    (await getCloudAutomation(automationId)) ??
    (await getSharedCloudAutomation(automationId));
  if (!cloud) {
    throw new AutomationMemoryTargetError(
      AutomationMemoryTargetRefusal.NotFound,
      `Automation ${automationId} was not found: no automation hosted on this machine carries that id, and no cloud automation has it or is shared with the current identity. ListAutomations shows the ids.`
    );
  }
  const memorylessLabel = describeMemorylessAutomationTrigger(
    cloud.triggerType
  );
  if (purpose !== 'run_outcome' && memorylessLabel !== undefined) {
    throw new AutomationMemoryTargetError(
      AutomationMemoryTargetRefusal.NoMemoryFolder,
      `${cloud.name} (${cloud.id}) is a ${memorylessLabel} automation: each run starts from its prompt on the backend, so it has no ${purpose}/ directory to read or edit.`
    );
  }
  const twin = findHostedTwin(cloud, hosted);
  // The cloud record says where a Factory Environment automation's memory
  // is authoritative, so it is classified before any copy this machine
  // holds: a run Computer's copy is marked as template-hosted, but the
  // setup Computer's scaffold is not, and serving that scaffold would read
  // and change a copy the template's runs have long moved past. Only the
  // marked copy (the run's own) keeps its path, so it is refreshed from the
  // cloud after each change; an unmarked scaffold is left as it is.
  const hosting = resolveCloudHosting(cloud);
  if (hosting === AutomationMemoryCloudHosting.Template) {
    const runCopyPath =
      twin && isAutomationHostedOnExecutionTemplate(twin.path)
        ? twin.path
        : undefined;
    return {
      kind: 'cloud',
      hosting,
      automationId: twin?.id ?? cloud.id,
      name: twin?.name ?? cloud.name,
      cloudAutomationId: cloud.id,
      targetSessionId: cloud.targetSessionId,
      automationPath: runCopyPath,
      hostLabel: describeRemoteTarget(cloud, hosting),
    };
  }
  if (twin) {
    return toMemoryTarget(twin);
  }
  // The run records of a memoryless automation live on the backend alone,
  // whatever computer the record also names.
  const remoteHosting =
    purpose === 'run_outcome' && isMemorylessAutomation(cloud)
      ? AutomationMemoryCloudHosting.Memoryless
      : hosting;
  if (remoteHosting === undefined) {
    throw new AutomationMemoryTargetError(
      AutomationMemoryTargetRefusal.LocalOnly,
      `${cloud.name} (${cloud.id}) runs on a desktop that is not registered as a computer, so its memory and run records can only be read or changed from that desktop; edit it from there.`
    );
  }
  return {
    kind: 'cloud',
    hosting: remoteHosting,
    automationId: cloud.id,
    name: cloud.name,
    cloudAutomationId: cloud.id,
    targetSessionId: cloud.targetSessionId,
    automationPath: undefined,
    hostLabel: describeRemoteTarget(cloud, remoteHosting),
  };
}

function descriptorToMemoryTarget(
  entry: AutomationDescriptor
): AutomationMemoryTarget {
  // The cloud id is recorded in memory/state.json; loading copies it onto
  // the config only when HEARTBEAT.md parses, and the run's own scaffold
  // keeps its identity while its prompt is broken or being rewritten.
  const cloudAutomationId =
    entry.config?.id ?? readAutomationStateIdentity(entry.path)?.id;
  return buildMemoryTarget({
    automationId: cloudAutomationId ?? entry.id,
    name: entry.config?.name ?? entry.id,
    cloudAutomationId,
    targetSessionId: entry.config?.targetSessionId,
    automationPath: entry.path,
  });
}

/**
 * The automation whose scaffold is `automationDir`, loaded from disk the way
 * discovery loads it. For a run's own automation, located the way the run
 * guard locates it from the run's working directory: the daemon's list,
 * which `resolveAutomationMemoryTarget` reads, is built from the daemon's
 * own working directory, so a project-level automation run with its project
 * as base path is not in that list when the daemon runs elsewhere, and a
 * same-slug automation that is in it would be taken for the run's.
 */
export async function resolveAutomationMemoryTargetAtPath(
  automationDir: string
): Promise<AutomationMemoryTarget> {
  return descriptorToMemoryTarget(await loadAutomation(automationDir));
}

/**
 * The directory under `automationsDir` holding the automation `automationId`
 * names: the directory of that name, else the one whose `memory/state.json`
 * records it as the cloud id. Decided from the directory listing and the
 * bounded no-follow identity read alone: `loadAutomation` reads a scaffold's
 * files whole and through symlinks, and rewrites its identity files
 * (migrating or minting an id), none of which a lookup may do to the
 * automations it was not asked about, so only the match is loaded. A
 * scaffold the daemon has never registered (no cloud id in its state yet)
 * is addressed by its slug.
 */
function findAutomationDir(
  automationsDir: string,
  automationId: string
): string | undefined {
  const dirs = listAutomationDirs(automationsDir);
  return (
    dirs.find((dir) => basename(dir) === automationId) ??
    dirs.find((dir) => readAutomationStateIdentity(dir)?.id === automationId)
  );
}

/**
 * The automation a `droid automation memory` command names, resolved from
 * the automation directories on disk rather than the daemon's list: a script
 * a run executes has no daemon connection, and the command must not need
 * one. Accepts the same ids as the daemon list (the directory slug or the
 * cloud id its `memory/state.json` records) and searches the directories the run
 * guard enumerates for the agent working directory, in their order of
 * precedence: a project automation outranks a same-slug user-level one, as
 * in the daemon's list, and the nearest project root's wins. A run's
 * scripts start in the automation's own directory, which for a
 * project-level automation is `<root>/.factory/automations/<slug>`, so the
 * project root is above the process, not at it. Each directory is searched
 * on its own rather than through the merged list, where a project
 * automation hides a user-level one of the same slug; named by its uuid,
 * the hidden one is still this one. Only the automation found is loaded
 * (see {@link findAutomationDir}).
 */
export async function resolveAutomationMemoryTargetOnDisk(
  automationId: string
): Promise<AutomationMemoryTarget> {
  for (const automationsDir of candidateAutomationsDirs(
    getAgentWorkingDirectory()
  )) {
    const found = findAutomationDir(automationsDir, automationId);
    if (found !== undefined) {
      return descriptorToMemoryTarget(await loadAutomation(found));
    }
  }
  throw new AutomationMemoryTargetError(
    AutomationMemoryTargetRefusal.NotFound,
    `Automation ${automationId} was not found on this machine; pass the slug of a directory under the automations directory, or its cloud id (the id in its memory/state.json).`
  );
}

// =============================================================================
// A run's own automation, from the process environment
// =============================================================================

/**
 * The run context Execute exported into a child process's environment, when
 * the process runs for an automation run: the script-facing twin of the
 * session tags `getAutomationRunContext` reads. Undefined outside a run.
 */
function readAutomationRunContextFromEnv():
  | AutomationRunContextTagMetadata
  | undefined {
  const runSessionId = process.env[AUTOMATION_RUN_ENV_RUN_SESSION_ID];
  const automationUuid =
    process.env[AUTOMATION_RUN_ENV_AUTOMATION_UUID] || undefined;
  const automationId =
    process.env[AUTOMATION_RUN_ENV_AUTOMATION_ID] || automationUuid;
  if (!runSessionId || automationId === undefined) return undefined;
  return {
    automationId,
    ...(automationUuid === undefined ? {} : { automationUuid }),
    runSessionId,
  };
}

/**
 * The automation at the directory Execute exported as the run's own
 * (`FACTORY_AUTOMATION_PATH`), for a command that names none, or
 * `undefined` when nothing usable was exported. Execute located it from
 * the command's working directory, which the command cannot do itself when
 * the run executes outside the scaffold's project. The directory is taken
 * only while it still is the run's, by the same rule Execute tied it with:
 * its `state.json` records the run's uuid, or, for a run without one, it is
 * the slug's directory and its `state.json` records the run's session as
 * the last run the daemon registered. Anything else (the scaffold replaced
 * since, a path from another run's environment) is left for the search
 * from the working directory to settle.
 */
export async function resolveExportedAutomationMemoryTarget(): Promise<
  AutomationMemoryTarget | undefined
> {
  const automationPath =
    process.env[AUTOMATION_RUN_ENV_AUTOMATION_PATH] || undefined;
  const runContext = readAutomationRunContextFromEnv();
  if (automationPath === undefined || runContext === undefined) {
    return undefined;
  }
  if (!(await directoryExists(automationPath))) return undefined;
  const identity = readAutomationStateIdentity(automationPath);
  const isRuns =
    runContext.automationUuid !== undefined
      ? identity?.id === runContext.automationUuid
      : basename(automationPath) === runContext.automationId &&
        recordsRunSession(identity, runContext);
  if (!isRuns) return undefined;
  return descriptorToMemoryTarget(await loadAutomation(automationPath));
}

/**
 * The automation a run works for, for a command that names none: located
 * the way the run guard locates it among the directories the guard
 * enumerates for the working directory. With a cloud id, the scaffold
 * whose `memory/state.json` records it; when several do (a scaffold copied
 * with its state), the one that also records the run's session as the last
 * run the daemon registered, and `ambiguous` when none or more than one
 * does, as the guard then exports no directory either: the copy that is not
 * the run's must not be changed in its place. Without a cloud id, the
 * directory named
 * by the run's slug whose state records the run's session, and `none` when
 * no directory is tied to the run that way, or more than one is: the
 * nearest same-slug automation may be another one (a user-level run
 * executing inside a project with a same-slug automation, or a scaffold
 * replaced since the run started), so none is taken on the slug alone.
 */
export async function resolveRunAutomationMemoryTarget(): Promise<RunAutomationMemoryTargetResolution> {
  const runContext = readAutomationRunContextFromEnv();
  if (runContext === undefined) return { kind: 'none' };
  const dirs = resolveAutomationRunDirs(runContext, AUTOMATION_MEMORY_DIR, {
    cwd: getAgentWorkingDirectory(),
  });
  if (dirs === undefined) return { kind: 'none' };
  const automationDir = soleAutomationRunDir(dirs);
  if (automationDir === undefined) {
    return { kind: 'ambiguous', count: dirs.scaffolds.length };
  }
  return {
    kind: 'resolved',
    target: descriptorToMemoryTarget(await loadAutomation(automationDir)),
  };
}

// =============================================================================
// Who is changing a run record
// =============================================================================

async function getSignedInUser(): Promise<
  { userId: string; email: string | undefined } | undefined
> {
  try {
    const user = await getValidAuthedUser(getRuntimeAuthConfig());
    return user
      ? { userId: user.userId, email: user.email || undefined }
      : undefined;
  } catch (error) {
    // The label only attributes the change; a credential hiccup must not
    // block the edit.
    logWarn('[Automation] Could not resolve the signed-in user', {
      cause: error,
    });
    return undefined;
  }
}

// =============================================================================
// The cloud copy
// =============================================================================

/**
 * The statuses whose `detail` the backend writes for the caller, each
 * decided before anything is written: a path or name the store refuses
 * (400), a file never served or changed from here (403), a missing
 * automation or file (404), a refusal it explains (409: no memory, a file
 * synced by name only, an unregistered desktop), a file too large for the
 * copy (413), a hosting computer that is offline, could not find or read
 * the files, or runs a droid too old for it (424), and a hosting computer
 * the backend could not connect to (503). Two answers may follow a write
 * instead: the 424 the API module reports as AUTOMATION_PARTIAL_CHANGE_REASON
 * (an edit on a hosting computer that the lost connection, the failed
 * store, or the unreadable answer may have applied), whose detail says
 * what to check, and a 503 under a change, which the template store's Prem
 * path answers for a request that got no answer, or an unreadable one,
 * after the edit may have committed (`sendPremServiceRequest`,
 * `PremAutomationRouteClient.send`).
 */
const CALLER_FACING_BACKEND_STATUSES: ReadonlySet<number> = new Set([
  400, 403, 404, 409, 413, 424, 503,
]);

/**
 * A backend failure as the caller should read it. The routes' refusals come
 * with text written for the caller (see CALLER_FACING_BACKEND_STATUSES) and
 * say nothing was changed; the backend's partial change says in its own
 * words what to check before retrying. Any other failed response, and a
 * request that never got an answer, has an unknown outcome: the backend
 * commits an edit before it answers, so the edit may have landed, and the
 * caller is told to read back before retrying (UNKNOWN_CHANGE_OUTCOME_NOTE).
 */
function toCloudMemoryError(
  error: unknown,
  action: 'read' | 'change',
  section: AutomationContentSection = AUTOMATION_MEMORY_DIR
): Error {
  const unknownOutcome =
    action === 'change' ? ` ${UNKNOWN_CHANGE_OUTCOME_NOTE[section]}` : '';
  // The one 424 that is not a refusal, already worded for the caller: the
  // hosting computer may have applied the edit before the connection was
  // lost, the store failed, or an answer this service could not read. The
  // API module tells it apart by the body's error type.
  if (
    error instanceof MetaError &&
    error.metadata?.reason === AUTOMATION_PARTIAL_CHANGE_REASON
  ) {
    return error;
  }
  if (isFetchError(error)) {
    const { status } = error.response;
    if (CALLER_FACING_BACKEND_STATUSES.has(status)) {
      // A 503 is worded for the caller but not always decided before the
      // write (see CALLER_FACING_BACKEND_STATUSES), so under a change it
      // keeps the unknown-outcome note.
      const suffix =
        action !== 'change'
          ? ''
          : status === 503
            ? unknownOutcome
            : ' Nothing was changed.';
      return new AutomationMemoryBackendRefusalError(
        `${error.message}${suffix}`,
        status
      );
    }
    // The fetch error's message starts with the status.
    return new MetaError(
      `The backend failed to ${action} the automation's ${section}: ${error.message}${unknownOutcome}`,
      { reason: 'automation_memory_backend_refused' }
    );
  }
  if (error instanceof MetaError) return error;
  return new MetaError(
    `Could not reach the backend to ${action} the automation's ${section}.${unknownOutcome} ${error instanceof Error ? error.message : String(error)}`,
    { reason: 'automation_memory_backend_unreachable', cause: error }
  );
}

/**
 * The cloud requests of one automation whose answers are written onto the
 * run's own Computer, applied one at a time in this process: the backend
 * commits edits in the order it receives them, and two in flight at once
 * could have the older answer arrive last and roll the newer one back on
 * disk. Keyed by the cloud id; a failed request does not block the next.
 */
const cloudMemoryQueues = new Map<string, Promise<unknown>>();

type CloudTarget = Extract<AutomationMemoryTarget, { kind: 'cloud' }>;

async function inCloudMemoryQueue<T>(
  target: CloudTarget,
  operation: () => Promise<T>
): Promise<T> {
  const key = target.cloudAutomationId;
  const previous = cloudMemoryQueues.get(key) ?? Promise.resolve();
  const run = previous.then(operation, operation);
  const settled = run.then(
    () => undefined,
    () => undefined
  );
  cloudMemoryQueues.set(key, settled);
  try {
    return await run;
  } finally {
    if (cloudMemoryQueues.get(key) === settled) cloudMemoryQueues.delete(key);
  }
}

async function fromCloud<T>(
  action: 'read' | 'change',
  operation: () => Promise<T>,
  section?: AutomationContentSection
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw toCloudMemoryError(error, action, section);
  }
}

/**
 * One edit of a cloud target, sent and answered in the automation's queue.
 * `send` runs once the edit can no longer be cancelled.
 */
async function dispatchCloudEdit<T>(
  target: CloudTarget,
  input: Pick<AutomationFileEditInput, 'abortSignal' | 'onCommitted'>,
  send: () => Promise<T>
): Promise<T> {
  return await inCloudMemoryQueue(target, async () => {
    // The queue may have held this edit behind an earlier request; a cancel
    // raised meanwhile must not send it after the caller has moved on.
    input.abortSignal?.throwIfAborted();
    // Committed at dispatch: the request carries no abort signal, so once
    // it is on the wire the backend may apply it whether or not the caller
    // is still waiting, and a cancel reported then would invite a retry
    // that appends the text twice.
    input.onCommitted?.();
    return await send();
  });
}

/**
 * The path rules, applied here before the backend applies them too, so a
 * refused path is answered the way the local store answers it, without a
 * round trip.
 */
function assertCloudMemoryPath(input: string, forEdit: boolean): void {
  const classified = classifyAutomationMemoryPath(input);
  if (
    classified.access === 'invalid' ||
    classified.access === 'hidden' ||
    (forEdit && classified.access === 'read_only')
  ) {
    throw new AutomationFilePathError(
      `${AUTOMATION_MEMORY_DIR}/${classified.path}`,
      classified.access
    );
  }
}

/**
 * Write what the cloud holds for one file onto the run's own Computer,
 * under the memory lock, so the run's later reads of the file see it;
 * `undefined` removes a local copy the cloud no longer has. Only a
 * template-hosted target that has a directory here is refreshed, and only
 * for an editable path: the cloud copy of `state.json` and `runs.json` is
 * what the last sync uploaded, which lags the daemon's live bookkeeping on
 * this Computer (the run's own session id, `hostedOnExecutionTemplate`), so
 * those are read from the cloud but never written back over it. A failure
 * is logged and not raised, because the cloud copy, the one that survives,
 * is already right.
 */
async function refreshLocalCopy(
  target: AutomationMemoryTarget,
  path: string,
  content: string | undefined
): Promise<void> {
  if (
    target.kind !== 'cloud' ||
    target.hosting !== AutomationMemoryCloudHosting.Template ||
    target.automationPath === undefined ||
    classifyAutomationMemoryPath(path).access !== 'editable'
  ) {
    return;
  }
  try {
    // A copy the store leaves alone (an on-disk alias of another name, a
    // directory still holding files) is logged there; the cloud copy, the
    // one that survives, is already right.
    await reconcileAutomationMemoryFile({
      automationPath: target.automationPath,
      path,
      content,
    });
  } catch (error) {
    // The path names a user's memory file and a filesystem error's message
    // carries its absolute path; neither belongs in telemetry.
    logWarn('[Automation] Could not refresh the local copy of a memory file', {
      errnoCode: getErrorCode(error),
      errorName: error instanceof Error ? error.name : undefined,
    });
  }
}

/**
 * Bring the local copy of a file in line with the cloud after an edit the
 * cloud reported `unchanged`: another writer may have deleted or rewritten
 * the file since this Computer hydrated it (a delete of a file already
 * gone is `unchanged`), so the cloud copy is read back and the local copy
 * refreshed or removed like an applied edit's. Best effort, as the refresh
 * is: the cloud copy is already right.
 */
async function reconcileLocalCopy(
  target: AutomationMemoryTarget,
  path: string
): Promise<void> {
  if (
    target.kind !== 'cloud' ||
    target.hosting !== AutomationMemoryCloudHosting.Template ||
    target.automationPath === undefined ||
    classifyAutomationMemoryPath(path).access !== 'editable'
  ) {
    return;
  }
  let file: Awaited<ReturnType<typeof getCloudMemoryFile>>;
  try {
    file = await getCloudMemoryFile(target.cloudAutomationId, path);
  } catch (error) {
    logWarn(
      '[Automation] Could not read a memory file back after an unchanged cloud edit',
      {
        errnoCode: getErrorCode(error),
        errorName: error instanceof Error ? error.name : undefined,
      }
    );
    return;
  }
  await refreshLocalCopy(
    target,
    path,
    file === null ? undefined : file.content
  );
}

/**
 * An answer of a kind this release does not know (a newer backend's),
 * reported as an outcome it cannot interpret: the change may have landed,
 * so the caller is told to read back rather than retry.
 */
function unknownCloudEditOutcome(
  reportedKind: string | undefined,
  section: AutomationContentSection
): MetaError {
  return new MetaError(
    `The backend answered the ${section === AUTOMATION_SKILLS_DIR ? 'operation' : 'edit'} with an outcome this release does not know${reportedKind === undefined ? '' : ` (${reportedKind})`}. ${UNKNOWN_CHANGE_OUTCOME_NOTE[section]}`,
    { reason: AUTOMATION_PARTIAL_CHANGE_REASON }
  );
}

function unknownCloudConflictReason(reason: string): MetaError {
  return new MetaError(
    `The backend did not apply the edit for a reason this release does not know (${reason}). Nothing was changed.`,
    { reason: 'automation_memory_unknown_conflict_reason' }
  );
}

/** The backend's memory answer in the outcome shape the tools format. */
function toCloudEditOutcome(
  response: AutomationMemoryEditResponse
): AutomationMemoryEditOutcome {
  if (!isKnownAutomationMemoryEditResponse(response)) {
    throw unknownCloudEditOutcome(response.reportedKind, AUTOMATION_MEMORY_DIR);
  }
  switch (response.kind) {
    case 'applied':
      return {
        kind: 'applied',
        path: response.path,
        ...(response.file === undefined ? {} : { file: response.file }),
        ...(response.truncated ? { truncated: true } : {}),
        warnings: response.warnings,
      };
    case 'unchanged':
      return { kind: 'unchanged', path: response.path };
    case 'conflict':
      if (!isAutomationMemoryEditConflictReason(response.reason)) {
        throw unknownCloudConflictReason(response.reason);
      }
      return {
        kind: 'conflict',
        path: response.path,
        reason: response.reason,
        ...(response.matches === undefined
          ? {}
          : { matches: response.matches }),
        ...(response.file === undefined ? {} : { file: response.file }),
        ...(response.truncated ? { truncated: true } : {}),
      };
    default:
      return assertNever(response);
  }
}

// =============================================================================
// The cloud copy's skills
// =============================================================================

/** The skills answer in the outcome shape the tools format, as {@link toCloudEditOutcome} reads the memory one. */
function toCloudSkillEditOutcome(
  response: AutomationSkillEditResponse
): AutomationFileEditOutcome {
  switch (response.kind) {
    case 'unknown':
      throw unknownCloudEditOutcome(
        response.reportedKind,
        AUTOMATION_SKILLS_DIR
      );
    case 'applied':
    case 'unchanged':
      return response;
    case 'conflict': {
      const { reason } = response;
      if (!isAutomationFileEditConflictReason(reason)) {
        throw unknownCloudConflictReason(reason);
      }
      return { ...response, reason };
    }
    default:
      return assertNever(response);
  }
}

/**
 * The path rules for `skills/`, applied here before the backend applies
 * them too, as {@link assertCloudMemoryPath} does for `memory/`, and the
 * rule that the operation fits the path, as the disk store refuses it: a
 * create or a move names a skill directory, a replace, write, or append
 * (and a read, which gives no operation) a file. Refused here, the
 * operation is one the backend never saw, so the refusal can say that
 * nothing was changed.
 */
function assertCloudSkillPath(
  input: string,
  operation?: AutomationFileOperation
): Extract<AutomationFilePath, { access: 'editable' }> {
  const classified = classifyAutomationFilePath(input);
  if (classified.access !== 'editable') {
    throw new AutomationFilePathError(input, classified.access);
  }
  const onDirectory =
    operation?.kind === 'create' || operation?.kind === 'move';
  if (onDirectory && classified.kind !== 'directory') {
    throw new AutomationFilePathError(
      input,
      'invalid',
      `${input} is not a skill directory: a create, move, or delete of a directory names ${AUTOMATION_SKILLS_DIR}/<name>.`
    );
  }
  if (
    classified.kind === 'directory' &&
    !onDirectory &&
    operation?.kind !== 'delete'
  ) {
    throw new AutomationFilePathError(
      input,
      'invalid',
      `${input} is a skill directory, not a file: address a file inside it, or create, move, or delete the directory.`
    );
  }
  return classified;
}

/**
 * One operation on the run's own copy of a skill, through the store's write
 * path, so the copy is held to the rules every local writer is. A conflict
 * (a file here that is not text, a `SKILL.md` the loader refuses) leaves
 * the copy as it is and is logged by its reason alone.
 */
async function applyToLocalSkillCopy(
  automationPath: string,
  path: string,
  operation: AutomationFileOperation
): Promise<void> {
  const result = await applyAutomationFileOperation({
    automationPath,
    path,
    operation,
  });
  if (result.kind === 'conflict') {
    logWarn(
      '[Automation] The local copy of a skill did not take what the cloud copy holds',
      { reason: result.reason }
    );
  }
}

/** Write the text the cloud copy holds for one skill file onto the run's own copy; `undefined` removes a file the cloud copy no longer has. */
async function writeLocalSkillFile(
  automationPath: string,
  path: string,
  content: string | undefined
): Promise<void> {
  const local = readAutomationFileOnDisk(automationPath, path);
  if (content === undefined) {
    if (local !== undefined) {
      await applyToLocalSkillCopy(automationPath, path, {
        kind: 'delete',
        baseSha256: local.sha256,
      });
    }
    return;
  }
  if (local?.content === content) return;
  await applyToLocalSkillCopy(automationPath, path, {
    kind: 'write',
    content,
    ...(local === undefined ? {} : { baseSha256: local.sha256 }),
    // The cloud copy's text is the whole file, whatever size the copy here is.
    rewriteLargeFile: true,
  });
}

/**
 * A skill file's text as the cloud copy holds it, for the run's own copy:
 * `null` when the cloud copy has no such file, `undefined` when the
 * read-back failed, which is logged and not raised.
 */
async function readBackCloudSkillFile(
  target: CloudTarget,
  path: string
): Promise<string | null | undefined> {
  try {
    const file = await getCloudSkillFile(target.cloudAutomationId, path);
    return file === null ? null : file.content;
  } catch (error) {
    logWarn(
      '[Automation] Could not read a skill file back from the cloud copy',
      {
        errnoCode: getErrorCode(error),
        errorName: error instanceof Error ? error.name : undefined,
      }
    );
    return undefined;
  }
}

/**
 * Bring the run's own copy of a skill directory in line with the text files
 * the cloud copy holds for it (`stamps`): a directory missing here is
 * created from them; in one that exists, the files that differ are written
 * and the text files the cloud copy does not hold are removed. A file that
 * is not text is in no stamp and is left as it is. A text is taken from
 * `inHand` (by its sha256) where the caller already has it, and read back
 * from the cloud otherwise; one that cannot be read back is left out.
 */
async function syncLocalSkillDirectory(
  target: CloudTarget,
  automationPath: string,
  directory: string,
  stamps: readonly AutomationFileStamp[],
  inHand: ReadonlyMap<string, string>
): Promise<void> {
  const local = describeAutomationSkill(
    automationPath,
    directory.slice(AUTOMATION_SKILLS_DIR.length + 1)
  );
  const localSha256 = new Map(
    local?.files.map((file) => [file.path, file.sha256])
  );
  const changed: { path: string; content: string }[] = [];
  for (const stamp of stamps) {
    if (localSha256.get(stamp.path) === stamp.sha256) continue;
    const content =
      inHand.get(stamp.sha256) ??
      (await readBackCloudSkillFile(target, `${directory}/${stamp.path}`));
    if (typeof content === 'string') {
      changed.push({ path: stamp.path, content });
    }
  }
  if (local === undefined) {
    await applyToLocalSkillCopy(automationPath, directory, {
      kind: 'create',
      files: changed,
    });
    return;
  }
  for (const file of changed) {
    await writeLocalSkillFile(
      automationPath,
      `${directory}/${file.path}`,
      file.content
    );
  }
  const held = new Set(stamps.map((stamp) => stamp.path));
  for (const file of local.files) {
    if (file.sha256 !== undefined && !held.has(file.path)) {
      await writeLocalSkillFile(
        automationPath,
        `${directory}/${file.path}`,
        undefined
      );
    }
  }
}

/**
 * The run's own Computer brought in line with what the backend answered for
 * an operation on `address`, when the target is the run's own copy (as
 * {@link refreshLocalCopy} decides it): an edited file's new text, or its
 * removal; a created directory's files; a moved directory moved here too,
 * then its files; a deleted directory removed. An operation the cloud copy
 * had nothing to do for still leaves the copy here to settle: a directory
 * or file already gone there may still stand here, and a file edit that
 * changed nothing means the cloud copy already reads as the edit would
 * leave it, which need not be what this Computer hydrated, so the file is
 * read back. A failure is logged and not raised, because the cloud copy,
 * the one that survives, is already right.
 */
async function refreshLocalSkillCopy(
  target: CloudTarget,
  address: Extract<AutomationFilePath, { access: 'editable' }>,
  operation: AutomationFileOperation,
  outcome: Exclude<AutomationFileEditOutcome, { kind: 'conflict' }>
): Promise<void> {
  const { automationPath } = target;
  if (
    target.hosting !== AutomationMemoryCloudHosting.Template ||
    automationPath === undefined
  ) {
    return;
  }
  const path = `${AUTOMATION_SKILLS_DIR}/${address.path}`;
  try {
    if (address.kind === 'file') {
      if (outcome.kind === 'applied') {
        await writeLocalSkillFile(automationPath, path, outcome.file?.content);
        return;
      }
      const content = await readBackCloudSkillFile(target, path);
      if (content !== undefined) {
        await writeLocalSkillFile(automationPath, path, content ?? undefined);
      }
      return;
    }
    if (operation.kind === 'delete') {
      const local = describeAutomationSkill(automationPath, address.path);
      if (local !== undefined) {
        await applyToLocalSkillCopy(automationPath, path, {
          kind: 'delete',
          baseSha256: local.sha256,
        });
      }
      return;
    }
    if (outcome.kind !== 'applied') return;
    if (operation.kind === 'move') {
      const local = describeAutomationSkill(automationPath, address.path);
      if (local !== undefined) {
        // The directory moves whole, so the files the cloud copy never
        // carried (not text) keep their place in it.
        await applyToLocalSkillCopy(automationPath, path, {
          kind: 'move',
          destination: outcome.path,
          baseSha256: local.sha256,
        });
      }
    }
    if (operation.kind === 'move' || operation.kind === 'create') {
      await syncLocalSkillDirectory(
        target,
        automationPath,
        outcome.path,
        outcome.files ?? [],
        new Map(
          operation.kind === 'create'
            ? operation.files.map((file) => [
                textSha256(file.content),
                file.content,
              ])
            : []
        )
      );
    }
  } catch (error) {
    // The skill's name and paths are user-authored and a filesystem error's
    // message carries its absolute path; neither belongs in telemetry.
    logWarn('[Automation] Could not refresh the local copy of a skill', {
      errnoCode: getErrorCode(error),
      errorName: error instanceof Error ? error.name : undefined,
    });
  }
}

/**
 * Apply one operation to a path under `skills/` through the backend, which
 * applies it to the cloud copy or relays it to the hosting computer's
 * daemon, and bring the run's own copy of a template target, if this
 * process runs on the run's Computer, in line with what the backend answers.
 */
async function editCloudSkills(
  target: CloudTarget,
  input: Pick<AutomationFileEditInput, 'abortSignal' | 'onCommitted'>,
  inputPath: string,
  operation: AutomationFileOperation
): Promise<AutomationFileEditOutcome> {
  const address = assertCloudSkillPath(inputPath, operation);
  const path = `${AUTOMATION_SKILLS_DIR}/${address.path}`;
  return await dispatchCloudEdit(target, input, async () => {
    const outcome = toCloudSkillEditOutcome(
      await fromCloud(
        'change',
        () => editCloudSkill(target.cloudAutomationId, { path, operation }),
        AUTOMATION_SKILLS_DIR
      )
    );
    if (outcome.kind !== 'conflict') {
      await refreshLocalSkillCopy(target, address, operation, outcome);
    }
    return outcome;
  });
}

// =============================================================================
// Reads
// =============================================================================

/**
 * Every memory file of the automation, with the sync warnings. A local
 * listing's warnings come from the store's own scan, not from the listed
 * files: the listing hides `secrets.json`, which the sync counts toward the
 * file cap.
 */
export async function listAutomationMemory(
  target: AutomationMemoryTarget
): Promise<AutomationMemoryListing> {
  if (target.kind === 'cloud') {
    const listing = await fromCloud('read', () =>
      listCloudMemory(target.cloudAutomationId)
    );
    return { files: listing.files, warnings: listing.warnings };
  }
  const files = listAutomationMemoryFiles(target.automationPath);
  return {
    files: files.map((file) => ({ ...file, contentSynced: true })),
    warnings: scanAutomationSectionLimitWarnings(
      target.automationPath,
      AUTOMATION_MEMORY_DIR
    ).map(describeAutomationMemoryLimitWarning),
  };
}

/**
 * `memory/<path>` for a path as a caller spelled it (`memory/notes.md`,
 * `./notes.md` and `notes.md` alike), the spelling the `automation memory`
 * command prints; a path the classifier refuses is shown as given.
 */
export function callerMemoryPath(filePath: string): string {
  return `${AUTOMATION_MEMORY_DIR}/${classifyAutomationMemoryPath(filePath).path}`;
}

/**
 * An automation-relative path as a caller spelled it, in the spelling the
 * file tools print (`./memory/notes.md` as `memory/notes.md`); a path the
 * classifier refuses is shown as given.
 */
export function callerFilePath(filePath: string): string {
  const classified = classifyAutomationFilePath(filePath);
  return classified.access === 'invalid'
    ? filePath
    : `${classified.section}/${classified.path}`;
}

/** The automation-relative spelling of a memory path (`notes.md`, `memory/notes.md`); a refused path as given, for the store to refuse. */
function memoryFilePath(filePath: string): string {
  const classified = classifyAutomationMemoryPath(filePath);
  return classified.access === 'invalid'
    ? filePath
    : `${AUTOMATION_MEMORY_DIR}/${classified.path}`;
}

/** The section an automation-relative path addresses; `undefined` for a path no section holds. */
function sectionOf(filePath: string): AutomationContentSection | undefined {
  const classified = classifyAutomationFilePath(filePath);
  return classified.access === 'invalid' ? undefined : classified.section;
}

/** `12 B` or `193 KiB` (rounded up): how a file's size is shown. */
export function formatMemoryBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${Math.ceil(bytes / 1024)} KiB`;
}

/** Why an edit could not apply, as a sentence fragment after "because". */
export function describeEditConflictReason(
  reason: AutomationFileEditConflictReason,
  outcome: {
    matches?: number;
    file?: AutomationMemoryFileVersion;
    detail?: string;
  },
  words: AutomationEditVocabulary
): string {
  switch (reason) {
    case 'text_not_found':
      return `${words.oldText} does not appear in the file`;
    case 'text_ambiguous':
      return `${words.oldText} appears ${outcome.matches ?? 'several'} times; ${words.replaceEveryOccurrence} to change every occurrence, or include more surrounding text so it matches once`;
    case 'changed_since_read':
      // The store's detail is a sentence of its own; here it continues
      // "could not apply because".
      return outcome.detail === undefined
        ? `the file is not the text the change was based on: it changed since it was read, or it was written without ${words.writeBase}; redo the change on top of the current content`
        : `${outcome.detail.charAt(0).toLowerCase()}${outcome.detail.slice(1).replace(/\.$/, '')}; redo the operation with the sha256 of the files as they stand`;
    case 'larger_than_one_view':
      return `the file is ${outcome.file === undefined ? 'larger' : `${formatMemoryBytes(Buffer.byteLength(outcome.file.content, 'utf8'))}, larger`} than one view (${formatMemoryBytes(AUTOMATION_MEMORY_FILE_VIEW_BYTES)}), so a whole-file write composed from a page would drop the rest; change it with ${words.replaceOperation} or append, or ${words.rewriteLargeFile} with the sha256 of the whole file to replace all of it on purpose`;
    case 'invalid_json':
      return 'the file is JSON and would no longer parse after this change; fix the JSON and retry';
    case 'binary_file':
      return 'the file is not UTF-8 text, or the change contains a NUL character, so it cannot be changed as text';
    case 'too_large':
      return 'the change would make the file larger than an automation file may be; add or replace less text, or split the file';
    case 'invalid_skill':
      return `SKILL.md would no longer be a skill the loader accepts: ${outcome.detail ?? 'see the loader errors'}; fix it and retry`;
    case 'directory_not_found':
      return 'the skill directory does not exist; a skill is created whole with operation "create"';
    case 'directory_exists':
      return outcome.detail ?? 'the target directory already exists';
    default:
      return assertNever(reason);
  }
}

// =============================================================================
// Reads
// =============================================================================

/**
 * The target a skills read or write can serve: the disk store for a `local`
 * target, the backend for a `cloud` one, which holds the cloud copy of a
 * Factory Environment automation and reaches the disk of a persistent
 * computer through that computer's daemon, as it does for `memory/`. A
 * shared-session automation is refused: its runs are delivered into an
 * existing session and load no skills of their own, so there is nothing to
 * list, read, or edit (a listing that found none would only invite a create
 * the edit path refuses).
 */
function assertSkillsTarget(target: AutomationMemoryTarget): void {
  if (target.targetSessionId !== undefined) {
    throw new AutomationMemoryTargetError(
      AutomationMemoryTargetRefusal.SharedSession,
      `${describeTarget(target)} delivers its runs into an existing session (${target.targetSessionId}), which loads no skills of this automation, so there is nothing to read or edit under ${AUTOMATION_SKILLS_DIR}/.`
    );
  }
}

/**
 * Every skill of the automation, each with its files and its sha256 (the
 * digest a move or delete names), with the sync warnings. A local
 * listing's warnings come from the store's own scan, the one an edit result
 * carries, so the listing and the edit agree near the limits; a cloud
 * target's skills are listed as the backend answers them, from the cloud
 * copy or from the hosting computer's disk.
 */
export async function listAutomationSkills(
  target: AutomationMemoryTarget
): Promise<AutomationSkillListing> {
  assertSkillsTarget(target);
  if (target.kind === 'cloud') {
    return await fromCloud(
      'read',
      () => listCloudSkills(target.cloudAutomationId),
      AUTOMATION_SKILLS_DIR
    );
  }
  const { automationPath } = target;
  return {
    skills: listAutomationSkillsOnDisk(automationPath),
    warnings: scanAutomationSectionLimitWarnings(
      automationPath,
      AUTOMATION_SKILLS_DIR
    ).map(describeAutomationMemoryLimitWarning),
  };
}

/** One skill of the automation as listed (its files and sha256); `undefined` when there is no such directory. */
export async function readAutomationSkill(
  target: AutomationMemoryTarget,
  name: string
): Promise<AutomationSkillSummary | undefined> {
  assertSkillsTarget(target);
  if (target.kind === 'cloud') {
    const { skills } = await listAutomationSkills(target);
    return skills.find((skill) => skill.name === name);
  }
  return describeAutomationSkill(target.automationPath, name);
}

/** A `cloud` target's memory is not on this machine; a read or edit of it names where it lives. */
function assertLocalTarget(
  target: AutomationMemoryTarget
): Extract<AutomationMemoryTarget, { kind: 'local' }> {
  if (target.kind === 'local') return target;
  throw new AutomationMemoryTargetError(
    AutomationMemoryTargetRefusal.Unsupported,
    `${describeTarget(target)} runs on ${target.hostLabel}; give a path under ${AUTOMATION_MEMORY_DIR}/ or ${AUTOMATION_SKILLS_DIR}/ to read or edit its files from here.`
  );
}

/**
 * One file, by automation-relative path, with the sha256 a whole-file write
 * or a delete of it names as its base (and the skill's sha256 for a file
 * of a skill). Throws `AutomationFilePathError` for a hidden or invalid
 * path; `undefined` when the file does not exist. A memory file of a
 * template target is read from the cloud copy, which also refreshes the
 * file on the run's own Computer, removing the local copy of a file the
 * cloud no longer has, so a file deleted from elsewhere during the run
 * stops being served here. A skill file of a cloud target is read through
 * the backend too, from the cloud copy or from the hosting computer's
 * disk, and writes nothing here.
 */
export async function readAutomationFile(
  target: AutomationMemoryTarget,
  path: string
): Promise<AutomationFileRead | undefined> {
  if (target.kind === 'cloud' && sectionOf(path) === AUTOMATION_MEMORY_DIR) {
    const memoryPath = classifyAutomationMemoryPath(path).path;
    assertCloudMemoryPath(path, false);
    return await inCloudMemoryQueue(target, async () => {
      const file = await fromCloud('read', () =>
        getCloudMemoryFile(target.cloudAutomationId, memoryPath)
      );
      if (file === null) {
        await refreshLocalCopy(target, memoryPath, undefined);
        return undefined;
      }
      await refreshLocalCopy(target, file.path, file.content);
      return {
        path: `${AUTOMATION_MEMORY_DIR}/${file.path}`,
        content: file.content,
        sha256: file.sha256,
        sizeBytes: file.sizeBytes,
        access: file.access,
      };
    });
  }
  if (sectionOf(path) === AUTOMATION_SKILLS_DIR) {
    assertSkillsTarget(target);
  } else {
    assertLocalTarget(target);
  }
  if (target.kind === 'local') {
    return readAutomationFileOnDisk(target.automationPath, path);
  }
  const skillPath = `${AUTOMATION_SKILLS_DIR}/${assertCloudSkillPath(path).path}`;
  const file = await fromCloud(
    'read',
    () => getCloudSkillFile(target.cloudAutomationId, skillPath),
    AUTOMATION_SKILLS_DIR
  );
  if (file === null) return undefined;
  return {
    path: file.path,
    content: file.content,
    sha256: file.sha256,
    sizeBytes: file.sizeBytes,
    access: 'editable',
    directorySha256: file.directorySha256,
  };
}

/**
 * {@link readAutomationFile} for the `automation memory` command, which
 * addresses a file relative to `memory/` and reports it the same way.
 */
export async function readAutomationMemory(
  target: AutomationMemoryTarget,
  path: string
): Promise<AutomationMemoryFileRead | undefined> {
  const read = await readAutomationFile(target, memoryFilePath(path));
  if (read === undefined) return undefined;
  return {
    path: read.path.slice(AUTOMATION_MEMORY_DIR.length + 1),
    content: read.content,
    sha256: read.sha256,
    sizeBytes: read.sizeBytes,
    access: read.access,
  };
}

/**
 * The size of one file on this machine as it stands, for the confirmation
 * of a rewrite that replaces it whole. Read from the disk only: the prompt
 * stands in front of the edit and makes no request of its own. `undefined`
 * when the automation (one named by id; a run's own, named by omitting it,
 * is resolved by the edit alone) or the file cannot be found or the path is
 * refused; the prompt then states only what the call brings, and the edit
 * itself reports the refusal.
 */
export async function findAutomationFileSize(
  automationId: string | undefined,
  path: string
): Promise<number | undefined> {
  if (automationId === undefined) return undefined;
  try {
    const target = await resolveAutomationMemoryTarget(automationId);
    if (target.automationPath === undefined) return undefined;
    return readAutomationFileOnDisk(target.automationPath, path)?.sizeBytes;
  } catch {
    return undefined;
  }
}

// =============================================================================
// Edits
// =============================================================================

type AutomationFileEditFields = Omit<
  z.infer<typeof AutomationFilesEditToolInputSchema>,
  'automationId'
>;

/**
 * The per-operation field rules live in the tool-input schema's
 * `superRefine`, which the preflight runs on model calls; running it here
 * covers the `droid automation memory` command, which reaches the service
 * with the fields as its caller spelled them. The parsed fields are what
 * the edit goes on to use: the schema normalizes some of them (`baseSha256`
 * is trimmed), and a digest a caller padded must still find the read it
 * names; it also drops every field it does not know, so nothing else in the
 * input reaches the edit engine.
 */
function parseFileEditFields(
  input: AutomationFileEditInput
): AutomationFileEditFields {
  const parsed = AutomationFilesEditToolInputSchema.safeParse({
    ...input,
    automationId: input.target.automationId,
  });
  if (parsed.success) {
    const { automationId: _automationId, ...fields } = parsed.data;
    return fields;
  }
  const issues = parsed.error.issues.map((issue) => issue.message);
  throw new MetaError(issues.join(' '), {
    reason: 'automation_memory_edit_invalid_input',
    data: { issueCount: issues.length },
  });
}

/**
 * A field the operation requires. The tool schema's refine owns the rule,
 * so an absent field here is a gap in it, not a default to fill: an empty
 * `oldText` would match nothing and an empty `content` would empty the file.
 */
function requiredField<T>(
  fields: { operation: string },
  field: string,
  value: T | undefined
): T {
  if (value !== undefined) return value;
  throw new MetaError(
    `${field} is required for operation "${fields.operation}".`,
    { reason: 'automation_memory_edit_invalid_input' }
  );
}

/** The engine's operation for the operation's fields (the path is addressed separately). */
function toFileOperation(
  fields: Omit<AutomationFileEditFields, 'path'>
): AutomationFileOperation {
  switch (fields.operation) {
    case 'replace':
      return {
        kind: 'replace',
        oldText: requiredField(fields, 'oldText', fields.oldText),
        newText: requiredField(fields, 'newText', fields.newText),
        ...(fields.replaceAll ? { replaceAll: true } : {}),
      };
    case 'write':
      return {
        kind: 'write',
        content: requiredField(fields, 'content', fields.content),
        ...(fields.baseSha256 === undefined
          ? {}
          : { baseSha256: fields.baseSha256 }),
        ...(fields.rewriteLargeFile ? { rewriteLargeFile: true } : {}),
      };
    case 'append':
      return {
        kind: 'append',
        content: requiredField(fields, 'content', fields.content),
      };
    case 'delete':
      return {
        kind: 'delete',
        baseSha256: requiredField(fields, 'baseSha256', fields.baseSha256),
      };
    case 'create':
      return {
        kind: 'create',
        files: requiredField(fields, 'files', fields.files),
      };
    case 'move':
      return {
        kind: 'move',
        destination: requiredField(fields, 'destination', fields.destination),
        baseSha256: requiredField(fields, 'baseSha256', fields.baseSha256),
      };
    default:
      return assertNever(fields.operation);
  }
}

/** The four file edits the memory API carries; a directory operation never reaches a memory path. */
function toMemoryEdit(
  operation: AutomationFileOperation,
  path: string
): Extract<
  AutomationFileOperation,
  { kind: 'replace' | 'write' | 'append' | 'delete' }
> {
  if (operation.kind === 'create' || operation.kind === 'move') {
    throw new AutomationFilePathError(
      path,
      'invalid',
      `${path} is a file under ${AUTOMATION_MEMORY_DIR}/; "${operation.kind}" applies to a skill directory (${AUTOMATION_SKILLS_DIR}/<name>).`
    );
  }
  return operation;
}

/**
 * Apply one operation to a file of the automation, or to one of its skill
 * directories, for the EditAutomationFiles tool. A shared-session
 * automation is refused: its runs are delivered into an existing session
 * and keep nothing under `memory/` or `skills/`. A `write` or a `delete`
 * lands only when its `baseSha256` is the sha256 of the text on disk, and a
 * `move` or a directory `delete` only when it is the directory's digest as
 * the files stand (the store checks both under its lock), so whatever
 * another writer changed since the read is never overwritten or deleted
 * unseen; the refusal carries the current text and its sha256, or the files
 * and theirs, for the caller to redo the operation on. Path refusals
 * (`AutomationFilePathError`) propagate.
 *
 * A cloud target's edit goes to the backend, which holds the cloud copy to
 * the same rule or relays the edit to the hosting computer's daemon, which
 * does; a template target's run Computer is then refreshed from what the
 * backend answers.
 */
export async function editAutomationFiles(
  input: AutomationFileEditInput
): Promise<AutomationFileEditOutcome> {
  const fields = parseFileEditFields(input);
  const { target } = input;
  if (target.targetSessionId !== undefined) {
    throw new AutomationMemoryTargetError(
      AutomationMemoryTargetRefusal.SharedSession,
      `${describeTarget(target)} delivers its runs into an existing session (${target.targetSessionId}) and uses no ${AUTOMATION_MEMORY_DIR}/ or ${AUTOMATION_SKILLS_DIR}/ directory, so there is nothing to edit. Its run outcomes can still be changed with SetAutomationRunOutcome.`
    );
  }
  const operation = toFileOperation(fields);
  const section = sectionOf(fields.path);
  if (target.kind === 'cloud' && section === AUTOMATION_MEMORY_DIR) {
    const memoryPath = classifyAutomationMemoryPath(fields.path).path;
    const edit = toMemoryEdit(operation, fields.path);
    assertCloudMemoryPath(fields.path, true);
    return await dispatchCloudEdit(target, input, async () => {
      const response = await fromCloud('change', () =>
        editCloudMemory(target.cloudAutomationId, { path: memoryPath, edit })
      );
      const outcome = toCloudEditOutcome(response);
      // A content the host cut to its bound is not the file; the local copy
      // is left for the next whole read to refresh.
      if (outcome.kind === 'applied' && !outcome.truncated) {
        await refreshLocalCopy(target, outcome.path, outcome.file?.content);
      } else if (outcome.kind === 'unchanged') {
        await reconcileLocalCopy(target, outcome.path);
      }
      return {
        ...outcome,
        path: `${AUTOMATION_MEMORY_DIR}/${outcome.path}`,
      };
    });
  }
  if (section === AUTOMATION_SKILLS_DIR) {
    assertSkillsTarget(target);
  } else {
    assertLocalTarget(target);
  }
  if (target.kind === 'cloud') {
    return await editCloudSkills(target, input, fields.path, operation);
  }
  const result = await applyAutomationFileOperation({
    automationPath: target.automationPath,
    path: fields.path,
    operation,
    signal: input.abortSignal,
  });
  if (result.kind === 'applied') {
    input.onCommitted?.();
    return {
      ...result,
      warnings: result.warnings.map(describeAutomationMemoryLimitWarning),
    };
  }
  return result;
}

/**
 * {@link editAutomationFiles} for the `droid automation memory` command,
 * which addresses a file relative to `memory/` and reports it the same way.
 */
export async function editAutomationMemory(
  input: AutomationMemoryEditInput
): Promise<AutomationMemoryEditOutcome> {
  const outcome = await editAutomationFiles({
    ...input,
    path: memoryFilePath(input.path),
  });
  const path = outcome.path.slice(AUTOMATION_MEMORY_DIR.length + 1);
  if (outcome.kind !== 'conflict') return { ...outcome, path };
  // A memory path sits in no skill directory, so the engine answers only
  // the memory reasons for it; the outcome type is wider because the same
  // path serves `skills/`.
  if (!isAutomationMemoryEditConflictReason(outcome.reason)) {
    throw new MetaError('Memory edit refused for a skill-only reason', {
      reason: outcome.reason,
    });
  }
  return { ...outcome, path, reason: outcome.reason };
}
// =============================================================================
// Run outcomes
// =============================================================================

// 429 and 5xx are the backend asking for a retry; a network failure before
// any response is the same from here. 404 and 409 are answers.
function isTransientBackendFailure(error: unknown): boolean {
  if (isFetchError(error)) {
    const { status } = error.response;
    return status === 429 || status >= 500;
  }
  return !(error instanceof MetaError);
}

/** The backend's run as changed, with one retry on a transient failure; throws the last failure. */
const patchCloudRunOutcome = retry(updateCloudRunOutcome, {
  retries: 2,
  delay: 0,
  isRetryableError: isTransientBackendFailure,
  logRetryWarnings: false,
});

/**
 * The backend's revision of the change, once it stands. A failure after the
 * retries is `refused` when the backend answered (a 4xx: nothing landed),
 * `unknown` when no answer came back (a network failure, a 429 or 5xx): the
 * request may have committed and lost its reply, so the caller is told to
 * read the run back rather than that nothing changed. The one 4xx that is
 * not a refusal, the partial change (`AUTOMATION_PARTIAL_CHANGE_REASON`),
 * is passed on as it is.
 */
async function updateBackendRunOutcome(
  cloudAutomationId: string,
  runId: string,
  body: UpdateAutomationRunOutcomeRequest
): Promise<number | undefined> {
  try {
    const { outcomeOverrideRevision } = await patchCloudRunOutcome({
      automationId: cloudAutomationId,
      runId,
      body,
    });
    return outcomeOverrideRevision;
  } catch (error) {
    // The backend writes the hosting computer's `runs.json` (this machine's,
    // through its daemon) before its own record, and its 424 for a change
    // the first took and the second did not is a partial change already
    // worded for the caller: not a refusal, and not a record for this
    // machine to project the answer onto.
    if (
      error instanceof MetaError &&
      error.metadata?.reason === AUTOMATION_PARTIAL_CHANGE_REASON
    ) {
      throw error;
    }
    logWarn('[Automation] Backend run outcome update failed', {
      automationId: cloudAutomationId,
      cause: error,
    });
    throw new AutomationRunOutcomeBackendError(
      error instanceof Error ? error.message : String(error),
      error,
      isTransientBackendFailure(error) ? 'unknown' : 'refused'
    );
  }
}

function requireOutcomeStatus(
  status: RunOutcomeChangeInput['status']
): NonNullable<RunOutcomeChangeInput['status']> {
  if (status !== undefined) return status;
  throw new MetaError('status is required unless clear is true.', {
    reason: 'automation_run_outcome_invalid_input',
  });
}

/**
 * Change (or clear) what a finished run of the automation shows as its
 * outcome. For an automation hosted here the backend's run record
 * decides: it owns the authorization, the rollout flag, and the finished
 * check, and it numbers every change (`outcomeOverrideRevision`). A
 * refusal there (`AutomationRunOutcomeBackendError` with
 * `outcome: 'refused'`, after one retry of a transient failure) leaves
 * nothing changed anywhere; a lost answer (`outcome: 'unknown'`) may have
 * landed, and the local record is left alone. The local `runs.json`
 * record is a projection of the backend's answer, applied under the
 * daemon's lock only while the record holds no later change (`superseded`
 * otherwise: two corrections crossed, and this machine already shows the
 * later one). Any failure of that projection is reported as `web_only`
 * rather than thrown, because the change stands on the backend and the
 * call is safe to repeat. An automation without a cloud record has only
 * the local record, whose refusal is thrown. For a cloud target there are
 * no local records to change: the backend changes its record and carries
 * the change into the automation's own `runs.json` where it can reach it
 * (on the hosting computer, written first; or in the cloud copy); its
 * refusals (an unknown run, a run still in progress) throw the same
 * `AutomationRunRecordError`.
 */
export async function changeRunOutcome(
  input: RunOutcomeChangeInput
): Promise<RunOutcomeChangeResult> {
  const { target, runId } = input;
  // The change is read off the input alone, so an invalid call is refused
  // before the credential lookup. The override the backend's record and the
  // local record share; `null` clears it.
  const override = input.clear
    ? null
    : {
        status: requireOutcomeStatus(input.status),
        ...(input.note === undefined ? {} : { note: input.note }),
      };
  const user = await getSignedInUser();
  // The user lookup is the last await before the request goes out; a cancel
  // raised meanwhile must not let the change land after the caller has
  // already discarded the result.
  input.abortSignal?.throwIfAborted();
  const changedBy = user?.email ?? user?.userId ?? 'user';
  const body: UpdateAutomationRunOutcomeRequest = { outcomeOverride: override };
  if (target.kind === 'cloud') {
    let run: RunOutcomeChangeAnswer;
    // Committed at dispatch, as the cloud memory edit is: the backend may
    // apply the change after the caller stopped waiting.
    input.onCommitted?.();
    try {
      run = await patchCloudRunOutcome({
        automationId: target.cloudAutomationId,
        runId,
        body,
      });
    } catch (error) {
      if (isFetchError(error) && error.response.status === 404) {
        throw new AutomationRunRecordError(
          AutomationRunRecordErrorCode.NotFound
        );
      }
      if (isFetchError(error) && error.response.status === 409) {
        throw new AutomationRunRecordError(
          AutomationRunRecordErrorCode.InProgress
        );
      }
      // One of the two records carries the change the other lacks (the
      // host's runs.json, or the backend's record while the mirror does
      // not): a partial change, already worded for the caller, not the
      // refusal the other 503s and 424s are.
      if (
        error instanceof MetaError &&
        error.metadata?.reason === AUTOMATION_PARTIAL_CHANGE_REASON
      ) {
        throw error;
      }
      throw toCloudMemoryError(error, 'change');
    }
    return {
      kind: 'cloud',
      run,
      changedBy: run.outcomeOverride?.changedBy ?? changedBy,
    };
  }
  let backend: 'updated' | 'skipped' = 'skipped';
  let revision: number | undefined;
  // Our build: under Airgap Mode no backend knows a local automation, though
  // its scaffold carries a minted id (automation-loader.ts
  // `writeAutomationStateIdentity`), so the local record is the only one.
  if (target.cloudAutomationId !== undefined && !isAirgapEnabled()) {
    // From here the change may stand: the request is on the wire, and the
    // backend can commit it and lose the reply. A cancel past this point is
    // an unknown outcome to the caller, never "nothing happened".
    input.onCommitted?.();
    revision = await updateBackendRunOutcome(
      target.cloudAutomationId,
      runId,
      body
    );
    backend = 'updated';
  }
  // The store keys a shared-session run's record by its run id and any
  // other run's by its session id, and compares the key given against that
  // same stored key, so the id a caller names reaches either as `runId`.
  const key = { runId };
  let record: AutomationRunOutcomeRecord;
  try {
    record =
      override === null
        ? clearRunOutcomeOverride(target.automationPath, key, revision)
        : setRunOutcomeOverride(
            target.automationPath,
            key,
            { ...override, changedBy },
            revision
          );
  } catch (error) {
    if (backend === 'updated') {
      return { kind: 'web_only', cause: error };
    }
    throw error;
  }
  if (backend === 'skipped') {
    input.onCommitted?.();
  }
  const effective = getEffectiveRunOutcome(record);
  if (revision !== undefined && record.overrideRevision !== revision) {
    return { kind: 'superseded', record, effective };
  }
  return { kind: 'local', record, effective, backend };
}
