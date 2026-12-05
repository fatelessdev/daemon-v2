import {
  SettingsLevel,
  SkillLocation,
} from '@factory/droid-sdk-core/protocol/settings';
import { MetaError } from '@factory/logging/errors';
import { assertNever } from '@factory/utils/errors';
import { validateSkillDefinition } from '@factory/utils/frontmatter';

import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import {
  getSkillsManagerService,
  recordsForScope,
} from '@/services/SkillsManagerService';
import type {
  EditableSkillsScope,
  SkillsManager,
  SkillsManagerScope,
  SkillsScopeData,
} from '@/services/types';
import { SkillBucket, SkillStatus } from '@/skills/enums';
import type { ResolvedSkillRecord } from '@/skills/types';

import type { DaemonListSkillsResult } from '@factory/droid-sdk-core/protocol/daemon';
import type { SkillInfo } from '@factory/droid-sdk-core/protocol/droid';

// LIST_SKILLS reports only the effective winner per name with its location,
// not the settings origin, so buckets are coarser than local resolution and
// shadowed entries never appear.
function classifyRemoteSkill(skill: SkillInfo): {
  bucket: SkillBucket;
  sourceLabel: string;
} {
  if (skill.pluginId) {
    if (skill.pluginScope === SettingsLevel.Org) {
      return { bucket: SkillBucket.OrgPlugin, sourceLabel: 'org plugin' };
    }
    if (
      skill.pluginScope === SettingsLevel.Project ||
      (skill.pluginScope === undefined &&
        skill.location === SkillLocation.Project)
    ) {
      return {
        bucket: SkillBucket.ProjectPlugin,
        sourceLabel: 'project plugin',
      };
    }
    return { bucket: SkillBucket.UserPlugin, sourceLabel: 'user plugin' };
  }
  switch (skill.location) {
    case SkillLocation.Builtin:
      return { bucket: SkillBucket.Builtin, sourceLabel: 'builtin' };
    case SkillLocation.Automation:
      return { bucket: SkillBucket.Automation, sourceLabel: 'automation' };
    case SkillLocation.Project:
      return { bucket: SkillBucket.ProjectDir, sourceLabel: 'project' };
    case SkillLocation.Personal:
      return { bucket: SkillBucket.UserDir, sourceLabel: 'user' };
    default:
      return assertNever(skill.location);
  }
}

function toResolvedSkillRecord(skill: SkillInfo): ResolvedSkillRecord {
  // SkillInfo carries no validation result, so the listed name, body and
  // frontmatter issues (absent from older daemons) are held to the local rules.
  const validationResult = validateSkillDefinition({
    metadata: skill,
    systemPrompt: skill.content ?? '',
    frontmatterIssues: skill.frontmatterIssues,
  });
  const invalid = !validationResult.valid;
  const disabled = !invalid && skill.enabled === false;
  return {
    skill: {
      metadata: {
        name: skill.name,
        description: skill.description,
        enabled: skill.enabled,
        userInvocable: skill.userInvocable,
        version: skill.version,
      },
      systemPrompt: skill.content ?? '',
      location: skill.location,
      filePath: skill.filePath,
      lastModified: 0,
      validationResult,
      pluginId: skill.pluginId,
      pluginScope: skill.pluginScope,
    },
    ...classifyRemoteSkill(skill),
    status: invalid
      ? SkillStatus.Invalid
      : disabled
        ? SkillStatus.Disabled
        : SkillStatus.Enabled,
    ...(disabled && { disabledBy: skill.disabledBy }),
  };
}

/**
 * Backs the /skills manager for a remote droid: lists and toggles skills on
 * the session's own machine through its daemon instead of local settings.
 *
 * LIST_SKILLS returns every scope at once, so one listing serves all tabs
 * until a toggle invalidates it.
 */
class RemoteSkillsManager implements SkillsManager {
  private readonly sessionId: string;

  private listing: Promise<DaemonListSkillsResult> | undefined;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  private listSkills(): Promise<DaemonListSkillsResult> {
    if (!this.listing) {
      const listing = getTuiDaemonAdapter().listSkills(this.sessionId);
      this.listing = listing;
      listing.catch(() => {
        if (this.listing === listing) this.listing = undefined;
      });
    }
    return this.listing;
  }

  async loadScope(scope: SkillsManagerScope): Promise<SkillsScopeData> {
    const result = await this.listSkills();
    const records = result.skills.map(toResolvedSkillRecord);
    return {
      scope,
      records: recordsForScope(records, scope),
      projectAvailable: result.projectAvailable === true,
      automationAvailable: records.some(
        (record) => record.bucket === SkillBucket.Automation
      ),
    };
  }

  async setSkillDisabled(
    scope: EditableSkillsScope,
    skillName: string,
    disabled: boolean
  ): Promise<void> {
    try {
      const { success } = await getTuiDaemonAdapter().setSkillDisabled({
        sessionId: this.sessionId,
        skillName,
        disabled,
        settingsLevel: scope,
      });
      if (!success) {
        throw new MetaError('Remote daemon refused the skill toggle', {
          sessionId: this.sessionId,
          reason: 'remote_skill_toggle_refused',
        });
      }
    } finally {
      // Invalidated once the write settles: a load that started while it was
      // pending may have cached the pre-toggle listing.
      this.listing = undefined;
    }
  }
}

/** The skills manager for the on-screen session's machine. */
export function getSkillsManager(
  remoteSessionId: string | undefined
): SkillsManager {
  return remoteSessionId
    ? new RemoteSkillsManager(remoteSessionId)
    : getSkillsManagerService();
}
