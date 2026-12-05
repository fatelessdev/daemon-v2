/** Where the processes of one Factory home record the sessions they host. */
export const SESSION_HOSTS_SUBPATH = 'session-hosts';

/**
 * Factory-dir subdirectories that hold mutable operational state. The
 * whole-process sandbox exposes the Factory dir read-only except for these
 * roots, so the dir itself holds only trusted configuration and credentials
 * and every operational writer lives under one of these names.
 */
export const FACTORY_HOME_OPERATIONAL_SUBPATHS = [
  'missions',
  'missionsV2',
  'repl-runs',
  'specs',
  'sessions',
  'logs',
  'cache',
  'artifacts',
  'temp',
  'snapshots',
  'crons',
  'skills',
  'droids',
  'commands',
  'plugins',
  'updates',
  'update-cache',
  'mermaid',
  'automations',
  'software-factory',
  'worktree-setups',
  'state',
  'telemetry',
  'generated-images',
  'spaces',
  'workstreams',
  'evidence',
] as const;
