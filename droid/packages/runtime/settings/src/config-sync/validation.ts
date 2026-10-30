import {
  ConfigFilePathSchema,
  ConfigItemCategory,
} from '@factory/common/api/config-sync';
import {
  DroidFrontmatterSchema,
  HookSettingsSchema,
  SkillFrontmatterSchema,
} from '@factory/common/settings';
import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';
import { parseFrontmatter } from '@factory/utils/frontmatter';
import { canonicalJsonStringify } from '@factory/utils/json';

import { CONFIG_SYNC_PLUGIN_REFERENCE_FILE } from './constants';
import { ConfigConflictReason } from './enums';
import { ConfigSyncValidationError } from './errors';
import {
  ConfigPluginReferenceSchema,
  ConfigRuntimeMetadataSchema,
} from './schemas';
import { configFileText, parseConfigSnapshot } from './utils';
import { loadSkillFromContent } from '../../../frontmatter/src/fileLoaders';
import {
  HOOKS_FILE_NAME,
  MCP_FILE_NAME,
  SETTINGS_FILE_NAME,
  SETTINGS_LOCAL_FILE_NAME,
} from '../constants';

import type { ConfigMergeConflict } from './types';
import type { ConfigSnapshot } from '@factory/common/api/config-sync';
import type { z } from 'zod';

/** Known non-payload paths are omitted during folder discovery, without hiding invalid names. */
export function isExcludedConfigPath(filePath: string): boolean {
  const excluded = new Set([
    '.git',
    '.hg',
    '.svn',
    'node_modules',
    '__pycache__',
    '.cache',
    'cache',
    '.ssh',
    '.aws',
    '.npmrc',
    '.netrc',
    '.mcp.json',
    MCP_FILE_NAME,
    SETTINGS_FILE_NAME,
    SETTINGS_LOCAL_FILE_NAME,
    'config.json',
    'auth.json',
    'credentials.json',
    'output-styles',
  ]);
  return filePath.split('/').some((segment) => {
    const name = segment.normalize('NFC').toLowerCase();
    return (
      excluded.has(name) ||
      name === '.env' ||
      name.startsWith('.env.') ||
      /\.(pem|key|p12|pfx|pyc)$/i.test(name) ||
      name.startsWith('.factory-sync.')
    );
  });
}

/**
 * Exclusions are a capture boundary, not a secret detector. Scripts and
 * prompts still require the ordinary publication preview.
 */
export function isConfigPayloadPath(filePath: string): boolean {
  return (
    ConfigFilePathSchema.safeParse(filePath).success &&
    !isExcludedConfigPath(filePath)
  );
}

function validJsonContent(text: string, schema: z.ZodTypeAny): boolean {
  try {
    const value: unknown = JSON.parse(text);
    const parsed = schema.safeParse(value);
    return (
      parsed.success &&
      canonicalJsonStringify(value) === canonicalJsonStringify(parsed.data)
    );
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

function validEntrypoint(
  category: ConfigItemCategory,
  snapshot: ConfigSnapshot
): boolean {
  const metadata = ConfigRuntimeMetadataSchema.safeParse(snapshot.metadata);
  if (!metadata.success) return false;
  const entry = snapshot.files.find(
    (file) => file.path === metadata.data.entrypoint
  );
  if (!entry) return false;
  const content = configFileText(entry);
  if (content === undefined) return false;
  switch (category) {
    case ConfigItemCategory.Skill: {
      if (entry.path !== 'SKILL.md') return false;
      const { metadata: frontmatter } = parseFrontmatter(content);
      if (!SkillFrontmatterSchema.safeParse(frontmatter).success) return false;
      return loadSkillFromContent(content, SkillLocation.Project, entry.path, 0)
        .validationResult.valid;
    }
    case ConfigItemCategory.Instructions:
      return snapshot.files.length === 1 && content.trim().length > 0;
    case ConfigItemCategory.Droid: {
      if (!entry.path.endsWith('.md')) return false;
      const { metadata: frontmatter, body } = parseFrontmatter(content);
      return (
        DroidFrontmatterSchema.safeParse(frontmatter).success &&
        body.trim().length > 0
      );
    }
    case ConfigItemCategory.Command:
      return (
        (entry.path.toLowerCase().endsWith('.md') &&
          content.trim().length > 0) ||
        content.startsWith('#!')
      );
    case ConfigItemCategory.HookSet:
      return (
        entry.path === HOOKS_FILE_NAME &&
        validJsonContent(content, HookSettingsSchema)
      );
    case ConfigItemCategory.Plugin:
      return (
        entry.path === CONFIG_SYNC_PLUGIN_REFERENCE_FILE &&
        snapshot.files.length === 1 &&
        validJsonContent(content, ConfigPluginReferenceSchema)
      );
    // no default
  }
}

/** Only a closed Markdown fence makes conflict markers an intentional code example. */
function hasUnresolvedConflictMarkers(
  text: string,
  markdown: boolean
): boolean {
  let fence: { marker: string; length: number } | undefined;
  let fencedConflict = false;
  for (const line of text.split(/\r\n|\r|\n/)) {
    const delimiter = markdown ? /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) : null;
    const run = delimiter?.[1];
    const suffix = delimiter?.[2];
    if (run !== undefined && suffix !== undefined) {
      if (!fence && (run.charAt(0) === '~' || !suffix.includes('`'))) {
        fence = { marker: run.charAt(0), length: run.length };
        continue;
      }
      if (
        fence &&
        run.charAt(0) === fence.marker &&
        run.length >= fence.length &&
        /^[ \t]*$/.test(suffix)
      ) {
        fence = undefined;
        fencedConflict = false;
        continue;
      }
    }
    if (/^(?:<{7}|>{7}|\|{7})(?:[ \t]|$)/.test(line)) {
      if (!fence) return true;
      fencedConflict = true;
    }
  }
  return fencedConflict;
}

/** Validate the complete item after capture, resolution, or merging, without executing it. */
export function validateConfigItem(
  category: ConfigItemCategory,
  input: ConfigSnapshot
): ConfigMergeConflict[] {
  const snapshot = parseConfigSnapshot(input);
  const issues: ConfigMergeConflict[] = [];
  for (const file of snapshot.files) {
    const text = configFileText(file);
    if (
      !isConfigPayloadPath(file.path) ||
      (text !== undefined &&
        hasUnresolvedConflictMarkers(
          text,
          file.path.toLowerCase().endsWith('.md')
        ))
    ) {
      issues.push({
        reason: ConfigConflictReason.InvalidItem,
        path: file.path,
      });
    }
  }
  if (!validEntrypoint(category, snapshot)) {
    issues.push({ reason: ConfigConflictReason.InvalidItem });
  }
  return issues;
}

export function assertValidConfigItem(
  category: ConfigItemCategory,
  snapshot: ConfigSnapshot
): void {
  const issues = validateConfigItem(category, snapshot);
  if (issues.length > 0)
    throw new ConfigSyncValidationError(
      issues.find((issue) => issue.path)?.path
    );
}
