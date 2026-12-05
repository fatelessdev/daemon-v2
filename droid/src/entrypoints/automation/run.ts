import { createHash } from 'crypto';
import * as fs from 'fs';

import { AUTOMATION_MEMORY_DIR } from '@factory/common/automations';
import { MetaError } from '@factory/logging/errors';
import { assertNever } from '@factory/utils/errors';

import type {
  MemoryCommandOptions,
  MemoryContentCommandOptions,
  MemoryEditCommandOptions,
  MemoryBaseCommandOptions,
  MemoryWriteCommandOptions,
} from '@/entrypoints/automation/types';
import {
  callerMemoryPath,
  describeEditConflictReason,
  describeTarget,
  editAutomationMemory,
  listAutomationMemory,
  readAutomationMemory,
  resolveAutomationMemoryTargetOnDisk,
  resolveExportedAutomationMemoryTarget,
  resolveRunAutomationMemoryTarget,
} from '@/services/automations/automationFileService';
import {
  AUTOMATION_RUN_ENV_AUTOMATION_ID,
  AUTOMATION_RUN_ENV_AUTOMATION_UUID,
} from '@/services/automations/constants';
import type {
  AutomationEditVocabulary,
  AutomationMemoryEditInput,
  AutomationMemoryEditOutcome,
  AutomationMemoryTarget,
} from '@/services/automations/types';
import { decodeUtf8 } from '@/services/space-sync/files';
import { exitWithCode } from '@/utils/exitWithCode';

// Exit codes a script branches on: a conflict is an answer (the current
// content comes with it, so the caller can redo its change), not a failure.
const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_CONFLICT = 2;

/**
 * The file argument as every command addresses it: the edit schema trims
 * the path, so a read or a report spelled from the raw argument must too,
 * or `read ' notes.md'` and `delete ' notes.md'` would name two files.
 */
function memoryFileArgument(memoryFile: string): string {
  return memoryFile.trim();
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printLines(lines: readonly string[]): void {
  process.stdout.write(`${lines.join('\n')}\n`);
}

function reasonOf(error: unknown): string {
  const reason =
    error instanceof MetaError ? error.metadata?.reason : undefined;
  return typeof reason === 'string' ? reason : 'error';
}

function printError(error: unknown, json: boolean | undefined): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(
    json
      ? `${JSON.stringify({ kind: 'error', reason: reasonOf(error), message })}\n`
      : `error: ${message}\n`
  );
}

async function runAndExit(
  options: MemoryCommandOptions,
  action: () => Promise<number>
): Promise<void> {
  let code: number;
  try {
    code = await action();
  } catch (error) {
    printError(error, options.json);
    code = EXIT_ERROR;
  }
  await exitWithCode(code);
}

// =============================================================================
// Inputs
// =============================================================================

/**
 * The automation the command works on: the argument, else the one the
 * process runs for (a script an automation run executes inherits the run's
 * environment from Execute). The directory Execute located for the run is
 * taken first, while it still is the run's: a run can execute outside its
 * scaffold's project, where the search from the working directory below
 * would not find it. Otherwise the scaffold the run guard ties to the run
 * from the working directory is the implicit target: by the run's uuid
 * when one is exported (a slug names whichever same-named automation is
 * nearest the working directory, which for a user-level run inside a
 * repository with a project-level twin is the wrong one, so an unqualified
 * edit would change the twin's memory), and among several scaffolds recording the
 * uuid (one copied with its state) only the one that records this run
 * session; when that leaves none or several, the guard exports no
 * directory either, and the implicit target is refused rather than taken
 * from the first copy; when nothing records the uuid, the run's automation
 * is not on this machine and a same-slug directory is not taken for it.
 * Without a uuid, only the slug's directory whose state records the run's
 * session is the run's; when none does, the implicit target is refused
 * rather than guessed.
 */
