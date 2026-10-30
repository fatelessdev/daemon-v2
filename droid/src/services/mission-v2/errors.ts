import { MetaError } from '@factory/logging/errors';

/**
 * Keeps user-chosen labels in tool feedback, not the telemetry error message
 * or metadata. The tool boundary renders toolMessage instead of the static
 * error.
 */
export class MissionTargetError extends MetaError {
  readonly toolMessage: string;

  constructor(
    target: 'agent' | 'machine',
    knownTargets: readonly string[],
    /** Several agents' session ids match a shortened or mistyped one. */
    { ambiguous = false }: { ambiguous?: boolean } = {}
  ) {
    super('Unknown mission target', {
      reason:
        target === 'machine'
          ? 'unknown_machine_label'
          : ambiguous
            ? 'ambiguous_agent'
            : 'unknown_agent',
      count: knownTargets.length,
    });
    Object.setPrototypeOf(this, MissionTargetError.prototype);
    const known = knownTargets.join(', ') || '(none)';
    this.toolMessage =
      target === 'machine'
        ? `No workstream machine matches the target. Valid targets: ${known}. Omit target to use the default machine from the workstream brief.`
        : ambiguous
          ? `More than one agent in this workstream has a session id like that. Known agents: ${known}. Pass the full session id.`
          : `No agent in this workstream has that session id. Known agents: ${known}. Use ListAgents for session ids.`;
  }
}
