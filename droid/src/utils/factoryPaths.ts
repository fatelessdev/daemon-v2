import * as fs from 'fs';
import * as path from 'path';

import {
  AGENTS_MD_FILE_NAMES,
  DESIGN_MD_FILE_NAMES,
} from '@factory/droid-core/core/constants';
import { logWarn } from '@factory/logging';
import { getFactoryEvidenceDir } from '@factory/runtime/cli/home';
import {
  findNearestProjectFactoryDir as sharedFindNearestProjectFactoryDir,
  findProjectFactoryWithinGit as sharedFindProjectFactoryWithinGit,
  getUserFactoryDir as sharedGetUserFactoryDir,
  resolveSpecSaveDirectory as sharedResolveSpecSaveDirectory,
} from '@factory/runtime/spec-paths';

import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import {
  getGuidelineDirectoryScope,
  getGuidelineSearchDirs,
  normalizeGuidelinePath,
  readGuidelineFile,
} from '@/utils/agentsMdGuidelines';
import { GuidelineReadStatus } from '@/utils/enums';
import type {
  GuidelineFile,
  GuidelineScan,
  GuidelineSearchOptions,
  SkippedGuideline,
} from '@/utils/types';

/** Sanitize a name into a filesystem-safe slug */
function sanitizeSlug(name: string): string {
  const base = name.toLowerCase().replace(/\.[a-z0-9]+$/, '');
  return (
    base
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/--+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'spec'
  );
}

/** Derive a slug from the first line of content */
function deriveSlugFromContent(content: string): string {
  const firstLine =
    content.split(/\r?\n/).find((l) => l.trim().length > 0) || 'spec';
  // Strip leading markdown heading markers
  const normalized = firstLine.replace(/^\s*#+\s*/, '');
  return normalized;
}

/** Ensure a file path doesn't collide with existing files by appending -N suffix */
async function ensureNoCollision(filePath: string): Promise<string> {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath, '.md');
  let candidate = filePath;
  let counter = 1;
  const MAX_ATTEMPTS = 100;

  // Verify directory exists and is accessible before checking for collisions
  try {
    await fs.promises.access(dir, fs.constants.W_OK);
  } catch {
    // Directory doesn't exist or isn't writable - return original path
    // Caller is responsible for creating directory if needed
    return filePath;
  }

  while (counter <= MAX_ATTEMPTS) {
    try {
      await fs.promises.access(candidate);
      candidate = path.join(dir, `${base}-${counter}.md`);
      counter += 1;
    } catch {
      return candidate;
    }
  }

  // Safety fallback: if we somehow exhaust MAX_ATTEMPTS, append timestamp
  const timestamp = Date.now();
  return path.join(dir, `${base}-${timestamp}.md`);
}

/** Returns the user-level ~/.factory directory path for a given home (defaults to getFactoryHome()). */
export function getUserFactoryDir(homeDir?: string): string {
  return sharedGetUserFactoryDir(homeDir);
}

/**
 * Where a workstream session saves its outcome evidence, named by session so
 * embeds from different sessions never point at the same file.
 */
export function getSessionEvidenceDir(sessionId: string): string {
  return path.join(getFactoryEvidenceDir(), sessionId);
}

export function findProjectFactoryWithinGit(startPath?: string): {
  factoryDir: string | null;
  gitRootDir: string | null;
} {
  return sharedFindProjectFactoryWithinGit(startPath);
}

export function findNearestProjectFactoryDir(
  startPath?: string
): string | null {
  return sharedFindNearestProjectFactoryDir(startPath);
}

export function resolveSpecSaveDirectory(
  dirSetting: string,
  cwd = getAgentWorkingDirectory()
): string {
  return sharedResolveSpecSaveDirectory(dirSetting, cwd);
}

/**
 * Calculate the final spec file path that will be used, including collision detection.
 * This ensures the preview path matches what will actually be saved.
 */
