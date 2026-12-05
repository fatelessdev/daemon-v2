import { z } from 'zod';

import {
  SkillDefinitionIssue,
  SkillFrontmatterSchema,
} from '@factory/common/settings';
import { SkillFrontmatterIssueCode } from '@factory/droid-sdk-core/protocol/settings';
import { logWarnOnce } from '@factory/logging';

import { hash32 } from '../session-search/hash32';
import { sanitizeSkillName } from '../skills/skillNames';
import { parseFrontmatter } from './parseFrontmatter';

import type {
  Skill,
  SkillFrontmatterIssue,
  SkillMetadata,
} from '@factory/common/settings';
import type { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';

const SKILL_FRONTMATTER_FIELDS: ReadonlySet<string> = new Set(
  Object.keys(SkillFrontmatterSchema.shape)
);

const REQUIRED_SKILL_FRONTMATTER_FIELDS: ReadonlySet<string> = new Set(
  Object.entries(SkillFrontmatterSchema.shape)
    .filter(([, schema]) => !schema.isOptional())
    .map(([field]) => field)
);

/**
 * How many file verdicts the invalid-frontmatter warning remembers. A
 * long-lived daemon parses every revision of every skill, so the state is
 * capped instead of growing for the life of the process.
 */
const MAX_INVALID_FRONTMATTER_WARNINGS = 100;

/**
 * Keeps a leading schema key and list indexes only, so a key the author chose
 * (inside a nested map) never reaches logs or clients. An issue no schema key
 * owns, such as frontmatter that is a YAML list, is reported at `<root>`.
 */
function toIssuePath(path: ReadonlyArray<string | number>): string {
  const kept: Array<string | number> = [];
  for (const [index, segment] of path.entries()) {
    const allowed =
      index === 0
        ? typeof segment === 'string' && SKILL_FRONTMATTER_FIELDS.has(segment)
        : typeof segment === 'number';
    if (!allowed) break;
    kept.push(segment);
  }
  return kept.length > 0 ? kept.join('.') : '<root>';
}

function toFrontmatterIssue(issue: z.ZodIssue): SkillFrontmatterIssue {
  const path = toIssuePath(issue.path);
  if (issue.code !== z.ZodIssueCode.invalid_type) {
    return { path, code: SkillFrontmatterIssueCode.Invalid };
  }
  // An empty YAML value (`description:`) parses to null, which leaves a
  // required field as good as absent. A blank optional field is present with
  // the wrong type instead: a schema default replaces only undefined.
  if (
    issue.received === z.ZodParsedType.undefined ||
    (issue.received === z.ZodParsedType.null &&
      REQUIRED_SKILL_FRONTMATTER_FIELDS.has(path))
  ) {
    return { path, code: SkillFrontmatterIssueCode.Missing };
  }
  return {
    path,
    code: SkillFrontmatterIssueCode.InvalidType,
    expected: issue.expected,
  };
}

/** The YAML name of a type Zod expected, as the clients label it. */
function yamlTypeName(expected: string): string {
  switch (expected) {
    case 'array':
      return 'list';
    case 'object':
      return 'map';
    default:
      return expected;
  }
}

function describeFrontmatterIssue(issue: SkillFrontmatterIssue): string {
  switch (issue.code) {
    case SkillFrontmatterIssueCode.Missing:
      return `\`${issue.path}\` is missing`;
    case SkillFrontmatterIssueCode.InvalidType:
      return issue.expected
        ? `\`${issue.path}\` must be a ${yamlTypeName(issue.expected)}`
        : `\`${issue.path}\` has the wrong type`;
    case SkillFrontmatterIssueCode.Invalid:
      return `\`${issue.path}\` is invalid`;
    default:
      return issue.code satisfies never;
  }
}

function describeDefinitionIssue(issue: SkillDefinitionIssue): string {
  switch (issue) {
    case SkillDefinitionIssue.MissingName:
      return 'Skill must have a name';
    case SkillDefinitionIssue.InvalidNameCharacters:
      return 'Skill name must contain only lowercase letters, numbers, and hyphens';
    case SkillDefinitionIssue.NameWithoutLetterOrNumber:
      return 'Skill name must contain at least one letter or number';
    case SkillDefinitionIssue.MissingSystemPrompt:
      return 'Skill must have a system prompt';
    default:
      return issue satisfies never;
  }
}

/**
 * Split a skill file into its frontmatter's schema verdict and its prompt
 * body (blank boundary lines trimmed without stripping Markdown
 * indentation). The loader and the automation skill rules both read a
 * skill through this, so a file one accepts the other does too.
 */
export function parseSkillFileContent(
  content: string,
  opts?: { dedupeKey?: string }
): {
  metadata: Record<string, unknown>;
  validated: ReturnType<typeof SkillFrontmatterSchema.safeParse>;
  systemPrompt: string;
} {
  const { metadata, body } = parseFrontmatter(content, opts);
  const systemPrompt = body.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
  return {
    metadata,
    validated: SkillFrontmatterSchema.safeParse(metadata),
    systemPrompt,
  };
}

/**
 * Parse skill frontmatter with schema validation.
 */
export function parseSkillFrontmatter(
  content: string,
  opts?: {
    /**
     * Stable per-file identity (the path) for warning dedup. Only its hash is
     * kept, and it is never logged.
     */
    dedupeKey?: string;
    /** Skill location, logged so warnings can be grouped by source. */
    location?: SkillLocation;
  }
): {
  frontmatter: z.infer<typeof SkillFrontmatterSchema>;
  systemPrompt: string;
  /** Why the frontmatter was rejected; empty when it parsed. */
  issues: SkillFrontmatterIssue[];
} {
  const { metadata, validated, systemPrompt } = parseSkillFileContent(
    content,
    opts
  );
  if (validated.success) {
    return { frontmatter: validated.data, systemPrompt, issues: [] };
  }

  const issues = validated.error.issues.map(toFrontmatterIssue);
  const reason = issues.map((issue) => `${issue.path}:${issue.code}`).join(',');
  // Skill hierarchies are re-parsed on every settings resolution, so each
  // file's verdict is logged once instead of on every parse. The key holds
  // hashes only, so the warning state never retains a path.
  logWarnOnce(
    `${hash32(opts?.dedupeKey ?? '')}#${hash32(reason)}`,
    'Invalid skill frontmatter',
    {
      location: opts?.location,
      paths: issues.map((issue) => issue.path),
      reason,
    },
    {
      scope: {
        key: 'skill-frontmatter-invalid',
        maxKeys: MAX_INVALID_FRONTMATTER_WARNINGS,
      },
    }
  );
  const skillName =
    typeof metadata.name === 'string' ? metadata.name : 'unknown';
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
    issues,
  };
}

