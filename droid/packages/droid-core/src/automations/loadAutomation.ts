import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import * as yaml from 'js-yaml';

import {
  AUTOMATION_HEARTBEAT_FILE,
  AUTOMATION_VISUAL_FILE,
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_REPORTS_DIR,
  AUTOMATION_STATE_FILE,
  AutomationCreationSource,
  AutomationPrivacyLevel,
  AutomationScheduleCadence,
  AutomationValidationIssueType,
  AutomationsHeartbeatSchema,
  type AutomationConfig,
  type AutomationDescriptor,
  type AutomationSchedule,
  type AutomationStructure,
  type AutomationValidationIssue,
  type InvalidAutomationDescriptor,
  type ValidAutomationDescriptor,
  isValidCronExpression,
} from '@factory/common/automations';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  toAutomationTemplateId,
  toSessionPrivacy,
} from '@factory/utils/automations';
import { assertNever } from '@factory/utils/errors';

// =============================================================================
// File System Helpers
// =============================================================================

/**
 * Type guard for Node-style errno codes, used instead of `as` casts.
 */
export function hasErrnoCode(err: unknown): err is { code: string } {
  if (err === null || typeof err !== 'object' || !('code' in err)) {
    return false;
  }
  const code: unknown = err.code;
  return typeof code === 'string';
}

export async function directoryExists(dirPath: string): Promise<boolean> {
  try {
    const stats = await fs.promises.stat(dirPath);
    return stats.isDirectory();
  } catch (err) {
    if (hasErrnoCode(err) && err.code === 'ENOENT') {
      return false;
    }
    logWarn('[Automation] Automation directory existence check failed', {
      cause: err,
    });
    return false;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stats = await fs.promises.stat(filePath);
    return stats.isFile();
  } catch (err) {
    logWarn('[Automation] Automation file existence check failed', {
      cause: err,
    });
    return false;
  }
}

// =============================================================================
// Frontmatter Parsing
// =============================================================================

function parseFrontmatter(content: string): {
  metadata: Record<string, unknown>;
  body: string;
} {
  const frontmatterRegex = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
  const match = frontmatterRegex.exec(content);

  if (!match || match[1] === undefined) {
    return { metadata: {}, body: content };
  }

  const frontmatterContent = match[1];
  const body = content.substring(match[0].length);

  try {
    const parsed = yaml.load(frontmatterContent);
    if (typeof parsed === 'object' && parsed !== null) {
      return { metadata: parsed as Record<string, unknown>, body };
    }
  } catch (err) {
    // YAML parsing failed
    logWarn('[Automation] YAML frontmatter parsing failed', { cause: err });
  }

  return { metadata: {}, body: content };
}

// =============================================================================
// Schedule Validation
// =============================================================================

const VALID_CADENCES = Object.values(AutomationScheduleCadence);

function parseSchedule(value: unknown): AutomationSchedule | null {
  if (typeof value === 'string') {
    if (VALID_CADENCES.includes(value as AutomationScheduleCadence)) {
      return { cadence: value as AutomationScheduleCadence };
    }
    if (isValidCronExpression(value)) {
      return { cadence: value };
    }
    return null;
  }

  if (typeof value === 'object' && value !== null) {
    const obj = value as Record<string, unknown>;
    if (typeof obj.cadence === 'string') {
      return parseSchedule(obj.cadence);
    }
  }

  return null;
}

// =============================================================================
// Automation Structure Detection
// =============================================================================

async function detectAutomationStructure(
  automationPath: string
): Promise<Partial<AutomationStructure>> {
  const [hasHeartbeat, hasVisual, hasMemoryDir, hasReportsDir] =
    await Promise.all([
      fileExists(path.join(automationPath, AUTOMATION_HEARTBEAT_FILE)),
      fileExists(path.join(automationPath, AUTOMATION_VISUAL_FILE)),
      directoryExists(path.join(automationPath, AUTOMATION_MEMORY_DIR)),
      directoryExists(path.join(automationPath, AUTOMATION_REPORTS_DIR)),
    ]);

  return {
    hasHeartbeat,
    hasVisual,
    hasMemoryDir,
    hasReportsDir,
  };
}

// =============================================================================
// Configuration Parsing
// =============================================================================