async function resolveTarget(
  automation: string | undefined
): Promise<AutomationMemoryTarget> {
  if (automation) return await resolveAutomationMemoryTargetOnDisk(automation);
  const exported = await resolveExportedAutomationMemoryTarget();
  if (exported) return exported;
  const slug = process.env[AUTOMATION_RUN_ENV_AUTOMATION_ID] || undefined;
  const uuid = process.env[AUTOMATION_RUN_ENV_AUTOMATION_UUID] || undefined;
  if (slug === undefined && uuid === undefined) {
    throw new MetaError(
      'Pass the automation slug or id, or run this from a script an automation run executes (FACTORY_AUTOMATION_ID is set there)',
      { reason: 'automation_unknown' }
    );
  }
  const tied = await resolveRunAutomationMemoryTarget();
  if (tied.kind === 'resolved') return tied.target;
  if (tied.kind === 'ambiguous') {
    throw new MetaError(
      `The run's automation (${uuid}) could not be told from a copy of it: ${tied.count} automation directories on this machine record its id in their memory/state.json, and none or several record this run session. Pass the automation to change explicitly.`,
      { reason: 'automation_mismatch' }
    );
  }
  if (uuid === undefined) {
    throw new MetaError(
      `The run's automation (${slug}) could not be told from a same-named automation on this machine: no ${slug} directory records this run session in its memory/state.json. Pass the automation to change explicitly.`,
      { reason: 'automation_mismatch' }
    );
  }
  // The guard searched every automation directory for one recording the
  // uuid and found none. A same-slug directory is another automation, or
  // one whose state cannot be read, and is not loaded to find out: loading
  // rewrites a scaffold's identity files, which the command may only do to
  // the one it was asked about.
  const sameSlug =
    slug === undefined
      ? ''
      : ` A ${slug} directory with the same slug is another automation, or one whose identity cannot be read, and is not taken for it.`;
  throw new MetaError(
    `The run's automation (${uuid}) is not on this machine: no automation directory records its id in its memory/state.json.${sameSlug} Pass the automation to change explicitly.`,
    { reason: 'automation_mismatch' }
  );
}

/**
 * Decode bytes as UTF-8 strictly: a lossy decode would turn a Latin-1 byte
 * into U+FFFD and report the write of corrupted text as a success.
 */
function decodeUtf8Input(bytes: Uint8Array, source: string): string {
  try {
    return decodeUtf8(bytes);
  } catch (error) {
    if (
      !(error instanceof MetaError) ||
      error.metadata?.reason !== 'invalid_utf8'
    ) {
      throw error;
    }
    throw new MetaError(
      `${source} is not valid UTF-8 text; nothing was changed. Convert it to UTF-8 (for example with iconv) and retry.`,
      { reason: 'invalid_input', cause: error }
    );
  }
}

function readUtf8File(filePath: string, flag: string): string {
  return decodeUtf8Input(fs.readFileSync(filePath), `${flag} ${filePath}`);
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new MetaError(
      'Nothing is piped to stdin; pipe the text or pass --content / --content-file',
      { reason: 'missing_input' }
    );
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return decodeUtf8Input(Buffer.concat(chunks), 'The text piped to stdin');
}

/** Exactly one of a literal, a file, or stdin, named for the error message. */
async function readTextChoice(
  choices: {
    literal: { flag: string; value: string | undefined };
    file: { flag: string; value: string | undefined };
    stdin?: { flag: string; value: boolean | undefined };
  },
  purpose: string
): Promise<string> {
  const given = [
    choices.literal.value !== undefined ? choices.literal.flag : undefined,
    choices.file.value !== undefined ? choices.file.flag : undefined,
    choices.stdin?.value ? choices.stdin.flag : undefined,
  ].filter((flag): flag is string => flag !== undefined);
  const flags = [
    choices.literal.flag,
    choices.file.flag,
    ...(choices.stdin ? [choices.stdin.flag] : []),
  ].join(', ');
  if (given.length !== 1) {
    throw new MetaError(
      given.length === 0
        ? `Pass ${purpose} with one of ${flags}`
        : `Pass ${purpose} with only one of ${flags} (got ${given.join(' and ')})`,
      { reason: 'invalid_input' }
    );
  }
  if (choices.literal.value !== undefined) return choices.literal.value;
  if (choices.file.value !== undefined) {
    return readUtf8File(choices.file.value, choices.file.flag);
  }
  return await readStdin();
}

async function readContent(
  options: MemoryContentCommandOptions
): Promise<string> {
  return await readTextChoice(
    {
      literal: { flag: '--content', value: options.content },
      file: { flag: '--content-file', value: options.contentFile },
      stdin: { flag: '--stdin', value: options.stdin },
    },
    'the text'
  );
}

// =============================================================================
// Output
// =============================================================================

/** The edit's parts as the command's arguments name them. */
const COMMAND_EDIT_WORDS: AutomationEditVocabulary = {
  oldText: 'the old text',
  replaceEveryOccurrence: 'pass --all',
  writeBase: 'a base (--base-file or --base-sha256)',
  replaceOperation: 'edit',
  rewriteLargeFile: 'pass --rewrite-large-file',
};

/**
 * Print one edit's outcome and return the exit code. JSON goes to stdout in
 * every case; in text mode a conflict goes to stderr, since its current
 * content is for the person redoing the change, not for a pipe.
 */
