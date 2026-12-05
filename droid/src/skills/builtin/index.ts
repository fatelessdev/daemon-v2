import fs from 'fs/promises';
import path from 'path';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { MissionV2SessionKind } from '@factory/common/session';
import { type Skill } from '@factory/common/settings';
import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import {
  PullRequestLayerManifestActor,
  SessionLocation,
  SessionOrigin,
} from '@factory/droid-sdk-core/protocol/session';
import {
  SettingsLevel,
  SkillLocation,
} from '@factory/droid-sdk-core/protocol/settings';
import { getFlag } from '@factory/runtime/feature-flags';
import { loadSkillFile } from '@factory/runtime/frontmatter';
import { SettingsOrigin } from '@factory/runtime/settings';
import { decodeEnvironmentSetupTag } from '@factory/utils/computers';
import { assertNever } from '@factory/utils/errors';
import {
  getMissionV2SessionTagMetadata,
  getPullRequestLayerManifestActor,
} from '@factory/utils/session';

import {
  areAutomationMemoryToolsEnabled,
  isSearchSessionsToolEnabled,
} from '@/feature-flags/service';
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

const AGENT_BROWSER_DESCRIPTION =
  'Automates browsers and Electron desktop apps (VS Code, Slack, Discord, Figma, Notion, Spotify, etc.) for testing, form filling, screenshots, and data extraction. Use when the user needs to navigate, interact with, test, or extract data from any website or Electron desktop app. Prefer dedicated tools for simple searches, documentation lookups, or app data when they cover the task.';

// The skills listing keeps only the first SKILL_TRIGGER_MAX_CHARS characters
// of a description, so the desktop pane cue has to come first to be seen.
const AGENT_BROWSER_DESKTOP_PANE_DESCRIPTION = `Drives Factory's in-app browser pane, the built-in browser the user sees; use it to open pages there. ${AGENT_BROWSER_DESCRIPTION}`;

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
    description: hasDesktopCdp
      ? AGENT_BROWSER_DESKTOP_PANE_DESCRIPTION
      : AGENT_BROWSER_DESCRIPTION,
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
 * - build-ios-apps is included only for macOS desktop-spawned sessions when
 *   the Build iOS Apps Skill feature flag is enabled
 * - pr-risk-assessment is included only when the PR Risk Assessment feature
 *   flag is enabled
 * - visualize is included only for desktop and web sessions
 * - setup-environment is offered in Computer setup sessions, including the
 *   original assisted setup chat after it resumes without a location
 * - automation-memory is included only when the Automation Memory Tools
 *   feature flag is enabled and the CLI is not airgapped, matching the memory
 *   tools it guides
 * - review uses the recall-oriented skill content, and learn-review-guidelines
 *   ships, only when the Review Recall Skill feature flag is enabled
 * - Evaluation skills ship to standard sessions only when the AutoEvalPipeline
 *   flag is enabled, matching the evaluation tools they depend on
 * - migrate is withheld from missions v1 orchestrators and workers under
 *   either marker system (structured mission tag or bare name tag) and from
 *   Missions 2.0 agents; a Missions 2.0 orchestrator gets it, where it turns
 *   on Ledger
 * - With Missions 2.0 and the CVE Remediation Skill flag on, Missions 2.0
 *   orchestrators and agents get cve-remediation
 * - fault-line ships to standard sessions, beside pdf-document, only when the
 *   Fault Line feature flag is enabled
 * - With the session's stored workstream tasks value and the Workstreams
 *   Autoresearch flag on, Missions 2.0 orchestrators and agents get
 *   autoresearch
 */