async function parseAutomationConfig(automationPath: string): Promise<{
  config: Partial<AutomationConfig> | null;
  issues: AutomationValidationIssue[];
}> {
  const heartbeatPath = path.join(automationPath, AUTOMATION_HEARTBEAT_FILE);
  const issues: AutomationValidationIssue[] = [];

  if (!(await fileExists(heartbeatPath))) {
    issues.push({
      type: AutomationValidationIssueType.MissingFile,
      message: `Required file ${AUTOMATION_HEARTBEAT_FILE} not found`,
      filePath: heartbeatPath,
    });
    return { config: null, issues };
  }

  let content: string;
  try {
    content = await fs.promises.readFile(heartbeatPath, 'utf-8');
  } catch (error) {
    logWarn('[Automation] Failed to read automation heartbeat file', {
      cause: error,
    });
    issues.push({
      type: AutomationValidationIssueType.ParseError,
      message: `Failed to read ${AUTOMATION_HEARTBEAT_FILE}: ${error instanceof Error ? error.message : 'Unknown error'}`,
      filePath: heartbeatPath,
    });
    return { config: null, issues };
  }

  const { metadata } = parseFrontmatter(content);

  if (Object.keys(metadata).length === 0) {
    issues.push({
      type: AutomationValidationIssueType.InvalidFrontmatter,
      message: `${AUTOMATION_HEARTBEAT_FILE} missing or has invalid frontmatter`,
      filePath: heartbeatPath,
    });
    return { config: null, issues };
  }

  const config: Partial<AutomationConfig> = {};

  if (typeof metadata.id === 'string' && metadata.id.trim()) {
    config.id = metadata.id.trim();
  }

  if (typeof metadata.name === 'string' && metadata.name.trim()) {
    config.name = metadata.name.trim();
  }

  if (typeof metadata.description === 'string') {
    config.description = metadata.description;
  }

  if (typeof metadata.model === 'string' && metadata.model.trim()) {
    config.model = metadata.model.trim();
  }

  if (
    typeof metadata.reasoningEffort === 'string' &&
    metadata.reasoningEffort.trim()
  ) {
    config.reasoningEffort = metadata.reasoningEffort.trim();
  }

  if (
    typeof metadata.workingDirectory === 'string' &&
    metadata.workingDirectory.trim()
  ) {
    config.workingDirectory = metadata.workingDirectory.trim();
  }

  if (typeof metadata.templateId === 'string') {
    const templateId = toAutomationTemplateId(metadata.templateId.trim());
    if (templateId) {
      config.templateId = templateId;
    }
  }

  if (Array.isArray(metadata.tags)) {
    const tags = metadata.tags
      .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      .map((t) => t.trim());
    if (tags.length > 0) {
      config.tags = tags;
    }
  } else if (typeof metadata.tags === 'string' && metadata.tags.trim()) {
    config.tags = [metadata.tags.trim()];
  }

  if (metadata.paused === true) {
    config.paused = true;
  }

  if (
    metadata.privacyLevel === AutomationPrivacyLevel.Organization ||
    metadata.privacyLevel === AutomationPrivacyLevel.Private
  ) {
    config.privacyLevel = metadata.privacyLevel;
  }

  // Unrecognized values degrade to undefined (= private run sessions) so a
  // hand-edited key never invalidates the automation.
  const sessionPrivacy = toSessionPrivacy(
    typeof metadata.sessionPrivacy === 'string'
      ? metadata.sessionPrivacy
      : undefined
  );
  if (sessionPrivacy !== undefined) {
    config.sessionPrivacy = sessionPrivacy;
  }

  if (
    metadata.createdBy != null &&
    typeof metadata.createdBy === 'object' &&
    'name' in metadata.createdBy &&
    typeof metadata.createdBy.name === 'string'
  ) {
    const cb = metadata.createdBy;
    const cbName = 'name' in cb ? String(cb.name) : '';
    const cbEmail =
      'email' in cb && typeof cb.email === 'string' ? cb.email : undefined;
    const cbAvatar =
      'avatarUrl' in cb && typeof cb.avatarUrl === 'string'
        ? cb.avatarUrl
        : undefined;
    config.createdBy = { name: cbName, email: cbEmail, avatarUrl: cbAvatar };
  }

  if (typeof metadata.forkedFrom === 'string' && metadata.forkedFrom.trim()) {
    config.forkedFrom = metadata.forkedFrom.trim();
  }

  const creationSource = Object.values(AutomationCreationSource).find(
    (source) => source === metadata.creationSource
  );
  if (creationSource) {
    config.creationSource = creationSource;
  }

  const creationSessionId =
    AutomationsHeartbeatSchema.shape.creationSessionId.parse(
      metadata.creationSessionId
    );
  if (creationSessionId) {
    config.creationSessionId = creationSessionId;
  }

  const targetSessionId =
    AutomationsHeartbeatSchema.shape.targetSessionId.parse(
      metadata.targetSessionId
    );
  if (targetSessionId) {
    config.targetSessionId = targetSessionId;
  }

  const schedule = parseSchedule(metadata.schedule);
  if (schedule) {
    config.schedule = schedule;
  } else if (metadata.schedule !== undefined) {
    issues.push({
      type: AutomationValidationIssueType.InvalidSchedule,
      message: `Invalid schedule value: ${JSON.stringify(metadata.schedule)}. Expected 'daily', 'weekly', 'monthly', or a cron expression.`,
      filePath: heartbeatPath,
    });
  }

  if (!config.name) {
    issues.push({
      type: AutomationValidationIssueType.InvalidFrontmatter,
      message: 'Missing required field: name',
      filePath: heartbeatPath,
    });
  }

  if (
    !config.schedule &&
    !issues.some(
      (i) => i.type === AutomationValidationIssueType.InvalidSchedule
    )
  ) {
    issues.push({
      type: AutomationValidationIssueType.InvalidFrontmatter,
      message: 'Missing required field: schedule',
      filePath: heartbeatPath,
    });
  }

  return { config: Object.keys(config).length > 0 ? config : null, issues };
}

