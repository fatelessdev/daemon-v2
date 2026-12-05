import { createHash } from 'crypto';
import fs from 'fs/promises';
import path from 'path';

import { FACTORY_DOCS_PAGES } from '@factory/droid-core/tools/definitions';
import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getCustomerPremOrigin } from '@factory/runtime/auth';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';
import { loadSkillFromContent } from '@factory/runtime/frontmatter';

import { getRuntimeAuthConfig } from '@/environment';
import {
  EDIT_EXISTING_FILE_INSTRUCTIONS,
  EDIT_EXISTING_FILE_PLACEHOLDER,
  LOCATE_REPOSITORY_INSTRUCTIONS,
  LOCATE_REPOSITORY_PLACEHOLDER,
  LOOKUP_TOOL_PREFERENCE_PLACEHOLDER,
  ONLINE_LOOKUP_GUIDANCE_PLACEHOLDER,
  WEB_LOOKUP_RULE_PLACEHOLDER,
} from '@/skills/builtin/constants';
import type { BuiltinSkillFile } from '@/skills/builtin/types';

import type { Skill } from '@factory/common/settings';

const SKILL_PROMPT_FILE = 'SKILL.md';

interface BuiltinSkillBundle {
  rawContent: string;
  files: readonly BuiltinSkillFile[];
  contentHash: string;
}

// Keyed by the Skill object so bundle contents never ride along on the Skill
// itself, which is serialized to clients (skill lists, settings UI).
const builtinSkillBundles = new WeakMap<Skill, BuiltinSkillBundle>();
const materializedBundleDirs = new Map<string, Promise<void>>();

// Paths are validated as POSIX but written with the host `path.join`, so reject
// anything Windows would read differently (backslash separators, drive
// prefixes) and compare names case-insensitively, since case-insensitive
// filesystems would let `skill.md` or `A.md`/`a.md` overwrite each other.
function assertSafeBundleRelativePaths(
  files: readonly BuiltinSkillFile[]
): void {
  const seen = new Set<string>([SKILL_PROMPT_FILE.toLowerCase()]);
  for (const { relativePath } of files) {
    const normalized = path.posix.normalize(relativePath);
    const folded = normalized.toLowerCase();
    if (
      relativePath.includes('\\') ||
      path.posix.isAbsolute(relativePath) ||
      path.win32.isAbsolute(relativePath) ||
      normalized !== relativePath ||
      normalized.startsWith('../') ||
      normalized === '..' ||
      seen.has(folded)
    ) {
      throw new MetaError('Invalid builtin skill file path', {
        path: relativePath,
      });
    }
    seen.add(folded);
  }
}

