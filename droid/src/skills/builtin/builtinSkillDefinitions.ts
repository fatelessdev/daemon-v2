import { FactoryEnv } from '@factory/environment';
import {
  formatDroidCommandForShell,
  resolveDroidCommand,
} from '@factory/runtime/cli';

import automationMemoryContent from '../../../builtin-skills/automation-memory/SKILL.md' with { type: 'text' };
import autoresearchContent from '../../../builtin-skills/autoresearch/SKILL.md' with { type: 'text' };
import browseWikiSkillContent from '../../../builtin-skills/browse-wiki/SKILL.md' with { type: 'text' };
import buildIosAppsContent from '../../../builtin-skills/build-ios-apps/SKILL.md' with { type: 'text' };
import cveEcosystemsMd from '../../../builtin-skills/cve-remediation/files/ecosystems.md' with { type: 'text' };
import cveImplementMd from '../../../builtin-skills/cve-remediation/files/implement.md' with { type: 'text' };
import cveInsightsJson from '../../../builtin-skills/cve-remediation/files/insights.json?raw' with { type: 'text' };
import cvePollPy from '../../../builtin-skills/cve-remediation/files/poll.py' with { type: 'text' };
import cveTriageMd from '../../../builtin-skills/cve-remediation/files/triage.md' with { type: 'text' };
import cveLegacyImplementMd from '../../../builtin-skills/cve-remediation/legacy/files/implement.md' with { type: 'text' };
import cveLegacyTaskPy from '../../../builtin-skills/cve-remediation/legacy/files/task.py' with { type: 'text' };
import cveLegacyTriageMd from '../../../builtin-skills/cve-remediation/legacy/files/triage.md' with { type: 'text' };
import cveLegacyOrchestratorMd from '../../../builtin-skills/cve-remediation/legacy/orchestrator.md' with { type: 'text' };
import cveLegacySetupMd from '../../../builtin-skills/cve-remediation/legacy/setup.md' with { type: 'text' };
import cveSetupMd from '../../../builtin-skills/cve-remediation/setup.md' with { type: 'text' };
import cveRemediationContent from '../../../builtin-skills/cve-remediation/SKILL.md' with { type: 'text' };
import datasetCreateJudgePy from '../../../builtin-skills/dataset-create/assets/judge.py' with { type: 'text' };
import datasetCreateLabelPy from '../../../builtin-skills/dataset-create/assets/label.py' with { type: 'text' };
import datasetCreateQaGuard from '../../../builtin-skills/dataset-create/assets/qa-guard.sh' with { type: 'text' };
import datasetCreateContent from '../../../builtin-skills/dataset-create/SKILL.md' with { type: 'text' };
import datasetMaintenanceContent from '../../../builtin-skills/dataset-maintenance/SKILL.md' with { type: 'text' };
import datasetUpdateContent from '../../../builtin-skills/dataset-update/SKILL.md' with { type: 'text' };
import deepSecurityReviewContent from '../../../builtin-skills/deep-security-review/SKILL.md' with { type: 'text' };
import evalHillclimbContent from '../../../builtin-skills/eval-hillclimb/SKILL.md' with { type: 'text' };
import evalRunsContent from '../../../builtin-skills/eval-runs/SKILL.md' with { type: 'text' };
import excelContent from '../../../builtin-skills/excel/SKILL.md' with { type: 'text' };
import faultLineCheckMd from '../../../builtin-skills/fault-line/files/check.md' with { type: 'text' };
import faultLineMapMd from '../../../builtin-skills/fault-line/files/map.md' with { type: 'text' };
import faultLineReferencePdfJson from '../../../builtin-skills/fault-line/files/reference.pdf.json?raw' with { type: 'text' };
import faultLineReportMd from '../../../builtin-skills/fault-line/files/report.md' with { type: 'text' };
import faultLineRiskAreasMd from '../../../builtin-skills/fault-line/files/risk-areas.md' with { type: 'text' };
import faultLineRulesMd from '../../../builtin-skills/fault-line/files/rules.md' with { type: 'text' };
import faultLineSweepMd from '../../../builtin-skills/fault-line/files/sweep.md' with { type: 'text' };
import faultLineContent from '../../../builtin-skills/fault-line/SKILL.md' with { type: 'text' };
import fixPullRequestContent from '../../../builtin-skills/fix-pull-request/SKILL.md' with { type: 'text' };
import incidentContent from '../../../builtin-skills/incident/SKILL.md' with { type: 'text' };
import initSkillContent from '../../../builtin-skills/init/SKILL.md' with { type: 'text' };
import installCodeReviewAzureDevops from '../../../builtin-skills/install-code-review/azure-devops.md' with { type: 'text' };
import installCodeReviewBitbucket from '../../../builtin-skills/install-code-review/bitbucket.md' with { type: 'text' };
import installCodeReviewContent from '../../../builtin-skills/install-code-review/SKILL.md' with { type: 'text' };
import installQaContent from '../../../builtin-skills/install-qa/SKILL.md' with { type: 'text' };
import runTriagePy from '../../../builtin-skills/install-triage/assets/run_triage.py' with { type: 'text' };
import installTriageTemplate from '../../../builtin-skills/install-triage/SKILL.md' with { type: 'text' };
import installWikiContent from '../../../builtin-skills/install-wiki/SKILL.md' with { type: 'text' };
import learnReviewGuidelinesClassifyPy from '../../../builtin-skills/learn-review-guidelines/assets/classify.py' with { type: 'text' };
import learnReviewGuidelinesMinePy from '../../../builtin-skills/learn-review-guidelines/assets/mine.py' with { type: 'text' };
import learnReviewGuidelinesTemplate from '../../../builtin-skills/learn-review-guidelines/SKILL.md' with { type: 'text' };
import migrateContent from '../../../builtin-skills/migrate/SKILL.md' with { type: 'text' };
import pdfDocumentContent from '../../../builtin-skills/pdf-document/SKILL.md' with { type: 'text' };
import powerpointContent from '../../../builtin-skills/powerpoint/SKILL.md' with { type: 'text' };
import prRiskAssessmentContent from '../../../builtin-skills/pr-risk-assessment/SKILL.md' with { type: 'text' };
import pullRequestLayerManifestManual from '../../../builtin-skills/pull-request-layer-manifest/manual.md' with { type: 'text' };
import pullRequestLayerManifestContent from '../../../builtin-skills/pull-request-layer-manifest/SKILL.md' with { type: 'text' };
import reviewSkillContent from '../../../builtin-skills/review/SKILL.md' with { type: 'text' };
import reviewRecallSkillContent from '../../../builtin-skills/review/SKILL.recall.md' with { type: 'text' };
import securityReviewContent from '../../../builtin-skills/security-review/SKILL.md' with { type: 'text' };
import { buildSessionNavigationVariants } from '../../../builtin-skills/session-navigation/searchSessions';
import sessionNavigationContent from '../../../builtin-skills/session-navigation/SKILL.md' with { type: 'text' };
import prepareCheckoutScript from '../../../builtin-skills/setup-environment/prepare-checkout.sh' with { type: 'text' };
import setupEnvironmentContent from '../../../builtin-skills/setup-environment/SKILL.md' with { type: 'text' };
import submitForReviewScript from '../../../builtin-skills/setup-environment/submit-for-review.py' with { type: 'text' };
import sharedContextContent from '../../../builtin-skills/shared-context/SKILL.md' with { type: 'text' };
import simplifySkillContent from '../../../builtin-skills/simplify/SKILL.md' with { type: 'text' };
import visualizeContent from '../../../builtin-skills/visualize/SKILL.md' with { type: 'text' };
import wikiContent from '../../../builtin-skills/wiki/SKILL.md' with { type: 'text' };
import wikiVideoGenContent from '../../../builtin-skills/wiki-video-gen/SKILL.md' with { type: 'text' };
import wordDocumentContent from '../../../builtin-skills/word-document/SKILL.md' with { type: 'text' };
import missionLedgerContent from '../../../builtin-skills/workstream-ledger/SKILL.md' with { type: 'text' };
import { getEnv } from '@/environment';
import {
  DEFINE_MISSION_SKILLS_PROMPT,
  MISSION_PLANNING_PROMPT,
  MISSION_WORKER_BASE_PROMPT,
  REFACTORING_PLAYBOOK_PROMPT,
  SCRUTINY_VALIDATOR_PROMPT,
  SKILL_NAME_MISSION_WORKER_BASE,
  SKILL_NAME_SCRUTINY_VALIDATOR,
  SKILL_NAME_USER_TESTING_VALIDATOR,
  TUI_APPLICATION_PLAYBOOK_PROMPT,
  TUISTORY_SYSTEM_PROMPT,
  USER_TESTING_VALIDATOR_PROMPT,
} from '@/skills/builtin/constants';
import {
  defineBuiltinSkill,
  defineBuiltinSkills,
  loadBuiltinSkill,
  resolveWebLookupPlaceholders,
} from '@/skills/builtin/loadBuiltinSkill';

