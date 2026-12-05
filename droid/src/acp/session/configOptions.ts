/**
 * Build ACP `configOptions` payloads for session lifecycle responses
 * (`session/new`, `session/load`, `session/resume`) and
 * `config_option_update` notifications.
 *
 * Per ACP spec (https://agentclientprotocol.com/protocol/session-config-options),
 * the payload is a `ConfigOption[]` (top-level array). Each option declares
 * `type: "select"`, a `category` (we use the spec's reserved
 * `"mode"` / `"model"` / `"thought_level"`), and an `options` list of
 * `{ value, name, description? }` entries. Model entries also carry the
 * catalog's reasoning metadata in `_meta.factory`.
 *
 * `reasoning_effort.options` is model-dependent: the active model's catalog
 * entry decides which efforts are advertised, so a `model` change is
 * expected to fire a subsequent `config_option_update` carrying the
 * refreshed reasoning options.
 */
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { AutonomyMode } from '@factory/droid-sdk-core/protocol/shared';
import { REASONING_EFFORT_LABELS } from '@factory/utils/llm';
import { resolveAllowedReasoningEffort } from '@factory/utils/models/policy';

import {
  AUTONOMY_LEVEL_LABELS,
  CONFIG_OPTION_AUTONOMY_LEVEL,
  CONFIG_OPTION_MODEL,
  CONFIG_OPTION_REASONING_EFFORT,
} from '@/acp/session/constants';
import {
  getAllowedAcpAutonomyModes,
  resolveAllowedAcpAutonomyMode,
} from '@/acp/session/modes';
import type {
  ConfigOption,
  ConfigOptionValue,
  ConfigOptionsModelEntry,
  ConfigOptionsState,
} from '@/acp/session/types';

function buildReasoningEffortOption(
  modelId: string,
  savedValue: ReasoningEffort,
  availableModels: ConfigOptionsModelEntry[]
): ConfigOption {
  // A model missing from the catalog advertises only its current effort,
  // matching the model option, which then lists only the current model.
  const entry = availableModels.find((model) => model.modelId === modelId);
  const supported = entry?._meta.factory.supportedReasoningEfforts ?? [];
  // The saved level stays current, so a client that writes it back keeps it.
  // When the model lacks it or the organization disabled it, its own option
  // names the level the turn runs; the other disabled levels are not offered.
  // A custom model's unlisted level keeps its plain name: its provider can
  // cap it instead of falling back to the default, and the row does not name
  // the provider.
  const disabled = entry?._meta.factory.disabledReasoningEfforts ?? [];
  const runsAs =
    !entry ||
    (entry.supportedReasoningEfforts && !disabled.includes(savedValue))
      ? savedValue
      : resolveAllowedReasoningEffort(
          {
            supported: [...supported, ...disabled],
            default: entry._meta.factory.defaultReasoningEffort,
          },
          savedValue,
          disabled
        );
  const effortSet = supported.includes(savedValue)
    ? supported
    : [...supported, savedValue];
  const label = (effort: ReasoningEffort) =>
    REASONING_EFFORT_LABELS[effort] ?? effort;

  return {
    id: CONFIG_OPTION_REASONING_EFFORT,
    name: 'Reasoning Effort',
    description:
      'Controls how much thinking the model performs before responding. The available options depend on the selected model.',
    category: 'thought_level',
    type: 'select',
    currentValue: savedValue,
    options: effortSet.map((effort) => ({
      value: effort,
      name:
        effort === savedValue && runsAs !== savedValue
          ? `${label(effort)}, runs as ${label(runsAs)}${disabled.includes(savedValue) ? ': disabled by your organization' : ''}`
          : label(effort),
    })),
  };
}

function buildAutonomyLevelOption(
  currentValue: AutonomyMode,
  availableModes: AutonomyMode[] = getAllowedAcpAutonomyModes()
): ConfigOption {
  const resolvedCurrentValue = availableModes.includes(currentValue)
    ? currentValue
    : (() => {
        const resolvedMode = resolveAllowedAcpAutonomyMode(currentValue);
        return availableModes.includes(resolvedMode)
          ? resolvedMode
          : (availableModes[availableModes.length - 1] ?? AutonomyMode.Normal);
      })();
  const ordered = availableModes.includes(resolvedCurrentValue)
    ? availableModes
    : [...availableModes, resolvedCurrentValue];

  return {
    id: CONFIG_OPTION_AUTONOMY_LEVEL,
    name: 'Autonomy Level',
    description: 'Which tool actions the agent may run without confirmation.',
    category: 'mode',
    type: 'select',
    currentValue: resolvedCurrentValue,
    options: ordered.map((mode) => ({
      value: mode,
      name: AUTONOMY_LEVEL_LABELS[mode] ?? mode,
    })),
  };
}

function buildModelOption(
  currentValue: string,
  availableModels: ConfigOptionsModelEntry[]
): ConfigOption {
  const options: ConfigOptionValue[] = availableModels.map((m) => ({
    value: m.modelId,
    name: m.name,
    ...(m.description ? { description: m.description } : {}),
    _meta: m._meta,
  }));

  // Per spec the `currentValue` MUST appear in `options`. If the caller
  // couldn't load the canonical list (network failure, etc.), still expose
  // the current model so clients can render it.
  if (currentValue && !options.some((o) => o.value === currentValue)) {
    options.push({ value: currentValue, name: currentValue });
  }

  return {
    id: CONFIG_OPTION_MODEL,
    name: 'Model',
    description:
      'The model used for this session. Changing this may also change the available Reasoning Effort options.',
    category: 'model',
    type: 'select',
    currentValue,
    options,
  };
}

/**
 * Build the full configOptions payload for a session lifecycle response.
 *
 * Order matches the ACP spec example (mode → model → thought_level) and is
 * meaningful to clients; higher-priority/most-frequently-changed options
 * come first.
 */
export function buildConfigOptions(params: {
  modelId: string;
  reasoningEffort: ReasoningEffort;
  autonomyMode: AutonomyMode;
  availableModels: ConfigOptionsModelEntry[];
  availableAutonomyModes?: AutonomyMode[];
}): ConfigOptionsState {
  return [
    buildAutonomyLevelOption(
      params.autonomyMode,
      params.availableAutonomyModes
    ),
    buildModelOption(params.modelId, params.availableModels),
    buildReasoningEffortOption(
      params.modelId,
      params.reasoningEffort,
      params.availableModels
    ),
  ];
}

/**
 * Check whether a given value is a valid ReasoningEffort enum value.
 */
export function isValidReasoningEffort(
  value: string
): value is ReasoningEffort {
  return Object.values(ReasoningEffort).some((effort) => effort === value);
}

/**
 * Check whether a given value is a valid AutonomyMode enum value.
 */
export function isValidAutonomyMode(value: string): value is AutonomyMode {
  return Object.values(AutonomyMode).some((mode) => mode === value);
}