// =============================================================================
// Automation ID Resolution + HEARTBEAT → state.json Migration
// =============================================================================

/**
 * Path helper for the persistent state file (./memory/state.json).
 */
function getStateFilePath(automationPath: string): string {
  return path.join(
    automationPath,
    AUTOMATION_MEMORY_DIR,
    AUTOMATION_STATE_FILE
  );
}

/**
 * Type guard narrowing an unknown JSON value to a plain object record.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The trimmed string when the field is a nonempty string, else `undefined`:
 * a field of another type reads as absent, as a missing one does, so a
 * malformed field cannot fail the read of the others.
 */
function usableIdentityField(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.trim() || undefined;
}

/**
 * The identity the text of a `state.json` carries: the automation `id`, and
 * the session of the run the daemon last registered (`lastRunSessionId`),
 * which is what ties a scaffold to a running session when it has no id yet.
 * Shared by every reader of the file's identity (the loader's async read and
 * the file guard's sync read), so the two never disagree on malformed
 * content. Purposefully narrow so it does not pull in the daemon-only state
 * schema, which lives in daemon-core.
 *
 * - `id`: the trimmed, nonempty id
 * - `no_id`: a JSON object without a usable `id`
 * - `not_object`: JSON that is not an object (`null`, an array, a string)
 * - `not_json`: text that does not parse
 */
export function parseAutomationIdFromState(
  content: string
):
  | { kind: 'id'; id: string; lastRunSessionId?: string }
  | { kind: 'no_id'; lastRunSessionId?: string }
  | { kind: 'not_object' }
  | { kind: 'not_json' } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (parseError) {
    if (parseError instanceof SyntaxError) return { kind: 'not_json' };
    throw parseError;
  }
  if (!isPlainRecord(parsed)) return { kind: 'not_object' };
  const lastRunSessionId = usableIdentityField(parsed.lastRunSessionId);
  const session = lastRunSessionId === undefined ? {} : { lastRunSessionId };
  const id = usableIdentityField(parsed.id);
  return id === undefined
    ? { kind: 'no_id', ...session }
    : { kind: 'id', id, ...session };
}

/**
 * Read the automation `id` from state.json if present.
 *
 * Distinguishes "no id recorded" from "identity unreadable": a missing file
 * (ENOENT) or a file that parses without an `id` yields `{ readable: true,
 * id: null }`, where minting a fresh id is safe, while a read or parse
 * failure (EIO, torn write) yields `{ readable: false }` — the directory may
 * still belong to an existing cloud doc whose id we simply cannot see, so
 * the caller must neither mint a replacement id nor treat this descriptor's
 * identity as resolved. This function purposefully uses a narrow read (just
 * `id`) so it doesn't pull in daemon-only dependencies (the full typed
 * schema lives in daemon-core).
 */