export async function calculateSpecFilePath(
  specSaveDirSetting: string,
  title: string | undefined,
  planContent: string,
  cwd = getAgentWorkingDirectory()
): Promise<string> {
  const resolvedDir = resolveSpecSaveDirectory(specSaveDirSetting, cwd);

  // Determine filename
  const titleOrContent =
    title?.trim() || (planContent ? deriveSlugFromContent(planContent) : '');
  const slug = titleOrContent ? sanitizeSlug(titleOrContent) : 'spec';
  const datePrefix = new Date().toISOString().slice(0, 10);
  const initialPath = path.join(resolvedDir, `${datePrefix}-${slug}.md`);

  // Check for collisions and return the actual path that will be used
  return ensureNoCollision(initialPath);
}

/**
 * Save a spec plan to an already-calculated target path.
 *
 * Callers that must policy-check the effective target immediately before the
 * write should calculate/check the path first, then call this helper so the
 * write cannot recalculate a different slug/path.
 */
export async function saveSpecFileAtPath(
  plan: string,
  filePath: string
): Promise<string> {
  const normalizedPath = path.normalize(filePath);
  await fs.promises.mkdir(path.dirname(normalizedPath), { recursive: true });
  await fs.promises.writeFile(normalizedPath, plan, 'utf-8');
  return normalizedPath;
}

/**
 * Save a spec plan to disk, creating the directory if needed.
 * Returns the absolute path of the saved file.
 */
export async function saveSpecFile(
  plan: string,
  title?: string
): Promise<string> {
  // Dynamic import to avoid circular dependency (factoryPaths → SettingsService → ... → factoryPaths)
  const { getSettingsService } = await import('@/services/SettingsService');
  const specDirSetting = getSettingsService().getSpecSaveDir();
  const filePath = await calculateSpecFilePath(specDirSetting, title, plan);
  return saveSpecFileAtPath(plan, filePath);
}

/**
 * Whether a guideline was reached without any symlink, in the file or its
 * directories. Config sync capture refuses symlinked paths, so it can only
 * publish these.
 */
export function isDirectGuidelinePath<T extends readonly string[]>(
  guideline: GuidelineFile<T>
): boolean {
  return path.resolve(guideline.filePath) === guideline.realPath;
}

/**
 * Keeps one entry per file. In-repo links (`CLAUDE.md -> AGENTS.md`) and one
 * rules file linked into several personal dirs would otherwise load the same
 * content once per link. The entry sits where the file was first found but
 * prefers the path that involves no symlink, because config sync can only
 * capture that path and the model should see the file's own name.
 */
function dedupeGuidelinesByRealPath<T extends readonly string[]>(
  guidelines: GuidelineFile<T>[]
): GuidelineFile<T>[] {
  const byIdentity = new Map<string, GuidelineFile<T>>();
  for (const guideline of guidelines) {
    // On case-insensitive filesystems `CLAUDE.md -> agents.md` and
    // `AGENTS.md` are one file; the identity uses the on-disk casing.
    const identity = normalizeGuidelinePath(guideline.realPath);
    const kept = byIdentity.get(identity);
    if (
      kept === undefined ||
      (!isDirectGuidelinePath(kept) && isDirectGuidelinePath(guideline))
    ) {
      // Replacing an existing key keeps its original insertion position.
      byIdentity.set(identity, guideline);
    }
  }
  return [...byIdentity.values()];
}

function getDirectoryEntryIdentity(filePath: string): string {
  try {
    const { dev, ino } = fs.lstatSync(filePath);
    return `${dev}:${ino}`;
  } catch {
    return filePath;
  }
}

