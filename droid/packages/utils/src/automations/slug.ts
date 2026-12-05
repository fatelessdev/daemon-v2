const AUTOMATION_SLUG_MAX_LENGTH = 60;

function automationIdSuffix(automationId: string): string {
  return automationId
    .replace(/[^a-z0-9]/gi, '')
    .slice(0, 8)
    .toLowerCase();
}

export function buildAutomationSlug(
  name: string,
  automationId?: string
): string {
  const slugified = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, AUTOMATION_SLUG_MAX_LENGTH);
  if (slugified) {
    return slugified;
  }
  if (automationId) {
    const idSuffix = automationIdSuffix(automationId);
    if (idSuffix) {
      return `factory-automation-${idSuffix}`;
    }
  }
  return 'factory-automation';
}

/**
 * The folder for a new automation whose name-derived folder
 * ({@link buildAutomationSlug}) another automation already holds on the
 * machine. Folder names come from the mutable name, so two automations named
 * alike (a fork of a fork whose "(fork)" suffix was renamed away, or two forks
 * of one source) collide; the id suffix keeps them apart. The result stays a
 * valid slug within the same length cap, because some callers slugify a
 * folder name again, which would otherwise cut the suffix back off.
 */
export function buildDisambiguatedAutomationSlug(
  name: string,
  automationId: string
): string {
  const suffix = automationIdSuffix(automationId);
  const base = buildAutomationSlug(name, automationId)
    .slice(0, AUTOMATION_SLUG_MAX_LENGTH - suffix.length - 1)
    .replace(/-+$/, '');
  return `${base}-${suffix}`;
}
