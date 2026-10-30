import shellquote from 'shell-quote';

import { FactoryEnv } from '@factory/environment';
import { resolveDroidCommand } from '@factory/runtime/cli';

import browseWikiSkillContent from '../../../builtin-skills/browse-wiki/SKILL.md' with { type: 'text' };
import buildIosAppsContent from '../../../builtin-skills/build-ios-apps/SKILL.md' with { type: 'text' };
import createSoftwareFactoryTeamContent from '../../../builtin-skills/create-software-factory-team/SKILL.md' with { type: 'text' };
import createSoftwareFactoryWorkstreamActivation from '../../../builtin-skills/create-software-factory-workstream/references/activation.md' with { type: 'text' };
import createSoftwareFactoryWorkstreamInterview from '../../../builtin-skills/create-software-factory-workstream/references/interview.md' with { type: 'text' };
import createSoftwareFactoryWorkstreamContent from '../../../builtin-skills/create-software-factory-workstream/SKILL.md' with { type: 'text' };
import datasetCreateJudgePy from '../../../builtin-skills/dataset-create/assets/judge.py' with { type: 'text' };
import datasetCreateContent from '../../../builtin-skills/dataset-create/SKILL.md' with { type: 'text' };
import datasetUpdateContent from '../../../builtin-skills/dataset-update/SKILL.md' with { type: 'text' };
import deepSecurityReviewContent from '../../../builtin-skills/deep-security-review/SKILL.md' with { type: 'text' };
import detectOverlappingWorkstreamsContent from '../../../builtin-skills/detect-overlapping-workstreams/SKILL.md' with { type: 'text' };
import evalHillclimbContent from '../../../builtin-skills/eval-hillclimb/SKILL.md' with { type: 'text' };
import evalRunsContent from '../../../builtin-skills/eval-runs/SKILL.md' with { type: 'text' };
import excelContent from '../../../builtin-skills/excel/SKILL.md' with { type: 'text' };
import experimentLedgerContent from '../../../builtin-skills/experiment-ledger/SKILL.md' with { type: 'text' };
import handoffToDroidComputerContent from '../../../builtin-skills/handoff-to-droid-computer/SKILL.md' with { type: 'text' };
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
import listenerContent from '../../../builtin-skills/listener/SKILL.md' with { type: 'text' };
import listenersContent from '../../../builtin-skills/listeners/SKILL.md' with { type: 'text' };
import migrateContent from '../../../builtin-skills/migrate/SKILL.md' with { type: 'text' };
import missionLedgerContent from '../../../builtin-skills/mission-ledger/SKILL.md' with { type: 'text' };
import pdfDocumentContent from '../../../builtin-skills/pdf-document/SKILL.md' with { type: 'text' };
import powerpointContent from '../../../builtin-skills/powerpoint/SKILL.md' with { type: 'text' };
import prRiskAssessmentContent from '../../../builtin-skills/pr-risk-assessment/SKILL.md' with { type: 'text' };
import pullRequestLayerManifestContent from '../../../builtin-skills/pull-request-layer-manifest/SKILL.md' with { type: 'text' };
import recommendSoftwareFactoryWorkstreamsContent from '../../../builtin-skills/recommend-software-factory-workstreams/SKILL.md' with { type: 'text' };
import reviewSkillContent from '../../../builtin-skills/review/SKILL.md' with { type: 'text' };
import reviewRecallSkillContent from '../../../builtin-skills/review/SKILL.recall.md' with { type: 'text' };
import securityReviewContent from '../../../builtin-skills/security-review/SKILL.md' with { type: 'text' };
import { buildSessionNavigationVariants } from '../../../builtin-skills/session-navigation/searchSessions';
import sessionNavigationContent from '../../../builtin-skills/session-navigation/SKILL.md' with { type: 'text' };
import sharedContextContent from '../../../builtin-skills/shared-context/SKILL.md' with { type: 'text' };
import simplifySkillContent from '../../../builtin-skills/simplify/SKILL.md' with { type: 'text' };
import softwareFactoryContent from '../../../builtin-skills/software-factory/SKILL.md' with { type: 'text' };
import softwareFactoryDbContent from '../../../builtin-skills/software-factory-db/SKILL.md' with { type: 'text' };
import softwareFactoryWriteSpecContent from '../../../builtin-skills/software-factory-write-spec/SKILL.md' with { type: 'text' };
import suggestImprovementsContent from '../../../builtin-skills/suggest-improvements/SKILL.md' with { type: 'text' };
import visualizeContent from '../../../builtin-skills/visualize/SKILL.md' with { type: 'text' };
import wikiContent from '../../../builtin-skills/wiki/SKILL.md' with { type: 'text' };
import wikiVideoGenContent from '../../../builtin-skills/wiki-video-gen/SKILL.md' with { type: 'text' };
import wordDocumentContent from '../../../builtin-skills/word-document/SKILL.md' with { type: 'text' };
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
  const installTriageContent = installTriageTemplate.replace(
    '{{RUN_TRIAGE_PY}}',
    runTriagePy.trimEnd()
  );
  // `droid` on PATH can be another install, or absent (desktop bundles its
  // own), so dataset skills name the CLI running this session. Harbor is
  // pinned to the hosted runner's version so local runs score the same way.
  const { execPath, prefixArgs } = resolveDroidCommand(
    getEnv().env === FactoryEnv.Development
  );
  const droidDataset = `${shellquote.quote([execPath, ...prefixArgs])} dataset `;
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
    softwareFactory: loadBuiltinSkill(softwareFactoryContent),
    suggestImprovements: loadBuiltinSkill(suggestImprovementsContent),
    browseWiki: loadBuiltinSkill(browseWikiSkillContent),
    // The Skill tool delivers 64 KiB of a result, so the creation-only
    // sections ship as references beside the SKILL.md the regeneration path
    // reads whole.
    createSoftwareFactoryWorkstream: loadBuiltinSkill(
      createSoftwareFactoryWorkstreamContent,
      [
        {
          relativePath: 'references/interview.md',
          content: createSoftwareFactoryWorkstreamInterview,
        },
        {
          relativePath: 'references/activation.md',
          content: createSoftwareFactoryWorkstreamActivation,
        },
      ]
    ),
    createSoftwareFactoryTeam: loadBuiltinSkill(
      createSoftwareFactoryTeamContent
    ),
    softwareFactoryDb: loadBuiltinSkill(softwareFactoryDbContent),
    detectOverlappingWorkstreams: loadBuiltinSkill(
      detectOverlappingWorkstreamsContent
    ),
    pullRequestLayerManifest: loadBuiltinSkill(pullRequestLayerManifestContent),
    recommendSoftwareFactoryWorkstreams: loadBuiltinSkill(
      recommendSoftwareFactoryWorkstreamsContent
    ),
    softwareFactoryWriteSpec: loadBuiltinSkill(softwareFactoryWriteSpecContent),
    pdfDocument: loadBuiltinSkill(pdfDocumentContent),
    powerpoint: loadBuiltinSkill(powerpointContent),
    prRiskAssessment: loadBuiltinSkill(prRiskAssessmentContent),
    /** Loaded only when the AutoEvalPipeline flag is on; add new evaluation skills here. */
    evaluation: [
      {
        content: datasetCreateContent,
        files: [{ relativePath: 'judge.py', content: datasetCreateJudgePy }],
      },
      { content: datasetUpdateContent },
      { content: evalRunsContent },
      { content: evalHillclimbContent },
    ].map(({ content, files }) =>
      loadBuiltinSkill(
        content.replaceAll('droid dataset ', droidDataset),
        files
      )
    ),
    excel: loadBuiltinSkill(excelContent),
    experimentLedger: loadBuiltinSkill(experimentLedgerContent),
    sharedContext: loadBuiltinSkill(sharedContextContent),
    /** Missions 2.0 orchestrators, when the Listeners flag is on. */
    listeners: loadBuiltinSkill(listenersContent),
    /** Listener sessions, when the Listeners flag is on. */
    listener: loadBuiltinSkill(listenerContent),
    handoffToDroidComputer: loadBuiltinSkill(handoffToDroidComputerContent),
    wordDocument: loadBuiltinSkill(wordDocumentContent),
    buildIosApps: loadBuiltinSkill(buildIosAppsContent),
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
