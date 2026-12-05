import {
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_MEMORY_FILE_VIEW_BYTES,
  AUTOMATION_RUN_RECORDS_FILE,
  AUTOMATION_SKILL_FILE,
  AUTOMATION_SKILLS_DIR,
} from '@factory/common/automations';
import { ToolExecutionErrorType } from '@factory/common/session';
import {
  AutomationBinaryFileError,
  AutomationFilePathError,
  AutomationFileTooLargeError,
  AutomationRunRecordError,
  AutomationRunRecordErrorCode,
} from '@factory/daemon-core/automations';
import {
  AUTOMATION_FILE_CLI_TOOLS,
  editAutomationFilesCliTool,
} from '@factory/droid-core/tools/definitions';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  codePointEnd,
  codePointStart,
  modelResultBudget,
  prefixWithinBytes,
} from '@factory/droid-core/tools/utils/large-output';
import {
  AutomationFilesEditToolInputSchema,
  AutomationFilesReadToolInputSchema,
  AutomationRunOutcomeSetToolInputSchema,
} from '@factory/droid-sdk-core/protocol/droid';
import { ToolAbortError } from '@factory/logging/errors';
import {
  automationDirectoryDigest,
  classifyAutomationFilePath,
} from '@factory/utils/automations';
import { assertNever } from '@factory/utils/errors';

import { areAutomationMemoryToolsEnabled } from '@/feature-flags/service';
import {
  callerFilePath,
  changeRunOutcome,
  describeEditConflictReason,
  describeTarget,
  editAutomationFiles,
  formatMemoryBytes,
  listAutomationMemory,
  listAutomationSkills,
  readAutomationFile,
  readAutomationSkill,
  resolveAutomationMemoryTarget,
  resolveAutomationMemoryTargetAtPath,
} from '@/services/automations/automationFileService';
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
  AutomationFileEditOutcome,
  AutomationMemoryListing,
  AutomationMemoryTarget,
  AutomationSkillListing,
  RunOutcomeChangeResult,
} from '@/services/automations/types';
import { logAutomationTool } from '@/tools/automation-tools';
import { recordSkillCreationSuccess } from '@/tools/executors/client/create-cli';
import { getToolAutomationRunContext } from '@/tools/executors/client/utils/protectedWritePath';
import { getTUIToolRegistry } from '@/tools/registry';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import {
  resolveToolAutomationRunDirs,
  soleAutomationRunDir,
} from '@/utils/automationFileProtection';

import type { AutomationSkillSummary } from '@factory/common/api/v0/automations';
import type {
  AutomationContentSection,
  AutomationFileEditConflictReason,
} from '@factory/common/automations';
import type {
  AutomationFileRead,
  AutomationMemoryFileRead,
  AutomationMemoryFileVersion,
  EffectiveRunOutcome,
} from '@factory/daemon-core/automations';
import type {
  AutomationFilesEditParams,
  AutomationFilesReadParams,
  AutomationRunOutcomeSetParams,
} from '@factory/droid-core/tools/definitions/cli';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
  FactoryTool,
} from '@factory/droid-core/tools/types';
import type { AutomationFileStamp } from '@factory/utils/automations';

// The metric label vocabulary is the shared logger's; this names the subset
// these tools report without copying it.
type AutomationFileToolName = Parameters<typeof logAutomationTool>[0];

/** The metric's location label, from where the resolved target's files live; none before a target is known. */
function locationOf(
  target: AutomationMemoryTarget | undefined
): 'local' | 'remote' | undefined {
  if (target === undefined) return undefined;
  return target.kind === 'local' ? 'local' : 'remote';
}

/**
 * Room kept under the result budget for what a conflict answer carries
 * besides the content: its truncation note and the line breaks around the
 * content. A read's page is bounded by `AUTOMATION_MEMORY_FILE_VIEW_BYTES`
 * instead, which sits under the budget with room for the header.
 */
const RESULT_NOTE_RESERVE_BYTES = 512;

/** `memory/<path>` for a path the memory listing returned, which is relative to `memory/`. */
function memoryPath(filePath: string): string {
  return `${AUTOMATION_MEMORY_DIR}/${filePath}`;
}

/** The bytes of content a result may carry after `header` under the tool's model-facing budget. */
function contentBudget(
  tool: Pick<FactoryTool, 'modelResultBudgetBytes'>,
  header: string
): number {
  return (
    modelResultBudget(tool) -
    Buffer.byteLength(header, 'utf8') -
    RESULT_NOTE_RESERVE_BYTES
  );
}

/**
 * Where the files a target names live, for a listing's header: the
 * directory itself for a local automation, so the user can open the files
 * the listing names.
 */
function describeTargetLocation(target: AutomationMemoryTarget): string {
  if (target.kind === 'local') {
    return `on this machine, in ${target.automationPath}`;
  }
  return target.hosting === AutomationMemoryCloudHosting.Template
    ? 'in the cloud copy (the automation runs on a Factory Environment, so the cloud copy is the source of truth)'
    : `on ${target.hostLabel}, the computer that hosts the automation (read through the backend)`;
}

/**
 * `content` within what the result may carry after `header` under the
 * tool's model-facing budget (`modelResultBudget`). Every direct result
 * crosses `boundModelResult` on its way to the model, but that bound cuts
 * the middle out of an over-budget value and points at the whole output as
 * an artifact, which does not suit a file the model edits by its exact
 * text. So the content is cut here, as a prefix on a code point boundary,
 * and marked, and the caller is steered to replace or append. Measured in
 * UTF-8 bytes, as the budget is.
 */
