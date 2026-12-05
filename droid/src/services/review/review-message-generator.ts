import {
  SYSTEM_NOTIFICATION_START,
  SYSTEM_NOTIFICATION_END,
} from '@factory/droid-sdk-core/protocol/droid';
import { MetaError } from '@factory/logging/errors';
import { validateSkillDefinition } from '@factory/utils/frontmatter';
import { sanitizeSkillName } from '@factory/utils/skills';

import { escapeAttributeValue } from '@/commands/skills/BuildSlashCommandsForSkills';
import type { CommitInfo, ReviewPreset } from '@/components/review/types';
import { getI18n } from '@/i18n';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import type { ReviewMessageComponents } from '@/services/review/types';
import { getAllSkills } from '@/skills/builtin';
import {
  injectCustomReviewGuidelines,
  injectRemoteCustomReviewGuidelines,
  injectReviewMdGuidelines,
} from '@/skills/review/customGuidelines';

const SUGGESTION_BEGIN = '<!-- BEGIN_SUGGESTION_RULES -->';
const SUGGESTION_END = '<!-- END_SUGGESTION_RULES -->';

/**
 * Review message configuration based on preset type
 */
interface ReviewMessageConfig {
  baseBranch?: string;
  currentBranch?: string;
  commit?: CommitInfo;
  customInstructions?: string;
  preset: ReviewPreset;
  includeSuggestions?: boolean;
  /** A droid on another machine, whose repository's guidelines apply. */
  remoteSessionId?: string;
  /** Skip foreground root `REVIEW.md` injection (e.g. Droids launcher composer). */
  skipRootReviewMd?: boolean;
}

/**
 * Build user prompt for the specific review type
 * This matches Codex's user-facing prompts
 */
function buildUserPrompt(config: ReviewMessageConfig): string {
  const { preset, baseBranch, commit, customInstructions } = config;

  switch (preset.id) {
    case 'base-branch':
      if (!baseBranch) {
        throw new Error('Base branch is required for branch review');
      }
      return (
        `Review the code changes against the base branch '${baseBranch}'. ` +
        `Start by finding the merge diff between the current branch and ${baseBranch}'s upstream ` +
        `e.g. (\`git merge-base HEAD "$(git rev-parse --abbrev-ref "${baseBranch}@{upstream}")"\`), ` +
        `then run \`git diff\` against that SHA to see what changes we would merge into the ${baseBranch} branch. ` +
        `Provide prioritized, actionable findings.`
      );

    case 'commit':
      if (!commit) {
        throw new Error('Commit is required for commit review');
      }
      return (
        `Review the code changes introduced by commit ${commit.hash} ("${commit.message}"). ` +
        `Provide prioritized, actionable findings.`
      );

    case 'uncommitted':
      return 'Review the current code changes (staged, unstaged, and untracked files) and provide prioritized findings.';

    case 'custom':
      if (!customInstructions) {
        throw new Error('Custom instructions are required for custom review');
      }
      // For custom reviews, the user's input IS the prompt
      return customInstructions;

    default:
      throw new MetaError('Unknown preset type', { value: preset.id });
  }
}

function stripSuggestionRules(content: string): string {
  const beginIdx = content.indexOf(SUGGESTION_BEGIN);
  const endIdx = content.indexOf(SUGGESTION_END);
  if (beginIdx === -1 || endIdx === -1 || endIdx <= beginIdx) {
    return content;
  }
  return (
    content.slice(0, beginIdx) + content.slice(endIdx + SUGGESTION_END.length)
  ).trim();
}

interface LoadedReviewSkill {
  name: string;
  filePath: string;
  prompt: string;
}

const REVIEW_SKILL_NOT_FOUND_MESSAGE =
  'Review skill not found. Ensure the core plugin is installed.';
const REVIEW_SKILL_INVALID_MESSAGE =
  'The review skill is invalid. Fix it in /skills (or remove it so a lower-priority copy wins) to use /review.';
const REVIEW_SKILL_DISABLED_MESSAGE =
  'The review skill is disabled. Re-enable it in /skills (or remove it from disabledSkills in settings.json) to use /review.';

async function loadLocalReviewSkill(
  skipRootReviewMd?: boolean
): Promise<LoadedReviewSkill> {
  const allSkills = await getAllSkills();
  const skill = allSkills.find(
    (s) => sanitizeSkillName(s.metadata.name) === 'review'
  );
  if (!skill) {
    throw new Error(REVIEW_SKILL_NOT_FOUND_MESSAGE);
  }
  // Validity also requires a body, so an empty skill reports why.
  if (!skill.validationResult.valid) {
    throw new MetaError(REVIEW_SKILL_INVALID_MESSAGE, {
      path: skill.filePath,
      reason: skill.validationResult.errors.join('; '),
    });
  }
  if (skill.metadata.enabled === false) {
    throw new Error(REVIEW_SKILL_DISABLED_MESSAGE);
  }
  const withCustomSkill = injectCustomReviewGuidelines(
    skill.systemPrompt,
    allSkills
  );
  const prompt = skipRootReviewMd
    ? withCustomSkill
    : (
        await injectReviewMdGuidelines(withCustomSkill, undefined, {
          escapeSkillTokensForPrompt: true,
        })
      ).prompt;
  return {
    name: skill.metadata.name,
    filePath: skill.filePath,
    prompt,
  };
}

