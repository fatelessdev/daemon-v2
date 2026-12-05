import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { SettingsManager } from '@factory/runtime/settings';
import { sanitizeSkillName } from '@factory/utils/skills';

import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { getSettingsService } from '@/services/SettingsService';
import type {
  EditableSkillsScope,
  SkillsManager,
  SkillsManagerScope,
  SkillsScopeData,
  SkillToggleEligibility,
} from '@/services/types';
import { getEffectiveSkillsResolution } from '@/skills/builtin';
import { SkillBucket, SkillStatus } from '@/skills/enums';
import type { ResolvedSkillRecord } from '@/skills/types';

const SCOPE_BUCKETS: Record<
  Exclude<SkillsManagerScope, 'effective'>,
  SkillBucket[]
> = {
  [SettingsLevel.User]: [SkillBucket.UserDir],
  [SettingsLevel.Project]: [SkillBucket.FolderDir, SkillBucket.ProjectDir],
  plugins: [
    SkillBucket.OrgPlugin,
    SkillBucket.ProjectPlugin,
    SkillBucket.UserPlugin,
  ],
  builtin: [SkillBucket.Builtin],
  automation: [SkillBucket.Automation],
};

export function recordsForScope(
  records: ResolvedSkillRecord[],
  scope: SkillsManagerScope
): ResolvedSkillRecord[] {
  if (scope === 'effective') return records;
  const buckets = SCOPE_BUCKETS[scope];
  return records.filter((record) => buckets.includes(record.bucket));
}

/**
 * Whether toggling a record's ledger state from the given scope is legal,
 * and if not, why. Pure ledger policy: the component only maps refusals
 * onto notice text.
 */
export function getToggleEligibility(
  record: ResolvedSkillRecord,
  scope: EditableSkillsScope,
  projectAvailable: boolean
): SkillToggleEligibility {
  if (record.status === SkillStatus.Shadowed) {
    return {
      kind: 'shadowed',
      shadowedBy: record.shadowedBy?.sourceLabel ?? '',
    };
  }

  // An invalid record does not report its ledger state, so a disable written
  // now could not be undone from this row and would outlive the repair.
  if (record.status === SkillStatus.Invalid) {
    return { kind: 'invalid', filePath: record.skill.filePath };
  }

  if (scope === SettingsLevel.Project && !projectAvailable) {
    return { kind: 'no-project' };
  }

  if (record.status === SkillStatus.Disabled) {
    if (record.disabledBy?.kind === 'frontmatter') {
      return {
        kind: 'frontmatter-disabled',
        filePath: record.skill.filePath,
      };
    }
    const sources =
      record.disabledBy?.kind === 'ledger' ? record.disabledBy.sources : [];
    if (!sources.some((source) => source.level === scope)) {
      return { kind: 'disabled-elsewhere', sources };
    }
    return { kind: 'ok', disable: false };
  }

  return { kind: 'ok', disable: true };
}

/**
 * Backs the /skills manager UI: loads attributed effective-skill records per
 * scope tab and edits the `disabledSkills` ledger at the user or project
 * settings level. Mirrors HooksManagerService.
 */
export class SkillsManagerService implements SkillsManager {
  private readonly manager: SettingsManager;

  constructor(manager: SettingsManager = SettingsManager.getInstance()) {
    this.manager = manager;
  }

  async loadScope(scope: SkillsManagerScope): Promise<SkillsScopeData> {
    const projectAvailable = this.manager.getProjectPath() !== null;
    const resolution = await getEffectiveSkillsResolution();

    return {
      scope,
      records: recordsForScope(resolution.records, scope),
      projectAvailable,
      automationAvailable: resolution.records.some(
        (record) => record.bucket === SkillBucket.Automation
      ),
    };
  }

  /**
   * Add or remove a skill name in the `disabledSkills` ledger of the given
   * settings level. Names are stored sanitized; removal matches any entry
   * that sanitizes to the same key. Writes go through the raw jsonc patch
   * path so comments, formatting, and unrelated keys in settings.json are
   * untouched (a no-op toggle patches nothing at all).
   */
  async setSkillDisabled(
    scope: EditableSkillsScope,
    skillName: string,
    disabled: boolean
  ): Promise<void> {
    const sanitized = sanitizeSkillName(skillName);
    if (!sanitized) return;

    await this.manager.mutateLevelSettingsJsonRaw(scope, (raw) => {
      const rawEntries = Array.isArray(raw.disabledSkills)
        ? raw.disabledSkills.filter(
            (entry): entry is string => typeof entry === 'string'
          )
        : [];
      const hasEntry = rawEntries.some(
        (entry) => sanitizeSkillName(entry) === sanitized
      );

      if (disabled === hasEntry) return { patch: {}, result: undefined };

      const disabledSkills = disabled
        ? [...rawEntries, sanitized]
        : rawEntries.filter((entry) => sanitizeSkillName(entry) !== sanitized);

      return {
        patch: {
          disabledSkills:
            disabledSkills.length > 0 ? disabledSkills : undefined,
        },
        result: undefined,
      };
    });

    await getSettingsService().refreshFromSettingsManager();
  }
}

let skillsManagerService: SkillsManagerService | undefined;
const skillsManagerServiceDescriptor = createAgentServiceDescriptor({
  name: 'SkillsManagerService',
  lifecycle: 'cwd',
  create: () => new SkillsManagerService(getSettingsService().getManager()),
});

export function getSkillsManagerService(): SkillsManagerService {
  const scoped = getAgentScopedService(skillsManagerServiceDescriptor);
  if (scoped) {
    return scoped;
  }
  skillsManagerService ??= new SkillsManagerService();
  return skillsManagerService;
}