interface SkillDefinitionInput {
  /**
   * The subset of metadata the rules read, so a skill listed by another
   * machine's daemon can be held to the same rules.
   */
  metadata: Pick<SkillMetadata, 'name' | 'description' | 'tools' | 'version'>;
  systemPrompt: string;
  /**
   * Why the frontmatter was rejected; empty when it parsed. `undefined` means
   * no diagnostics were supplied, as from a daemon older than them, which
   * leaves the frontmatter rule unchecked rather than vouching for the file.
   * Required so a caller cannot skip the rule by omission.
   */
  frontmatterIssues: readonly SkillFrontmatterIssue[] | undefined;
}

/** The validity rules every loaded skill is held to. */
export function validateSkillDefinition({
  metadata,
  systemPrompt,
  frontmatterIssues = [],
}: SkillDefinitionInput): Skill['validationResult'] {
  const errors: string[] = [];
  const warnings: string[] = [];
  const definitionIssues: SkillDefinitionIssue[] = [];

  if (frontmatterIssues.length > 0) {
    errors.push(
      `Invalid SKILL.md frontmatter: ${frontmatterIssues.map(describeFrontmatterIssue).join('; ')}`
    );
  }

  if (!metadata.name) {
    definitionIssues.push(SkillDefinitionIssue.MissingName);
  } else if (!/^[a-z0-9-]+$/.test(metadata.name)) {
    definitionIssues.push(SkillDefinitionIssue.InvalidNameCharacters);
  } else if (!sanitizeSkillName(metadata.name)) {
    // Hyphen-only names pass the character check but sanitize to '', which
    // would leave the skill without a join/ledger identity.
    definitionIssues.push(SkillDefinitionIssue.NameWithoutLetterOrNumber);
  }

  if (!systemPrompt) {
    definitionIssues.push(SkillDefinitionIssue.MissingSystemPrompt);
  }
  errors.push(...definitionIssues.map(describeDefinitionIssue));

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
    ...(frontmatterIssues.length > 0 && {
      frontmatterIssues: [...frontmatterIssues],
    }),
    ...(definitionIssues.length > 0 && { definitionIssues }),
  };
}
