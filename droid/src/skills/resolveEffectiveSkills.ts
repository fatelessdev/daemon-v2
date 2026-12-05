/**
 * Canonical, pure skill resolution: joins every skill source bucket in a
 * fixed priority order, applies the `disabledSkills` ledger, and produces
 * fully-attributed records (winner / shadowed / disabled / invalid).
 *
 * All effective-skill consumers (Skill tool, slash commands, reminders,
 * LIST_SKILLS, the /skills UI, diagnostics) derive from this single join —
 * there must be no second dedup or priority scheme elsewhere.
 */
import { sanitizeSkillName } from '@factory/utils/skills';

import { SKILL_BUCKET_PRIORITY } from '@/skills/constants';
import { SkillBucket, SkillStatus } from '@/skills/enums';
import type {
  EffectiveSkillsResolution,
  ResolvedSkillRecord,
  ResolveEffectiveSkillsParams,
  SkillDisabledBy,
  SkillLedgerSource,
  WithinBucketCollision,
} from '@/skills/types';

import type { Skill } from '@factory/common/settings';

interface BucketEntry {
  skill: Skill;
  bucket: SkillBucket;
  sourceLabel: string;
  /** `sanitizeSkillName(skill.metadata.name)`; `''` marks an unnamed skill. */
  name: string;
}

interface BucketGroup {
  entries: BucketEntry[];
  byName: Map<string, BucketEntry>;
}

/**
 * How the Skill tool resolves `name` among `skills` (its `getAllSkills()`
 * read): the skill whose sanitized name matches, which activates only with
 * `SkillStatus.Enabled`; `undefined` when no skill bears the name.
 */
export function resolveSkillByName(
  skills: readonly Skill[],
  name: string
):
  | {
      skill: Skill;
      status: SkillStatus.Enabled | SkillStatus.Disabled | SkillStatus.Invalid;
    }
  | undefined {
  const sanitized = sanitizeSkillName(name);
  const skill = skills.find(
    (candidate) => sanitizeSkillName(candidate.metadata.name) === sanitized
  );
  if (!skill) return undefined;
  if (!skill.validationResult.valid) {
    return { skill, status: SkillStatus.Invalid };
  }
  if (skill.metadata.enabled === false) {
    return { skill, status: SkillStatus.Disabled };
  }
  return { skill, status: SkillStatus.Enabled };
}

function withEffectiveEnabled(skill: Skill, enabled: boolean): Skill {
  if ((skill.metadata.enabled ?? true) === enabled) return skill;
  return { ...skill, metadata: { ...skill.metadata, enabled } };
}

/**
 * Daemon (Hackbot ADR-0003): the session's skill allowlist. Undefined leaves
 * resolution exactly as Factory's; a set (even an empty one) keeps only the
 * skills whose sanitized names it holds, as if no other skill existed: they
 * appear in no record, collision or effective list.
 */
export interface ResolveEffectiveSkillsAllowlist {
  allowedSkills?: ReadonlySet<string>;
  /**
   * Daemon (Hackbot HQ, factory-deviations row 233): only skills whose
   * sanitized names start with this exist, on top of `allowedSkills`.
   */
  skillNamePrefix?: string;
}

