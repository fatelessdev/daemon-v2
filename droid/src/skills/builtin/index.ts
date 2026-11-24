import fs from 'fs/promises';
import path from 'path';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  MissionV2SessionKind,
  SESSION_TAG_SOFTWARE_FACTORY_CHAT,
  SESSION_TAG_SOFTWARE_FACTORY_SKILLS_REGENERATION,
  SESSION_TAG_SOFTWARE_FACTORY_SUBAGENT,
  SESSION_TAG_SOFTWARE_FACTORY_TEAM_CREATION,
  SESSION_TAG_SOFTWARE_FACTORY_WORKER,
  SESSION_TAG_SOFTWARE_FACTORY_WORKSTREAM_CREATION,
} from '@factory/common/session';
import { type Skill } from '@factory/common/settings';
import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import {
  PullRequestLayerManifestActor,
  SessionOrigin,
} from '@factory/droid-sdk-core/protocol/session';
import {
  SettingsLevel,
  SkillLocation,
} from '@factory/droid-sdk-core/protocol/settings';
import { getFlag } from '@factory/runtime/feature-flags';
import { loadSkillFile } from '@factory/runtime/frontmatter';
import { SettingsOrigin } from '@factory/runtime/settings';
import { assertNever } from '@factory/utils/errors';
import {
  getMissionV2SessionTagMetadata,
  getPullRequestLayerManifestActor,
  isInMissionV2Session,
  isListenerSession,
} from '@factory/utils/session';

import { isSearchSessionsToolEnabled } from '@/feature-flags/service';
import { getAgentSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import { isMissionsV2SharedContextEnabled } from '@/services/mission/missionV2Access';
import {
  getDecompSessionTypeFromTags,
  isMissionV1Session,
} from '@/services/mission/sessionTags';
import { getHackbotSkillLock } from '@/services/mission-v2/profile';
import { getSessionService } from '@/services/SessionService';
import { AGENT_BROWSER_BASE_PROMPT } from '@/skills/builtin/agent-browser/prompt';
import { getBuiltinSkillDefinitions } from '@/skills/builtin/builtinSkillDefinitions';
import { AGENT_BROWSER_SKILL_DESKTOP_CDP_SECTION } from '@/skills/builtin/constants';
import {
  defineBuiltinSkill,
  materializeBuiltinSkillFiles,
  resolveWebLookupPlaceholders,
} from '@/skills/builtin/loadBuiltinSkill';
import type {
  BuiltinSkillDefinitions,
  GetAllSkillsOptions,
} from '@/skills/builtin/types';
import { SkillBucket } from '@/skills/enums';
import {
  buildDisabledSkillsLedger,
  resolveEffectiveSkills,
} from '@/skills/resolveEffectiveSkills';
import type {
  EffectiveSkillsResolution,
  SkillBucketInput,
} from '@/skills/types';
import { DynamicContextDiscovery } from '@/utils/dynamicContextDiscovery';

import type { SkillSettingsHierarchyLevel } from '@factory/runtime/settings';

const SKILL_PROMPT_FILE = 'SKILL.md';

function isSafeMissionId(missionId: string): boolean {
  const trimmed = missionId.trim();
  if (trimmed.length === 0 || trimmed !== missionId) {
    return false;
  }

  if (path.isAbsolute(trimmed)) {
    return false;
  }

  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
  ) {
    return false;
  }

  return trimmed === path.basename(trimmed);
}

async function findMissionSkillDirectories(
  skillsDir: string
): Promise<string[]> {
  async function search(dir: string, visited: Set<string>): Promise<string[]> {
    let realPath: string;
    try {
      realPath = await fs.realpath(dir);
    } catch {
      return [];
    }
    if (visited.has(realPath)) return [];
    visited.add(realPath);

    let entries: Array<{
      name: string;
      isDirectory: () => boolean;
      isSymbolicLink: () => boolean;
    }>;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }

    const results = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
        .map(async (entry) => {
          const entryPath = path.join(dir, entry.name);
          try {
            await fs.access(path.join(entryPath, SKILL_PROMPT_FILE));
            return [entryPath];
          } catch {
            return search(entryPath, visited);
          }
        })
    );

    return results.flat();
  }

  return search(skillsDir, new Set());
}

