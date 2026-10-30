/** Why resolveDroidCommand() picked its command. */
export enum DroidCommandSource {
  /** FACTORY_DROID_BINARY points at an existing file. */
  Override = 'override',
  /** The running executable is droid. */
  RunningBinary = 'running-binary',
  /** A dev build running from source: the runtime plus the entry point. */
  DevSource = 'dev-source',
  /** The bare `droid` / `droid-dev` command, found on PATH. */
  Path = 'path',
}
