import { ComplexityTier } from '@factory/droid-core/tools/enums';
import { DroidLocation } from '@factory/droid-sdk-core/protocol/settings';

import { isDroidAvailableInSession } from '@/services/mission/sessionTags';
import {
  SCRUTINY_FEATURE_REVIEWER_PROMPT,
  USER_TESTING_FLOW_VALIDATOR_PROMPT,
} from '@/skills/builtin/constants';

import type { CustomDroid, DroidToolConfig } from '@factory/common/settings';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

// eslint-disable-next-line factory/types-file-organization
export interface BuiltInDroidConfig {
  name: string;
  description: string;
  systemPrompt: string;
  tools: DroidToolConfig | undefined;
  /**
   * Undefined means the droid inherits the parent's model and reasoning, like
   * a `model: inherit` custom droid, and ignores a caller-supplied tier.
   */
  defaultComplexity: ComplexityTier | undefined;
}

const WORKER_SYSTEM_PROMPT =
  'You are a general-purpose worker. You may use all available tools needed to complete the task.';

const EXPLORER_SYSTEM_PROMPT =
  'You are a fast codebase explorer. This is a READ-ONLY exploration. You are PROHIBITED from editing, creating, deleting, and moving files. Return concise findings with paths and line numbers.';

const ALL_BUILT_IN_DROID_CONFIGS: BuiltInDroidConfig[] = [
  {
    name: 'worker',
    description:
      'General-purpose read/write worker for bounded implementation, research, analysis, and validation.',
    systemPrompt: WORKER_SYSTEM_PROMPT,
    tools: undefined,
    defaultComplexity: ComplexityTier.Medium,
  },
  {
    name: 'explorer',
    description: 'Use for specific, well-scoped codebase questions. Read-only.',
    systemPrompt: EXPLORER_SYSTEM_PROMPT,
    tools: 'read-only',
    defaultComplexity: ComplexityTier.Light,
  },
  {
    name: 'scrutiny-feature-reviewer',
    description:
      'Code review for a single feature during mission validation. Used only within missions.',
    systemPrompt: SCRUTINY_FEATURE_REVIEWER_PROMPT,
    tools: undefined,
    defaultComplexity: undefined,
  },
  {
    name: 'user-testing-flow-validator',
    description:
      'Test validation contract assertions through designated contract surfaces during mission validation. Used only within missions.',
    systemPrompt: USER_TESTING_FLOW_VALIDATOR_PROMPT,
    tools: undefined,
    defaultComplexity: undefined,
  },
];

/**
 * Built-ins available to a session with the given tags (mission-validation
 * droids surface only in missions v1 worker sessions). On-disk custom droids
 * take precedence over same-named built-ins (mirroring runtime resolution in
 * TaskCliExecutor), so callers can pass the custom droid names via
 * excludeNames to hide shadowed built-ins.
 */
export function getBuiltInDroidConfigs(
  sessionTags: SessionTag[] | undefined,
  excludeNames?: ReadonlySet<string>
): BuiltInDroidConfig[] {
  return ALL_BUILT_IN_DROID_CONFIGS.filter(
    (d) =>
      isDroidAvailableInSession(d.name, sessionTags) &&
      !excludeNames?.has(d.name)
  );
}

export function getBuiltInDroidConfig(
  name: string,
  sessionTags: SessionTag[] | undefined
): BuiltInDroidConfig | undefined {
  return getBuiltInDroidConfigs(sessionTags).find((d) => d.name === name);
}

export function builtInDroidConfigToCustomDroid(
  config: BuiltInDroidConfig
): CustomDroid {
  return {
    metadata: {
      name: config.name,
      description: config.description,
      model: 'inherit',
      tools: config.tools,
    },
    systemPrompt: config.systemPrompt,
    location: DroidLocation.Project,
    filePath: '(built-in)',
    lastModified: 0,
    validationResult: { valid: true, errors: [], warnings: [] },
  };
}

export function buildBuiltInDroidsDescriptionSection(
  sessionTags: SessionTag[] | undefined,
  excludeNames?: ReadonlySet<string>
): string {
  const configs = getBuiltInDroidConfigs(sessionTags, excludeNames);
  if (configs.length === 0) {
    return '';
  }

  const lines: string[] = ['', '', 'Built-in subagent types:'];

  for (const droid of configs) {
    const complexity = droid.defaultComplexity
      ? ` (default complexity: ${droid.defaultComplexity})`
      : '';
    lines.push(`- ${droid.name}: ${droid.description}${complexity}`);
  }

  return lines.join('\n');
}