async function loadMissionSkills(missionId?: string): Promise<Skill[]> {
  if (!missionId || !isSafeMissionId(missionId)) {
    return [];
  }

  const skillsDir = path.join(
    getMissionFileService(missionId).getMissionDir(),
    'skills'
  );
  const skillDirPaths = await findMissionSkillDirectories(skillsDir);
  const loaded = await Promise.all(
    skillDirPaths.map((skillDirPath) =>
      loadSkillFile(
        path.join(skillDirPath, SKILL_PROMPT_FILE),
        SkillLocation.Project
      )
    )
  );

  return loaded.filter((skill): skill is Skill => skill !== null);
}

function getBuiltinAgentBrowserSkill(): Skill {
  const hasDesktopCdp = Boolean(
    process.env.FACTORY_DESKTOP_CDP_PORT && process.env.AGENT_BROWSER_CDP
  );
  const systemPrompt = resolveWebLookupPlaceholders(
    hasDesktopCdp
      ? AGENT_BROWSER_BASE_PROMPT.replace(
          '# agent-browser core',
          `# agent-browser core\n${AGENT_BROWSER_SKILL_DESKTOP_CDP_SECTION}`
        )
      : AGENT_BROWSER_BASE_PROMPT
  );

  return defineBuiltinSkill({
    name: 'agent-browser',
    description:
      'Automates browsers and Electron desktop apps (VS Code, Slack, Discord, Figma, Notion, Spotify, etc.) for testing, form filling, screenshots, and data extraction. Use when the user needs to navigate, interact with, test, or extract data from any website or Electron desktop app. Prefer dedicated tools for simple searches, documentation lookups, or app data when they cover the task.',
    systemPrompt,
  });
}

/** Only the desktop and web chat render `<droid-visualization>` tags. */
function isVisualizationRenderingSession(): boolean {
  const origin = getSessionService().getCurrentSessionOrigin();
  return origin === SessionOrigin.Desktop || origin === SessionOrigin.Web;
}

function getBuiltinBuildIosAppsSkill(
  builtin: BuiltinSkillDefinitions
): Skill | null {
  const isDesktopMac =
    process.platform === 'darwin' &&
    Boolean(
      process.env.FACTORY_DESKTOP_CDP_PORT && process.env.AGENT_BROWSER_CDP
    );
  return isDesktopMac ? builtin.buildIosApps : null;
}

/**
 * Get built-in skills filtered by session type and feature flags.
 * - Orchestrator sessions get orchestrator skills
 * - Worker sessions get worker skills
 * - Standard sessions get agent-browser skill only
 * - Wiki-gated skills are included only when the Wiki feature flag is enabled
 * - Incident response is available in every session
 * - Handoff-to-droid-computer is included only when the Subagents Remote
 *   Execution feature flag is enabled
 * - build-ios-apps is included only for macOS desktop-spawned sessions when
 *   the Build iOS Apps Skill feature flag is enabled
 * - pr-risk-assessment is included only when the PR Risk Assessment feature
 *   flag is enabled
 * - visualize is included only for desktop and web sessions
 * - review uses the recall-oriented skill content, and learn-review-guidelines
 *   ships, only when the Review Recall Skill feature flag is enabled
 * - Evaluation skills ship to standard sessions only when the AutoEvalPipeline
 *   flag is enabled, matching the evaluation tools they depend on
 * - Software Factory workstream/team creation sessions (by session tag) get
 *   the matching creation skill plus the software-factory-db skill
 * - Software Factory skills-regeneration sessions get the workstream creation
 *   skill and the software-factory-db skill, because they re-run the creation
 *   template against a workstream that already exists
 * - detect-overlapping-workstreams ships to every standard session, which is
 *   both what makes it slash-invocable and how the workstream-creation session
 *   (a standard session carrying a tag) receives it
 * - Persistent Software Factory chat sessions get the workstream creation
 *   skills so creation interviews can run without opening a second session
 * - recommend-software-factory-workstreams ships wherever Software Factory is
 *   enabled, and in chat and workstream creation sessions
 * - When Software Factory is enabled, its assistant, improvements, store,
 *   workstream creation, and spec skills are available in every session
 * - Tagged Software Factory sessions force-load their workflow-specific skills
 *   and store guidance even if the general feature flag is off
 * - Software Factory Task children get store/spec skills even with the flag off
 * - migrate is withheld from missions v1 orchestrators and workers under
 *   either marker system (structured mission tag or bare name tag) and from
 *   Missions 2.0 agents; a Missions 2.0 orchestrator gets it only while
 *   mission_ledger passes, where it turns on Ledger
 * - With Missions 2.0 and Listeners on, a Missions 2.0 session drops the
 *   Software Factory workstream skills; its orchestrator gets listeners and
 *   a listener gets listener
 */
