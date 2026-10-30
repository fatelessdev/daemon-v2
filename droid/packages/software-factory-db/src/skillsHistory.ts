/**
 * Retained versions of a workstream's template-authored files on the machine
 * that runs it.
 *
 * An execution-template workstream keeps its skills in published portable
 * content, and the backend retains the superseded template-authored files on
 * every publish that changes them. A workstream the daemon runs directly has
 * no publish step: a regeneration or a hand edit rewrites `skills/` in place,
 * and until now the previous text was simply gone. This module gives that
 * population the same revert target, as plain directories a human can `diff`
 * against the live skills and restore from.
 *
 * Layout inside the workstream directory:
 *
 *   skills-history/<version>/manifest.json
 *   skills-history/<version>/skills/...
 *   skills-history/<version>/scripts/...
 *
 * `<version>` is the retention timestamp, so directory order is history order.
 */

import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';

import { SOFTWARE_FACTORY_CONTENT_HISTORY_DEPTH } from '@factory/common/api/software-factory';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { SKILLS_HISTORY_DIR, SKILLS_HISTORY_MANIFEST_FILE } from './constants';
import {
  TEMPLATE_AUTHORED_DIRECTORIES,
  collectTemplateAuthoredContent,
  replaceContentDirectories,
} from './content';
import { SkillsHistoryReason } from './enums';

import type {
  RestoreWorkstreamSkillsOptions,
  RestoreWorkstreamSkillsResult,
  RetainWorkstreamSkillsOptions,
  RetainWorkstreamSkillsResult,
  SkillsHistoryEntry,
  SkillsHistoryFile,
} from './types';
import type { SoftwareFactoryWorkstreamContentFile } from '@factory/common/api/software-factory';

const VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-\d+)?$/;

function isSkillsHistoryReason(value: string): value is SkillsHistoryReason {
  return Object.values(SkillsHistoryReason).some((reason) => reason === value);
}

function isErrorWithCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function getSkillsHistoryDir(workstreamDir: string): string {
  return path.join(workstreamDir, SKILLS_HISTORY_DIR);
}

function toHistoryFiles(
  files: SoftwareFactoryWorkstreamContentFile[]
): SkillsHistoryFile[] {
  return files.map((file) => ({
    path: file.path,
    sizeBytes: file.sizeBytes,
    fingerprint: file.fingerprint,
    executable: file.executable,
  }));
}

/**
 * Same inputs as the backend's snapshot digest, so a retained version and a
 * live directory that hold the same bytes always compare equal regardless of
 * which side computed it.
 */
function getSkillsDigest(
  files: SoftwareFactoryWorkstreamContentFile[]
): string {
  const manifest = files
    .map((file) => [
      file.path,
      file.fingerprint,
      file.sizeBytes,
      file.encoding,
      file.executable,
    ])
    .sort(([leftPath], [rightPath]) =>
      String(leftPath).localeCompare(String(rightPath))
    );
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(manifest))
    .digest('hex');
}

function formatVersion(now: Date): string {
  return now.toISOString().replace(/[:.]/g, '-');
}

function readManifest(
  raw: string,
  version: string,
  directory: string
): SkillsHistoryEntry | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    logWarn('Retained skills manifest is not valid JSON', { cause: error });
    return undefined;
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    !('retainedAt' in parsed) ||
    typeof parsed.retainedAt !== 'string' ||
    !('reason' in parsed) ||
    typeof parsed.reason !== 'string' ||
    !isSkillsHistoryReason(parsed.reason) ||
    !('digest' in parsed) ||
    typeof parsed.digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(parsed.digest) ||
    !('files' in parsed) ||
    !Array.isArray(parsed.files)
  ) {
    return undefined;
  }
  const files: SkillsHistoryFile[] = [];
  for (const file of parsed.files) {
    if (
      file === null ||
      typeof file !== 'object' ||
      !('path' in file) ||
      typeof file.path !== 'string' ||
      !('sizeBytes' in file) ||
      typeof file.sizeBytes !== 'number' ||
      !('fingerprint' in file) ||
      typeof file.fingerprint !== 'string' ||
      !('executable' in file) ||
      typeof file.executable !== 'boolean'
    ) {
      return undefined;
    }
    files.push({
      path: file.path,
      sizeBytes: file.sizeBytes,
      fingerprint: file.fingerprint,
      executable: file.executable,
    });
  }
  const skillsTemplateVersion =
    'skillsTemplateVersion' in parsed &&
    typeof parsed.skillsTemplateVersion === 'number' &&
    Number.isInteger(parsed.skillsTemplateVersion)
      ? parsed.skillsTemplateVersion
      : undefined;
  return {
    version,
    directory,
    retainedAt: parsed.retainedAt,
    reason: parsed.reason,
    ...(skillsTemplateVersion !== undefined ? { skillsTemplateVersion } : {}),
    digest: parsed.digest,
    files,
  };
}

