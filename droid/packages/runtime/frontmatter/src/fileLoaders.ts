/**
 * Node-only frontmatter file loading utilities.
 *
 * Pure parsing functions (parseFrontmatter, parseDroidFrontmatter, etc.) live
 * in @factory/utils/frontmatter for browser-safe access.
 */
import * as fs from 'fs';
import { createHash } from 'node:crypto';
import * as path from 'path';

import {
  type CommandSource,
  type CustomCommand,
  CustomDroid,
  DroidMetadata,
  type OutputStyleId,
  type OutputStyleSettings,
  type OutputStyleSource,
  Skill,
  SkillMetadata,
} from '@factory/common/settings';
import {
  DroidLocation,
  SkillLocation,
} from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode, isMissingPathError } from '@factory/utils/errors';
import {
  parseDroidFrontmatter,
  parseFrontmatter,
  parseOutputStyleContent,
  parseSkillFrontmatter,
  validateSkillDefinition,
} from '@factory/utils/frontmatter';
import { mapClaudeCodeTools } from '@factory/utils/skills';

// =============================================================================
// File System Helpers
// =============================================================================

export async function directoryExists(dirPath: string): Promise<boolean> {
  try {
    const stats = await fs.promises.stat(dirPath);
    return stats.isDirectory();
  } catch (err) {
    if (!isMissingPathError(err)) {
      logWarn('Failed to check directory existence', { cause: err });
    }
    return false;
  }
}

/**
 * Whether a regular file exists at `filePath`. A failure other than absence is
 * logged here and its error code returned, so a caller checking the parent
 * path next need not report that code again.
 */
export async function checkFileExists(
  filePath: string
): Promise<boolean | { errorCode: string | undefined }> {
  try {
    const stats = await fs.promises.stat(filePath);
    return stats.isFile();
  } catch (err) {
    if (isMissingPathError(err)) return false;
    logWarn('Failed to check file existence', { cause: err });
    return { errorCode: getErrorCode(err) };
  }
}

export async function fileExists(filePath: string): Promise<boolean> {
  return (await checkFileExists(filePath)) === true;
}

/**
 * Safely convert unknown value to string.
 */
function asString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  return undefined;
}

function outputStyleStem(filePath: string): string {
  return path.basename(filePath, path.extname(filePath));
}

function canonicalizeOutputStyleRoot(settingsRoot: string): string {
  const resolved = path.resolve(settingsRoot);
  try {
    return fs.realpathSync(resolved);
  } catch (error) {
    if (!isMissingPathError(error)) {
      logWarn('Failed to canonicalize output style root', {
        errnoCode: getErrorCode(error) ?? 'unknown',
      });
    }
    return resolved;
  }
}

/** Creates a repository-specific identity for a local output-style file. */
export function createFileOutputStyleId(
  settingsRoot: string,
  filePath: string
): OutputStyleId {
  const rootHash = createHash('sha256')
    .update(canonicalizeOutputStyleRoot(settingsRoot))
    .digest('hex');
  return `file:${rootHash}/${encodeURIComponent(outputStyleStem(filePath))}`;
}

/** Creates a stable identity for an output style supplied by a plugin. */
export function createPluginOutputStyleId(
  pluginId: string,
  filePath: string
): OutputStyleId {
  return `plugin:${encodeURIComponent(pluginId)}/${encodeURIComponent(outputStyleStem(filePath))}`;
}

// =============================================================================
// File Loading
// =============================================================================

interface ParsedFileEntry<T> {
  mtimeMs: number;
  content: string;
  value: T;
}

// Bounds each memo in long-lived processes that visit many worktrees or
// plugin versions; a load pass larger than this re-parses as before.
const MAX_PARSED_FILES = 256;

const parsedDroidFiles = new Map<string, ParsedFileEntry<CustomDroid>>();
const parsedSkillFiles = new Map<string, ParsedFileEntry<Skill>>();

