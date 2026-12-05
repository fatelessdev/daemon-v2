import {
  ExternalImportSessionClass,
  ExternalImportSessionFlag,
  ExternalImportSessionGroup,
  ExternalImportSource,
} from './enums';

/**
 * The group that starts off a session is in, if any: the first that fits, in
 * the order of `ExternalImportSessionGroup`. So an archived automated session
 * is in Archived only, and comes in when Archived is on. A subagent that
 * cannot be ticked counts as a helper too; no bulk selection takes a session
 * that cannot be ticked, whatever its group. It reads the open wire values a
 * listed session carries, so the daemon and its clients group alike.
 */
export function externalImportSessionGroupOf(session: {
  source: string;
  flags: readonly string[];
  class?: ExternalImportSessionClass;
}): ExternalImportSessionGroup | undefined {
  if (session.flags.includes(ExternalImportSessionFlag.Archived)) {
    return ExternalImportSessionGroup.Archived;
  }
  if (
    session.source === ExternalImportSource.ClaudeCode &&
    session.flags.includes(ExternalImportSessionFlag.Remote)
  ) {
    return ExternalImportSessionGroup.SshMirror;
  }
  if (session.class === ExternalImportSessionClass.Automated) {
    return ExternalImportSessionGroup.Automated;
  }
  if (session.class === ExternalImportSessionClass.Subagent) {
    return ExternalImportSessionGroup.Helper;
  }
  return undefined;
}