/** Retained versions, newest first. Malformed entries are skipped, not fatal. */
export async function listWorkstreamSkillsHistory(
  workstreamDir: string
): Promise<SkillsHistoryEntry[]> {
  const historyDir = getSkillsHistoryDir(workstreamDir);
  let entries;
  try {
    entries = await fs.readdir(historyDir, { withFileTypes: true });
  } catch (error) {
    if (isErrorWithCode(error, 'ENOENT')) return [];
    throw error;
  }
  const versions: SkillsHistoryEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !VERSION_PATTERN.test(entry.name)) continue;
    const directory = path.join(historyDir, entry.name);
    let raw: string;
    try {
      raw = await fs.readFile(
        path.join(directory, SKILLS_HISTORY_MANIFEST_FILE),
        'utf8'
      );
    } catch (error) {
      if (!isErrorWithCode(error, 'ENOENT')) throw error;
      logWarn('Skipping retained skills version without a manifest');
      continue;
    }
    const parsed = readManifest(raw, entry.name, directory);
    if (parsed === undefined) {
      logWarn('Skipping retained skills version with a malformed manifest');
      continue;
    }
    versions.push(parsed);
  }
  return versions.sort((left, right) =>
    right.version.localeCompare(left.version)
  );
}

async function allocateVersionDir(
  historyDir: string,
  now: Date
): Promise<{ version: string; directory: string }> {
  const base = formatVersion(now);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const version = attempt === 0 ? base : `${base}-${attempt}`;
    const directory = path.join(historyDir, version);
    try {
      await fs.mkdir(directory, { recursive: false });
      return { version, directory };
    } catch (error) {
      if (isErrorWithCode(error, 'EEXIST')) continue;
      throw error;
    }
  }
  throw new MetaError('Could not allocate a retained skills version directory');
}

/**
 * Copies the live `skills/` and `scripts/` into a new retained version and
 * evicts the oldest versions beyond the retention depth.
 *
 * Idempotent on content: when the live files match the newest retained version
 * nothing is written, so a regeneration that is retried, or a restore of what
 * is already live, never pads the history with identical copies that would push
 * a distinct older version out.
 */
export async function retainWorkstreamSkills({
  workstreamDir,
  reason,
  skillsTemplateVersion,
  now = new Date(),
}: RetainWorkstreamSkillsOptions): Promise<RetainWorkstreamSkillsResult> {
  const files = await collectTemplateAuthoredContent(workstreamDir);
  if (files.length === 0) {
    return { skipped: 'empty', evicted: [] };
  }
  const digest = getSkillsDigest(files);
  const existing = await listWorkstreamSkillsHistory(workstreamDir);
  const newest = existing[0];
  if (newest !== undefined && newest.digest === digest) {
    return { entry: newest, skipped: 'unchanged', evicted: [] };
  }

  const historyDir = getSkillsHistoryDir(workstreamDir);
  await fs.mkdir(historyDir, { recursive: true });
  const { version, directory } = await allocateVersionDir(historyDir, now);
  await replaceContentDirectories({
    rootDir: directory,
    directories: TEMPLATE_AUTHORED_DIRECTORIES,
    files,
  });
  const manifest = {
    retainedAt: now.toISOString(),
    reason,
    ...(skillsTemplateVersion !== undefined ? { skillsTemplateVersion } : {}),
    digest,
    files: toHistoryFiles(files),
  };
  const entry: SkillsHistoryEntry = { version, directory, ...manifest };
  await fs.writeFile(
    path.join(directory, SKILLS_HISTORY_MANIFEST_FILE),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8'
  );

  const evicted: string[] = [];
  const retained = [entry, ...existing].sort((left, right) =>
    right.version.localeCompare(left.version)
  );
  for (const stale of retained.slice(SOFTWARE_FACTORY_CONTENT_HISTORY_DEPTH)) {
    await fs.rm(stale.directory, { force: true, recursive: true });
    evicted.push(stale.version);
  }
  return { entry, evicted };
}

/**
 * Replaces the live `skills/` and `scripts/` with a retained version, after
 * retaining what they held so the restore can itself be undone.
 *
 * The retained files are read and verified against the manifest before
 * anything is touched: a version edited on disk after it was taken is refused
 * rather than restored, because a restore that lands something other than what
 * the history claims defeats the point of having one.
 */
export async function restoreWorkstreamSkills({
  workstreamDir,
  version,
  skillsTemplateVersion,
  now = new Date(),
}: RestoreWorkstreamSkillsOptions): Promise<RestoreWorkstreamSkillsResult> {
  const history = await listWorkstreamSkillsHistory(workstreamDir);
  const restored = history.find((entry) => entry.version === version);
  if (restored === undefined) {
    throw new MetaError('Retained skills version not found', {
      key: version,
    });
  }
  const files = await collectTemplateAuthoredContent(restored.directory);
  if (getSkillsDigest(files) !== restored.digest) {
    throw new MetaError(
      'Retained skills version no longer matches its manifest; it was modified after it was taken',
      { key: version }
    );
  }
  // The restored files are already in memory, so it does not matter if this
  // retention's eviction happens to remove the version being restored.
  const superseded = await retainWorkstreamSkills({
    workstreamDir,
    reason: SkillsHistoryReason.Restore,
    ...(skillsTemplateVersion !== undefined ? { skillsTemplateVersion } : {}),
    now,
  });
  await replaceContentDirectories({
    rootDir: workstreamDir,
    directories: TEMPLATE_AUTHORED_DIRECTORIES,
    files,
  });
  return { restored, superseded };
}
