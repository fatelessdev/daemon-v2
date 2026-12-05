import { validateSkillDefinition } from '@factory/utils/frontmatter';
import { sanitizeSkillName } from '@factory/utils/skills';

import {
  CUSTOM_REVIEW_GUIDELINES_DIRECTIVE,
  CUSTOM_SECURITY_REVIEW_GUIDELINES_DIRECTIVE,
} from '@/skills/review/constants';

import type { Skill } from '@factory/common/settings';
import type { SkillInfo } from '@factory/droid-sdk-core/protocol/droid';

const REVIEW_GUIDELINES_SKILL_NAME = 'review-guidelines';
const SECURITY_REVIEW_GUIDELINES_SKILL_NAME = 'security-review-guidelines';

interface GuidelinesCandidate {
  name: string;
  usable: boolean;
}

interface ShallowSecurityReviewAirgapContextOptions {
  skillName: string;
  systemPrompt: string;
  airgapEnabled: boolean;
}

const SHALLOW_SECURITY_REVIEW_AIRGAP_CONTEXT = `<runtime-context airgap-enabled="true">
Airgap mode is enabled by the CLI's resolved runtime configuration. This signal is authoritative, including for binaries compiled with --airgap. Do not probe the public network. For this shallow security review, skip all registry-backed supply-chain lookups: do not run npm, Python, curl, or package-manager metadata commands against a registry. Record each skipped lookup as SKIPPED-AIRGAP and continue repository-local supply-chain checks.
</runtime-context>`;

/**
 * Prepends the authoritative shallow security-review airgap policy.
 *
 * Use at every model-bound activation path after resolving runtime airgap
 * state. Deep security review is excluded because it owns a separate policy.
 */
export function injectShallowSecurityReviewAirgapContext({
  skillName,
  systemPrompt,
  airgapEnabled,
}: ShallowSecurityReviewAirgapContextOptions): string {
  if (!airgapEnabled || sanitizeSkillName(skillName) !== 'security-review') {
    return systemPrompt;
  }
  return `${SHALLOW_SECURITY_REVIEW_AIRGAP_CONTEXT}\n\n${systemPrompt}`;
}

function appendDirective(systemPrompt: string, directive: string): string {
  const trimmed = systemPrompt.replace(/\s+$/, '');
  return `${trimmed}\n\n${directive}\n`;
}

function localCandidates(skills: readonly Skill[]): GuidelinesCandidate[] {
  return skills.map((skill) => ({
    name: skill.metadata.name,
    usable: skill.validationResult.valid && skill.metadata.enabled !== false,
  }));
}

// SkillInfo carries no validation result, so the listed name, body and
// frontmatter issues (absent from older daemons) are held to the local rules.
function remoteCandidates(skills: readonly SkillInfo[]): GuidelinesCandidate[] {
  return skills.map((skill) => ({
    name: skill.name,
    usable:
      skill.enabled !== false &&
      validateSkillDefinition({
        metadata: skill,
        systemPrompt: skill.content ?? '',
        frontmatterIssues: skill.frontmatterIssues,
      }).valid,
  }));
}

/**
 * Append `directive` to `systemPrompt` only when a usable skill named
 * `guidelinesSkillName` is among `candidates`. The directive tells the
 * orchestrator (and, transitively, each subagent) to invoke the guidelines
 * skill itself — which is what loads the actual repo-specific guidance.
 *
 * When the guidelines skill is absent, invalid, or disabled, the prompt is
 * returned unchanged so the model is never told to invoke a skill it cannot
 * successfully load (which is what produced the `Skill "<name>" not found`
 * error before).
 */
function injectCustomGuidelines(
  systemPrompt: string,
  candidates: readonly GuidelinesCandidate[],
  guidelinesSkillName: string,
  directive: string
): string {
  const hasGuidelines = candidates.some(
    (candidate) =>
      candidate.usable &&
      sanitizeSkillName(candidate.name) === guidelinesSkillName
  );
  return hasGuidelines
    ? appendDirective(systemPrompt, directive)
    : systemPrompt;
}

/**
 * Splice the `review-guidelines` invocation directive into the `review` skill's
 * system prompt when that skill is present in the repo.
 */
export function injectCustomReviewGuidelines(
  reviewSystemPrompt: string,
  allSkills: readonly Skill[]
): string {
  return injectCustomGuidelines(
    reviewSystemPrompt,
    localCandidates(allSkills),
    REVIEW_GUIDELINES_SKILL_NAME,
    CUSTOM_REVIEW_GUIDELINES_DIRECTIVE
  );
}

/**
 * {@link injectCustomReviewGuidelines} for a droid on another machine, judged
 * by the skills its daemon lists rather than this machine's.
 */
export function injectRemoteCustomReviewGuidelines(
  reviewSystemPrompt: string,
  remoteSkills: readonly SkillInfo[]
): string {
  return injectCustomGuidelines(
    reviewSystemPrompt,
    remoteCandidates(remoteSkills),
    REVIEW_GUIDELINES_SKILL_NAME,
    CUSTOM_REVIEW_GUIDELINES_DIRECTIVE
  );
}

/**
 * Splice the `security-review-guidelines` invocation directive into the
 * `security-review` / `deep-security-review` skill prompts when that skill is
 * present in the repo. Its rules may refine the shared security methodology
 * but cannot override its non-negotiable safety invariants.
 */
export function injectCustomSecurityReviewGuidelines(
  securityReviewSystemPrompt: string,
  allSkills: readonly Skill[]
): string {
  return injectCustomGuidelines(
    securityReviewSystemPrompt,
    localCandidates(allSkills),
    SECURITY_REVIEW_GUIDELINES_SKILL_NAME,
    CUSTOM_SECURITY_REVIEW_GUIDELINES_DIRECTIVE
  );
}