async function scanGuidelinesOfType<T extends readonly string[]>(
  fileNames: T,
  options: GuidelineSearchOptions,
  logLabel: string
): Promise<GuidelineScan<T>> {
  try {
    const realpaths = new Map<string, string>();
    const scopes = getGuidelineSearchDirs(options).flatMap((searchDir) => {
      const scope = getGuidelineDirectoryScope(searchDir, realpaths);
      return scope ? [scope] : [];
    });

    const readPromises = scopes.map(
      async (scope): Promise<GuidelineScan<T>> => {
        const { dir: dirPath, isPersonal } = scope;
        const guidelines: GuidelineFile<T>[] = [];
        // Keyed by the candidate's own directory entry (lstat, not followed):
        // on a case-insensitive volume every casing variant is one refused
        // entry, while on a case-sensitive one `AGENTS.md` and `agents.md`
        // stay distinct even if one of them loads.
        const skippedByEntry = new Map<string, SkippedGuideline<T>>();
        const loadedByBasename = new Map<string, GuidelineFile<T>>();

        for (const fileName of fileNames) {
          const candidate = path.join(dirPath, fileName);
          const normalizedBasename = fileName.toLowerCase();
          const loadedVariant = loadedByBasename.get(normalizedBasename);

          if (loadedVariant && isDirectGuidelinePath(loadedVariant)) {
            continue;
          }

          const read = await readGuidelineFile(candidate, scope);
          if (read.status === GuidelineReadStatus.Missing) continue;
          if (loadedVariant) {
            // One file per name. A casing variant still loads when the one
            // already loaded is a symlink to it (`AGENTS.md -> agents.md`),
            // so the dedupe below can keep the regular path config sync
            // publishes.
            if (
              read.status !== GuidelineReadStatus.Loaded ||
              normalizeGuidelinePath(read.realPath) !==
                normalizeGuidelinePath(loadedVariant.realPath)
            ) {
              continue;
            }
          }
          if (read.status === GuidelineReadStatus.Skipped) {
            const entry = getDirectoryEntryIdentity(candidate);
            if (!skippedByEntry.has(entry)) {
              skippedByEntry.set(entry, {
                filePath: candidate,
                fileName,
                isPersonal,
                reason: read.reason,
              });
            }
            continue;
          }
          const guideline: GuidelineFile<T> = {
            filePath: candidate,
            realPath: read.realPath,
            fileName,
            content: read.content,
            isPersonal,
          };
          loadedByBasename.set(normalizedBasename, guideline);
          guidelines.push(guideline);
        }
        return { guidelines, skipped: [...skippedByEntry.values()] };
      }
    );

    const allResults = await Promise.all(readPromises);
    return {
      guidelines: dedupeGuidelinesByRealPath(
        allResults.flatMap((result) => result.guidelines)
      ),
      skipped: allResults.flatMap((result) => result.skipped),
    };
  } catch (error) {
    logWarn('[factoryPaths] Failed to locate all guidelines', {
      name: logLabel,
      error,
      ...(options.startPath ? { cwd: options.startPath } : {}),
      ...(options.homeDir ? { targetPath: options.homeDir } : {}),
    });
    return { guidelines: [], skipped: [] };
  }
}

/** Loaded AGENTS.md files plus candidates that exist but were not loaded. */
export async function scanAgentsMdGuidelines(
  options: GuidelineSearchOptions = {}
): Promise<GuidelineScan<typeof AGENTS_MD_FILE_NAMES>> {
  return scanGuidelinesOfType(AGENTS_MD_FILE_NAMES, options, 'Agents.md');
}

/** Loaded design.md files plus candidates that exist but were not loaded. */
export async function scanDesignMdGuidelines(
  options: GuidelineSearchOptions = {}
): Promise<GuidelineScan<typeof DESIGN_MD_FILE_NAMES>> {
  return scanGuidelinesOfType(DESIGN_MD_FILE_NAMES, options, 'design.md');
}

export async function findAllAgentsMdGuidelines(
  options: GuidelineSearchOptions = {}
): Promise<GuidelineFile<typeof AGENTS_MD_FILE_NAMES>[]> {
  return (await scanAgentsMdGuidelines(options)).guidelines;
}
