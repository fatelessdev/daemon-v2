import * as yaml from 'js-yaml';

import {
  type WorktreeSetupProfileFileContents,
  WorktreeSetupProfileFileContentsSchema,
} from '@factory/droid-sdk-core/protocol/daemon';

/**
 * The fields a profile file holds, in the order they are written, paired with
 * the key each is written under.
 *
 * Files are snake_case because a human authors them by hand alongside the rest
 * of a repository's YAML; the protocol carries them in camelCase like every
 * other message. This is the single place the two spellings meet, so a reader
 * and a writer can never disagree about a field's name.
 */
const PROFILE_FILE_FIELDS = [
  { field: 'name', fileKey: 'name' },
  { field: 'script', fileKey: 'script' },
  { field: 'initialPrompt', fileKey: 'initial_prompt' },
  { field: 'cleanupScript', fileKey: 'cleanup_script' },
] as const satisfies readonly {
  field: keyof WorktreeSetupProfileFileContents;
  fileKey: string;
}[];

/**
 * Serialize a worktree setup profile into the YAML its file holds: only the
 * fields a human writes, in a fixed order, trimmed, with blank ones dropped.
 *
 * Shared by the daemon that writes `.factory/worktree-setups/*.yaml` and the
 * app that offers a profile for copying, so what a user pastes into a
 * repository is byte-for-byte what the daemon would have written there.
 */
export function serializeWorktreeSetupProfile(
  profile: WorktreeSetupProfileFileContents
): string {
  const written = PROFILE_FILE_FIELDS.reduce<Record<string, string>>(
    (fields, { field, fileKey }) => {
      const trimmed = profile[field]?.trim();
      if (trimmed) fields[fileKey] = trimmed;
      return fields;
    },
    {}
  );
  // `lineWidth: -1` keeps a long command on one line rather than folding it
  // into a form a reader would have to reassemble.
  return yaml.dump(written, { lineWidth: -1, noRefs: true });
}

/**
 * Resolve a parsed profile file into the fields the protocol carries, or
 * undefined when the document is not a profile the daemon can honour.
 *
 * Both spellings of a field are accepted: the snake_case files hold, and the
 * camelCase earlier versions wrote, so a profile saved before the rename keeps
 * working until its next save rewrites it. Any other key is left untouched for
 * the schema to reject, so a typo cannot pass itself off as a field.
 */
export function parseWorktreeSetupProfile(
  document: unknown
): WorktreeSetupProfileFileContents | undefined {
  if (
    typeof document !== 'object' ||
    document === null ||
    Array.isArray(document)
  ) {
    return undefined;
  }
  // Only a plain mapping is a profile. YAML scalars can parse into richer
  // objects (a bare timestamp becomes a Date) whose empty entry set would
  // otherwise pass the schema as an empty profile.
  const proto = Object.getPrototypeOf(document);
  if (proto !== Object.prototype && proto !== null) return undefined;

  const written: Record<string, unknown> = Object.fromEntries(
    Object.entries(document)
  );
  const fields: [string, unknown][] = [];
  for (const { field, fileKey } of PROFILE_FILE_FIELDS) {
    const value = written[fileKey] ?? written[field];
    if (value !== undefined) fields.push([field, value]);
  }

  const recognized = new Set<string>(
    PROFILE_FILE_FIELDS.flatMap(({ field, fileKey }) => [field, fileKey])
  );
  const rest = Object.entries(written).filter(([key]) => !recognized.has(key));

  const validated = WorktreeSetupProfileFileContentsSchema.safeParse(
    Object.fromEntries([...fields, ...rest])
  );
  return validated.success ? validated.data : undefined;
}