async function readIdFromStateFile(
  automationPath: string
): Promise<{ readable: boolean; id: string | null }> {
  const stateFilePath = getStateFilePath(automationPath);
  let content: string;
  try {
    content = await fs.promises.readFile(stateFilePath, 'utf-8');
  } catch (readError) {
    if (hasErrnoCode(readError) && readError.code === 'ENOENT') {
      return { readable: true, id: null };
    }
    logWarn('[Automation] Failed to read automation id from state.json', {
      cause: readError,
    });
    return { readable: false, id: null };
  }
  const parsed = parseAutomationIdFromState(content);
  switch (parsed.kind) {
    case 'id':
      return { readable: true, id: parsed.id };
    case 'no_id':
      return { readable: true, id: null };
    case 'not_object':
      // Corrupt content (`null`, an array, a bare string): treat exactly
      // like unparseable JSON so the caller never mints over it.
      logWarn('[Automation] Automation state.json is not an object', {
        path: stateFilePath,
      });
      return { readable: false, id: null };
    case 'not_json':
      logWarn('[Automation] Failed to parse automation state.json for id', {
        path: stateFilePath,
      });
      return { readable: false, id: null };
    default:
      return assertNever(parsed);
  }
}

/**
 * Read the Software Factory `workstreamId` from state.json if present.
 *
 * Mirrors {@link readIdFromStateFile}: a narrow read (just `workstreamId`) that
 * avoids pulling in the daemon-only state schema. The workstream linkage lives
 * in state.json (not HEARTBEAT.md frontmatter) so it stays out of the
 * human-editable, cross-org-shareable file. Returns `null` when missing.
 */
async function readWorkstreamIdFromStateFile(
  automationPath: string
): Promise<string | null> {
  try {
    const stateFilePath = getStateFilePath(automationPath);
    const content = await fs.promises.readFile(stateFilePath, 'utf-8');
    const parsed: unknown = JSON.parse(content);
    if (!isPlainRecord(parsed)) {
      return null;
    }
    if (typeof parsed.workstreamId === 'string' && parsed.workstreamId.trim()) {
      return parsed.workstreamId.trim();
    }
    return null;
  } catch (parseError) {
    logWarn(
      '[Automation] Failed to read automation workstreamId from state.json',
      {
        cause: parseError,
      }
    );
    return null;
  }
}

/**
 * Reject writes whose target directory is a symlink. A malicious automation
 * directory could otherwise redirect `memory/` to another location and cause
 * the daemon to overwrite arbitrary files with the user's privileges.
 */
async function assertSafeWriteDir(dir: string): Promise<void> {
  try {
    const stat = await fs.promises.lstat(dir);
    if (stat.isSymbolicLink()) {
      throw new MetaError('Refusing to write through symlinked directory', {
        path: dir,
      });
    }
    if (!stat.isDirectory()) {
      throw new MetaError('Target is not a directory', { path: dir });
    }
  } catch (err) {
    if (hasErrnoCode(err) && err.code === 'ENOENT') {
      return;
    }
    throw err;
  }
}

/**
 * Resolve `fs.constants.O_NOFOLLOW` without an `as` cast. POSIX-only;
 * returns 0 on Windows (a no-op inside the bitmask).
 */
function getONoFollow(): number {
  const constants: Record<string, number> = fs.constants;
  const value = constants.O_NOFOLLOW;
  return typeof value === 'number' ? value : 0;
}

/**
 * Persist the automation `id` into `./memory/state.json`.
 *
 * Merges with any existing state so we don't clobber fields written by the
 * daemon at dispatch/completion (e.g. lastRunAt, runCount, lastRunStatus). Uses symlink-safe
 * exclusive-create for the temp file to defend against path-redirection
 * attacks from untrusted automation directories.
 */
