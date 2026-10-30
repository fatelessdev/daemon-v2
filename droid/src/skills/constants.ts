import { SkillBucket } from '@/skills/enums';

/**
 * Header line of the CLI-authored available-skills system reminder. Persisted
 * sessions carry the wording of whichever version wrote them, so detection
 * matches the stable opening (`SKILLS_REMINDER_HEADER_PREFIX`), not the line.
 */
export const SKILLS_REMINDER_HEADER_PREFIX = 'Available skills (';
export const SKILLS_REMINDER_HEADER = `${SKILLS_REMINDER_HEADER_PREFIX}name: when to use it; activate one by exact name with the Skill tool, which returns its full instructions):`;

/**
 * Header line of the append-only skills delta reminder announcing skills that
 * became available mid-session (see planSkillsAnnouncement). Same prefix rule.
 */
export const SKILLS_DELTA_REMINDER_HEADER_PREFIX =
  'Additional skills now available (';
export const SKILLS_DELTA_REMINDER_HEADER = `${SKILLS_DELTA_REMINDER_HEADER_PREFIX}they extend the earlier skills list; activate by exact name with the Skill tool):`;

/** Longest trigger a listing entry carries; longer first sentences are cut with an ellipsis. */
export const SKILL_TRIGGER_MAX_CHARS = 200;

/** Descending priority: earlier buckets win cross-bucket name collisions. */
export const SKILL_BUCKET_PRIORITY: readonly SkillBucket[] = [
  SkillBucket.OrgPlugin,
  SkillBucket.Runtime,
  SkillBucket.Mission,
  SkillBucket.Automation,
  SkillBucket.FolderDir,
  SkillBucket.ProjectDir,
  SkillBucket.ProjectPlugin,
  SkillBucket.UserDir,
  SkillBucket.UserPlugin,
  SkillBucket.Dynamic,
  SkillBucket.Builtin,
];
