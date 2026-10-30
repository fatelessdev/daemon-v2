import { ComplexityTier } from '@factory/droid-core/tools/enums';
import { DroidLocation } from '@factory/droid-sdk-core/protocol/settings';

import type { CustomDroid, DroidToolConfig } from '@factory/common/settings';

// eslint-disable-next-line factory/types-file-organization
export interface BuiltInDroidConfig {
  name: string;
  description: string;
  systemPrompt: string;
  tools: DroidToolConfig | undefined;
  defaultComplexity: ComplexityTier;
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
];

/**
 * On-disk custom droids take precedence over same-named built-ins (mirroring
 * runtime resolution in TaskCliExecutor), so callers can pass the custom droid
 * names via excludeNames to hide shadowed built-ins.
 */
export function getBuiltInDroidConfigs(
  excludeNames?: ReadonlySet<string>
): BuiltInDroidConfig[] {
  if (!excludeNames || excludeNames.size === 0) {
    return ALL_BUILT_IN_DROID_CONFIGS;
  }
  return ALL_BUILT_IN_DROID_CONFIGS.filter((d) => !excludeNames.has(d.name));
}

export function getBuiltInDroidConfig(
  name: string
): BuiltInDroidConfig | undefined {
  return getBuiltInDroidConfigs().find((d) => d.name === name);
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
  excludeNames?: ReadonlySet<string>
): string {
  const configs = getBuiltInDroidConfigs(excludeNames);
  if (configs.length === 0) {
    return '';
  }

  const lines: string[] = ['', '', 'Built-in subagent types:'];

  for (const droid of configs) {
    lines.push(
      `- ${droid.name}: ${droid.description} (default complexity: ${droid.defaultComplexity})`
    );
  }

  return lines.join('\n');
}