function buildBuiltinSkillDefinitions() {
  const installDependencies = loadBuiltinSkill(setupEnvironmentContent);
  const installOnlyNotice =
    'This is an install-only Computer setup session. It cannot submit an Environment draft for review.';
  installDependencies.metadata.description = installOnlyNotice;
  installDependencies.systemPrompt = installDependencies.systemPrompt
    .replace(
      /## Prepare the selected repositories[\s\S]*?## Install project dependencies\n\n/,
      `Before installing dependencies, tell the user: “${installOnlyNotice}” To submit a draft, direct them to the original “Set up with Droid” chat. Do not ask for approval or offer a definition file to save.\n\n## Install project dependencies\n\n`
    )
    .split('\n## Verify a baseline for each repository')[0]!
    .trimEnd();
  const installTriageContent = installTriageTemplate.replace(
    '{{RUN_TRIAGE_PY}}',
    runTriagePy.trimEnd()
  );
  // `droid` on PATH can be another install, or absent (desktop bundles its
  // own), so dataset and walkthrough skills name the CLI running this
  // session. Harbor is pinned to the hosted runner's version so local runs
  // score the same way.
  const droid = formatDroidCommandForShell(
    resolveDroidCommand(getEnv().env === FactoryEnv.Development)
  );
  const droidDataset = `${droid} dataset `;
  // Only the commands the agent runs: SKILL.md also quotes the session
  // prompt's `droid pull-request walkthrough`, which must keep matching it.
  const withDroidPullRequestManifest = (content: string) =>
    content.replaceAll(
      'droid pull-request manifest-',
      () => `${droid} pull-request manifest-`
    );
  // Function replacers, so a `$` sequence in the scripts is never read as a
  // replacement pattern.
  const learnReviewGuidelinesContent = learnReviewGuidelinesTemplate
    .replace('{{MINE_PY}}', () => learnReviewGuidelinesMinePy.trimEnd())
    .replace('{{CLASSIFY_PY}}', () =>
      learnReviewGuidelinesClassifyPy.trimEnd()
    );
  const sessionNavigationVariants = buildSessionNavigationVariants(
    sessionNavigationContent
  );
  return {
    init: loadBuiltinSkill(initSkillContent),
    review: loadBuiltinSkill(reviewSkillContent),
    /** Replaces `review` when the ReviewRecallSkill flag is on. */
    reviewRecall: loadBuiltinSkill(reviewRecallSkillContent),
    /** Replaces `sessionNavigation` when SearchSessions is enabled. */
    sessionNavigationSearchSessions: loadBuiltinSkill(
      sessionNavigationVariants.searchSessions
    ),
    /** Loaded only when the LearnedReviewGuidelines flag is on. */
    learnReviewGuidelines: loadBuiltinSkill(learnReviewGuidelinesContent),
    sessionNavigation: loadBuiltinSkill(sessionNavigationVariants.original),
    /** Loaded only while `areAutomationMemoryToolsEnabled()` (the AutomationMemoryTools flag on and not airgapped). */
    automationMemory: loadBuiltinSkill(automationMemoryContent),
    installWiki: loadBuiltinSkill(installWikiContent),
    wiki: loadBuiltinSkill(wikiContent),
    wikiVideoGen: loadBuiltinSkill(wikiVideoGenContent),
    incident: loadBuiltinSkill(incidentContent),
    installCodeReview: loadBuiltinSkill(installCodeReviewContent, [
      { relativePath: 'bitbucket.md', content: installCodeReviewBitbucket },
      {
        relativePath: 'azure-devops.md',
        content: installCodeReviewAzureDevops,
      },
    ]),
    installQa: loadBuiltinSkill(installQaContent),
    migrate: loadBuiltinSkill(migrateContent),
    /**
     * Missions 2.0 Ledger instructions. Injected into the orchestrator's
     * system prompt while Ledger is on; never offered as a skill.
     */
    missionLedger: loadBuiltinSkill(missionLedgerContent),
    installTriage: loadBuiltinSkill(installTriageContent),
    securityReview: loadBuiltinSkill(securityReviewContent),
    deepSecurityReview: loadBuiltinSkill(deepSecurityReviewContent),
    simplify: loadBuiltinSkill(simplifySkillContent),
    fixPullRequest: loadBuiltinSkill(fixPullRequestContent),
    browseWiki: loadBuiltinSkill(browseWikiSkillContent),
    pullRequestLayerManifest: loadBuiltinSkill(
      withDroidPullRequestManifest(pullRequestLayerManifestContent),
      [
        {
          relativePath: 'manual.md',
          content: withDroidPullRequestManifest(pullRequestLayerManifestManual),
        },
      ]
    ),
    pdfDocument: loadBuiltinSkill(pdfDocumentContent),
    powerpoint: loadBuiltinSkill(powerpointContent),
    prRiskAssessment: loadBuiltinSkill(prRiskAssessmentContent),
    /** Loaded only when the AutoEvalPipeline flag is on; add new evaluation skills here. */
    evaluation: [
      {
        content: datasetCreateContent,
        files: [
          { relativePath: 'assets/judge.py', content: datasetCreateJudgePy },
          { relativePath: 'assets/label.py', content: datasetCreateLabelPy },
          { relativePath: 'assets/qa-guard.sh', content: datasetCreateQaGuard },
        ],
      },
      { content: datasetUpdateContent },
      { content: datasetMaintenanceContent },
      { content: evalRunsContent },
      { content: evalHillclimbContent },
    ].map(({ content, files }) =>
      loadBuiltinSkill(
        content.replaceAll('droid dataset ', droidDataset),
        files
      )
    ),
    excel: loadBuiltinSkill(excelContent),
    sharedContext: loadBuiltinSkill(sharedContextContent),
    /** Missions 2.0 orchestrators and agents, when workstream tasks are on. */
    autoresearch: loadBuiltinSkill(autoresearchContent),
    /**
     * Missions 2.0 orchestrators and agents, when the CveRemediationSkill flag
     * is on.
     */
    cveRemediation: loadBuiltinSkill(cveRemediationContent, [
      { relativePath: 'setup.md', content: cveSetupMd },
      { relativePath: 'files/ecosystems.md', content: cveEcosystemsMd },
      { relativePath: 'files/implement.md', content: cveImplementMd },
      { relativePath: 'files/insights.json', content: cveInsightsJson },
      { relativePath: 'files/poll.py', content: cvePollPy },
      { relativePath: 'files/triage.md', content: cveTriageMd },
      {
        relativePath: 'legacy/orchestrator.md',
        content: cveLegacyOrchestratorMd,
      },
      { relativePath: 'legacy/setup.md', content: cveLegacySetupMd },
      {
        relativePath: 'legacy/files/implement.md',
        content: cveLegacyImplementMd,
      },
      { relativePath: 'legacy/files/task.py', content: cveLegacyTaskPy },
      { relativePath: 'legacy/files/triage.md', content: cveLegacyTriageMd },
    ]),
    wordDocument: loadBuiltinSkill(wordDocumentContent),
    /** Standard sessions, when the FaultLine flag is on. */
    faultLine: loadBuiltinSkill(faultLineContent, [
      { relativePath: 'files/check.md', content: faultLineCheckMd },
      { relativePath: 'files/map.md', content: faultLineMapMd },
      {
        relativePath: 'files/reference.pdf.json',
        content: faultLineReferencePdfJson,
      },
      { relativePath: 'files/report.md', content: faultLineReportMd },
      { relativePath: 'files/risk-areas.md', content: faultLineRiskAreasMd },
      { relativePath: 'files/rules.md', content: faultLineRulesMd },
      { relativePath: 'files/sweep.md', content: faultLineSweepMd },
    ]),
    buildIosApps: loadBuiltinSkill(buildIosAppsContent),
    /** Computer setup sessions only. */
    setupEnvironment: loadBuiltinSkill(setupEnvironmentContent, [
      { relativePath: 'prepare-checkout.sh', content: prepareCheckoutScript },
      { relativePath: 'submit-for-review.py', content: submitForReviewScript },
    ]),
    installDependencies,
    /** Desktop and web sessions only. */
    visualize: loadBuiltinSkill(visualizeContent),
    orchestrator: defineBuiltinSkills([
      {
        name: 'mission-planning',
        description:
          'Guides the orchestrator through the planning phase with the user.',
        systemPrompt: MISSION_PLANNING_PROMPT,
      },
      {
        name: 'define-mission-skills',
        description:
          'Guides the orchestrator through designing worker types and their skills.',
        systemPrompt: DEFINE_MISSION_SKILLS_PROMPT,
      },
      {
        name: 'refactoring-playbook',
        description:
          'Playbook for code modernization, architecture migrations, and large-scale refactoring. Provides guidance on characterization testing, strangler fig pattern, incremental migration, and behavior preservation.',
        systemPrompt: REFACTORING_PLAYBOOK_PROMPT,
      },
      {
        name: 'tui-application-playbook',
        description:
          'Playbook for terminal user interface (TUI) application missions. Provides guidance on vertical slice milestones, walking skeleton, TUI/backend workers, tuistory-based manual verification, and quality enforcement.',
        systemPrompt: TUI_APPLICATION_PLAYBOOK_PROMPT,
      },
    ]),
    tuistory: defineBuiltinSkill({
      name: 'tuistory',
      description:
        'Automates terminal user interface (TUI) testing. Use when you need to launch, interact with, test, or debug terminal applications, capture TUI snapshots, or automate terminal inputs.',
      systemPrompt: TUISTORY_SYSTEM_PROMPT,
    }),
    worker: defineBuiltinSkills([
      {
        name: SKILL_NAME_MISSION_WORKER_BASE,
        description:
          'Base procedures for all mission workers: startup, cleanup, and handoff.',
        systemPrompt: resolveWebLookupPlaceholders(MISSION_WORKER_BASE_PROMPT),
      },
      {
        name: SKILL_NAME_SCRUTINY_VALIDATOR,
        description:
          'Scrutiny validation: runs validators, spawns review subagents, synthesizes results. Auto-injected by system when milestone completes.',
        systemPrompt: SCRUTINY_VALIDATOR_PROMPT,
      },
      {
        name: SKILL_NAME_USER_TESTING_VALIDATOR,
        description:
          'User testing validation: determines testable assertions, sets up env, spawns flow validators, synthesizes results. Auto-injected by system when milestone completes.',
        systemPrompt: USER_TESTING_VALIDATOR_PROMPT,
      },
    ]),
  };
}

let definitions: ReturnType<typeof buildBuiltinSkillDefinitions> | undefined;

/**
 * Every builtin skill, parsed from its SKILL.md on the first call and shared
 * afterwards. Parsing 32 frontmatter documents is CPU work no process needs
 * before its first session asks for skills, so nothing here runs at import.
 */
export function getBuiltinSkillDefinitions(): ReturnType<
  typeof buildBuiltinSkillDefinitions
> {
  definitions ??= buildBuiltinSkillDefinitions();
  return definitions;
}