function boundContent(
  tool: Pick<FactoryTool, 'modelResultBudgetBytes'>,
  header: string,
  content: string
): {
  text: string;
  truncated: boolean;
} {
  return prefixWithinBytes(content, contentBudget(tool, header));
}

function result(
  value: string,
  llmReminders?: readonly string[]
): DraftToolFeedback<string> {
  return {
    type: DraftToolFeedbackType.Result,
    isError: false,
    value,
    ...(llmReminders === undefined || llmReminders.length === 0
      ? {}
      : { llmReminders: [...llmReminders] }),
  };
}

function failure(message: string): DraftToolFeedback<string> {
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType: ToolExecutionErrorType.InvalidParameterLLMError,
    userError: message,
    llmError: message,
  };
}

/**
 * Target refusals, protected paths and names, and files that cannot be
 * read as text are answers, not failures: the caller is expected to relay
 * them. Anything else is a failure to answer at all.
 */
function emitFailure(
  tool: AutomationFileToolName,
  target: AutomationMemoryTarget | undefined,
  error: unknown
): DraftToolFeedback<string> {
  if (
    error instanceof AutomationMemoryTargetError ||
    error instanceof AutomationFilePathError ||
    error instanceof AutomationBinaryFileError ||
    error instanceof AutomationFileTooLargeError
  ) {
    logAutomationTool(tool, 'refused', locationOf(target));
    return result(`Refused: ${error.message}`);
  }
  logAutomationTool(tool, 'failure', locationOf(target));
  return failure(error instanceof Error ? error.message : String(error));
}

/**
 * The automation a file or run outcome tool call is about, resolved to
 * where its files live. An explicit `automationId` always goes through the
 * general resolver (`resolveAutomationMemoryTarget`), whoever the caller
 * is. Without one, the call is about the run's own automation: the
 * scaffold the run guard tied to the run from the tool's working directory,
 * when exactly one is (a project-level automation dispatched with its
 * project as base path may be absent from the daemon's list, which is
 * built from the daemon's own working directory, so the list is not asked
 * first), else the run's automation by its uuid. Outside a run, the id is
 * required.
 */
async function resolveAutomationTarget(
  automationId: string | undefined,
  dependencies: CliClientToolDependencies,
  purpose: AutomationContentSection | 'run_outcome'
): Promise<AutomationMemoryTarget> {
  if (automationId !== undefined) {
    return await resolveAutomationMemoryTarget(automationId, purpose);
  }
  const run = getToolAutomationRunContext(dependencies);
  if (run === undefined) {
    throw new AutomationMemoryTargetError(
      AutomationMemoryTargetRefusal.NotFound,
      'automationId is required outside an automation run; ListAutomations shows the ids.'
    );
  }
  const section = purpose === 'run_outcome' ? AUTOMATION_MEMORY_DIR : purpose;
  const dirs = resolveToolAutomationRunDirs(run, section, dependencies);
  if (dirs !== undefined) {
    const dir = soleAutomationRunDir(dirs);
    if (dir === undefined) {
      throw new AutomationMemoryTargetError(
        AutomationMemoryTargetRefusal.NotFound,
        `This run's automation (${run.automationId}) cannot be told apart from another local copy that records the same id; name the automation by its id instead.`
      );
    }
    return await resolveAutomationMemoryTargetAtPath(dir);
  }
  if (run.automationUuid === undefined) {
    throw new AutomationMemoryTargetError(
      AutomationMemoryTargetRefusal.NotFound,
      `This run's automation (${run.automationId}) could not be located from this session's working directory and carries no id; name the automation by its id instead.`
    );
  }
  return await resolveAutomationMemoryTarget(run.automationUuid, purpose);
}

/** A tool path without a leading `./` or a trailing `/`, so `skills/` names the section. */
function normalizePath(path: string): string {
  return path.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
}

/** The section a tool path is about, for the run-directory lookup; `memory` for the root listing and for a path no section holds (which the read refuses with the path). */
function sectionForResolution(
  path: string | undefined
): AutomationContentSection {
  if (path === undefined) return AUTOMATION_MEMORY_DIR;
  const [first] = normalizePath(path).split('/');
  return first === AUTOMATION_SKILLS_DIR
    ? AUTOMATION_SKILLS_DIR
    : AUTOMATION_MEMORY_DIR;
}

// =============================================================================
// ReadAutomationFiles
// =============================================================================

/**
 * The memory files under `prefix` (every one for the root), as the
 * listing's lines; `undefined` when none is.
 */
function formatMemoryListing(
  target: AutomationMemoryTarget,
  listing: AutomationMemoryListing,
  prefix = ''
): string[] | undefined {
  const files = listing.files.filter((file) => file.path.startsWith(prefix));
  if (files.length === 0) return undefined;
  const lines = [
    `Memory files of ${describeTarget(target)} ${describeTargetLocation(target)} (${files.length}):`,
  ];
  for (const file of files) {
    const modified =
      file.modifiedAt === undefined ? '' : ` · modified ${file.modifiedAt}`;
    const access =
      file.access === 'read_only' ? ' · read-only (daemon-owned)' : '';
    const synced = file.contentSynced
      ? ''
      : ' · name and size only (too large to sync; cannot be read or edited here)';
    lines.push(
      `- ${memoryPath(file.path)} · ${formatMemoryBytes(file.sizeBytes)}${modified}${access}${synced}`
    );
  }
  return lines;
}

