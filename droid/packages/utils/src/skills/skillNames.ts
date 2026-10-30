/**
 * Canonical skill-name normalization used everywhere skills are compared,
 * deduplicated, or ledger-matched (settings merge, effective resolution,
 * disabledSkills entries, Skill tool lookup, slash-command registration).
 */
export function sanitizeSkillName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}