/**
 * Reads a file on every call and reuses the earlier parse only while both its
 * bytes and its mtime are unchanged: stat identity alone cannot prove the
 * bytes are the ones parsed, and the mtime is part of the parsed value
 * (`lastModified`). A parse that throws stores nothing, so the next call
 * retries. The oldest entry is evicted once the memo exceeds its cap.
 */
async function parseFileOnce<T>(
  entries: Map<string, ParsedFileEntry<T>>,
  filePath: string,
  stats: fs.Stats,
  parse: (content: string) => T
): Promise<T> {
  const key = path.resolve(filePath);
  const content = await fs.promises.readFile(filePath, 'utf-8');
  const entry = entries.get(key);
  if (entry && entry.mtimeMs === stats.mtimeMs && entry.content === content) {
    return entry.value;
  }
  const value = parse(content);
  entries.delete(key);
  entries.set(key, { mtimeMs: stats.mtimeMs, content, value });
  if (entries.size > MAX_PARSED_FILES) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
  return value;
}

function droidFromContent(
  content: string,
  location: DroidLocation,
  filePath: string,
  lastModified: number
): CustomDroid {
  const { metadata: rawMetadata, body } = parseFrontmatter(content, {
    dedupeKey: filePath,
  });
  const { frontmatter } = parseDroidFrontmatter(content, {
    dedupeKey: filePath,
  });

  const metadata: DroidMetadata = {
    name: frontmatter.name || path.basename(filePath, '.md'),
    description: frontmatter.description,
    model: frontmatter.model as DroidMetadata['model'],
    reasoningEffort:
      frontmatter.reasoningEffort as DroidMetadata['reasoningEffort'],
    tools: frontmatter.tools as DroidMetadata['tools'],
    mcpServers: frontmatter.mcpServers,
    // Extra fields from raw metadata (not in schema but used by FactorySettingsFolder)
    createdAt: asString(rawMetadata.createdAt),
    updatedAt: asString(rawMetadata.updatedAt),
    version: asString(rawMetadata.version),
  };

  return {
    metadata,
    systemPrompt: body.trim(),
    location,
    filePath,
    lastModified,
    validationResult: { valid: true, errors: [], warnings: [] },
  };
}

/**
 * Load a droid from a markdown file.
 *
 * The top-level object is the caller's to mutate (plugin loading rewrites
 * `systemPrompt` and `pluginId`); `metadata` and `validationResult` are shared
 * with every other load of the same unchanged file.
 */
export async function loadDroidFile(
  filePath: string,
  location: DroidLocation
): Promise<CustomDroid | null> {
  try {
    const stats = await fs.promises.stat(filePath);
    const droid = await parseFileOnce(
      parsedDroidFiles,
      filePath,
      stats,
      (content) => droidFromContent(content, location, filePath, stats.mtimeMs)
    );
    return { ...droid, location, filePath };
  } catch (err) {
    logWarn('Failed to load droid file', { cause: err });
    return null;
  }
}

interface LoadOutputStyleFileOptions {
  filePath: string;
  id: OutputStyleId;
  source: OutputStyleSource;
  transformBody?: (body: string) => string;
}

/** Loads one output-style Markdown file without throwing on file errors. */
export async function loadOutputStyleFile({
  filePath,
  id,
  source,
  transformBody,
}: LoadOutputStyleFileOptions): Promise<OutputStyleSettings> {
  const fallbackName = outputStyleStem(filePath) || path.basename(filePath);
  try {
    const stats = await fs.promises.lstat(filePath);
    if (!stats.isFile()) {
      throw new MetaError('Output style path is not a regular file');
    }
    const content = await fs.promises.readFile(filePath, 'utf-8');
    return parseOutputStyleContent({
      content,
      fallbackName,
      id,
      filePath,
      source,
      transformBody,
    });
  } catch (error) {
    logWarn('Failed to load output style file', { cause: error });
    return {
      definitions: [],
      issues: [
        {
          id,
          name: fallbackName,
          code: 'read-error',
          message: 'Output style file could not be read.',
          filePath,
          source,
        },
      ],
    };
  }
}