function formatWarnings(warnings: readonly string[]): string[] {
  return warnings.length === 0
    ? []
    : ['Sync warnings:', ...warnings.map((warning) => `- ${warning}`)];
}

function formatSkillEntry(skill: AutomationSkillSummary): string[] {
  const files = skill.files
    .map(
      (file) =>
        `${file.path} (${formatMemoryBytes(file.sizeBytes)}${file.contentSynced === false ? '; name and size only, cannot be read or edited here' : ''})`
    )
    .join(', ');
  const head =
    skill.errors === undefined
      ? `- ${AUTOMATION_SKILLS_DIR}/${skill.name}: ${skill.description ?? ''}`
      : `- ${AUTOMATION_SKILLS_DIR}/${skill.name}: does not load (${skill.errors.join('; ')})`;
  const lines = [head];
  if (skill.loadedAs !== undefined) {
    lines.push(
      `  loads as "${skill.loadedAs}", the name in its ${AUTOMATION_SKILL_FILE}, not as its directory name; move the skill to ${AUTOMATION_SKILLS_DIR}/${skill.loadedAs} so the two agree.`
    );
  }
  lines.push(`  files: ${files === '' ? 'none' : files}`);
  lines.push(`  sha256: ${skill.sha256}`);
  return lines;
}

/** The skills with their files and sha256, as the listing's lines. */
function formatSkillListing(
  target: AutomationMemoryTarget,
  listing: AutomationSkillListing
): string[] {
  if (listing.skills.length === 0) {
    return [
      `${describeTarget(target)} has no skills yet; its ${AUTOMATION_SKILLS_DIR}/ directory is empty or missing.`,
    ];
  }
  return [
    `Skills of ${describeTarget(target)} ${target.kind === 'local' ? 'on this machine' : describeTargetLocation(target)} (${listing.skills.length}):`,
    ...listing.skills.flatMap(formatSkillEntry),
  ];
}

/**
 * Both sections of the automation, for a call without a path: the memory
 * files, then the skills. Skills that cannot be served are said so in one
 * line under the memory files rather than refusing the whole listing: those
 * of an automation that delivers its runs into an existing session (which
 * loads none), and those the backend refused with a sentence for the caller
 * after it listed the memory, as when the hosting computer's droid serves
 * the memory RPCs but predates the skills ones. A failure to get an answer
 * at all still fails the call.
 */
async function formatRootListing(
  target: AutomationMemoryTarget
): Promise<string> {
  const memory = await listAutomationMemory(target);
  const lines = formatMemoryListing(target, memory) ?? [
    `${describeTarget(target)} has no memory files yet; its ${AUTOMATION_MEMORY_DIR}/ directory is empty or missing.`,
  ];
  let skillWarnings: string[] = [];
  try {
    const skills = await listAutomationSkills(target);
    lines.push(...formatSkillListing(target, skills));
    skillWarnings = skills.warnings;
  } catch (error) {
    if (
      !(error instanceof AutomationMemoryTargetError) &&
      !(error instanceof AutomationMemoryBackendRefusalError)
    ) {
      throw error;
    }
    lines.push(`Skills: ${error.message}`);
  }
  lines.push(...formatWarnings([...memory.warnings, ...skillWarnings]));
  return lines.join('\n');
}

interface ContentPage {
  text: string;
  /** Byte offsets into the file's UTF-8 text: the page holds `[start, end)`. */
  start: number;
  end: number;
  totalBytes: number;
}

/**
 * The bytes of `content` from `offset`, at most `maxBytes` of them, as
 * text. A page that stops short of the end of the file ends right after the
 * last line break inside it when there is one, otherwise on a code point
 * boundary, so the pages of a file concatenate to the file byte for byte
 * and a line longer than a page is read in several. `undefined` for an
 * offset inside a multi-byte character, which no page ends on and which
 * could only be decoded as U+FFFD.
 */
function pageBytes(
  content: string,
  offset: number,
  maxBytes: number
): ContentPage | undefined {
  const bytes = Buffer.from(content, 'utf8');
  const start = Math.min(offset, bytes.byteLength);
  if (codePointStart(bytes, start) !== start) return undefined;
  const rest = bytes.subarray(start);
  let end = bytes.byteLength;
  if (rest.byteLength > maxBytes) {
    const lastBreak = rest.subarray(0, maxBytes).lastIndexOf(0x0a);
    end =
      start + (lastBreak === -1 ? codePointEnd(rest, maxBytes) : lastBreak + 1);
  }
  return {
    text: bytes.subarray(start, end).toString('utf8'),
    start,
    end,
    totalBytes: bytes.byteLength,
  };
}

/** A page of a file as the read tool returns it, or the whole file. */
interface FileView {
  /** The header line and the page of text under it. */
  value: string;
  /** The page's range and how to go on, for Droid alone; empty for a whole file. */
  reminders: string[];
  /** The view is the whole file. */
  whole: boolean;
}