export function resolveEffectiveSkills(
  params: ResolveEffectiveSkillsParams & ResolveEffectiveSkillsAllowlist
): EffectiveSkillsResolution {
  const { buckets, disabledSkills } = params;
  const allowedNames = params.allowedSkills
    ? new Set(
        [...params.allowedSkills]
          .map((name) => sanitizeSkillName(name))
          .filter((name) => name !== '')
      )
    : undefined;

  const collisions: WithinBucketCollision[] = [];

  // 1. Intra-bucket dedup (first input wins), preserving collision info.
  const groupsByBucket = new Map<SkillBucket, BucketGroup>();
  for (const input of buckets) {
    let group = groupsByBucket.get(input.bucket);
    if (!group) {
      group = { entries: [], byName: new Map() };
      groupsByBucket.set(input.bucket, group);
    }

    for (const skill of input.skills) {
      const name = sanitizeSkillName(skill.metadata.name);
      // Outside the session's allowlist a skill does not exist here (an
      // unnamed skill can never be allowed).
      if (allowedNames && !allowedNames.has(name)) continue;
      if (
        params.skillNamePrefix !== undefined &&
        !name.startsWith(params.skillNamePrefix)
      ) {
        continue;
      }
      // Effectively-unnamed skills (name sanitizes to '') have no join
      // identity: they never dedupe, collide, win, or shadow — each one
      // surfaces individually as Invalid in step 3.
      const existing = name ? group.byName.get(name) : undefined;
      if (existing) {
        collisions.push({
          bucket: input.bucket,
          name,
          winner: {
            sourceLabel: existing.sourceLabel,
            filePath: existing.skill.filePath,
          },
          duplicate: {
            sourceLabel: input.sourceLabel,
            filePath: skill.filePath,
          },
        });
        continue;
      }
      const entry: BucketEntry = {
        skill,
        bucket: input.bucket,
        sourceLabel: input.sourceLabel,
        name,
      };
      if (name) group.byName.set(name, entry);
      group.entries.push(entry);
    }
  }

  // 2. Cross-bucket join in priority order: first bucket to claim a name
  // wins; later same-name entries become Shadowed.
  const orderedEntries = [...groupsByBucket.entries()]
    .sort(
      ([a], [b]) =>
        SKILL_BUCKET_PRIORITY.indexOf(a) - SKILL_BUCKET_PRIORITY.indexOf(b)
    )
    .flatMap(([, group]) => group.entries);

  const winnersByName = new Map<string, BucketEntry>();
  for (const entry of orderedEntries) {
    if (entry.name && !winnersByName.has(entry.name)) {
      winnersByName.set(entry.name, entry);
    }
  }

  // 3. Status assignment + effective enabled state.
  const records: ResolvedSkillRecord[] = [];
  const effectiveSkills: Skill[] = [];

  for (const entry of orderedEntries) {
    const { name } = entry;

    if (!name) {
      records.push({
        skill: entry.skill,
        bucket: entry.bucket,
        sourceLabel: entry.sourceLabel,
        status: SkillStatus.Invalid,
      });
      continue;
    }

    const winner = winnersByName.get(name)!;

    if (winner !== entry) {
      records.push({
        skill: entry.skill,
        bucket: entry.bucket,
        sourceLabel: entry.sourceLabel,
        status: SkillStatus.Shadowed,
        shadowedBy: {
          sourceLabel: winner.sourceLabel,
          bucket: winner.bucket,
        },
      });
      continue;
    }

    const ledgerSources = disabledSkills?.get(name);
    const frontmatterDisabled = entry.skill.metadata.enabled === false;
    const disabledBy: SkillDisabledBy | undefined = ledgerSources
      ? { kind: 'ledger', sources: ledgerSources }
      : frontmatterDisabled
        ? { kind: 'frontmatter' }
        : undefined;

    const status = !entry.skill.validationResult.valid
      ? SkillStatus.Invalid
      : disabledBy
        ? SkillStatus.Disabled
        : SkillStatus.Enabled;

    records.push({
      skill: entry.skill,
      bucket: entry.bucket,
      sourceLabel: entry.sourceLabel,
      status,
      ...(status === SkillStatus.Disabled && { disabledBy }),
    });

    effectiveSkills.push(
      withEffectiveEnabled(entry.skill, disabledBy === undefined)
    );
  }

  return { records, effectiveSkills, collisions };
}

/**
 * Counts effective skills visible in the Header after applying the session's
 * builtin-skills policy.
 */
export function computeSessionVisibleSkillsCount(
  resolution: EffectiveSkillsResolution,
  builtinSkillsDisabled: boolean
): number {
  if (!builtinSkillsDisabled) {
    return resolution.effectiveSkills.length;
  }
  return resolution.records.filter(
    (record) =>
      record.status !== SkillStatus.Shadowed &&
      sanitizeSkillName(record.skill.metadata.name) !== '' &&
      record.bucket !== SkillBucket.Builtin
  ).length;
}

/**
 * Build the ledger map from per-level `disabledSkills` arrays, keyed by
 * sanitized name with the contributing levels preserved for attribution
 * and editability checks.
 */
export function buildDisabledSkillsLedger(
  levels: Array<SkillLedgerSource & { disabledSkills?: string[] }>
): Map<string, SkillLedgerSource[]> {
  const ledger = new Map<string, SkillLedgerSource[]>();
  for (const { level, folderPath, disabledSkills } of levels) {
    for (const rawName of disabledSkills ?? []) {
      const name = sanitizeSkillName(rawName);
      if (!name) continue;
      const sources = ledger.get(name) ?? [];
      if (!ledger.has(name)) ledger.set(name, sources);
      if (
        !sources.some((s) => s.level === level && s.folderPath === folderPath)
      ) {
        sources.push(folderPath ? { level, folderPath } : { level });
      }
    }
  }
  return ledger;
}