function getBuiltinSkills({
  decompSessionType,
  isAutoEvalPipelineEnabled = false,
  isBuildIosAppsEnabled = false,
  isExperimentLedgerEnabled = false,
  isLearnedReviewGuidelinesEnabled = false,
  isMissionLedgerEnabled = false,
  isMissionsV2Enabled = false,
  isReviewRecallSkillEnabled = false,
  isSearchSessionsEnabled,
  isRiskAssessmentEnabled = false,
  isSoftwareFactoryEnabled = false,
  isSubagentsRemoteExecutionEnabled = false,
  isListenersEnabled = false,
}: {
  decompSessionType?: DecompSessionType;
  isAutoEvalPipelineEnabled?: boolean;
  isBuildIosAppsEnabled?: boolean;
  isExperimentLedgerEnabled?: boolean;
  isLearnedReviewGuidelinesEnabled?: boolean;
  isMissionLedgerEnabled?: boolean;
  isMissionsV2Enabled?: boolean;
  isReviewRecallSkillEnabled?: boolean;
  isSearchSessionsEnabled: boolean;
  isRiskAssessmentEnabled?: boolean;
  isSoftwareFactoryEnabled?: boolean;
  isSubagentsRemoteExecutionEnabled?: boolean;
  isListenersEnabled?: boolean;
}): Skill[] {
  const builtin = getBuiltinSkillDefinitions();
  const currentSessionTags = getSessionService().getCurrentSessionTags() ?? [];
  const isSoftwareFactoryWorkstreamCreation = currentSessionTags.some(
    (tag) => tag.name === SESSION_TAG_SOFTWARE_FACTORY_WORKSTREAM_CREATION
  );
  const isSoftwareFactoryTeamCreation = currentSessionTags.some(
    (tag) => tag.name === SESSION_TAG_SOFTWARE_FACTORY_TEAM_CREATION
  );
  const isSoftwareFactoryChat = currentSessionTags.some(
    (tag) => tag.name === SESSION_TAG_SOFTWARE_FACTORY_CHAT
  );
  // The Missions 2.0 Workstreams pane sends workstream questions and goals to
  // the orchestrator, which answers the questions and hands each goal to an
  // agent it spawns for the creation interview. Both need creation, spec, and
  // store guidance without a Software Factory session tag.
  const missionIdentity = getMissionV2SessionTagMetadata(currentSessionTags);
  const isMissionV2Session = missionIdentity !== undefined;
  const useListeners =
    isMissionV2Session && isMissionsV2Enabled && isListenersEnabled;
  const isSoftwareFactoryWorker = currentSessionTags.some(
    (tag) => tag.name === SESSION_TAG_SOFTWARE_FACTORY_WORKER
  );
  const isSoftwareFactorySubagent = currentSessionTags.some(
    (tag) => tag.name === SESSION_TAG_SOFTWARE_FACTORY_SUBAGENT
  );
  // A regeneration re-runs the creation template against a workstream that
  // already exists, so it needs creation and spec guidance alongside the
  // `droid sf` reference it reads and stamps with.
  const isSoftwareFactorySkillsRegeneration = currentSessionTags.some(
    (tag) => tag.name === SESSION_TAG_SOFTWARE_FACTORY_SKILLS_REGENERATION
  );
  const includeWorkstreamCreationSkills =
    isSoftwareFactoryEnabled ||
    isSoftwareFactoryWorkstreamCreation ||
    isSoftwareFactoryChat ||
    isSoftwareFactorySkillsRegeneration ||
    isMissionV2Session;
  const layerManifestActor =
    getPullRequestLayerManifestActor(currentSessionTags);

  const featureFlaggedSkills: Skill[] = [
    builtin.installQa,
    builtin.securityReview,
    builtin.deepSecurityReview,
    builtin.incident,
  ];
  if (isExperimentLedgerEnabled) {
    featureFlaggedSkills.push(builtin.experimentLedger);
  }
  if (isRiskAssessmentEnabled) {
    featureFlaggedSkills.push(builtin.prRiskAssessment);
  }
  if (isSoftwareFactoryEnabled || isSoftwareFactoryChat || isMissionV2Session) {
    featureFlaggedSkills.push(
      builtin.softwareFactory,
      builtin.suggestImprovements,
      builtin.softwareFactoryDb
    );
  }
  featureFlaggedSkills.push(builtin.wiki);
  featureFlaggedSkills.push(builtin.wikiVideoGen);
  featureFlaggedSkills.push(builtin.installWiki);
  featureFlaggedSkills.push(builtin.browseWiki);
  if (includeWorkstreamCreationSkills) {
    featureFlaggedSkills.push(builtin.createSoftwareFactoryWorkstream);
  }
  if (
    isSoftwareFactoryEnabled ||
    isSoftwareFactoryChat ||
    isSoftwareFactoryWorkstreamCreation
  ) {
    featureFlaggedSkills.push(builtin.recommendSoftwareFactoryWorkstreams);
  }
  if (isSoftwareFactoryTeamCreation) {
    featureFlaggedSkills.push(builtin.createSoftwareFactoryTeam);
  }
  if (
    !isSoftwareFactoryEnabled &&
    (isSoftwareFactoryWorkstreamCreation ||
      isSoftwareFactoryTeamCreation ||
      isSoftwareFactoryChat ||
      isSoftwareFactorySubagent ||
      isSoftwareFactorySkillsRegeneration)
  ) {
    featureFlaggedSkills.push(builtin.softwareFactoryDb);
  }
  if (
    includeWorkstreamCreationSkills ||
    isSoftwareFactoryWorker ||
    isSoftwareFactorySubagent
  ) {
    featureFlaggedSkills.push(builtin.softwareFactoryWriteSpec);
  }
  if (layerManifestActor === PullRequestLayerManifestActor.Worker) {
    featureFlaggedSkills.push(builtin.pullRequestLayerManifest);
  }
  if (isBuildIosAppsEnabled) {
    const buildIosAppsSkill = getBuiltinBuildIosAppsSkill(builtin);
    if (buildIosAppsSkill) {
      featureFlaggedSkills.push(buildIosAppsSkill);
    }
  }
  if (isVisualizationRenderingSession()) {
    featureFlaggedSkills.push(builtin.visualize);
  }

  if (useListeners) {
    if (missionIdentity?.kind === MissionV2SessionKind.Orchestrator) {
      featureFlaggedSkills.push(builtin.listeners);
    }
    const sessionId = getSessionService().getCurrentSessionId();
    if (
      sessionId !== null &&
      isListenerSession(sessionId, currentSessionTags)
    ) {
      featureFlaggedSkills.push(builtin.listener);
    }
  }

  // Listeners replace the Software Factory workstream flow in missions.
  const replacedSkills = new Set<Skill>(
    useListeners
      ? [
          builtin.softwareFactory,
          builtin.softwareFactoryDb,
          builtin.createSoftwareFactoryWorkstream,
          builtin.recommendSoftwareFactoryWorkstreams,
          builtin.detectOverlappingWorkstreams,
          builtin.suggestImprovements,
        ]
      : []
  );
  const sessionSkills = featureFlaggedSkills.filter(
    (skill) => !replacedSkills.has(skill)
  );

  if (decompSessionType === DecompSessionType.Orchestrator) {
    return [
      ...builtin.orchestrator,
      getBuiltinAgentBrowserSkill(),
      builtin.tuistory,
      ...sessionSkills,
    ];
  }
  if (decompSessionType === DecompSessionType.Worker) {
    return [
      ...builtin.worker,
      getBuiltinAgentBrowserSkill(),
      builtin.tuistory,
      ...sessionSkills,
    ];
  }
  return [
    getBuiltinAgentBrowserSkill(),
    builtin.tuistory,
    ...(replacedSkills.has(builtin.detectOverlappingWorkstreams)
      ? []
      : [builtin.detectOverlappingWorkstreams]),
    ...(isAutoEvalPipelineEnabled ? builtin.evaluation : []),
    builtin.init,
    // In a Missions 2.0 orchestrator, /migrate turns on Ledger.
    ...(isMissionV1Session(currentSessionTags) ||
    (isMissionV2Session &&
      !(
        isMissionLedgerEnabled &&
        missionIdentity.kind === MissionV2SessionKind.Orchestrator
      ))
      ? []
      : [builtin.migrate]),
    builtin.installCodeReview,
    builtin.installTriage,
    isReviewRecallSkillEnabled ? builtin.reviewRecall : builtin.review,
    ...(isLearnedReviewGuidelinesEnabled
      ? [builtin.learnReviewGuidelines]
      : []),
    builtin.simplify,
    isSearchSessionsEnabled
      ? builtin.sessionNavigationSearchSessions
      : builtin.sessionNavigation,
    builtin.pdfDocument,
    builtin.powerpoint,
    builtin.excel,
    builtin.wordDocument,
    ...sessionSkills,
  ];
}