/**
 * A read file as the tool returns it: `describedFile` (the file's name,
 * size, and sha256, up to the closing parenthesis) on the first line and
 * its text after it in the value, and the guidance on reading on as
 * model-only reminders, so a Script or a transcript preview reads the value
 * as data alone. A file of at most one view
 * (`AUTOMATION_MEMORY_FILE_VIEW_BYTES`) comes back whole; a larger one
 * comes back a page of that many bytes at a time, from the byte `offset`,
 * and the byte range, the file's total, and the offset to continue with
 * are stated on that first line too, since a Script sees the value and not
 * the reminders. Every read carries the file's sha256: it names the
 * version a write or delete is based on, and the engine refuses a
 * whole-file write onto a file this large unless the caller asks for the
 * rewrite by name, so a page cannot be passed off as the whole file.
 * `undefined` for an offset inside a multi-byte character, which the caller
 * refuses with {@link describeBadOffset}.
 */
function formatFileView(
  describedFile: string,
  read: Pick<AutomationMemoryFileRead, 'content' | 'sha256' | 'sizeBytes'>,
  offset: number | undefined
): FileView | undefined {
  const page = pageBytes(
    read.content,
    offset ?? 0,
    AUTOMATION_MEMORY_FILE_VIEW_BYTES
  );
  if (page === undefined) return undefined;
  const whole = page.start === 0 && page.end === page.totalBytes;
  const nextOffset = page.end < page.totalBytes ? page.end : undefined;
  const range =
    page.end === page.start
      ? `no bytes at offset ${offset ?? 0} of ${page.totalBytes}, the file ends before it`
      : `bytes ${page.start}–${page.end - 1} of ${page.totalBytes}`;
  const header = whole
    ? `${describedFile}):`
    : `${describedFile}; ${range}${nextOffset === undefined ? '' : `; continue with offset ${nextOffset}`}; each page is a separate read, so a write between two reads shifts what the next page holds):`;
  const value = [header, page.text].join('\n');
  const reminders: string[] = [];
  if (!whole) {
    const next =
      nextOffset === undefined ? '' : ` Read on with offset ${nextOffset}.`;
    reminders.push(
      `[${range.charAt(0).toUpperCase()}${range.slice(1)} shown; pages come from separate reads, so a write between two reads shifts what the next page holds. Change this file with operation "replace" or "append"; a whole-file write of a file this size is refused. rewriteLargeFile: true with baseSha256 ${read.sha256} (the sha256 of the whole file) replaces all of it, drops whatever the call leaves out, and is confirmed with the user with both sizes, so pass it only when the user asked for the whole file to be replaced and you have read every page.${next}]`
    );
  }
  return { value, reminders, whole };
}

/** Why a read from `offset` is refused: it falls inside a multi-byte character of `file`, which no page ends on. */
function describeBadOffset(offset: number, file: string): string {
  return `offset ${offset} falls inside a multi-byte character of ${file}; pass the offset a previous page said to continue with.`;
}

/**
 * A read file: {@link formatFileView}, with the guidance on editing it
 * (the rewrite's base, that the file is read-only, the skill's digest) as
 * model-only reminders.
 */
function formatFile(
  target: AutomationMemoryTarget,
  read: AutomationFileRead,
  offset: number | undefined
): DraftToolFeedback<string> {
  const directory =
    read.directorySha256 === undefined
      ? ''
      : `, skill sha256 ${read.directorySha256}`;
  const view = formatFileView(
    `${read.path} of ${describeTarget(target)} (${formatMemoryBytes(read.sizeBytes)}, sha256 ${read.sha256}${directory}`,
    read,
    offset
  );
  if (view === undefined) {
    return failure(describeBadOffset(offset ?? 0, read.path));
  }
  const { value, reminders, whole } = view;
  if (read.access === 'read_only') {
    reminders.push(
      read.path.toLowerCase().endsWith(AUTOMATION_RUN_RECORDS_FILE)
        ? "This file is daemon-owned and read-only; change a run's outcome with SetAutomationRunOutcome."
        : 'This file is daemon-owned and read-only.'
    );
  } else if (whole) {
    reminders.push(
      `To rewrite or delete the whole file, pass this sha256 as baseSha256 to EditAutomationFiles; for a targeted change use operation "replace".`
    );
  }
  if (read.directorySha256 !== undefined) {
    reminders.push(
      'To move or delete the skill, pass the skill sha256 as baseSha256.'
    );
  }
  return result(value, reminders);
}

/**
 * What a read call names: both sections, one section, a skill directory,
 * or a file (a memory path that is no file is answered as a directory when
 * memory files sit under it).
 */
async function readFiles(
  target: AutomationMemoryTarget,
  path: string | undefined,
  offset: number | undefined
): Promise<DraftToolFeedback<string>> {
  if (path === undefined) return result(await formatRootListing(target));
  const normalized = normalizePath(path);
  if (normalized === AUTOMATION_MEMORY_DIR) {
    const listing = await listAutomationMemory(target);
    return result(
      [
        ...(formatMemoryListing(target, listing) ?? [
          `${describeTarget(target)} has no memory files yet; its ${AUTOMATION_MEMORY_DIR}/ directory is empty or missing.`,
        ]),
        ...formatWarnings(listing.warnings),
      ].join('\n')
    );
  }
  if (normalized === AUTOMATION_SKILLS_DIR) {
    const listing = await listAutomationSkills(target);
    return result(
      [
        ...formatSkillListing(target, listing),
        ...formatWarnings(listing.warnings),
      ].join('\n')
    );
  }
  const classified = classifyAutomationFilePath(normalized);
  if (classified.access === 'editable' && classified.kind === 'directory') {
    const skill = await readAutomationSkill(target, classified.path);
    if (skill === undefined) {
      return result(
        `No skill ${AUTOMATION_SKILLS_DIR}/${classified.path} for ${describeTarget(target)}. ReadAutomationFiles with path "${AUTOMATION_SKILLS_DIR}" lists the skills that exist.`
      );
    }
    return result(formatSkillEntry(skill).join('\n'), [
      `Read a file of the skill with its path (${AUTOMATION_SKILLS_DIR}/${skill.name}/${AUTOMATION_SKILL_FILE}); to move or delete the skill, pass its sha256 as baseSha256 to EditAutomationFiles.`,
    ]);
  }
  const read = await readAutomationFile(target, normalized);
  if (read !== undefined) return formatFile(target, read, offset);
  if (
    classified.access !== 'invalid' &&
    classified.section === AUTOMATION_MEMORY_DIR
  ) {
    const listing = await listAutomationMemory(target);
    const lines = formatMemoryListing(target, listing, `${classified.path}/`);
    if (lines !== undefined) return result(lines.join('\n'));
  }
  return result(
    `No file at ${callerFilePath(normalized)} for ${describeTarget(target)}. ReadAutomationFiles without path lists the files that exist.`
  );
}