async function writeIdToStateFile(
  automationPath: string,
  id: string
): Promise<void> {
  const stateFilePath = getStateFilePath(automationPath);
  const memoryDir = path.dirname(stateFilePath);
  await fs.promises.mkdir(memoryDir, { recursive: true });
  await assertSafeWriteDir(memoryDir);

  let existing: Record<string, unknown> = {};
  try {
    const content = await fs.promises.readFile(stateFilePath, 'utf-8');
    const parsed: unknown = JSON.parse(content);
    if (isPlainRecord(parsed)) {
      existing = { ...parsed };
    }
  } catch (readError) {
    // No existing file (ENOENT) or unparseable JSON — start fresh. Log
    // non-ENOENT failures so silent corruption is visible.
    if (hasErrnoCode(readError) && readError.code !== 'ENOENT') {
      logWarn('[Automation] Failed to read state.json, starting fresh', {
        path: stateFilePath,
        cause: readError,
      });
    }
  }

  const merged = { ...existing, id };
  // Use a UUID-suffixed temp path so concurrent writers don't collide, and
  // open with O_EXCL|O_WRONLY|O_CREAT to refuse pre-existing symlinks.
  const tempPath = `${stateFilePath}.${crypto.randomUUID()}.tmp`;
  const O_NOFOLLOW = getONoFollow();
  /* eslint-disable no-bitwise */
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    O_NOFOLLOW;
  /* eslint-enable no-bitwise */
  const fd = await fs.promises.open(tempPath, flags, 0o644);
  try {
    await fd.writeFile(JSON.stringify(merged, null, 2), 'utf-8');
  } finally {
    await fd.close();
  }
  try {
    await fs.promises.rename(tempPath, stateFilePath);
  } catch (err) {
    // Best-effort cleanup of the temp file on rename failure.
    await fs.promises.unlink(tempPath).catch(() => {});
    throw err;
  }
}

/**
 * Remove the `id` key from HEARTBEAT.md frontmatter.
 *
 * Used during the HEARTBEAT → state.json migration. The rest of the
 * frontmatter (schedule, name, description, ...) is preserved. If the file
 * has no frontmatter or no `id` key, this is a no-op.
 */