function getBuiltinSkills({
  decompSessionType,
  isAutoEvalPipelineEnabled = false,
  isAutomationMemoryToolsEnabled = false,
  isAutoresearchEnabled = false,
  isBuildIosAppsEnabled = false,
  isCveRemediationEnabled = false,
  isFaultLineEnabled = false,
  isLearnedReviewGuidelinesEnabled = false,
  isMissionsV2Enabled = false,
  isReviewRecallSkillEnabled = false,
  isSearchSessionsEnabled,
  isRiskAssessmentEnabled = false,
  isTasksEnabled = false,
}: {
  decompSessionType?: DecompSessionType;
  isAutoEvalPipelineEnabled?: boolean;
  isAutomationMemoryToolsEnabled?: boolean;
  isAutoresearchEnabled?: boolean;
  isBuildIosAppsEnabled?: boolean;
  isCveRemediationEnabled?: boolean;
  isFaultLineEnabled?: boolean;
  isLearnedReviewGuidelinesEnabled?: boolean;
  isMissionsV2Enabled?: boolean;
  isReviewRecallSkillEnabled?: boolean;
  isSearchSessionsEnabled: boolean;
  isRiskAssessmentEnabled?: boolean;
  isTasksEnabled?: boolean;
}): Skill[] {
  const builtin = getBuiltinSkillDefinitions();
  const session = getSessionService();
  const currentSessionTags = session.getCurrentSessionTags() ?? [];
  const missionIdentity = getMissionV2SessionTagMetadata(currentSessionTags);
  const isMissionV2Session = missionIdentity !== undefined;

  const featureFlaggedSkills: Skill[] = [
    builtin.installQa,
    builtin.securityReview,
    builtin.deepSecurityReview,
    builtin.incident,
  ];
  if (isMissionsV2Enabled) {
    featureFlaggedSkills.push(builtin.sharedContext);
  }
  if (isRiskAssessmentEnabled) {
    featureFlaggedSkills.push(builtin.prRiskAssessment);
  }
  if (isAutomationMemoryToolsEnabled) {
    featureFlaggedSkills.push(builtin.automationMemory);
  }
  featureFlaggedSkills.push(builtin.wiki);
  featureFlaggedSkills.push(builtin.wikiVideoGen);
  featureFlaggedSkills.push(builtin.installWiki);
  featureFlaggedSkills.push(builtin.browseWiki);
  if (isBuildIosAppsEnabled) {
    const buildIosAppsSkill = getBuiltinBuildIosAppsSkill(builtin);
    if (buildIosAppsSkill) {
      featureFlaggedSkills.push(buildIosAppsSkill);
    }
  }
  if (isVisualizationRenderingSession()) {
    featureFlaggedSkills.push(builtin.visualize);
  }
  const location = session.getSessionLocation();
  const currentSessionId = session.getCurrentSessionId();
  // Disk loads restore tags, not the launch location. A fork can copy the tag,
  // so match the original session ID before offering the skill on resume.
  const assisted = decodeEnvironmentSetupTag(
    currentSessionTags,
    currentSessionId ?? undefined
  );
  if (
    location === SessionLocation.ComputerSetup ||
    ((location === undefined || location === SessionLocation.Unknown) &&
      assisted)
  ) {
    featureFlaggedSkills.push(
      assisted ? builtin.setupEnvironment : builtin.installDependencies
    );
  }

  if (
    isMissionsV2Enabled &&
    isCveRemediationEnabled &&
    (missionIdentity?.kind === MissionV2SessionKind.Orchestrator ||
      missionIdentity?.kind === MissionV2SessionKind.Agent)
  ) {
    featureFlaggedSkills.push(builtin.cveRemediation);
  }

  if (
    isTasksEnabled &&
    isAutoresearchEnabled &&
    (missionIdentity?.kind === MissionV2SessionKind.Orchestrator ||
      missionIdentity?.kind === MissionV2SessionKind.Agent)
  ) {
    featureFlaggedSkills.push(builtin.autoresearch);
  }

  if (decompSessionType === DecompSessionType.Orchestrator) {
    return [
      ...builtin.orchestrator,
      getBuiltinAgentBrowserSkill(),
      builtin.tuistory,
      ...featureFlaggedSkills,
    ];
  }
  if (decompSessionType === DecompSessionType.Worker) {
    return [
      ...builtin.worker,
      getBuiltinAgentBrowserSkill(),
      builtin.tuistory,
      ...featureFlaggedSkills,
    ];
  }
  return [
    getBuiltinAgentBrowserSkill(),
    builtin.tuistory,
    ...(isAutoEvalPipelineEnabled ? builtin.evaluation : []),
    builtin.init,
    // In a Missions 2.0 orchestrator, /migrate turns on Ledger.
    ...(isMissionV1Session(currentSessionTags) ||
    (isMissionV2Session &&
      missionIdentity.kind !== MissionV2SessionKind.Orchestrator)
      ? []
      : [builtin.migrate]),
    builtin.installCodeReview,
    builtin.installTriage,
    isReviewRecallSkillEnabled ? builtin.reviewRecall : builtin.review,
    ...(isLearnedReviewGuidelinesEnabled
      ? [builtin.learnReviewGuidelines]
      : []),
    builtin.simplify,
    builtin.fixPullRequest,
    isSearchSessionsEnabled
      ? builtin.sessionNavigationSearchSessions
      : builtin.sessionNavigation,
    builtin.pdfDocument,
    builtin.powerpoint,
    builtin.excel,
    builtin.wordDocument,
    ...(isFaultLineEnabled ? [builtin.faultLine] : []),
    ...featureFlaggedSkills,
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
    case SettingsOrigin.UserCloud:
      // Carries the member's MCP servers only.
      return null;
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
        : await materializeBuiltinSkillFiles([
            getBuiltinSkillDefinitions().pullRequestLayerManifest,
          ]);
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

  const isAutoEvalPipelineEnabled = getFlag(
    FactoryFeatureFlags.AutoEvalPipeline
  );
  const memoryToolsEnabled = areAutomationMemoryToolsEnabled();
  const isBuildIosAppsEnabled = getFlag(FactoryFeatureFlags.BuildIosAppsSkill);
  const isCveRemediationEnabled = getFlag(
    FactoryFeatureFlags.CveRemediationSkill
  );
  const isFaultLineEnabled = getFlag(FactoryFeatureFlags.FaultLine);
  const isAutoresearchEnabled = getFlag(
    FactoryFeatureFlags.WorkstreamsAutoresearch
  );
  const isLearnedReviewGuidelinesEnabled = getFlag(
    FactoryFeatureFlags.LearnedReviewGuidelines
  );
  const isMissionsV2Enabled = isMissionsV2SharedContextEnabled();
  const isReviewRecallSkillEnabled = getFlag(
    FactoryFeatureFlags.ReviewRecallSkill
  );
  const isSearchSessionsEnabled = isSearchSessionsToolEnabled();
  const isRiskAssessmentEnabled = getFlag(FactoryFeatureFlags.RiskAssessment);
  // The same test that admits the task tools, which autoresearch calls.
  const isTasksEnabled = sessionService.getWorkstreamTasks();
  const builtinSkills =
    sessionService.areBuiltinSkillsDisabled() &&
    !ignoreSessionBuiltinSkillPolicy
      ? []
      : await materializeBuiltinSkillFiles(
          getBuiltinSkills({
            decompSessionType,
            isAutoEvalPipelineEnabled,
            isAutomationMemoryToolsEnabled: memoryToolsEnabled,
            isAutoresearchEnabled,
            isBuildIosAppsEnabled,
            isCveRemediationEnabled,
            isFaultLineEnabled,
            isLearnedReviewGuidelinesEnabled,
            isMissionsV2Enabled,
            isReviewRecallSkillEnabled,
            isSearchSessionsEnabled,
            isRiskAssessmentEnabled,
            isTasksEnabled,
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
    const discovery = DynamicContextDiscovery.getInstance();
    await discovery.waitForNestedRepositoryDiscovery();
    buckets.push({
      bucket: SkillBucket.Dynamic,
      sourceLabel: 'dynamically discovered',
      skills: discovery.getDynamicSkills(),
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