function createReadAutomationFilesExecutor(): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  AutomationFilesReadParams
> {
  return {
    async *execute(
      dependencies: CliClientToolDependencies,
      parameters: AutomationFilesReadParams
    ): AsyncGenerator<DraftToolFeedback<string>> {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      // The preflight validates the call against the schema but hands the
      // executor the raw arguments; the schema's trimming of the path only
      // takes effect through a parse, and an edit addresses the parsed
      // path, so a read must too or the two could name different files.
      const parsed = AutomationFilesReadToolInputSchema.safeParse(parameters);
      if (!parsed.success) {
        logAutomationTool('files_read', 'failure');
        yield failure(
          parsed.error.issues.map((issue) => issue.message).join(' ')
        );
        return;
      }
      const { automationId, path, offset } = parsed.data;
      let target: AutomationMemoryTarget | undefined;
      try {
        target = await resolveAutomationTarget(
          automationId,
          dependencies,
          sectionForResolution(path)
        );
        const answer = await readFiles(target, path, offset);
        logAutomationTool('files_read', 'success', locationOf(target));
        yield answer;
      } catch (error) {
        yield emitFailure('files_read', target, error);
      }
    },
  };
}

// =============================================================================
// EditAutomationFiles
// =============================================================================

/** The edit's parts as the tool's input names them. */
const TOOL_EDIT_WORDS: AutomationEditVocabulary = {
  oldText: 'oldText',
  replaceEveryOccurrence: 'pass replaceAll: true',
  writeBase: 'the baseSha256 of a read',
  replaceOperation: 'operation "replace"',
  rewriteLargeFile: 'pass rewriteLargeFile: true',
};

/** Why an operation could not apply, as the sentence that follows "because". */
function describeConflictReason(
  reason: AutomationFileEditConflictReason,
  outcome: {
    matches?: number;
    file?: AutomationMemoryFileVersion;
    detail?: string;
  }
): string {
  return describeEditConflictReason(reason, outcome, TOOL_EDIT_WORDS);
}

/**
 * The current content a refused edit answers with, so the caller can redo
 * the edit on it: the lines after `lead`, the sentence that says why the
 * edit was refused. Always with its sha256: that names the version a write
 * or delete redone on it is based on, whether or not the content fits
 * `tool`'s result. A content too large for the result, or one the hosting
 * computer cut because its answer could not carry it whole (`hostCut`), is
 * cut, marked, and the caller is steered to "replace" or "append" (the
 * engine refuses a whole-file write onto such a file anyway, unless asked
 * for by name) or to reading the file in pages.
 */
function formatCurrentContent(
  tool: Pick<FactoryTool, 'modelResultBudgetBytes'>,
  lead: string,
  file: AutomationMemoryFileVersion,
  hostCut = false
): string[] {
  const bounded = boundContent(
    tool,
    `${lead}\nCurrent content (sha256 ${file.sha256}):`,
    file.content
  );
  const { text } = bounded;
  if (bounded.truncated || hostCut) {
    const shown = formatMemoryBytes(Buffer.byteLength(text, 'utf8'));
    const cut = hostCut
      ? `the hosting computer sent the first ${shown} of the file`
      : `cut after ${shown} of ${formatMemoryBytes(Buffer.byteLength(file.content, 'utf8'))}`;
    return [
      `Current content (sha256 ${file.sha256}; ${cut}; a file this large is changed with operation "replace" or "append", or read in pages with ReadAutomationFiles):`,
      text,
    ];
  }
  return [`Current content (sha256 ${file.sha256}):`, text];
}

/**
 * The file after an applied edit, as its size and sha256. The size is exact
 * so a caller sees the file cross the view size, past which a whole-file
 * write needs rewriteLargeFile.
 */
function describeWrittenFile(file: AutomationMemoryFileVersion): string {
  const bytes = Buffer.byteLength(file.content, 'utf8');
  const size = `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}${
    bytes > AUTOMATION_MEMORY_FILE_VIEW_BYTES
      ? `, larger than one view (${formatMemoryBytes(AUTOMATION_MEMORY_FILE_VIEW_BYTES)})`
      : ''
  }`;
  return `now ${size}, sha256 ${file.sha256}`;
}

/** A skill directory's text files with their digests, under the directory's own. */
function describeStamps(
  lead: string,
  files: readonly AutomationFileStamp[]
): string[] {
  return [
    `${lead} (skill sha256 ${automationDirectoryDigest(files)}):`,
    ...files.map(
      (file) =>
        `- ${file.path} (${formatMemoryBytes(file.sizeBytes)}, sha256 ${file.sha256})`
    ),
  ];
}