function reportEditOutcome(
  target: AutomationMemoryTarget,
  memoryFile: string,
  outcome: AutomationMemoryEditOutcome,
  json: boolean | undefined
): number {
  const file = callerMemoryPath(memoryFile);
  switch (outcome.kind) {
    case 'applied': {
      if (json) {
        printJson({
          kind: 'applied',
          path: outcome.path,
          ...(outcome.file === undefined
            ? {}
            : { sha256: outcome.file.sha256 }),
          deleted: outcome.file === undefined,
          warnings: outcome.warnings,
        });
        return EXIT_OK;
      }
      const lines = [
        outcome.file === undefined
          ? `Deleted ${file} of ${describeTarget(target)}.`
          : `Wrote ${file} of ${describeTarget(target)}; sha256 ${outcome.file.sha256}.`,
      ];
      for (const warning of outcome.warnings) {
        lines.push(`Warning: ${warning}`);
      }
      printLines(lines);
      return EXIT_OK;
    }
    case 'unchanged':
      if (json) {
        printJson({ kind: 'unchanged', path: outcome.path });
      } else {
        printLines([`${file} already matches; nothing changed.`]);
      }
      return EXIT_OK;
    case 'conflict': {
      if (json) {
        printJson({
          kind: 'conflict',
          path: outcome.path,
          reason: outcome.reason,
          ...(outcome.matches === undefined
            ? {}
            : { matches: outcome.matches }),
          ...(outcome.file === undefined
            ? {}
            : { current: outcome.file.content, sha256: outcome.file.sha256 }),
        });
        return EXIT_CONFLICT;
      }
      const lines = [
        `Not applied: ${file} of ${describeTarget(target)}: ${describeEditConflictReason(outcome.reason, outcome, COMMAND_EDIT_WORDS)}.`,
      ];
      if (outcome.file === undefined) {
        // A binary file has no printable current text; it is there.
        if (outcome.reason !== 'binary_file') {
          lines.push('The file does not exist.');
        }
      } else {
        lines.push(
          `Current content (sha256 ${outcome.file.sha256}):`,
          outcome.file.content
        );
      }
      process.stderr.write(`${lines.join('\n')}\n`);
      return EXIT_CONFLICT;
    }
    default:
      return assertNever(outcome);
  }
}

// =============================================================================
// Edits
// =============================================================================

type EditSpec = Pick<
  AutomationMemoryEditInput,
  | 'operation'
  | 'oldText'
  | 'newText'
  | 'replaceAll'
  | 'content'
  | 'baseSha256'
  | 'rewriteLargeFile'
>;

async function applyEdit(
  memoryFile: string,
  automation: string | undefined,
  options: MemoryCommandOptions,
  edit: () => Promise<EditSpec>
): Promise<number> {
  const file = memoryFileArgument(memoryFile);
  const target = await resolveTarget(automation);
  const spec = await edit();
  const outcome = await editAutomationMemory({ ...spec, path: file, target });
  return reportEditOutcome(target, file, outcome, options.json);
}

export async function runEdit(
  memoryFile: string,
  automation: string | undefined,
  options: MemoryEditCommandOptions
): Promise<void> {
  await runAndExit(options, async () =>
    applyEdit(memoryFile, automation, options, async () => ({
      operation: 'replace',
      oldText: await readTextChoice(
        {
          literal: { flag: '--old', value: options.old },
          file: { flag: '--old-file', value: options.oldFile },
        },
        'the text to replace'
      ),
      newText: await readTextChoice(
        {
          literal: { flag: '--new', value: options.new },
          file: { flag: '--new-file', value: options.newFile },
        },
        'the replacement text'
      ),
      ...(options.all ? { replaceAll: true } : {}),
    }))
  );
}

/**
 * The base a write or a delete names: the sha256 of the text in
 * `--base-file`, computed as the store computes a file's (its UTF-8 bytes),
 * or the digest given as `--base-sha256`. Without either a write carries no
 * base, which the engine accepts only for a file that does not exist yet; a
 * write to an existing file is then refused with the current content, the
 * answer a caller that never read the file needs.
 */
function readWriteBase(options: MemoryBaseCommandOptions): string | undefined {
  if (options.baseFile !== undefined && options.baseSha256 !== undefined) {
    throw new MetaError(
      'Pass either --base-file <file> (the text the content was edited from) or --base-sha256 <hex> (its sha256), not both',
      { reason: 'invalid_input' }
    );
  }
  if (options.baseFile !== undefined) {
    return createHash('sha256')
      .update(readUtf8File(options.baseFile, '--base-file'), 'utf8')
      .digest('hex');
  }
  return options.baseSha256;
}

