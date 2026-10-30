import { DroidFrontmatterSchema } from '@factory/common/settings';
import { logWarn } from '@factory/logging';

import { parseFrontmatter } from './parseFrontmatter';

/**
 * Parse droid frontmatter with schema validation.
 */
export function parseDroidFrontmatter(
  content: string,
  opts?: { dedupeKey?: string }
): {
  frontmatter: ReturnType<typeof DroidFrontmatterSchema.parse>;
  systemPrompt: string;
} {
  const { metadata, body } = parseFrontmatter(content, opts);

  const validated = DroidFrontmatterSchema.safeParse(metadata);
  if (validated.success) {
    return { frontmatter: validated.data, systemPrompt: body.trim() };
  }

  logWarn('Invalid droid frontmatter schema');
  return { frontmatter: {}, systemPrompt: body.trim() };
}