/**
 * What the model is told after it created a skill: the skill loads in the
 * automation's runs and in sessions started inside its directory, not here,
 * so a user is offered a test run; the automation's own run has no user to
 * offer one to and reports the skill instead.
 */
function describeCreatedSkill(
  dependencies: CliClientToolDependencies,
  parameters: AutomationFilesEditParams,
  outcome: AutomationFileEditOutcome
): string[] {
  if (parameters.operation !== 'create' || outcome.kind !== 'applied') {
    return [];
  }
  return [
    getToolAutomationRunContext(dependencies) === undefined
      ? 'Offer the user a test run to see the skill in use before relying on it: RunAutomation starts one for a cloud automation, or for a local automation when its owning daemon runs on this machine; otherwise its next scheduled run, or one started from the desktop, is the test.'
      : "Mention the created skill in the run's report.",
  ];
}

function formatEditOutcome(
  target: AutomationMemoryTarget,
  parameters: AutomationFilesEditParams,
  outcome: AutomationFileEditOutcome
): string {
  // Every outcome names the path as the store spells it, whatever spelling
  // the caller used (`./memory/notes.md`).
  const subject = `${outcome.path} of ${describeTarget(target)}`;
  switch (outcome.kind) {
    case 'unchanged':
      return `${subject} already matches; nothing changed.`;
    case 'conflict': {
      const lead = `Not applied: ${parameters.operation} on ${subject} could not apply because ${describeConflictReason(outcome.reason, outcome)}`;
      if (outcome.files !== undefined) {
        return [
          lead,
          ...describeStamps("The skill's files as they stand", outcome.files),
        ].join('\n');
      }
      if (outcome.file === undefined) {
        // A binary file exists but has no text to show; every other
        // conflict without current content is about a missing file or a
        // directory.
        return outcome.reason === 'binary_file' ||
          outcome.reason === 'directory_not_found' ||
          outcome.reason === 'directory_exists' ||
          outcome.reason === 'invalid_skill'
          ? lead
          : `${lead}\nThe file does not exist.`;
      }
      return [
        lead,
        ...formatCurrentContent(
          editAutomationFilesCliTool,
          lead,
          outcome.file,
          outcome.truncated === true
        ),
      ].join('\n');
    }
    case 'applied': {
      const lines: string[] = [];
      if (outcome.files !== undefined) {
        lines.push(
          ...(outcome.files.length === 0 && parameters.operation === 'delete'
            ? [`Deleted ${subject}.`]
            : describeStamps(
                `Applied ${parameters.operation}; ${subject} now holds ${outcome.files.length} ${outcome.files.length === 1 ? 'file' : 'files'}`,
                outcome.files
              ))
        );
      } else if (outcome.file === undefined) {
        lines.push(`Deleted ${subject}.`);
      } else if (outcome.truncated === true) {
        // The hosting computer sent a prefix of the file because its answer
        // could not carry it whole, so the file's size is not known here;
        // what the size would have told the caller is that a file cut at
        // that bound is far past one view.
        const shown = formatMemoryBytes(
          Buffer.byteLength(outcome.file.content, 'utf8')
        );
        lines.push(
          `Applied ${parameters.operation} to ${subject}; the hosting computer sent the first ${shown} of the file, which is larger than one view (${formatMemoryBytes(AUTOMATION_MEMORY_FILE_VIEW_BYTES)}), sha256 ${outcome.file.sha256}.`
        );
      } else {
        lines.push(
          `Applied ${parameters.operation} to ${subject}; ${describeWrittenFile(outcome.file)}.`
        );
      }
      for (const warning of outcome.warnings) {
        lines.push(`Warning: ${warning}`);
      }
      return lines.join('\n');
    }
    default:
      return assertNever(outcome);
  }
}

function createEditAutomationFilesExecutor(): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  AutomationFilesEditParams
> {
  return {
    async *execute(
      dependencies: CliClientToolDependencies,
      parameters: AutomationFilesEditParams
    ): AsyncGenerator<DraftToolFeedback<string>> {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      // The preflight validates the call against the schema but hands the
      // executor the raw arguments; the schema's trimming (automationId,
      // path) and its dropping of unknown fields only take effect through a
      // parse, and the target is resolved from the parsed id so that an id
      // the schema accepts is the one looked up.
      const parsed = AutomationFilesEditToolInputSchema.safeParse(parameters);
      if (!parsed.success) {
        logAutomationTool('files_edit', 'failure');
        yield failure(
          parsed.error.issues.map((issue) => issue.message).join(' ')
        );
        return;
      }
      // Set once the edit may have landed (the file changed, or a cloud
      // request is on the wire): from then on an error is about a change
      // that may have happened, and is reported as such rather than as a
      // cancellation the caller would retry.
      let committed = false;
      let target: AutomationMemoryTarget | undefined;
      try {
        const { automationId, ...edit } = parsed.data;
        target = await resolveAutomationTarget(
          automationId,
          dependencies,
          sectionForResolution(edit.path)
        );
        // The lookup awaited the daemon; a cancel raised meanwhile would
        // otherwise still write, with the result discarded as cancelled.
        if (dependencies.abortSignal?.aborted) {
          throw new ToolAbortError();
        }
        const outcome = await editAutomationFiles({
          ...edit,
          target,
          abortSignal: dependencies.abortSignal,
          // A cancel after the file changed must keep this result rather
          // than report the edit as cancelled.
          onCommitted: () => {
            committed = true;
            dependencies.onSideEffectCommitted?.();
          },
        });
        logAutomationTool(
          'files_edit',
          outcome.kind === 'conflict' ? 'conflict' : 'success',
          locationOf(target)
        );
        const reminders = describeCreatedSkill(
          dependencies,
          parsed.data,
          outcome
        );
        if (reminders.length > 0) {
          // A /create-skill session that chose an automation ends here, not
          // in the Create tool.
          recordSkillCreationSuccess();
        }
        yield result(
          formatEditOutcome(target, parsed.data, outcome),
          reminders
        );
      } catch (error) {
        // The service rejects an edit cancelled at its write boundary with
        // the signal's reason or the lock's abort error; either is the
        // cancellation, not a failure to report. Past the commit point a
        // failure (a cloud response lost after the request went out) keeps
        // its unknown-outcome guidance: reported as a cancellation, it would
        // invite a retry that appends the text twice.
        if (!committed && dependencies.abortSignal?.aborted) {
          throw new ToolAbortError();
        }
        yield emitFailure('files_edit', target, error);
      }
    },
  };
}
// =============================================================================
// SetAutomationRunOutcome
// =============================================================================