async function stripIdFromHeartbeat(automationPath: string): Promise<void> {
  const heartbeatPath = path.join(automationPath, AUTOMATION_HEARTBEAT_FILE);
  const rawContent = await fs.promises.readFile(heartbeatPath, 'utf-8');
  const frontmatterRegex = /^---\r?\n([\s\S]*?)\r?\n---/;
  const fmMatch = frontmatterRegex.exec(rawContent);
  if (!fmMatch || fmMatch[1] === undefined) return;

  const existingYaml = yaml.load(fmMatch[1]);
  if (!existingYaml || typeof existingYaml !== 'object') return;

  const updatedYaml: Record<string, unknown> = { ...existingYaml };
  if (!('id' in updatedYaml)) return;
  delete updatedYaml.id;

  const newFrontmatter = yaml.dump(updatedYaml, { lineWidth: -1 }).trimEnd();
  const body = rawContent.substring(fmMatch[0].length);
  const newContent = `---\n${newFrontmatter}\n---${body}`;
  // Atomic rewrite: write to a temp file in the same directory and rename
  // into place so a crash can never leave HEARTBEAT.md truncated.
  const tempPath = `${heartbeatPath}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(tempPath, newContent, 'utf-8');
    await fs.promises.rename(tempPath, heartbeatPath);
  } catch (err) {
    await fs.promises.unlink(tempPath).catch(() => {});
    throw err;
  }
}

/**
 * Resolve (and persist) the stable automation `id` for a given directory.
 *
 * Resolution order, with side-effects noted:
 * 1. `./memory/state.json` has `id` → use it (no writes).
 * 2. HEARTBEAT.md frontmatter has `id` → migrate: copy to state.json, strip
 *    from HEARTBEAT so the file can be safely shared across orgs.
 * 3. Neither source has an id → mint a fresh UUID and write to state.json.
 *
 * The resolved id is assigned to `config.id`. Returns a validation issue
 * (and clears `config.id`) when the identity is unresolvable: state.json
 * exists but cannot be read/parsed, or a freshly minted id could not be
 * persisted. Do not mint in either case — an unpersisted id changes on
 * every discovery pass, and syncing it registers duplicate cloud docs while
 * orphaning the real one. The descriptor is surfaced as invalid instead
 * (excluded from sync and from the full-discovery snapshot) and the next
 * discovery retries.
 */
async function ensureAutomationId(
  automationPath: string,
  config: Partial<AutomationConfig>
): Promise<AutomationValidationIssue | undefined> {
  const heartbeatId =
    typeof config.id === 'string' && config.id.trim() ? config.id.trim() : null;

  // Prefer state.json as the canonical source.
  const stateRead = await readIdFromStateFile(automationPath);
  const stateId = stateRead.id;
  if (stateId) {
    config.id = stateId;
    // If HEARTBEAT also carries an id (legacy), strip it so the file is
    // shareable across orgs without colliding Firestore doc IDs. We do
    // this even if the HEARTBEAT id differs from state.json -- state.json
    // wins, HEARTBEAT is authoritative only for code/schedule/description.
    if (heartbeatId) {
      try {
        await stripIdFromHeartbeat(automationPath);
        logInfo(
          '[Automation] Stripped redundant id from HEARTBEAT (state.json wins)',
          { automationId: stateId }
        );
      } catch (err) {
        logWarn('[Automation] Failed to strip id from HEARTBEAT', {
          cause: err,
        });
      }
    }
    return undefined;
  }

  if (!stateRead.readable) {
    // state.json exists but cannot be read or parsed, so this directory may
    // belong to an existing cloud doc whose id is simply invisible right now
    // (torn write, EIO). A heartbeat id is no substitute: state.json wins
    // when both exist, and we cannot see what the unreadable state holds.
    delete config.id;
    return {
      type: AutomationValidationIssueType.ParseError,
      message:
        'memory/state.json exists but could not be read or parsed, so the automation identity is unresolvable; repair or remove the file',
      filePath: getStateFilePath(automationPath),
    };
  }

  // Migrate from HEARTBEAT if it already has an id (legacy automations
  // carry the id in frontmatter; state.json is the canonical home).
  if (heartbeatId) {
    try {
      await writeIdToStateFile(automationPath, heartbeatId);
      await stripIdFromHeartbeat(automationPath);
      logInfo(
        '[Automation] Migrated automation id from HEARTBEAT to state.json',
        { automationId: heartbeatId }
      );
    } catch (err) {
      logWarn(
        '[Automation] Failed to migrate automation id from HEARTBEAT to state.json',
        {
          cause: err,
        }
      );
    }
    // Durable even when the migration write failed: HEARTBEAT.md still
    // carries the id (the strip only runs after a successful write).
    config.id = heartbeatId;
    return undefined;
  }

  // Fresh automation: mint a new UUID and persist to state.json only.
  const uuid = crypto.randomUUID();
  try {
    await writeIdToStateFile(automationPath, uuid);
  } catch (err) {
    // The mint did not persist, so the next discovery would mint a
    // *different* id; syncing under this one would create a cloud doc whose
    // id no file will ever carry again.
    logWarn('[Automation] Failed to assign UUID to automation', { cause: err });
    delete config.id;
    return {
      type: AutomationValidationIssueType.ParseError,
      message:
        'failed to persist a newly assigned automation id to memory/state.json',
      filePath: getStateFilePath(automationPath),
    };
  }
  config.id = uuid;
  return undefined;
}

// =============================================================================
// Single Automation Loading
// =============================================================================

export async function loadAutomation(
  automationPath: string
): Promise<AutomationDescriptor> {
  const id = path.basename(automationPath);
  const structure = await detectAutomationStructure(automationPath);
  const { config, issues } = await parseAutomationConfig(automationPath);

  if (config && structure.hasHeartbeat) {
    const identityIssue = await ensureAutomationId(automationPath, config);
    if (identityIssue) {
      issues.push(identityIssue);
    }
    const workstreamId = await readWorkstreamIdFromStateFile(automationPath);
    if (workstreamId) {
      config.workstreamId = workstreamId;
    }
  }

  const hasRequiredFields =
    config !== null &&
    typeof config.name === 'string' &&
    config.schedule !== undefined;

  if (hasRequiredFields && issues.length === 0) {
    const validDescriptor: ValidAutomationDescriptor = {
      id,
      path: automationPath,
      config: config as AutomationConfig,
      isValid: true,
      structure: {
        hasHeartbeat: structure.hasHeartbeat ?? false,
        hasVisual: structure.hasVisual ?? false,
        hasMemoryDir: structure.hasMemoryDir ?? false,
        hasReportsDir: structure.hasReportsDir ?? false,
      },
    };
    return validDescriptor;
  }

  const invalidDescriptor: InvalidAutomationDescriptor = {
    id,
    path: automationPath,
    config,
    isValid: false,
    validationIssues: issues,
    structure,
  };
  return invalidDescriptor;
}
