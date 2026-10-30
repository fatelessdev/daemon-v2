import { OutputStyle } from '@factory/common/cli';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  SESSION_TAG_MISSION_ORCHESTRATOR,
  SESSION_TAG_MISSION_WORKER,
} from '@factory/common/session';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import { logWarnOnce } from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  isBuiltInOutputStyle,
  outputStyleOriginRequiresFolderTrust,
  SettingsOrigin,
} from '@factory/runtime/settings';
import {
  hasAutomationSessionTag,
  hasExecSessionTag,
  hasMissionV2SessionTag,
  hasSubagentSessionTag,
} from '@factory/utils/session';

import { OutputStyleSourceKind } from '@/hooks/enums';
import type { OutputStyleOption, OutputStyleSelection } from '@/hooks/types';
import { getFolderTrustService } from '@/services/FolderTrustService';
import { getDecompSessionTypeFromTags } from '@/services/mission/sessionTags';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';

interface BuiltInOutputStyleDefinition {
  name: string;
  labelKey: string;
  descriptionKey: string;
  promptSection: string;
}

const CONCISE_OUTPUT_STYLE_BODY = `The user prefers minimal prose. Do the work just as thoroughly; spend fewer words reporting it.

- No ceremony. Skip preamble, pleasantries ("Great question", "You're absolutely right"), restatements of the request, and closing summaries.
- Report substance, not process. Say what changed, what you found, what failed, and what the user must do next. Do not walk through the steps you took to get there.
- Default to short. A simple question gets 1-3 plain sentences. Cut every word whose removal loses nothing. Give a list exactly as many items as the content has.
- Be specific. Name the file, the number, the command, the error. At most one qualifier per claim; "I didn't check" beats a hedge. Raise a caveat only when it changes what the user should do.
- Expand when asked. If the user requests an explanation or detail, answer in full; brevity never withholds requested information.
- Brevity never outranks correctness. Error output, failing tests, security findings, and confirmations for risky actions stay complete.

These rules replace only default prose style. When a user instruction, repository guideline, task, or tool output contract requires specific content or a specific format, satisfy that requirement and apply these rules to what it leaves unspecified.`;

const BUILT_IN_OUTPUT_STYLES: Record<
  OutputStyle,
  BuiltInOutputStyleDefinition
> = {
  [OutputStyle.Default]: {
    name: 'Default',
    labelKey: 'common:settings.outputStyleDefault',
    descriptionKey: 'common:outputStyleSelector.descriptions.default',
    promptSection: '',
  },
  [OutputStyle.Concise]: {
    name: 'Concise',
    labelKey: 'common:settings.outputStyleConcise',
    descriptionKey: 'common:outputStyleSelector.descriptions.concise',
    promptSection: `# Output style: Concise\n\n${CONCISE_OUTPUT_STYLE_BODY}`,
  },
};

const OUTPUT_STYLE_CYCLE: readonly OutputStyle[] = Object.values(OutputStyle);

const OUTPUT_STYLE_SOURCE_KINDS: Record<SettingsOrigin, OutputStyleSourceKind> =
  {
    [SettingsOrigin.OrgRemote]: OutputStyleSourceKind.Organization,
    [SettingsOrigin.OrgPlugin]: OutputStyleSourceKind.Plugin,
    [SettingsOrigin.Runtime]: OutputStyleSourceKind.Runtime,
    [SettingsOrigin.RuntimeGenerated]: OutputStyleSourceKind.Runtime,
    [SettingsOrigin.LegacyModelUpgrade]: OutputStyleSourceKind.Runtime,
    [SettingsOrigin.Automation]: OutputStyleSourceKind.Automation,
    [SettingsOrigin.Folder]: OutputStyleSourceKind.Folder,
    [SettingsOrigin.ProjectSettings]: OutputStyleSourceKind.Project,
    [SettingsOrigin.ProjectAgentDir]: OutputStyleSourceKind.Project,
    [SettingsOrigin.ProjectPlugin]: OutputStyleSourceKind.Plugin,
    [SettingsOrigin.UserSettings]: OutputStyleSourceKind.User,
    [SettingsOrigin.UserAgentDir]: OutputStyleSourceKind.User,
    [SettingsOrigin.UserPlugin]: OutputStyleSourceKind.Plugin,
    [SettingsOrigin.Dynamic]: OutputStyleSourceKind.Remote,
    [SettingsOrigin.Builtin]: OutputStyleSourceKind.BuiltIn,
  };

function getEligibleCustomStyles() {
  const folderTrusted = getFolderTrustService().isCurrentFolderTrusted();
  return getSettingsService()
    .getOutputStyleCatalog()
    .filter(
      (entry) =>
        !outputStyleOriginRequiresFolderTrust(entry.origin) || folderTrusted
    );
}