/** Why the local run records refused the change; the caller says what that left changed. */
function describeRunRecordRefusal(
  target: AutomationMemoryTarget,
  runId: string,
  error: AutomationRunRecordError
): string {
  switch (error.code) {
    case AutomationRunRecordErrorCode.NotFound:
      return `No run ${runId} is recorded for ${describeTarget(target)}. ReadAutomationFiles with path "${AUTOMATION_MEMORY_DIR}/${AUTOMATION_RUN_RECORDS_FILE}" lists the recorded runs with their session ids.`;
    case AutomationRunRecordErrorCode.InProgress:
      return `Run ${runId} of ${describeTarget(target)} is still in progress; only a finished run's outcome can be changed. Wait for it to finish, then retry.`;
    case AutomationRunRecordErrorCode.Unreadable:
      return error.message;
    default:
      return assertNever(error.code);
  }
}

/** The outcome a run shows, as one phrase: "failed (timeout): details". */
function describeEffectiveOutcome(effective: EffectiveRunOutcome): string {
  return [
    effective.status ?? 'no outcome yet',
    effective.failureReason ? ` (${effective.failureReason})` : '',
    effective.errorMessage ? `: ${effective.errorMessage}` : '',
  ].join('');
}

const REPEAT_IS_SAFE =
  'Running this tool again with the same values is safe; it repeats the same change.';

/**
 * Where a cloud target's change landed besides the web app's record, by the
 * backend's word on the automation's own run records (`fileUpdated`). No
 * word means the backend reached no such file (an automation whose runs
 * keep no memory, a hosting computer that no longer exists, or a backend
 * that predates the field), so only the web app's record is vouched for.
 * `false` says only that the records were not updated: the backend gives no
 * reason, so the text names none and says what a later run may see.
 */
function describeCloudRunRecords(fileUpdated: boolean | undefined): string {
  if (fileUpdated === undefined) {
    return "The web app's record was updated; the backend reported no change to the automation's own run records.";
  }
  return fileUpdated
    ? "The web app's record and the automation's own run records were both updated."
    : "The web app's record was updated, but the automation's own run records were not; a later run of the automation may still see the previous outcome there.";
}

function formatCloudRunOutcomeChange(
  run: string,
  parameters: AutomationRunOutcomeSetParams,
  change: Extract<RunOutcomeChangeResult, { kind: 'cloud' }>
): string {
  const lines: string[] = [];
  if (parameters.clear) {
    lines.push(
      `${run} shows its recorded outcome again${change.run.outcome ? ` (${change.run.outcome})` : ''}.`
    );
  } else {
    const detail = [
      change.run.failureReason ? ` (${change.run.failureReason})` : '',
      change.run.errorMessage ? `: ${change.run.errorMessage}` : '',
    ].join('');
    lines.push(
      `${run} now shows ${change.run.outcome ?? parameters.status}${detail}; changed by ${change.changedBy}${change.run.outcomeOverride?.note ? ` ("${change.run.outcomeOverride.note}")` : ''}. The recorded outcome${change.run.outcomeOverride ? ` (${change.run.outcomeOverride.originalStatus})` : ''} is kept next to the change.`
    );
  }
  lines.push(describeCloudRunRecords(change.run.fileUpdated));
  return lines.join('\n');
}