function hashBundleContent(
  rawContent: string,
  files: readonly BuiltinSkillFile[]
): string {
  const hash = createHash('sha256');
  hash.update(rawContent);
  for (const file of [...files].sort((a, b) =>
    a.relativePath.localeCompare(b.relativePath)
  )) {
    hash.update('\0');
    hash.update(file.relativePath);
    hash.update('\0');
    hash.update(file.content);
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * Load a SKILL.md-backed builtin. When `files` is non-empty the skill ships
 * as a bundle: `materializeBuiltinSkillFiles` writes SKILL.md plus the files
 * to disk so the skill's `filePath` is a real directory the model can read
 * supporting files from.
 */
export function loadBuiltinSkill(
  skillContent: string,
  files: readonly BuiltinSkillFile[] = []
): Skill {
  // Function replacer, so a `$` sequence in the steps is never read as a
  // replacement pattern.
  const rawContent = skillContent
    .replaceAll(
      LOCATE_REPOSITORY_PLACEHOLDER,
      () => LOCATE_REPOSITORY_INSTRUCTIONS
    )
    .replaceAll(
      EDIT_EXISTING_FILE_PLACEHOLDER,
      () => EDIT_EXISTING_FILE_INSTRUCTIONS
    );
  const skill = loadSkillFromContent(rawContent, SkillLocation.Builtin, '', 0);
  skill.filePath = `builtin:${skill.metadata.name}`;
  if (files.length > 0) {
    assertSafeBundleRelativePaths(files);
    builtinSkillBundles.set(skill, {
      rawContent,
      files,
      contentHash: hashBundleContent(rawContent, files),
    });
  }
  return skill;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function writeBundleDir(
  bundleDir: string,
  bundle: BuiltinSkillBundle
): Promise<void> {
  // The directory name is a content hash, so an existing directory already
  // holds exactly these files.
  if (await pathExists(path.join(bundleDir, SKILL_PROMPT_FILE))) return;

  const parentDir = path.dirname(bundleDir);
  await fs.mkdir(parentDir, { recursive: true });
  // Stage in a sibling directory and rename so concurrent CLI processes never
  // observe a partially written bundle.
  const stagingDir = await fs.mkdtemp(
    path.join(parentDir, `.${path.basename(bundleDir)}-`)
  );
  try {
    await fs.writeFile(
      path.join(stagingDir, SKILL_PROMPT_FILE),
      bundle.rawContent,
      'utf-8'
    );
    for (const file of bundle.files) {
      const target = path.join(stagingDir, file.relativePath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, file.content, 'utf-8');
    }
    try {
      await fs.rename(stagingDir, bundleDir);
    } catch (error) {
      if (!(await pathExists(path.join(bundleDir, SKILL_PROMPT_FILE)))) {
        throw error;
      }
    }
  } finally {
    await fs.rm(stagingDir, { recursive: true, force: true });
  }
}

async function materializeBuiltinSkill(skill: Skill): Promise<Skill | null> {
  const bundle = builtinSkillBundles.get(skill);
  if (!bundle) return skill;

  const bundleDir = getFactoryHomeOperationalPath(
    'cache',
    'builtin-skills',
    skill.metadata.name,
    bundle.contentHash
  );
  let pending = materializedBundleDirs.get(bundleDir);
  if (!pending) {
    pending = writeBundleDir(bundleDir, bundle);
    materializedBundleDirs.set(bundleDir, pending);
  }
  try {
    await pending;
  } catch (error) {
    materializedBundleDirs.delete(bundleDir);
    logWarn('Failed to materialize builtin skill bundle', {
      name: skill.metadata.name,
      path: bundleDir,
      cause: error,
    });
    return null;
  }
  return { ...skill, filePath: path.join(bundleDir, SKILL_PROMPT_FILE) };
}

/**
 * Resolve builtin skills for a session. Bundled builtins are written to the
 * Factory cache and returned with their on-disk `filePath`; a bundle that
 * cannot be written is dropped because its instructions depend on files the
 * model could not read.
 */
export async function materializeBuiltinSkillFiles(
  skills: Skill[]
): Promise<Skill[]> {
  const resolved = await Promise.all(skills.map(materializeBuiltinSkill));
  return resolved.filter((skill): skill is Skill => skill !== null);
}

/**
 * Fill the web lookup placeholders in a handcrafted prompt for the current
 * deployment. Customer deployments have no WebSearch and FetchUrl reads only
 * Factory docs there, so the model is pointed at Execute and connected app
 * tools for everything else.
 */
export function resolveWebLookupPlaceholders(prompt: string): string {
  const docsOnly = Boolean(getCustomerPremOrigin(getRuntimeAuthConfig()));
  const toolPreference = docsOnly
    ? `repository tools and connectors for tasks they cover, and \`FetchUrl\` for ${FACTORY_DOCS_PAGES}`
    : 'repository tools, connectors, `WebSearch`, and `FetchUrl` for tasks they cover';
  const lookupGuidance = docsOnly
    ? `using Execute with \`curl\` or connected app tools; FetchUrl only for ${FACTORY_DOCS_PAGES}`
    : 'using WebSearch and FetchUrl';
  const webLookupRule = docsOnly
    ? `For public documentation and other web content, use Execute with \`curl\` or connected app tools. Use \`FetchUrl\` only for ${FACTORY_DOCS_PAGES}.`
    : 'For web searches and public documentation, prefer `WebSearch` and `FetchUrl`.';
  // Function replacers, so a `$` sequence in the text is never read as a
  // replacement pattern.
  return prompt
    .replaceAll(LOOKUP_TOOL_PREFERENCE_PLACEHOLDER, () => toolPreference)
    .replaceAll(ONLINE_LOOKUP_GUIDANCE_PLACEHOLDER, () => lookupGuidance)
    .replaceAll(WEB_LOOKUP_RULE_PLACEHOLDER, () => webLookupRule);
}

interface DefineBuiltinSkillParams {
  name: string;
  description: string;
  systemPrompt: string;
}

/**
 * Define a handcrafted builtin skill with the same metadata invariants that
 * SKILL.md-backed builtins get from schema defaults (`enabled: true`), except
 * handcrafted skills are model/system-facing and never slash-invocable.
 */
export function defineBuiltinSkill(params: DefineBuiltinSkillParams): Skill {
  return {
    metadata: {
      name: params.name,
      description: params.description,
      enabled: true,
      userInvocable: false,
    },
    systemPrompt: params.systemPrompt,
    location: SkillLocation.Builtin,
    filePath: `builtin:${params.name}`,
    lastModified: 0,
    validationResult: { valid: true, errors: [], warnings: [] },
  };
}

export function defineBuiltinSkills(
  params: DefineBuiltinSkillParams[]
): Skill[] {
  return params.map(defineBuiltinSkill);
}
