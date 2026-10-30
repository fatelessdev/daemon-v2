import { z } from 'zod';

import { SkillFrontmatterSchema } from '@factory/common/settings';
import { logWarn } from '@factory/logging';

import { parseFrontmatter } from './parseFrontmatter';
import { sanitizeSkillName } from '../skills/skillNames';

import type { Skill, SkillMetadata } from '@factory/common/settings';

/**
 * Parse skill frontmatter with schema validation.
 */
export function parseSkillFrontmatter(
  content: string,
  opts?: { dedupeKey?: string }
): {
  frontmatter: z.infer<typeof SkillFrontmatterSchema>;
  systemPrompt: string;
} {
  const { metadata, body } = parseFrontmatter(content, opts);
  // Trim blank boundary lines without stripping Markdown indentation.
  const systemPrompt = body.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();

  const validated = SkillFrontmatterSchema.safeParse(metadata);
  if (validated.success) {
    return { frontmatter: validated.data, systemPrompt };
  }

  const skillName =
    typeof metadata.name === 'string' ? metadata.name : 'unknown';
  logWarn('Invalid skill frontmatter schema');
  // Return partial frontmatter with defaults applied manually for error case
  return {
    frontmatter: {
      name: skillName,
      description: '',
      enabled: false,
      'user-invocable': true,
      'disable-model-invocation': false,
    },
    systemPrompt,
  };
}

/**
 * The validity rules every loaded skill is held to. Accepts the subset of
 * metadata the rules read so a skill listed by another machine's daemon can be
 * held to the same rules.
 */
export function validateSkillDefinition(
  metadata: Pick<SkillMetadata, 'name' | 'description' | 'tools' | 'version'>,
  systemPrompt: string
): Skill['validationResult'] {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!metadata.name) {
    errors.push('Skill must have a name');
  } else if (!/^[a-z0-9-]+$/.test(metadata.name)) {
    errors.push(
      'Skill name must contain only lowercase letters, numbers, and hyphens'
    );
  } else if (!sanitizeSkillName(metadata.name)) {
    // Hyphen-only names pass the character check but sanitize to '', which
    // would leave the skill without a join/ledger identity.
    errors.push('Skill name must contain at least one letter or number');
  }

  if (!systemPrompt) {
    errors.push('Skill must have a system prompt');
  }

  if (metadata.description && metadata.description.length > 200) {
    warnings.push('Skill description is very long (>200 chars)');
  }

  if (metadata.tools) {
    const tools = Array.isArray(metadata.tools)
      ? metadata.tools
      : [metadata.tools];
    for (const tool of tools) {
      if (typeof tool !== 'string' || !tool.trim()) {
        warnings.push('Invalid tool specification');
        break;
      }
    }
  }

  if (
    metadata.version &&
    !/^\d+\.\d+\.\d+(-[a-z0-9.-]+)?$/i.test(metadata.version)
  ) {
    warnings.push('Version should follow semantic versioning (e.g., 1.0.0)');
  }

  if (systemPrompt.length > 0 && systemPrompt.length < 50) {
    warnings.push('System prompt is very short (<50 chars)');
  } else if (systemPrompt.length > 10000) {
    warnings.push('System prompt is very long (>10000 chars)');
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}