/**
 * Map a settings hierarchy entry to its skill bucket by structured origin.
 * Exhaustive over `SettingsOrigin` with no default so a newly added origin
 * fails to compile here instead of silently dropping its skills; origins
 * that genuinely carry no skills return null explicitly.
 */
function classifySkillHierarchyLevel(
  entry: SkillSettingsHierarchyLevel
): { bucket: SkillBucket; sourceLabel: string } | null {
  switch (entry.origin) {
    case SettingsOrigin.OrgRemote:
      // Managed org settings carry no skills array (org skills arrive via
      // org plugins).
      return null;
    case SettingsOrigin.OrgPlugin:
      return { bucket: SkillBucket.OrgPlugin, sourceLabel: 'org plugin' };
    case SettingsOrigin.Runtime:
      return {
        bucket: SkillBucket.Runtime,
        sourceLabel: 'runtime --settings overlay',
      };
    case SettingsOrigin.RuntimeGenerated:
      return {
        bucket: SkillBucket.Runtime,
        sourceLabel: 'trusted runtime settings overlay',
      };
    case SettingsOrigin.Automation:
      return {
        bucket: SkillBucket.Automation,
        sourceLabel: entry.folderPath
          ? `automation (${entry.folderPath})`
          : 'automation',
      };
    case SettingsOrigin.Folder:
      return {
        bucket: SkillBucket.FolderDir,
        sourceLabel: entry.folderPath
          ? `folder (${entry.folderPath})`
          : 'folder',
      };
    case SettingsOrigin.ProjectSettings:
      return {
        bucket: SkillBucket.ProjectDir,
        sourceLabel: 'project (.factory)',
      };
    case SettingsOrigin.ProjectAgentDir:
      return {
        bucket: SkillBucket.ProjectDir,
        sourceLabel: 'project (.agents)',
      };
    case SettingsOrigin.ProjectPlugin:
      return {
        bucket: SkillBucket.ProjectPlugin,
        sourceLabel: 'project plugin',
      };
    case SettingsOrigin.UserSettings:
      return { bucket: SkillBucket.UserDir, sourceLabel: 'user (.factory)' };
    case SettingsOrigin.UserAgentDir:
      return { bucket: SkillBucket.UserDir, sourceLabel: 'user (.agents)' };
    case SettingsOrigin.UserPlugin:
      return { bucket: SkillBucket.UserPlugin, sourceLabel: 'user plugin' };
    case SettingsOrigin.Dynamic:
      // Statsig dynamic config parses the managed schema; no skills array.
      return null;
    case SettingsOrigin.Builtin:
      // Builtin skills are produced by getBuiltinSkills, not the settings
      // defaults entry.
      return null;
    case SettingsOrigin.LegacyModelUpgrade:
      // Carries model slots only.
      return null;
    default:
      return assertNever(entry.origin);
  }
}

