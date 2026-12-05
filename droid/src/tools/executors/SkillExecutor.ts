import path from 'path';

import { ToolExecutionErrorType } from '@factory/common/session';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { Metrics } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { sanitizeSkillName } from '@factory/utils/skills';

import { escapeAttributeValue } from '@/commands/skills/BuildSlashCommandsForSkills';
import { isAirgapEnabled } from '@/environment';
import { getI18n } from '@/i18n';
import { getAllSkills } from '@/skills/builtin';
import { SkillStatus } from '@/skills/enums';
import { resolveSkillByName } from '@/skills/resolveEffectiveSkills';
import {
  activateReviewSkillGuidelines,
  injectCustomSecurityReviewGuidelines,
  injectShallowSecurityReviewAirgapContext,
} from '@/skills/review/customGuidelines';
import { SkillActivationSource } from '@/telemetry/enums';
import { recordSkillActivation } from '@/telemetry/skillActivation';
import { trackSkillUsage } from '@/telemetry/trackSkillUsage';
import type {
  CliClientToolDependencies,
  CliClientSpecificToolDependencies,
} from '@/tools/types';

import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

interface SkillToolParams {
  skill: string;
}

const DEEP_SECURITY_REVIEW_AIRGAP_CONTEXT = `<runtime-context airgap-enabled="true">
Airgap Mode is enabled by the CLI's resolved runtime configuration. This signal is authoritative, including for binaries compiled with --airgap. Do not probe public connectivity. Follow the skill's airgap path before any network, prior-art, registry, disclosure-target, or model-family operation.
</runtime-context>`;

/**
 * Executor for the Skill tool
 */
export class SkillExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  SkillToolParams
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: SkillToolParams
  ): AsyncGenerator<DraftToolFeedback<string>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    const { skill: skillName } = parameters;

    if (!skillName) {
      yield this.error(getI18n().t('common:skillExecutor.skillNameRequired'));
      return;
    }

    // Load skills from SettingsManager and merge with built-in skills
    const allSkills = await getAllSkills();
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }
    const sanitized = sanitizeSkillName(skillName);
    const resolved = resolveSkillByName(allSkills, skillName);

    trackSkillUsage({
      skillName: sanitized,
      location: resolved?.skill.location,
      activationSource: SkillActivationSource.Tool,
    });

    Metrics.addToCounter(Metric.SKILL_INVOKED_COUNT, 1, {
      skillName: sanitized,
      location: resolved?.skill.location ?? 'unknown',
    });

    if (!resolved) {
      Metrics.addToCounter(Metric.SKILL_INVOCATION_ERROR_COUNT, 1, {
        skillName: sanitized,
        errorType: 'not_found',
      });
      yield this.error(
        getI18n().t('common:skillExecutor.skillNotFound', { skillName })
      );
      return;
    }

    const { skill, status } = resolved;
    if (status !== SkillStatus.Enabled) {
      Metrics.addToCounter(Metric.SKILL_INVOCATION_ERROR_COUNT, 1, {
        skillName: sanitized,
        errorType: status,
      });
      yield this.error(
        status === SkillStatus.Invalid
          ? getI18n().t('common:skillExecutor.skillInvalid', {
              skillName,
              errors: skill.validationResult.errors.join(', '),
            })
          : getI18n().t('common:skillExecutor.skillDisabled', { skillName })
      );
      return;
    }

    Metrics.addToCounter(Metric.SKILL_INVOCATION_SUCCESS_COUNT, 1, {
      skillName: sanitized,
      location: skill.location,
    });

    // For the review / security-review skills, splice any repo-specific
    // *-guidelines directive into the payload so the model knows to invoke the
    // guidelines skill and treat its rules as taking priority (and does not
    // error on repos that don't define one).
    let systemPromptWithGuidelines: string;
    if (sanitized === 'review') {
      systemPromptWithGuidelines = await activateReviewSkillGuidelines({
        systemPrompt: skill.systemPrompt,
        allSkills,
        cwd: dependencies.workingDirectoryFullPath,
        sessionId: dependencies.sessionId,
        signal: dependencies.abortSignal,
      });
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
    } else if (
      sanitized === 'security-review' ||
      sanitized === 'deep-security-review'
    ) {
      systemPromptWithGuidelines = injectCustomSecurityReviewGuidelines(
        skill.systemPrompt,
        allSkills
      );
    } else {
      systemPromptWithGuidelines = skill.systemPrompt;
    }
    const airgapEnabled = isAirgapEnabled();
    const systemPromptWithDeepAirgap =
      sanitized === 'deep-security-review' && airgapEnabled
        ? `${DEEP_SECURITY_REVIEW_AIRGAP_CONTEXT}\n\n${systemPromptWithGuidelines}`
        : systemPromptWithGuidelines;
    const systemPrompt = injectShallowSecurityReviewAirgapContext({
      skillName: sanitized,
      systemPrompt: systemPromptWithDeepAirgap,
      airgapEnabled,
    });

    // Return full skill content so model sees it immediately this turn.
    // Attribute values are escaped: `filePath` is arbitrary filesystem text,
    // and the payload must stay well-formed regardless of what validation
    // ran upstream.
    const escapedName = escapeAttributeValue(skill.metadata.name);
    const escapedFilePath = escapeAttributeValue(skill.filePath);
    recordSkillActivation(
      skill,
      SkillActivationSource.Tool,
      dependencies.sessionId
    );
    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value: `Skill "${escapedName}" is now active.

<skill name="${escapedName}" filePath="${escapedFilePath}">
${systemPrompt}
</skill>`,
      // A cut names the skill file when there is one on disk; an unbundled
      // builtin's `builtin:<name>` is not readable, so the seam keeps the
      // whole as an artifact instead.
      ...(path.isAbsolute(skill.filePath) ? { whole: skill.filePath } : {}),
    };
  }

  private error(llmError: string): DraftToolFeedback<string> {
    return {
      type: DraftToolFeedbackType.Result,
      isError: true,
      errorType: ToolExecutionErrorType.InvalidParameterLLMError,
      llmError,
      userError: getI18n().t('common:skillExecutor.failedToLoadSkill'),
    };
  }
}