/**
 * The review skill a droid on another machine resolves, so its overrides,
 * enabled state and guidelines apply rather than this machine's.
 */
async function loadRemoteReviewSkill(
  remoteSessionId: string
): Promise<LoadedReviewSkill> {
  const { skills } = await getTuiDaemonAdapter().listSkills(remoteSessionId);
  const skill = skills.find((s) => sanitizeSkillName(s.name) === 'review');
  if (!skill) {
    throw new MetaError(REVIEW_SKILL_NOT_FOUND_MESSAGE, {
      sessionId: remoteSessionId,
    });
  }
  // SkillInfo carries no validation result, so the listed name, body and
  // frontmatter issues (absent from older daemons) are held to the local
  // rules, which also reject an empty body.
  const content = skill.content ?? '';
  const validation = validateSkillDefinition({
    metadata: skill,
    systemPrompt: content,
    frontmatterIssues: skill.frontmatterIssues,
  });
  if (!validation.valid) {
    throw new MetaError(REVIEW_SKILL_INVALID_MESSAGE, {
      sessionId: remoteSessionId,
      path: skill.filePath,
      reason: validation.errors.join('; '),
    });
  }
  if (skill.enabled === false) {
    throw new MetaError(REVIEW_SKILL_DISABLED_MESSAGE, {
      sessionId: remoteSessionId,
    });
  }
  return {
    name: skill.name,
    filePath: skill.filePath,
    prompt: injectRemoteCustomReviewGuidelines(content, skills),
  };
}

async function loadReviewSkill(
  includeSuggestions: boolean,
  remoteSessionId: string | undefined,
  skipRootReviewMd?: boolean
): Promise<{ name: string; filePath: string; content: string }> {
  const { name, filePath, prompt } = remoteSessionId
    ? await loadRemoteReviewSkill(remoteSessionId)
    : await loadLocalReviewSkill(skipRootReviewMd);
  return {
    name,
    filePath,
    content: includeSuggestions ? prompt : stripSuggestionRules(prompt),
  };
}

/**
 * Generate the opening message for a code review based on the review type
 * This returns both the user-visible opening line and the full message with hidden instructions
 */
export async function generateReviewMessage(
  config: ReviewMessageConfig
): Promise<ReviewMessageComponents> {
  const { preset, currentBranch, baseBranch, commit, customInstructions } =
    config;

  // Generate the opening line based on review type (user-facing hint)
  const t = getI18n().t;
  let openingLine = '';

  switch (preset.id) {
    case 'base-branch': {
      if (!baseBranch) {
        throw new Error('Base branch is required for branch review');
      }
      if (currentBranch) {
        openingLine = t('common:review.openingLineBranchWithCurrent', {
          currentBranch,
          baseBranch,
        });
      } else {
        openingLine = t('common:review.openingLineBranch', { baseBranch });
      }
      break;
    }

    case 'commit': {
      if (!commit) {
        throw new Error('Commit is required for commit review');
      }
      // Truncate long commit messages for display
      const truncatedMessage =
        commit.message.length > 50
          ? `${commit.message.substring(0, 50)}...`
          : commit.message;
      openingLine = t('common:review.openingLineCommit', {
        shortHash: commit.shortHash,
        message: truncatedMessage,
      });
      break;
    }

    case 'uncommitted':
      openingLine = t('common:review.openingLineUncommitted');
      break;

    case 'custom': {
      if (!customInstructions) {
        throw new Error('Custom instructions are required for custom review');
      }
      // Truncate long custom instructions for display
      const truncated =
        customInstructions.length > 50
          ? `${customInstructions.substring(0, 50)}...`
          : customInstructions;
      openingLine = t('common:review.openingLineCustom', {
        instructions: truncated,
      });
      break;
    }

    default:
      throw new MetaError('Unknown preset type', { value: preset.id });
  }

  // Build the complete message with separated base instructions and user prompt
  const userPrompt = buildUserPrompt(config);
  const includeSuggestions = config.includeSuggestions === true;
  const skill = await loadReviewSkill(
    includeSuggestions,
    config.remoteSessionId,
    config.skipRootReviewMd
  );

  // The skill block marks the load in the history of whichever session
  // accepts the message (the Droids view can send it to a session other than
  // the foreground one), so nothing is recorded before it is sent.
  const skillBlock =
    `<skill name="${escapeAttributeValue(skill.name)}" filePath="${escapeAttributeValue(skill.filePath)}">\n` +
    `${skill.content}\n</skill>`;
  const fullMessage = `${SYSTEM_NOTIFICATION_START}\n${skillBlock}\n\n---\n\n${userPrompt}\n${SYSTEM_NOTIFICATION_END}`;

  // Return both the opening line (for user display) and the full message (for AI)
  return {
    openingLine,
    fullMessage,
  };
}