/**
 * Render-time display label for a `SkillLedgerSource`. Purely cosmetic:
 * editability checks compare `SkillLedgerSource.level`, never this string.
 */
export function getLedgerSourceLabel(
  level: SettingsLevel,
  folderPath?: string
): string {
  switch (level) {
    case SettingsLevel.Org:
      return 'org settings';
    case SettingsLevel.Runtime:
      return 'runtime settings overlay';
    case SettingsLevel.Folder:
      return folderPath
        ? `folder settings.json (${folderPath})`
        : 'folder settings.json';
    case SettingsLevel.Project:
      return 'project settings.json';
    case SettingsLevel.User:
      return 'user settings.json';
    case SettingsLevel.Dynamic:
      return 'dynamic config';
    default:
      return level;
  }
}

const LEDGER_BEARING_ORIGINS: ReadonlySet<SettingsOrigin> = new Set([
  SettingsOrigin.OrgRemote,
  SettingsOrigin.Runtime,
  SettingsOrigin.RuntimeGenerated,
  SettingsOrigin.Folder,
  SettingsOrigin.ProjectSettings,
  SettingsOrigin.UserSettings,
  SettingsOrigin.Dynamic,
]);

/**
 * Resolve the full effective-skills picture: every source bucket joined in
 * canonical priority order (org plugins > runtime overlay > mission > folder
 * dirs > project dirs > project plugins > user dirs > user plugins > dynamic
 * > builtin), with the `disabledSkills` ledger applied and full attribution
 * preserved.
 *
 * This is the single canonical join — the Skill tool, slash commands,
 * reminders, LIST_SKILLS, the /skills UI, and diagnostics all derive from it.
 */
