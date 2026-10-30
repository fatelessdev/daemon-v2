/**
 * Tag prefix stamped on automations that belong to a Software Factory
 * workstream (`sf-workstream:<workstreamId>`), written by the workstream
 * creation skill. Automations created before the dedicated `workstreamId`
 * field existed carry only this tag, so it doubles as the read-time backfill
 * for the workstream linkage.
 */
const SF_WORKSTREAM_TAG_PREFIX = 'sf-workstream:';

/**
 * Derives a Software Factory workstream id from the legacy
 * `sf-workstream:<id>` lifecycle tag. Malformed tags carrying an empty or
 * whitespace-only id are skipped so a later well-formed tag still resolves.
 * Returns undefined when no tag carries a usable id.
 */
export function getWorkstreamIdFromTags(
  tags: readonly string[] | undefined
): string | undefined {
  for (const candidate of tags ?? []) {
    if (!candidate.startsWith(SF_WORKSTREAM_TAG_PREFIX)) continue;
    const workstreamId = candidate
      .slice(SF_WORKSTREAM_TAG_PREFIX.length)
      .trim();
    if (workstreamId) return workstreamId;
  }
  return undefined;
}

/**
 * Resolves the Software Factory workstream an automation belongs to, if any:
 * the durable `workstreamId` field when present, otherwise the legacy
 * `sf-workstream:<id>` lifecycle tag. Returns undefined for automations with
 * no workstream linkage. Use to tell workstream-generated automations apart
 * from user-created ones (e.g. the org list's workstream-visibility toggle).
 *
 * An empty or whitespace-only field is treated as absent, matching how the
 * daemon sync normalizes the value before persisting it, so a malformed field
 * cannot mask a usable legacy tag.
 */
export function getAutomationWorkstreamId(automation: {
  workstreamId?: string | null;
  tags?: readonly string[];
}): string | undefined {
  return (
    automation.workstreamId?.trim() || getWorkstreamIdFromTags(automation.tags)
  );
}

/**
 * Whether an automation is linked to the given Software Factory workstream,
 * resolved through `getAutomationWorkstreamId`: the durable `workstreamId`
 * field when present, otherwise the legacy `sf-workstream:<id>` lifecycle tag.
 *
 * The field and the tag are deliberately not OR-ed. Tags round-trip from the
 * automation's on-disk files, so a scaffold written by another workstream can
 * leave a foreign `sf-workstream:` tag behind; OR-ing let that tag claim an
 * automation the durable field assigns elsewhere, listing it under two
 * workstreams at once.
 */
export function isWorkstreamAutomation(
  automation: { workstreamId?: string | null; tags?: readonly string[] },
  workstreamId: string
): boolean {
  if (!workstreamId) return false;
  return getAutomationWorkstreamId(automation) === workstreamId;
}