export async function runWrite(
  memoryFile: string,
  automation: string | undefined,
  options: MemoryWriteCommandOptions
): Promise<void> {
  await runAndExit(options, async () =>
    applyEdit(memoryFile, automation, options, async () => {
      const baseSha256 = readWriteBase(options);
      return {
        operation: 'write',
        content: await readContent(options),
        ...(baseSha256 === undefined ? {} : { baseSha256 }),
        ...(options.rewriteLargeFile ? { rewriteLargeFile: true } : {}),
      };
    })
  );
}

export async function runAppend(
  memoryFile: string,
  automation: string | undefined,
  options: MemoryContentCommandOptions
): Promise<void> {
  await runAndExit(options, async () =>
    applyEdit(memoryFile, automation, options, async () => ({
      operation: 'append',
      content: await readContent(options),
    }))
  );
}

/**
 * A delete removes only the version of the file that was read, so it always
 * names one; a caller that never read the file has nothing to delete from.
 */
function readDeleteBase(options: MemoryBaseCommandOptions): string {
  const baseSha256 = readWriteBase(options);
  if (baseSha256 === undefined) {
    throw new MetaError(
      'Pass --base-file <file> (the text the file had when it was read) or --base-sha256 <hex> (its sha256, as read --json printed it): a delete removes only the version of the file that was read',
      { reason: 'invalid_input' }
    );
  }
  return baseSha256;
}

export async function runDelete(
  memoryFile: string,
  automation: string | undefined,
  options: MemoryBaseCommandOptions
): Promise<void> {
  await runAndExit(options, async () =>
    applyEdit(memoryFile, automation, options, async () => ({
      operation: 'delete',
      baseSha256: readDeleteBase(options),
    }))
  );
}

// =============================================================================
// Reads
// =============================================================================

export async function runList(
  automation: string | undefined,
  options: MemoryCommandOptions
): Promise<void> {
  await runAndExit(options, async () => {
    const target = await resolveTarget(automation);
    const listing = await listAutomationMemory(target);
    if (options.json) {
      printJson({
        automationId: target.automationId,
        name: target.name,
        source: target.kind === 'cloud' ? 'cloud' : 'local',
        ...(target.automationPath === undefined
          ? {}
          : { automationPath: target.automationPath }),
        files: listing.files,
        warnings: listing.warnings,
      });
      return EXIT_OK;
    }
    const lines: string[] = [];
    if (listing.files.length === 0) {
      lines.push(
        `${describeTarget(target)} has no memory files; ${AUTOMATION_MEMORY_DIR}/ is empty or missing.`
      );
    } else {
      // A target resolved from this machine's disk is local or hosted on a
      // Factory Environment (descriptorToMemoryTarget); a computer-hosted
      // one is reached through the backend, never from here.
      lines.push(
        target.kind === 'local'
          ? `Memory files of ${describeTarget(target)} in ${target.automationPath}:`
          : `Memory files of ${describeTarget(target)} in the cloud copy (the automation runs on a Factory Environment):`
      );
      for (const file of listing.files) {
        const modified =
          file.modifiedAt === undefined ? '' : `  modified ${file.modifiedAt}`;
        const access = file.access === 'read_only' ? ' (read-only)' : '';
        const synced = file.contentSynced ? '' : ' (name and size only)';
        lines.push(
          `- ${callerMemoryPath(file.path)}  ${file.sizeBytes} B${modified}${access}${synced}`
        );
      }
    }
    for (const warning of listing.warnings) {
      lines.push(`Warning: ${warning}`);
    }
    printLines(lines);
    return EXIT_OK;
  });
}

export async function runRead(
  memoryFile: string,
  automation: string | undefined,
  options: MemoryCommandOptions
): Promise<void> {
  await runAndExit(options, async () => {
    const file = memoryFileArgument(memoryFile);
    const target = await resolveTarget(automation);
    const read = await readAutomationMemory(target, file);
    if (read === undefined) {
      throw new MetaError(
        `No memory file at ${callerMemoryPath(file)} for ${describeTarget(target)}`,
        { reason: 'not_found' }
      );
    }
    if (options.json) {
      printJson({
        path: read.path,
        content: read.content,
        sha256: read.sha256,
        sizeBytes: read.sizeBytes,
        access: read.access,
      });
    } else {
      // Raw, so `$(droid automation memory read notes.md)` is the file.
      process.stdout.write(read.content);
    }
    return EXIT_OK;
  });
}