/**
 * Map allowed-tools values to Droid tool names.
 * Applies Claude Code tool name mapping (e.g. Bash -> Execute) to array values.
 * Strings are passed through as-is since they may be space-delimited (agentskills.io format).
 */
function mapAllowedTools(
  allowedTools: string | string[] | undefined
): string | string[] | undefined {
  if (!allowedTools) return undefined;
  if (Array.isArray(allowedTools)) return mapClaudeCodeTools(allowedTools);
  return allowedTools;
}

/**
 * Build a Skill object from raw SKILL.md content.
 */
export function loadSkillFromContent(
  content: string,
  location: SkillLocation,
  filePath: string,
  lastModified: number
): Skill {
  const { frontmatter, systemPrompt, issues } = parseSkillFrontmatter(content, {
    dedupeKey: filePath,
    location,
  });

  const metadata: SkillMetadata = {
    name: frontmatter.name,
    description: frontmatter.description,
    license: frontmatter.license,
    compatibility: frontmatter.compatibility,
    metadata: frontmatter.metadata,
    tools: mapAllowedTools(frontmatter['allowed-tools']) ?? frontmatter.tools,
    enabled: frontmatter.enabled,
    userInvocable: frontmatter['user-invocable'],
    disableModelInvocation: frontmatter['disable-model-invocation'],
    version: frontmatter.version,
  };

  return {
    metadata,
    systemPrompt,
    location,
    filePath,
    lastModified,
    validationResult: validateSkillDefinition({
      metadata,
      systemPrompt,
      frontmatterIssues: issues,
    }),
  };
}

/**
 * Load a skill from a SKILL.md file.
 *
 * The top-level object is the caller's to mutate (plugin loading rewrites
 * `systemPrompt`); `metadata` and `validationResult` are shared with every
 * other load of the same unchanged file.
 */
export async function loadSkillFile(
  filePath: string,
  location: SkillLocation
): Promise<Skill | null> {
  try {
    const exists = await fileExists(filePath);
    if (!exists) return null;

    const stats = await fs.promises.stat(filePath);
    const skill = await parseFileOnce(
      parsedSkillFiles,
      filePath,
      stats,
      (content) =>
        loadSkillFromContent(content, location, filePath, stats.mtimeMs)
    );
    return { ...skill, location, filePath };
  } catch (err) {
    logWarn('Failed to load skill file', { cause: err });
    return null;
  }
}

// =============================================================================
// Command File Loading
// =============================================================================

function normalizeCommandName(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, '');
  return base
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, '-')
    .replace(/--+/g, '-');
}

function getFirstNonEmptyLine(text: string): string | null {
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#!')) return trimmed;
  }
  return null;
}

/**
 * Load a command from a markdown or shebang file.
 */
export async function loadCommandFile(
  filePath: string,
  source: CommandSource
): Promise<CustomCommand | null> {
  try {
    const content = await fs.promises.readFile(filePath, 'utf-8');
    const firstLine = content.split(/\r?\n/, 1)[0] || '';
    const fileName = path.basename(filePath);

    const isShebang = firstLine.startsWith('#!');
    const isMarkdown = fileName.toLowerCase().endsWith('.md');

    if (!isMarkdown && !isShebang) return null;

    const { metadata, body: systemPrompt } = parseFrontmatter(content, {
      dedupeKey: filePath,
    });
    const name = normalizeCommandName(fileName);
    const description =
      asString(metadata.description) ||
      getFirstNonEmptyLine(systemPrompt) ||
      name;
    const argumentHint = asString(metadata['argument-hint']);

    return {
      name,
      description,
      argumentHint,
      source,
      filePath,
      isExecutable: isShebang,
    };
  } catch (error) {
    logWarn('Failed to load command file', { path: filePath, error });
    return null;
  }
}