function formatRunOutcomeChange(
  target: AutomationMemoryTarget,
  parameters: AutomationRunOutcomeSetParams,
  change: RunOutcomeChangeResult
): string {
  const run = `Run ${parameters.runId} of ${describeTarget(target)}`;
  const verb = parameters.clear ? 'cleared' : 'changed';
  if (change.kind === 'cloud') {
    return formatCloudRunOutcomeChange(run, parameters, change);
  }
  if (change.kind === 'web_only') {
    const reason =
      change.cause instanceof AutomationRunRecordError
        ? describeRunRecordRefusal(target, parameters.runId, change.cause)
        : `this machine's run records could not be written: ${change.cause instanceof Error ? change.cause.message : String(change.cause)}`;
    return `The web app's record of run ${parameters.runId} was ${verb}, but this machine's run records were not: ${reason} ${REPEAT_IS_SAFE}`;
  }
  if (change.kind === 'superseded') {
    return `The web app's record of run ${parameters.runId} was ${verb}, but a later change to the same run already stands, in the web app and here, so this call changed nothing this machine shows. ${run} shows ${describeEffectiveOutcome(change.effective)}${change.record.override ? `; changed by ${change.record.override.changedBy}` : ''}. Read the run back before changing it again.`;
  }
  const { effective, record, backend } = change;
  const lines: string[] = [];
  if (parameters.clear) {
    lines.push(
      `${run} shows its recorded outcome again${effective.status ? ` (${effective.status})` : ''}.`
    );
  } else {
    lines.push(
      `${run} now shows ${describeEffectiveOutcome(effective)}${record.override ? `; changed by ${record.override.changedBy}` : ''}${record.override?.note ? ` ("${record.override.note}")` : ''}. The recorded outcome (${record.status}) is kept next to the change.`
    );
  }
  switch (backend) {
    case 'updated':
      lines.push(
        "Both the web app's record and the local run records were updated."
      );
      break;
    case 'skipped':
      lines.push(
        'This automation has no cloud record, so only the local run records were updated.'
      );
      break;
    default:
      return assertNever(backend);
  }
  return lines.join('\n');
}

function createSetAutomationRunOutcomeExecutor(): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  AutomationRunOutcomeSetParams
> {
  return {
    async *execute(
      dependencies: CliClientToolDependencies,
      parameters: AutomationRunOutcomeSetParams
    ): AsyncGenerator<DraftToolFeedback<string>> {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      // The preflight validates the call against the schema but hands the
      // executor the raw arguments; the schema's trimming (automationId,
      // runId, note) only takes effect through a parse, and
      // the target is resolved from the parsed id so that an id the schema
      // accepts is the one looked up.
      const parsed =
        AutomationRunOutcomeSetToolInputSchema.safeParse(parameters);
      if (!parsed.success) {
        logAutomationTool('run_outcome', 'failure');
        yield failure(
          parsed.error.issues.map((issue) => issue.message).join(' ')
        );
        return;
      }
      const { automationId, ...change } = parsed.data;
      let target: AutomationMemoryTarget;
      try {
        target = await resolveAutomationTarget(
          automationId,
          dependencies,
          'run_outcome'
        );
      } catch (error) {
        yield emitFailure('run_outcome', undefined, error);
        return;
      }
      const location = locationOf(target);
      // The lookup awaited the daemon; a cancel raised meanwhile would
      // otherwise still change the record, with the result discarded as
      // cancelled.
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      // Once the request is on its way to the web app (or the cloud-only
      // change is dispatched), its answer, whatever it is, is the result: a
      // cancel raised after that must not report a change that may have
      // landed as cancelled.
      let committed = false;
      try {
        const changed = await changeRunOutcome({
          ...change,
          target,
          abortSignal: dependencies.abortSignal,
          onCommitted: () => {
            committed = true;
            dependencies.onSideEffectCommitted?.();
          },
        });
        logAutomationTool(
          'run_outcome',
          changed.kind === 'web_only' || changed.kind === 'superseded'
            ? 'partial'
            : 'success',
          location
        );
        yield result(formatRunOutcomeChange(target, parsed.data, changed));
      } catch (error) {
        if (!committed && dependencies.abortSignal?.aborted) {
          throw new ToolAbortError();
        }
        if (error instanceof AutomationRunRecordError) {
          logAutomationTool('run_outcome', 'refused', location);
          yield result(
            `Refused: ${describeRunRecordRefusal(target, parsed.data.runId, error)} Nothing was changed.`
          );
          return;
        }
        if (error instanceof AutomationRunOutcomeBackendError) {
          const subject = `the change to run ${parsed.data.runId} of ${describeTarget(target)}`;
          logAutomationTool('run_outcome', 'failure', location);
          yield failure(
            error.outcome === 'refused'
              ? `The web app did not accept ${subject}: ${error.message} Nothing was changed, here or there.`
              : `The web app gave no answer to ${subject}, after retries: ${error.message} The change may or may not have landed there; this machine's run records were left as they were. Read the run back before relying on either, or run this tool again with the same values, which is safe: it repeats the same change.`
          );
          return;
        }
        yield emitFailure('run_outcome', target, error);
      }
    },
  };
}

/**
 * Registered next to the automation tools, available while
 * `areAutomationMemoryToolsEnabled`. The gate is read on every turn rather
 * than at registration: the flags a session starts with can be the disk
 * snapshot, refreshed in the background, and `/automations` enables these
 * ids by the same live gate, so a tool it enables must be registered either
 * way.
 */
export function registerAutomationFileTools(): void {
  const isToolEnabled = areAutomationMemoryToolsEnabled;
  // Destructured from the shared tuple so the tools registered here are the
  // ones `/automations` enables, in the same order.
  const [readTool, editTool, runOutcomeTool] = AUTOMATION_FILE_CLI_TOOLS;
  getTUIToolRegistry().register({
    tool: { ...readTool, isToolEnabled },
    executorFactory: createReadAutomationFilesExecutor,
  });
  getTUIToolRegistry().register({
    tool: { ...editTool, isToolEnabled },
    executorFactory: createEditAutomationFilesExecutor,
  });
  getTUIToolRegistry().register({
    tool: { ...runOutcomeTool, isToolEnabled },
    executorFactory: createSetAutomationRunOutcomeExecutor,
  });
}