export async function getEffectiveSkillsResolution(
  options: GetAllSkillsOptions = {}
): Promise<EffectiveSkillsResolution> {
  const { excludeDynamic = false, ignoreSessionBuiltinSkillPolicy = false } =
    options;

  const sessionService = getSessionService();
  const tags = sessionService.getCurrentSessionTags();
  // Daemon (Hackbot ADR-0003): the session's persisted skill allowlist,
  // applied in this one canonical join so every consumer honours it.
  const allowedSkills = sessionService.getAllowedSkills();
  if (
    getPullRequestLayerManifestActor(tags) ===
    PullRequestLayerManifestActor.Reviewer
  ) {
    // Reviewer sessions are an internal non-interactive boundary. Keep
    // their skill surface isolated from user, project, plugin, and general
    // built-in skills so only the daemon-selected workflow can be invoked.
    const builtinSkills =
      sessionService.areBuiltinSkillsDisabled() &&
      !ignoreSessionBuiltinSkillPolicy
        ? []
        : [getBuiltinSkillDefinitions().pullRequestLayerManifest];
    return resolveEffectiveSkills({
      buckets:
        builtinSkills.length === 0
          ? []
          : [
              {
                bucket: SkillBucket.Builtin,
                sourceLabel: 'builtin',
                skills: builtinSkills,
              },
            ],
      disabledSkills: new Map(),
      allowedSkills,
    });
  }
  const hierarchy = await getAgentSettingsManager().getSkillSettingsHierarchy();
  const decompSessionType = getDecompSessionTypeFromTags(tags);

  const isSubagentsRemoteExecutionEnabled = getFlag(
    FactoryFeatureFlags.SubagentsRemoteExecution
  );
  const isAutoEvalPipelineEnabled = getFlag(
    FactoryFeatureFlags.AutoEvalPipeline
  );
  const isBuildIosAppsEnabled = getFlag(FactoryFeatureFlags.BuildIosAppsSkill);
  const isExperimentLedgerEnabled = getFlag(
    FactoryFeatureFlags.ExperimentLedger
  );
  const isLearnedReviewGuidelinesEnabled = getFlag(
    FactoryFeatureFlags.LearnedReviewGuidelines
  );
  const isMissionLedgerEnabled = getFlag(FactoryFeatureFlags.MissionLedger);
  const isMissionsV2Enabled = isMissionsV2SharedContextEnabled();
  const isReviewRecallSkillEnabled = getFlag(
    FactoryFeatureFlags.ReviewRecallSkill
  );
  const isSearchSessionsEnabled = isSearchSessionsToolEnabled();
  const isRiskAssessmentEnabled = getFlag(FactoryFeatureFlags.RiskAssessment);
  const isSoftwareFactoryEnabled = getFlag(FactoryFeatureFlags.SoftwareFactory);
  const isListenersEnabled = getFlag(FactoryFeatureFlags.Listeners);
  const builtinSkills =
    sessionService.areBuiltinSkillsDisabled() &&
    !ignoreSessionBuiltinSkillPolicy
      ? []
      : await materializeBuiltinSkillFiles(
          getBuiltinSkills({
            decompSessionType,
            isAutoEvalPipelineEnabled,
            isSubagentsRemoteExecutionEnabled,
            isBuildIosAppsEnabled,
            isExperimentLedgerEnabled,
            isLearnedReviewGuidelinesEnabled,
            isMissionLedgerEnabled,
            isMissionsV2Enabled,
            isReviewRecallSkillEnabled,
            isSearchSessionsEnabled,
            isRiskAssessmentEnabled,
            isSoftwareFactoryEnabled,
            isListenersEnabled,
          })
        );
  const missionSkills = await loadMissionSkills(
    sessionService.getDecompMissionId()
  );

  const buckets: SkillBucketInput[] = [];
  for (const entry of hierarchy) {
    if (entry.skills.length === 0) continue;
    const classified = classifySkillHierarchyLevel(entry);
    if (!classified) continue;
    buckets.push({ ...classified, skills: entry.skills });
  }
  buckets.push({
    bucket: SkillBucket.Mission,
    sourceLabel: 'mission',
    skills: missionSkills,
  });
  // Dynamically discovered skills (Read tool path traversal) live in a side
  // registry and are NOT reflected in the Skill tool description to preserve
  // prompt caching — the model learns about them via system reminders.
  if (!excludeDynamic) {
    buckets.push({
      bucket: SkillBucket.Dynamic,
      sourceLabel: 'dynamically discovered',
      skills:
        options.dynamicSkillsOverride ??
        DynamicContextDiscovery.getInstance().getDynamicSkills(),
    });
  }
  if (builtinSkills.length > 0) {
    buckets.push({
      bucket: SkillBucket.Builtin,
      sourceLabel: 'builtin',
      skills: builtinSkills,
    });
  }

  // Only settings.json-bearing origins can contribute ledger entries;
  // plugin and .agent-dir entries share a SettingsLevel with real
  // settings.json sources but never carry `general`, and admitting them
  // would mis-attribute their level as an editable ledger scope.
  const disabledSkills = buildDisabledSkillsLedger(
    hierarchy
      .filter((entry) => LEDGER_BEARING_ORIGINS.has(entry.origin))
      .map((entry) => ({
        level: entry.level,
        folderPath: entry.folderPath,
        disabledSkills: entry.disabledSkills,
      }))
  );

  return resolveEffectiveSkills({
    buckets,
    disabledSkills,
    allowedSkills,
    ...getHackbotSkillLock(sessionService),
  });
}

/**
 * Get all effective skills (one per name — the canonical-priority collision
 * winner) with `metadata.enabled` reflecting the effective state, including
 * the `disabledSkills` settings ledger.
 */
export async function getAllSkills(
  options: GetAllSkillsOptions = {}
): Promise<Skill[]> {
  const { validOnly = false } = options;
  const resolution = await getEffectiveSkillsResolution(options);

  if (!validOnly) {
    return resolution.effectiveSkills;
  }
  return resolution.effectiveSkills.filter(
    (skill) => skill.validationResult.valid && skill.metadata.enabled !== false
  );
}