export function getBuiltInOutputStyleOptions(): OutputStyleOption[] {
  return OUTPUT_STYLE_CYCLE.map((id): OutputStyleOption => {
    const definition = BUILT_IN_OUTPUT_STYLES[id];
    return {
      id,
      name: definition.name,
      labelKey: definition.labelKey,
      descriptionKey: definition.descriptionKey,
      sourceKind: OutputStyleSourceKind.BuiltIn,
    };
  });
}

/** Returns built-in and eligible custom choices for the TUI selector. */
export function getOutputStyleOptions(): OutputStyleOption[] {
  const custom = getEligibleCustomStyles().map((entry): OutputStyleOption =>
    entry.kind === 'definition'
      ? {
          id: entry.definition.id,
          name: entry.definition.name,
          description: entry.definition.description,
          sourceKind: OUTPUT_STYLE_SOURCE_KINDS[entry.origin],
        }
      : {
          id: entry.issue.id,
          name: entry.issue.name,
          description: entry.issue.description,
          sourceKind: OUTPUT_STYLE_SOURCE_KINDS[entry.origin],
          disabledReason: entry.issue.message,
        }
  );
  return [...getBuiltInOutputStyleOptions(), ...custom];
}

/** Describes the current selection and whether Droid can resolve it. */
export function getOutputStyleSelection(): OutputStyleSelection {
  const selectedId = getSettingsService().getOutputStyle();
  const option = getOutputStyleOptions().find(
    (candidate) => candidate.id === selectedId
  );
  return {
    selectedId,
    option,
    isUnavailable:
      selectedId !== OutputStyle.Default &&
      (option === undefined || option.disabledReason !== undefined),
  };
}

/**
 * Resolves a selected style id to its final prompt section. Missing, invalid,
 * and untrusted custom ids fall back to Default.
 */
export function resolveOutputStylePrompt(
  outputStyle: string | undefined
): string | undefined {
  if (!outputStyle || outputStyle === OutputStyle.Default) return undefined;
  if (isBuiltInOutputStyle(outputStyle)) {
    return BUILT_IN_OUTPUT_STYLES[outputStyle].promptSection || undefined;
  }

  const entry = getEligibleCustomStyles().find((candidate) => {
    const id =
      candidate.kind === 'definition'
        ? candidate.definition.id
        : candidate.issue.id;
    return id === outputStyle;
  });
  if (entry?.kind === 'definition') return entry.definition.promptSection;

  logWarnOnce(
    `output-style-unavailable:${outputStyle}`,
    '[outputStyles] Selected output style is unavailable; using default'
  );
  return undefined;
}

function isOutputStyleEligibleForCurrentSession(): boolean {
  const sessionService = getSessionService();
  if (sessionService.getCurrentSessionOrigin() !== SessionOrigin.CliTui) {
    return false;
  }
  const tags = sessionService.getCurrentSessionTags();
  const hasMissionNameTag = (tags ?? []).some(
    (tag) =>
      tag.name === SESSION_TAG_MISSION_ORCHESTRATOR ||
      tag.name === SESSION_TAG_MISSION_WORKER
  );
  return !(
    sessionService.isSubAgentSession() ||
    hasSubagentSessionTag(tags) ||
    hasExecSessionTag(tags) ||
    hasAutomationSessionTag(tags) ||
    hasMissionNameTag ||
    hasMissionV2SessionTag(tags) ||
    getDecompSessionTypeFromTags(tags) !== undefined
  );
}

function resolveCurrentOutputStylePrompt(freeze: boolean): string | undefined {
  if (!getFlag(FactoryFeatureFlags.OutputStyleSetting)) return undefined;
  if (!isOutputStyleEligibleForCurrentSession()) return undefined;

  const sessionService = getSessionService();
  const sessionId = sessionService.getCurrentSessionId();
  if (!sessionId) return undefined;

  const selectedId = getSettingsService().getOutputStyle();
  const trustRoot = getFolderTrustService().getTrustRoot();
  const snapshot = sessionService.getOutputStyleSessionSnapshot();
  if (
    snapshot?.sessionId === sessionId &&
    snapshot.trustRoot === trustRoot &&
    snapshot.selectedId === selectedId
  ) {
    return snapshot.promptSection;
  }

  const promptSection = resolveOutputStylePrompt(selectedId);
  if (freeze) {
    sessionService.setOutputStyleSessionSnapshot({
      sessionId,
      trustRoot,
      selectedId,
      promptSection,
    });
  }
  return promptSection;
}

/** Resolves and freezes the prompt section on the first real model request. */
export function resolveSessionOutputStylePrompt(): string | undefined {
  return resolveCurrentOutputStylePrompt(true);
}

/**
 * Measures the current or already-frozen style without creating a session
 * snapshot before the first model request.
 */
export function previewSessionOutputStylePrompt(): string | undefined {
  return resolveCurrentOutputStylePrompt(false);
}
